import { GITHUB_API_VERSION } from '../../github/src/api-version.js';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, copyFile, lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import registrations from '../../../config/release/event-repositories.json' with { type: 'json' };
import { nativeGhCommand, NativeGitHubRelease, nativeReleaseDownload, releaseAssetNames, releaseReadIsAnonymous, type GhCommand, type ReleaseDownload } from './gh-release.js';
import { localGitSnapshot, safeGitPath } from './git-snapshot.js';
import { readLegacyReleaseTemplate, type HistoricalTemplate } from './release-template-source.js';
import { selectReleaseProducers, producerArtifactName } from './release-run.js';
import { jobFact } from './native-release-evidence.js';
import { originalJobExecutions, type NativeJobAttempt } from '../../core/src/native-job-origins.js';
import { verifySealedArtifacts, validateReleaseManifest, fileDigest, type ReleaseManifest } from './release-artifacts.js';
import { inspectWorkflowAsset, readNativeUnitVersion, WorkflowDeliveryValidationError } from './release-native.js';
import { committedVersionNotes } from '../../core/src/release-template.js';
import { downloadNativeArtifact, downloadWorkflowArtifact } from './native-artifact-download.js';
import { Octokit } from '@octokit/rest';
import { assertPipelineSource, type PipelineSource, type PublishPipelineRecord } from './release-pipeline-record.js';
import { parsePipelineRecord, pipelineSource, type BuildPipelineRecord } from './release-pipeline-record.js';
import { channelFiles, parseDeliveryConfig, deliveryAssetNames, assertDeliveryPath, type DeliveryUnit, type DeliveryConfig } from '../../core/src/delivery-config.js';
import { defaultBuildWorkflow, dispatchWorkflow, encodeRepositoryPath, githubDeliveryJobStep, githubDeliveryStep, staticMatrixRows } from '../../core/src/release-workflow.js';
import { parseReleaseDescriptor,artifactNames } from '../../core/src/release-descriptor.js';
import { parseLegacyRepositoryCatalog } from '../../core/src/legacy-repository-policy.js';
import { decodeNormalizedDelivery,type NormalizedDeliveryEvidence } from '../../core/src/native-evidence.js';
import { githubUnits, parseReleaseRecord, sameWorkflowDelivery, type CycleRecord, type RepositoryRecord, type WorkflowChannelReceipt, type WorkflowDeliveryReceipt } from '../../core/src/release-observation.js';
import { decodeCandidateDocument, type CandidateArchiveChunk, type LegacyNotesTemplate } from '../../core/src/release-candidate-record.js';
import { replayReleaseContributors } from '../../core/src/release-candidate.js';
import { assertSelectedReleaseDownloads, isAdoptedOrganizationReleaseTemplate, isConditionalTemplate, isPreviouslyAdoptedReleaseTemplate, reviewedConditionalReleaseTemplate } from '../../core/src/conditional-release-notes.js';
import { nativeRunFact, NativeEvidenceReader, EvidenceReadError, type EvidenceContext, type EvidenceTransport, nativeEvidenceTransport } from './native-release-evidence.js';
import { verifyExecutionSource, verifyDispatchWorkflow, channelTargets, channelTargetsDigest, verifyContinuationReleases, type ChannelTarget } from './release-run.js';
import { parseDocument } from 'yaml';
import { Version } from 'release-please/build/src/version.js';
import { TagName } from 'release-please/build/src/util/tag-name.js';
import { productReleaseTemplatePath, sharedReleaseTemplatePath, projectFrozenReleaseDownloads, renderFrozenReleaseNotes } from '../../core/src/release-template.js';
import { validateProductManifest, validateWorkflowManifest, type ProductReleaseManifest, type WorkflowReleaseManifest } from './release-artifacts.js';

export interface ProductBuildInput {
  cycleId: string; operationKey: string; sourceSha: string; controllerSha: string;
  sourceDirectory: string; controllerDirectory: string;
  state: { head: string; repository: RepositoryRecord; cycles: { value: CycleRecord }[];
    domainRecords: { path: string; commit: string; value: any }[] };
}

export interface ProductChannelInputs {
  cycle_id:string;source_sha:string;execution_sha:string;controller_sha:string;targets_json:string;mode:'submit'|'verify'|'observe';operation_key:string;request_key:string;
}
export function normalizedDeliveryFile(value:NormalizedDeliveryEvidence) {
  const content=JSON.stringify(value)+'\n';decodeNormalizedDelivery(Buffer.from(content));const sha256=hash(Buffer.from(content));
  return {path:`evidence/normalized-delivery/${sha256}.json`,content,sha256};
}
/** Historical data projection only. Original commands, policy enablement and authors never become current authority. */
function legacyDeliveryFacts(context:EvidenceContext,value:Omit<NormalizedDeliveryEvidence,'normalizedDelivery'>) {
  const {cycle}=context,bytes=Buffer.from(value.descriptor.content);
  if(value.repositoryId!==context.repositoryId||value.cycleId!==cycle.id||value.sourceSha!==cycle.sourceSha||value.controllerSha!==cycle.controllerSha
    ||value.descriptor.blobSha!==cycle.deliveryConfigSha||createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==cycle.deliveryConfigSha)fail('legacy original source');
  const descriptor=parseReleaseDescriptor(JSON.parse(value.descriptor.content));
  if(value.manifests.length!==cycle.units.length||new Set(value.manifests.map(m=>m.unitId)).size!==cycle.units.length
    ||new Set(value.originalChannels.map(c=>JSON.stringify([c.unitId,c.channelId]))).size!==value.originalChannels.length)fail('legacy coverage');
  const required=value.originalChannels.filter(channel=>channel.required).map(channel=>[channel.unitId,channel.channelId]).sort();
  if(JSON.stringify(required)!==JSON.stringify(cycle.requiredChannels.map(c=>[c.unitId,c.channelId]).sort()))fail('legacy required obligations');
  const units:DeliveryUnit[]=cycle.units.map(unit=>{
    const old=descriptor.units.find(old=>old.id===unit.id),frozen=value.manifests.find(m=>m.unitId===unit.id);
    if(!old||!frozen||unit.manifestDigest!==hash(Buffer.from(frozen.content)))return fail('legacy frozen manifest required');
    const manifest:unknown=JSON.parse(frozen.content);validateReleaseManifest(manifest);
    if(manifest.repositoryId!==context.repositoryId||manifest.fullName!==context.repository||manifest.sourceSha!==cycle.sourceSha
      ||manifest.policySha!==cycle.controllerSha||manifest.unitId!==unit.id||manifest.version!==unit.version||manifest.tag!==unit.tag
      ||manifest.descriptorSha256!==hash(bytes))fail('legacy manifest source');
    const names=artifactNames(old,manifest.version,manifest.packageVersion);
    if(manifest.artifacts.length!==names.size||manifest.artifacts.some(a=>names.get(a.id)!==a.path||!unit.assets.some(f=>f.id===a.id&&f.path===a.path&&f.sha256===a.sha256&&f.size===a.size)))fail('legacy frozen assets');
    const channels=value.originalChannels.filter(c=>c.unitId===unit.id);
    if(channels.some(c=>!old.channels.some(o=>o.id===c.channelId&&o.kind===c.kind)||!c.location||/\s/.test(c.location)))fail('legacy channel source');
    return {id:old.id,path:old.path,notesPath:old.notesPath,assets:old.artifacts.map(a=>({id:a.id,name:names.get(a.id)!,mediaType:a.mediaType})),
      channels:channels.map(c=>({id:c.channelId,required:c.required,location:c.location}))};
  });
  return {schemaVersion:1 as const,units};
}
export function normalizeLegacyDelivery(context:EvidenceContext,descriptor:{blobSha:string;content:string},catalog:{blobSha:string;content:string},
  manifests:{unitId:string;content:string}[],observedAt:string) {
  const bytes=Buffer.from(catalog.content);
  if(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==catalog.blobSha)fail('legacy catalog blob');
  const original=parseLegacyRepositoryCatalog(JSON.parse(catalog.content)).repositories[String(context.repositoryId)];
  if(!original||original.fullName!==context.repository||!original.release.enabled)fail('legacy channel obligations unknown');
  const originalChannels:NormalizedDeliveryEvidence['originalChannels']=[];
  for(const unit of context.cycle.units) {
    const old=original.release.units[unit.id];if(!old?.enabled)fail('legacy unit obligations unknown');
    for(const [channelId,channel] of Object.entries(old.channels))originalChannels.push({catalogBlobSha:catalog.blobSha,unitId:unit.id,channelId,kind:channel.kind,
      location:channel.kind==='winget'?channel.packageIdentifier!:channel.destination,required:channel.enabled});
  }
  const raw={schemaVersion:1 as const,repositoryId:context.repositoryId,cycleId:context.cycle.id,sourceSha:context.cycle.sourceSha,controllerSha:context.cycle.controllerSha,
    observedAt,descriptor:{blobSha:descriptor.blobSha,content:descriptor.content},originalChannels,manifests};
  const value={...raw,normalizedDelivery:legacyDeliveryFacts(context,raw)};normalizedDeliveryFile(value);return value;
}
export function verifyNormalizedDelivery(context:EvidenceContext,record:{path:string;commit:string;value:unknown}) {
  const value=decodeNormalizedDelivery(Buffer.from(JSON.stringify(record.value)));
  if(!/^[a-f0-9]{40}$/.test(record.commit)||record.path!==normalizedDeliveryFile(value).path
    ||JSON.stringify(value.normalizedDelivery)!==JSON.stringify(legacyDeliveryFacts(context,value)))fail('normalized delivery provenance');
  return value;
}
async function readNativeSourceFile(reader:NativeEvidenceReader,sha:string,path:string) {
  const value=await reader.json(`contents/${encodeRepositoryPath(path)}?ref=${sha}`);
  if(value.path!==path||value.type!=='file'||value.encoding!=='base64'||typeof value.content!=='string')fail('source file identity');
  const bytes=Buffer.from(value.content,'base64');
  if(bytes.length!==value.size||createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==value.sha)fail('source blob digest');
  return {bytes,sha:value.sha};
}

function mergedCandidateChunks(records: readonly { path: string; value: unknown }[], cycleId: string) {
  const path = new RegExp(`/cycles/${cycleId}(?:-[1-9][0-9]*)?\\.json$`);
  return records.filter(item => (item.value as CandidateArchiveChunk)?.documentKind === 'merged-candidate' && path.test(item.path))
    .map(item => item.value as CandidateArchiveChunk);
}

type HistoricalTemplateReader = (sourceSha: string) => Promise<HistoricalTemplate | null>;

async function legacyNotesTemplateBytes(
  lock: LegacyNotesTemplate, current: Buffer, read: HistoricalTemplateReader,
) {
  if (!await isAdoptedOrganizationReleaseTemplate(current.toString('utf8'))) fail('legacy notes template transition');
  const previous = await read(lock.sourceSha);
  if (!previous || previous.controllerSha !== lock.controllerSha
    || hash(previous.bytes) !== lock.sha256 || !await isPreviouslyAdoptedReleaseTemplate(previous.bytes.toString('utf8')))
    fail('legacy notes template source');
  return previous.bytes;
}

function historicalNotesTemplate(
  readProduct: (sha: string, path: string) => Promise<Buffer | null>, controllerIo: EvidenceTransport,
): HistoricalTemplateReader {
  const reader = new NativeEvidenceReader(controllerIo, 'splrad/steward');
  return sha => readLegacyReleaseTemplate(sha, readProduct,
    async pin => (await readNativeSourceFile(reader, pin, sharedReleaseTemplatePath)).bytes);
}

function localHistoricalNotesTemplate(sourceDirectory: string, controllerIo: EvidenceTransport) {
  return historicalNotesTemplate((sha, path) => localGitSnapshot.file(sourceDirectory, sha, path), controllerIo);
}

export async function readCycleDelivery(context:EvidenceContext,records:{path:string;commit:string;value:unknown}[],io:EvidenceTransport) {
  const reader=new NativeEvidenceReader(io,context.repository),sourceSha=context.cycle.sourceSha;
  let source;
  try {
    source=await readNativeSourceFile(reader,sourceSha,'.github/delivery.json');
  }catch(error) {
    if (!((error instanceof EvidenceReadError) && error.status === 404)) throw error;
    assertCycleDeliveryMode(context.cycle,false);
    const proofs=records.filter(r=>r.path.startsWith('evidence/normalized-delivery/')&&(r.value as {cycleId?:string})?.cycleId===context.cycle.id).map(r=>verifyNormalizedDelivery(context,r));
    if(!proofs.length)fail('NORMALIZED_DELIVERY_EVIDENCE_REQUIRED');
    if(proofs.some(proof=>JSON.stringify({...proof,observedAt:''})!==JSON.stringify({...proofs[0],observedAt:''})))fail('conflicting normalized delivery evidence');
    proofs.sort((a,b)=>a.observedAt.localeCompare(b.observedAt));
    return {delivery:proofs[0]!.normalizedDelivery,legacy:proofs[0]!};
  }
  if(source.sha!==context.cycle.deliveryConfigSha)fail('original delivery evidence required');
  const raw=JSON.parse(source.bytes.toString('utf8'));
  const settings=raw.schemaVersion===3?JSON.parse((await readNativeSourceFile(reader,sourceSha,'release-please-config.json')).bytes.toString('utf8')):undefined;
  const delivery=parseDeliveryConfig(raw,settings);
  assertCycleDeliveryMode(context.cycle,delivery.schemaVersion===3);
  if(delivery.schemaVersion!==3)return {delivery,legacy:null};
  const workflow=await readNativeSourceFile(reader,sourceSha,delivery.buildWorkflow!);
  const handoff=applyWorkflowDelivery(delivery,workflow.bytes);
  assertFrozenWorkflowChannels(delivery,context.cycle);
  return {delivery,legacy:null,handoff,releasePlease:settings};
}

function assertCycleDeliveryMode(cycle:CycleRecord,workflowOwned:boolean) {
  if(Boolean(cycle.workflowDelivery)!==workflowOwned)fail('frozen delivery mode');
}

function assertFrozenWorkflowChannels(delivery:DeliveryConfig,cycle:CycleRecord) {
  for(const unit of cycle.units) {
    const declared=delivery.units.find(item=>item.id===unit.id);
    if(!declared||Boolean(unit.githubDisabled)===declared.channels.some(channel=>channel.id==='github-release')
      || JSON.stringify(cycle.requiredChannels.filter(channel=>channel.unitId===unit.id).map(channel=>channel.channelId).sort())
         !==JSON.stringify(declared.channels.filter(channel=>channel.id!=='github-release').map(channel=>channel.id).sort()))fail('frozen workflow channels');
  }
}
/** Read the exact original S/C sources before producing a historical projection for protected Git adoption. */
export async function prepareNormalizedDelivery(context:EvidenceContext,io:EvidenceTransport,controllerIo:EvidenceTransport,observedAt:string) {
  const source=async(repository:string,ref:string,path:string,transport:EvidenceTransport)=>{
    const raw=await new NativeEvidenceReader(transport,repository).json(`contents/${path}?ref=${ref}`),bytes=Buffer.from(raw.content??'','base64');
    if(raw.type!=='file'||raw.encoding!=='base64'||raw.size!==bytes.length||createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==raw.sha)fail('legacy native source');
    return {blobSha:raw.sha as string,content:bytes.toString('utf8')};
  };
  const descriptor=await source(context.repository,context.cycle.sourceSha,'.github/steward-release.json',io),
    catalog=await source('splrad/steward',context.cycle.controllerSha,'config/repositories.json',controllerIo),reader=new NativeEvidenceReader(io,context.repository);
  const manifests:{unitId:string;content:string}[]=[];
  for(const unit of context.cycle.units) {
    if(unit.releaseId===null||unit.manifestDigest===null)fail('legacy frozen release required');
    const release=await reader.json(`releases/${unit.releaseId}`),assets=await reader.pages(`releases/${unit.releaseId}/assets`,'');
    if(release.id!==unit.releaseId||release.tag_name!==unit.tag||release.author?.id!==context.appBotId)fail('legacy native release');
    const found=assets.filter(a=>a.name==='artifact-manifest.json');if(found.length!==1||found[0].state!=='uploaded')fail('legacy native manifest');
    const response=await reader.response(`releases/assets/${found[0].id}`,2*1024*1024);
    if(response.status!==200||hash(Buffer.from(response.bytes))!==unit.manifestDigest||response.bytes.length!==found[0].size)fail('legacy manifest bytes');
    manifests.push({unitId:unit.id,content:Buffer.from(response.bytes).toString('utf8')});
  }
  return normalizedDeliveryFile(normalizeLegacyDelivery(context,descriptor,catalog,manifests,observedAt));
}
export async function pipelineChannelIdentity(inputs:ProductChannelInputs,state:ProductBuildInput['state'],environment:NodeJS.ProcessEnv,
  gh:GhCommand=nativeGhCommand,io:EvidenceTransport=nativeEvidenceTransport(process.env.GH_TOKEN),stage:'source'|'admit'='admit') {
  if(Object.keys(inputs).sort().join(',')!=='controller_sha,cycle_id,execution_sha,mode,operation_key,request_key,source_sha,targets_json'
    ||!['submit','verify','observe'].includes(inputs.mode))fail('closed channel inputs');
  const repositoryId=Number(environment.GITHUB_REPOSITORY_ID),runId=Number(environment.GITHUB_RUN_ID),attempt=Number(environment.GITHUB_RUN_ATTEMPT),fullName=environment.GITHUB_REPOSITORY!;
  const cycle=parseReleaseRecord('cycle',state.cycles.find(value=>value.value.id===inputs.cycle_id)?.value), repository=parseReleaseRecord('repository',state.repository);
  const reader=new NativeEvidenceReader(io,fullName),actual=await reader.json(''),bot=JSON.parse(await gh(['api','users/splrad-steward%5Bbot%5D']));
  const stateRef=async()=> (await reader.json('git/ref/heads/steward/release-state')).object?.sha===state.head;
  if(repository.repositoryId!==repositoryId||actual.id!==repositoryId||actual.full_name!==fullName||actual.archived!==false||actual.disabled!==false
    ||actual.default_branch!==repository.defaultBranch||inputs.source_sha!==cycle.sourceSha||inputs.controller_sha!==cycle.controllerSha
    ||environment.GITHUB_EVENT_NAME!=='workflow_dispatch'||environment.GITHUB_REF!==`refs/heads/${actual.default_branch}`
    ||bot.type!=='Bot'||bot.login!=='splrad-steward[bot]'||!Number.isSafeInteger(bot.id))fail('channel source identity');
  const context={repository:fullName,repositoryId,appBotId:bot.id,cycle}, targets=channelTargets(context,JSON.parse(inputs.targets_json));
  const run=nativeRunFact(await reader.json(`actions/runs/${runId}`));
  if(run.repositoryId!==repositoryId||run.headRepositoryId!==repositoryId||run.path!=='.github/workflows/steward-release-channels.yml'
    ||run.headBranch!==actual.default_branch||run.event!=='workflow_dispatch'||run.runAttempt!==attempt||run.actorId!==bot.id)fail('channel native execution');
  if(run.headSha!==inputs.execution_sha||environment.GITHUB_SHA!==inputs.execution_sha)return {status:'REJECTED' as const,reason:'SOURCE_REF_MOVED'};
  if(!await stateRef())return {status:'UNKNOWN' as const,reason:'STATE_SOURCE_MOVED'};
  const {delivery}=await readCycleDelivery(context,state.domainRecords,io);
  assertProductDelivery(delivery);
  for(const target of targets)if(!delivery.units.some(unit=>unit.id===target.unitId&&unit.channels.some(channel=>channel.id===target.channelId)))fail('undeclared channel');
  if(cycle.workflowDelivery&&targets.some(target=>!cycle.units.find(unit=>unit.id===target.unitId)?.channelDeliveries?.some(receipt=>receipt.channelId===target.channelId)))
    fail('frozen channel delivery required');
  const digest=channelTargetsDigest(context,targets);
  if(inputs.mode==='observe') {
    if(inputs.operation_key!==digest||inputs.request_key!==hash(Buffer.from(JSON.stringify(['observe',digest,inputs.execution_sha])))
      ||!run.displayTitle.includes(inputs.request_key))fail('probe request identity');
    if(!await stateRef())return {status:'UNKNOWN' as const,reason:'STATE_SOURCE_MOVED'};
    return {status:'OBSERVE' as const,context,targets,delivery,run,request:null,targetsDigest:digest};
  }
  if(stage==='source')return {status:'SOURCE' as const,context,targets,delivery,run,request:null,targetsDigest:digest};
  const request=cycle.dispatches.find(value=>value.requestKey===inputs.request_key);
  if(!request||request.purpose!==`channel-${inputs.mode}`||request.operationKey!==inputs.operation_key
    ||Object.keys(inputs).some(key=>request.inputs[key]!==inputs[key as keyof ProductChannelInputs]))fail('channel request identity');
  if(request.canonicalRunId===null)return {status:'NOT_BOUND' as const,reason:'NATIVE_BINDING_PENDING'};
  if(request.canonicalRunId!==run.id)return {status:'REJECTED' as const,reason:'NON_CANONICAL_RUN'};
  verifyExecutionSource(run,{...context,request});
  if(!await stateRef())return {status:'UNKNOWN' as const,reason:'STATE_SOURCE_MOVED'};
  return {status:'ADMITTED' as const,context,targets,delivery,run,request,targetsDigest:digest};
}

export async function pipelineChannelDownload(context:EvidenceContext,target:ChannelTarget,directory:string,gh:GhCommand=nativeGhCommand,
  download:ReleaseDownload=nativeReleaseDownload(process.env.GH_TOKEN),
  source?:{unit:DeliveryUnit;controllerDirectory:string;history:{path:string;commit:string;value:unknown}[]},
  io:EvidenceTransport=nativeEvidenceTransport(process.env.GH_TOKEN),workflowDownload=downloadWorkflowArtifact) {
  channelTargets(context,[target]);
  const unit=context.cycle.units.find(unit=>unit.id===target.unitId)!;
  const frozen=unit.channelDeliveries?.find(item=>item.channelId===target.channelId);
  if(context.cycle.workflowDelivery&&(!frozen||!source))fail('frozen channel delivery required');
  if(frozen&&source) {
    const token=process.env.GH_TOKEN;
    if(!token)fail('channel source authentication');
    const original=await readCycleDelivery(context,source.history,io);
    assertRegisteredAdapters(context.repositoryId,context.repository,original.delivery);
    await verifyContinuationReleases(context,io,new Set([target.unitId]));
    const handoff=original.handoff;
    if(!handoff?.units.get(unit.id)?.has(frozen.channelId))fail('frozen channel source');
    const releaseType=workflowReleaseType(original.releasePlease,original.delivery,unit.id);
    const {manifest}=await readWorkflowChannel(context,unit,frozen.channelId,handoff,releaseType,directory,source.controllerDirectory,token!,io,workflowDownload,gh);
    return {...manifest,channelFiles:manifest.artifacts.map(asset=>asset.path)};
  }
  let publicSelection:string[]|undefined;
  const github=source?.unit.channels.find(channel=>channel.id==='github-release');
  if (source && (unit.githubDelivery || (github && (github.artifactIds?.length !== undefined
    && github.artifactIds.length !== source.unit.assets.length || github.metadata?.length !== undefined && github.metadata.length !== 4)))) {
    const token=process.env.GH_TOKEN;
    if (!token) return fail('channel source authentication');
    await verifyContinuationReleases(context,io,new Set([target.unitId]));
    const inventory=source.unit.assets.map(asset=>({id:asset.id,path:unit.assets.find(item=>item.id===asset.id)?.path ?? asset.name}));
    publicSelection=channelFiles(source.unit,target.channelId,inventory);
    if (!publicSelection.every(path=>unit.assets.some(asset=>asset.path===path))) {
      const root=await mkdtemp(join(tmpdir(),'steward-channel-freeze-'));
      try {
        const records=await pipelinePreparePublication(context,root,source.controllerDirectory,token,gh,io,undefined,download,source.history,new Set([target.unitId]));
        if (!Array.isArray(records)) return fail('channel freeze unavailable');
        const record=records.find(record=>record.unitId===target.unitId);
        if (!record || record.manifest.schemaVersion===4
          || (await fileDigest(record.directory,'artifact-manifest.json')).sha256!==target.manifestDigest) return fail('channel freeze identity');
        await new NativeGitHubRelease(gh,download).verify({manifest:record.manifest,
          delivery:'delivery' in record?record.delivery:source.unit,
          ...(('publicBody' in record) && (record.publicBody !== undefined) ? {publicBody:record.publicBody} : {}),
          directory:record.directory,releaseId:target.releaseId,appBotId:context.appBotId});
        await mkdir(directory);
        for (const name of channelFiles(source.unit,target.channelId,record.manifest.artifacts))
          await copyFile(join(record.directory,name),join(directory,name));
        return record.manifest;
      } finally {await rm(root,{recursive:true,force:true});}
    }
  }
  const anonymous=await releaseReadIsAnonymous(gh,context.repository,context.repositoryId);
  const pages=JSON.parse(await gh(['api','--paginate','--slurp',`repos/${context.repository}/releases/${target.releaseId}/assets?per_page=100`]));
  if(!Array.isArray(pages)||!pages.length||pages.some(page=>!Array.isArray(page)))fail('formal asset pages');
  const assets=pages.flat();
  if(assets.length!==unit.assets.length||new Set(assets.map(asset=>asset.id)).size!==assets.length
    ||new Set(assets.map(asset=>asset.name)).size!==assets.length||assets.some(asset=>!unit.assets.some(expected=>expected.path===asset.name&&expected.size===asset.size)||asset.state!=='uploaded'))fail('formal asset mapping');
  await mkdir(directory);
  for(const asset of assets.filter(asset=>!publicSelection || publicSelection.includes(asset.name))) {
    await download(context.repository,asset.id,join(directory,asset.name),anonymous);
    const actual=await fileDigest(directory,asset.name),expected=unit.assets.find(value=>value.path===asset.name)!;
    if(actual.sha256!==expected.sha256||actual.size!==expected.size)fail('formal bytes conflict');
  }
  if (publicSelection && source) {
    const artifacts=unit.assets.filter(asset=>source.unit.assets.some(declared=>declared.id===asset.id));
    await gh(['release','verify',unit.tag,'--repo',context.repository,'--format','json']);
    for(const name of publicSelection) {
      const file=join(directory,name);
      await gh(['release','verify-asset',unit.tag,file,'--repo',context.repository,'--format','json']);
      const proofs=JSON.parse(await gh(['attestation','verify',file,'--repo',context.repository,
        '--signer-workflow',context.repository+'/'+(context.cycle.buildWorkflow??defaultBuildWorkflow),
        '--signer-digest',context.cycle.sourceSha,'--source-digest',context.cycle.sourceSha,
        '--source-ref','refs/heads/steward/build/'+context.cycle.id,'--deny-self-hosted-runners','--format','json']));
      if (!Array.isArray(proofs) || !proofs.some(proof=>{
        const cert=proof?.verificationResult?.signature?.certificate;
        return cert?.sourceRepositoryIdentifier===String(context.repositoryId) && cert.buildTrigger==='workflow_dispatch'
          && context.cycle.dispatches.some(dispatch=>dispatch.purpose==='build' && dispatch.canonicalRunId!==null &&
            typeof cert.runInvocationURI==='string' && cert.runInvocationURI.startsWith(`https://github.com/${context.repository}/actions/runs/${dispatch.canonicalRunId}/attempts/`) &&
            /^[1-9][0-9]*$/.test(cert.runInvocationURI.split('/').at(-1)));
      })) fail('formal channel attestation');
    }
    return {version:unit.version,tag:unit.tag,artifacts,channelFiles:publicSelection};
  }
  const manifest:unknown=JSON.parse(await readFile(join(directory,'artifact-manifest.json'),'utf8'));
  if((manifest as {schemaVersion:number}).schemaVersion===3)validateProductManifest(manifest);else validateReleaseManifest(manifest);
  const m=manifest as ProductReleaseManifest|ReleaseManifest;
  if(m.repositoryId!==context.repositoryId||m.fullName!==context.repository||m.sourceSha!==context.cycle.sourceSha||m.unitId!==target.unitId
    ||m.tag!==unit.tag||m.version!==unit.version||(m.schemaVersion===3?m.controllerSha:m.policySha)!==context.cycle.controllerSha
    ||(await fileDigest(directory,'artifact-manifest.json')).sha256!==target.manifestDigest)fail('formal manifest source');
  await new NativeGitHubRelease(gh,download).verify({manifest:m,directory,releaseId:target.releaseId,appBotId:context.appBotId});
  return m;
}
/** Only registered product workflows may consume the corresponding channel credential. */
export function assertRegisteredAdapters(repositoryId: number, repository: string, delivery: Pick<DeliveryConfig,'units'> & Partial<Pick<DeliveryConfig,'schemaVersion'>>) {
  const registration = registrations.find(item => item.id === repositoryId && item.name === repository);
  for (const unit of delivery.units) for (const channel of unit.channels) {
    if (channel.id === 'github-release' || !channel.required) continue;
    if (!registration?.externalAdapters.some(adapter => adapter.unitId === unit.id
      && adapter.channelId === channel.id && adapter.location === channel.location))
      fail('external adapter is not registered for this repository, unit and destination');
    if (!unit.channels.some(item=>item.id==='github-release' && item.required)
      && (delivery.schemaVersion===3 || unit.channels.some(item=>item.id==='github-release'))) fail('registered external adapter requires a published Release ID');
    if (channel.id === 'winget' && delivery.schemaVersion!==3) {
      const inventory = [...deliveryAssetNames(unit,'1.0.0','1.0.0')].map(([id,path])=>({id,path}));
      const publicFiles = channelFiles(unit,'github-release',inventory);
      const [installer] = channelFiles(unit,'winget',inventory);
      if (!installer || !publicFiles.includes(installer)) fail('WinGet requires a published installer URL');
    }
  }
}
/** These are the external channels implemented by the fixed product workflow and native CLI. */
export function assertProductDelivery(delivery:Pick<DeliveryConfig,'units'>) {
  for(const unit of delivery.units)for(const channel of unit.channels)
    if(channel.id!=='github-release'&&channel.id!=='ghcr-assets'&&channel.id!=='winget')fail('channel has no fixed product implementation');
}
/** The merged source is eligible only when its full Git tree matches the reviewed candidate. */
export function mergedBuildCycle(input: { prNumber: number; sourceSha: string; controllerSha: string;
  deliveryBlobSha: string; delivery: unknown; releasePlease?:Parameters<typeof parseDeliveryConfig>[1];
  workflow?:Uint8Array;
  units: { id: string; path: string; version: string; tag: string }[]; repository?:string; repositoryId?:number } &
  ({sourceTree:string;reviewedTree:string;officialRelease?:never} |
   {officialRelease:NonNullable<CycleRecord['officialRelease']>;sourceTree?:never;reviewedTree?:never})): CycleRecord {
  if (![input.sourceSha, input.controllerSha, input.deliveryBlobSha].every(sha => /^[a-f0-9]{40}$/.test(sha))
    || !input.units.length || (!input.officialRelease && (!/^[a-f0-9]{40}$/.test(input.sourceTree) || input.sourceTree !== input.reviewedTree)))
    fail('merged product tree differs from reviewed source');
  const delivery = parseDeliveryConfig(input.delivery,input.releasePlease);
  if(delivery.schemaVersion===3) {
    if(!input.workflow)fail('reviewed delivery workflow required');
    applyWorkflowDelivery(delivery,input.workflow);
  }
  assertProductDelivery(delivery);
  if(input.repository && input.repositoryId) assertRegisteredAdapters(input.repositoryId,input.repository,delivery);
  if(new Set(input.units.map(unit=>unit.id)).size!==input.units.length||new Set(input.units.map(unit=>unit.path)).size!==input.units.length)fail('merged duplicate unit mapping');
  for (const unit of input.units) if (!delivery.units.some(value => value.id === unit.id && value.path === unit.path)) fail('merged unit source');
  return parseReleaseRecord('cycle', { id: `pr-${input.prNumber}-${input.sourceSha}`, prNumber: input.prNumber, sourceSha: input.sourceSha,
    controllerSha: input.controllerSha, deliveryConfigSha: input.deliveryBlobSha,
    ...(delivery.buildWorkflow === undefined ? {} : {buildWorkflow:delivery.buildWorkflow}),
    ...(delivery.schemaVersion===3?{workflowDelivery:true}:{}),
    ...(input.officialRelease?{officialRelease:input.officialRelease}:{}),
    units: input.units.map(unit => ({ id: unit.id, version: unit.version, tag: unit.tag, releaseId: null, assets: [], notesDigest: null, manifestDigest: null,
      ...(delivery.schemaVersion===3&&!delivery.units.find(item=>item.id===unit.id)!.channels.some(channel=>channel.id==='github-release')?{githubDisabled:true}:{}) })),
    requiredChannels: delivery.units.filter(unit => input.units.some(value => value.id === unit.id)).flatMap(unit => unit.channels.filter(channel => channel.required && channel.id !== 'github-release').map(channel => ({ unitId: unit.id, channelId: channel.id }))),
    dispatches: [], publications: [], channelFacts: [], executionEvidence: [], completionObservations: [], completedEvidencePath: null, repairOf: null, approvedRepairDecision: null });
}
/** The build admission and central freeze recovery derive the same native versions and source locks from S. */
async function nativeDeliveryProjection(delivery:DeliveryConfig,targets:CycleRecord['units'],source:(path:string)=>Promise<Buffer>,controllerDirectory:string,historical=false) {
  const settings=JSON.parse((await source('release-please-config.json')).toString('utf8'));
  const manifest=JSON.parse((await source('.release-please-manifest.json')).toString('utf8'));
  const declaredPaths=delivery.units.map(unit=>unit.path).sort(),manifestPaths=Object.keys(manifest).sort();
  if(JSON.stringify(Object.keys(settings.packages??{}).sort())!==JSON.stringify(declaredPaths)
    ||(delivery.schemaVersion===3?manifestPaths.some(path=>!declaredPaths.includes(path)):
      JSON.stringify(manifestPaths)!==JSON.stringify(declaredPaths)))fail('Release Please delivery paths');
  const versions=new Map<string,string>(),toolLocks:Record<string,string>={};
  for(const target of targets) {
    const unit=delivery.units.find(unit=>unit.id===target.id);
    if(!unit||versions.has(unit.id)||manifest[unit.path]!==target.version)fail('native version source');
    const options={...settings,...settings.packages[unit.path]},component=options['include-component-in-tag']===false?undefined:options.component;
    if(options['include-component-in-tag']!==false&&!component)fail('native tag component');
    if(new TagName(Version.parse(target.version),component,options['tag-separator'],options['include-v-in-tag']).toString()!==target.tag)fail('native tag source');
    const path=(name:string)=>{assertDeliveryPath(name);return unit.path==='.'?name:`${unit.path}/${name}`;};
    if (delivery.schemaVersion!==3 && !historical && (!unit.buildLocks || unit.assets.some(asset => !asset.inspection)))
      fail('missing product inspection or build locks');
    const packageVersion = await readNativeUnitVersion(unit.path, options, target.version, source, controllerDirectory);
    // Undeclared historical units used the original controller's fixed projection.
    const locks = unit.buildLocks ?? (delivery.schemaVersion===3 ? [] : [options['release-type'] === 'simple' ? 'global.json'
      : path(options['release-type'] === 'node' ? 'package-lock.json' : 'requirements-build.txt')]);
    for (const lock of locks) {
      safeGitPath(lock);
      const bytes = await source(lock);
      if (!bytes.length) fail('empty source lock');
      toolLocks[`source/${lock}`] = hash(bytes);
    }
    versions.set(unit.id,packageVersion);
  }
  return {versions,toolLocks};
}
/** Read-only admission: no release/tag lookup, controller catalog, state write or future attempt allocation. */
export async function pipelineIdentity(input: ProductBuildInput, environment: NodeJS.ProcessEnv = process.env,
  gh: GhCommand = nativeGhCommand, io: EvidenceTransport = nativeEvidenceTransport(process.env.GH_TOKEN),
  controllerIo: EvidenceTransport = nativeEvidenceTransport(undefined)) {
  const repositoryId = positive(environment.GITHUB_REPOSITORY_ID), runId = positive(environment.GITHUB_RUN_ID), runAttempt = positive(environment.GITHUB_RUN_ATTEMPT);
  const fullName = environment.GITHUB_REPOSITORY;
  if (!fullName || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName) || fullName.split('/').some(part => part === '.' || part === '..')
    || ![input.sourceSha, input.controllerSha, input.state.head].every(sha => /^[a-f0-9]{40}$/.test(sha))) fail('source identity');
  const read = async (path: string) => JSON.parse(await gh(['api', '--method', 'GET', path]));
  const stateRef = async () => {
    const ref = await read(`repos/${fullName}/git/ref/heads/steward/release-state`);
    if (ref.ref !== 'refs/heads/steward/release-state' || ref.object?.type !== 'commit' || ref.object.sha !== input.state.head) return false;
    return true;
  };
  if (!await stateRef()) return { status: 'UNKNOWN' as const, reason: 'STATE_SOURCE_MOVED' };
  const repository = parseReleaseRecord('repository', input.state.repository);
  const cycle = parseReleaseRecord('cycle', input.state.cycles.find(item => item.value.id === input.cycleId)?.value);
  if (repository.repositoryId !== repositoryId || cycle.sourceSha !== input.sourceSha
    || cycle.controllerSha !== input.controllerSha || environment.GITHUB_SHA !== cycle.sourceSha || environment.GITHUB_EVENT_NAME !== 'workflow_dispatch'
    || environment.GITHUB_REF !== `refs/heads/steward/build/${cycle.id}`) fail('current build source');
  const matches = cycle.dispatches.filter(item => item.purpose === 'build' && item.operationKey === input.operationKey);
  if (matches.length !== 1) fail('build request identity');
  const request = matches[0]!;
  if (request.canonicalRunId === null) return { status: 'NOT_BOUND' as const, reason: 'NATIVE_BINDING_PENDING' };
  if (request.canonicalRunId !== runId) return { status: 'REJECTED' as const, reason: 'NON_CANONICAL_RUN' };
  const bot = await read('users/splrad-steward%5Bbot%5D');
  if (bot.type !== 'Bot' || bot.login !== 'splrad-steward[bot]' || !Number.isSafeInteger(bot.id) || bot.id < 1) fail('App bot native user');
  const context = { repository: fullName, repositoryId, appBotId: bot.id, cycle };
  const run = verifyExecutionSource(nativeRunFact(await read(`repos/${fullName}/actions/runs/${runId}`)), { ...context, request });
  if (run.runAttempt !== runAttempt) return { status: 'REJECTED' as const, reason: 'ACTOR_REJECTED' };
  const ref = await read(`repos/${fullName}/git/ref/heads/${request.ref}`);
  if (ref.ref !== `refs/heads/${request.ref}` || ref.object?.type !== 'commit' || ref.object.sha !== cycle.sourceSha) fail('SOURCE_REF_MOVED');
  if (await localGitSnapshot.head(input.sourceDirectory) !== cycle.sourceSha || await localGitSnapshot.head(input.controllerDirectory) !== cycle.controllerSha)
    fail('checkout source identity');
  const file = async (directory: string, sha: string, path: string) => {
    const bytes = await localGitSnapshot.file(directory, sha, path); if (!bytes) fail('missing source input: ' + path); return bytes;
  };
  const source = (path: string) => file(input.sourceDirectory, cycle.sourceSha, path);
  const deliveryBytes=await source('.github/delivery.json'),rawDelivery=JSON.parse(deliveryBytes.toString('utf8'));
  const delivery=parseDeliveryConfig(rawDelivery,rawDelivery.schemaVersion===3?JSON.parse((await source('release-please-config.json')).toString('utf8')):undefined);
  if (createHash('sha1').update(`blob ${deliveryBytes.length}\0`).update(deliveryBytes).digest('hex') !== cycle.deliveryConfigSha) fail('delivery source blob');
  const workflowOwned=delivery.schemaVersion===3;
  assertCycleDeliveryMode(cycle,workflowOwned);
  assertProductDelivery(delivery);
  if (delivery.buildWorkflow !== request.buildWorkflow) fail('delivery workflow identity');
  const workflowBytes = await source(dispatchWorkflow(request)); verifyDispatchWorkflow(workflowBytes, request);
  const document = parseDocument(workflowBytes.toString('utf8'), { uniqueKeys: true });
  if (document.errors.length) fail('product YAML');
  const workflow=document.toJS({maxAliasCount:0});
  const matrix:{unit:string;target:string;assets:string[]}[]=workflow?.jobs?.build?.strategy?.matrix?.include;
  if(workflowOwned) {
    applyWorkflowDelivery(delivery,workflowBytes);
    assertFrozenWorkflowChannels(delivery,cycle);
  } else {
    const handoff=workflowGitHubDelivery(workflow);
    if(handoff&&!handoff.sealed)fail('legacy workflow delivery requires its complete original freeze');
    if(!Array.isArray(matrix)||!matrix.length||matrix.some(row=>!row||Object.keys(row).sort().join(',')!=='assets,target,unit'
      ||!/^[a-z][a-z0-9-]*$/.test(row.target)||!Array.isArray(row.assets)||!row.assets.length))fail('native producer matrix');
  }
  const projection=await nativeDeliveryProjection(delivery,cycle.units,source,input.controllerDirectory);
  if (cycle.officialRelease) {
    const target=cycle.units[0]!, unit=delivery.units.find(item=>item.id===target.id);
    const version=projection.versions.get(target.id);
    if (!workflowOwned || unit?.path!=='.' || !version)
      fail('official release build source');
    if(!await stateRef())return {status:'UNKNOWN' as const,reason:'STATE_SOURCE_MOVED'};
    return {status:'SOURCE_VERIFIED' as const,units:[{unit:target.id,version:target.version,tag:target.tag,packageVersion:version}]};
  }
  const mergedChunks=mergedCandidateChunks(input.state.domainRecords,cycle.id);
  let session;
  let legacyNotesTemplate: LegacyNotesTemplate | undefined;
  if(mergedChunks.length) {
    const merged=await decodeCandidateDocument(mergedChunks);
    if(merged.cycleId!==cycle.id || merged.sourceSha!==cycle.sourceSha || merged.pull.number!==cycle.prNumber)fail('candidate identity archive');
    session=merged.session;
    legacyNotesTemplate=merged.legacyNotesTemplate;
  } else {
    const candidate=repository.candidate;
    if(!candidate || candidate.prNumber!==cycle.prNumber)fail('candidate identity archive');
    session=await decodeCandidateDocument(input.state.domainRecords.filter(item=>new RegExp(`^generated/${candidate.id}/session(?:-[1-9][0-9]*)?\\.json$`).test(item.path))
      .map(item=>item.value as CandidateArchiveChunk));
  }
  if(!session.identity || !session.generated || session.pending || session.identity.authorsDigest!==hash(Buffer.from(JSON.stringify(delivery.repositoryAuthors))))
    fail('frozen candidate identities');
  if (JSON.stringify(cycle.units.map(unit => unit.id).sort()) !== JSON.stringify(session.generated.units.map((unit: { id: string }) => unit.id).sort())) fail('candidate release unit set');
  if(workflowOwned) {
    if(legacyNotesTemplate)fail('legacy notes template transition');
    for(const target of cycle.units) {
      if(!session.generated.units.some((unit:typeof target)=>unit.id===target.id&&unit.version===target.version&&unit.tag===target.tag))
        fail('candidate release unit version');
      const unit = delivery.units.find(unit => unit.id === target.id);
      if (!unit) fail('native version source');
      assertReviewedNotesPath(unit, session.identity.units.find((item: { id: string }) => item.id === unit.id));
    }
    if(!await stateRef())return {status:'UNKNOWN' as const,reason:'STATE_SOURCE_MOVED'};
    return {status:'SOURCE_VERIFIED' as const,units:cycle.units.map(unit=>({
      unit:unit.id,version:unit.version,tag:unit.tag,packageVersion:projection.versions.get(unit.id)!,
    }))};
  }
  const sharedTemplate=await file(input.controllerDirectory,cycle.controllerSha,sharedReleaseTemplatePath);
  const currentTemplate=delivery.buildWorkflow===undefined?await source(productReleaseTemplatePath):
    await localGitSnapshot.file(input.sourceDirectory,cycle.sourceSha,productReleaseTemplatePath)??sharedTemplate;
  const currentText = currentTemplate.toString('utf8');
  const reviewed = await reviewedConditionalReleaseTemplate(currentText, session.identity.noteTemplate);
  const reviewedNotesTemplate = reviewed !== currentText ? { template: reviewed, sourceSha: session.generated.baseSha } : undefined;
  const template=legacyNotesTemplate?await legacyNotesTemplateBytes(legacyNotesTemplate,currentTemplate,
    localHistoricalNotesTemplate(input.sourceDirectory,controllerIo)):Buffer.from(reviewed);
  const templateText = template.toString('utf8');
  const conditional = isConditionalTemplate(templateText);
  const approvedConditional = conditional && await isAdoptedOrganizationReleaseTemplate(templateText);
  const approvedAlternative = !template.equals(sharedTemplate)
    && await isAdoptedOrganizationReleaseTemplate(sharedTemplate.toString('utf8'))
    && (approvedConditional || await isPreviouslyAdoptedReleaseTemplate(templateText));
  if ((!template.equals(sharedTemplate) && !approvedAlternative) || (conditional && !approvedConditional))
    fail('adopted notes template');
  if (session.identity.noteTemplate !== (conditional ? templateText : undefined)) fail('frozen candidate template');
  const contributorMode = conditional ? session.identity.contributorMode : undefined;
  const units: BuildPipelineRecord['units'] = [];
  for (const target of cycle.units) {
    const unit = delivery.units.find(unit => unit.id === target.id), frozen = session.generated.units.find((unit: any) => unit.id === target.id);
    if (!unit || !frozen || frozen.version !== target.version || frozen.tag !== target.tag) fail('native version source');
    const packageVersion=projection.versions.get(unit.id)!;
    const rows = matrix.filter(row => row.unit === unit.id);
    const builds = rows.map(row => ({ id: row.target as string, jobName: `build/${row.target}/${unit.id}`, expectedArtifacts: row.assets as string[] }));
    const assets = [...deliveryAssetNames(unit, target.version, packageVersion)].map(([id, name]) => {
      const producers = builds.filter(build => build.expectedArtifacts.includes(id)); if (producers.length !== 1) fail('native asset producer');
      return { id, name, build: producers[0]!.id };
    });
    const identity = session.identity.units.find((item: any) => item.id === unit.id); if (!identity) fail('unit identity snapshot');
    if (conditional) assertReviewedNotesPath(unit, identity);
    const selected = replayReleaseContributors(identity, delivery.repositoryAuthors,
      contributorMode ?? (conditional ? 'recorded' : undefined));
    if (JSON.stringify(selected) !== JSON.stringify(identity.contributors)) fail('frozen identity mismatch');
    units.push({ id: unit.id, version: target.version, packageVersion, tag: target.tag, builds, assets, contributors: selected.contributors });
  }
  if (matrix.some(row => !delivery.units.some(unit => unit.id === row.unit))) fail('unknown matrix unit');
  const toolLocks:Record<string,string>={'controller/mise.lock':hash(await file(input.controllerDirectory,cycle.controllerSha,'mise.lock')),...projection.toolLocks};
  if (!await stateRef()) return { status: 'UNKNOWN' as const, reason: 'STATE_SOURCE_MOVED' };
  const record = parsePipelineRecord({ schemaVersion: 1, kind: 'build', repositoryId, fullName, cycleId: cycle.id, requestKey: request.requestKey,
    sourceSha: cycle.sourceSha, controllerSha: cycle.controllerSha, buildRef: environment.GITHUB_REF, runId, runAttempt, toolLocks,
    delivery, ...(conditional ? {noteFormat: 'conditional'} : {}), ...(reviewedNotesTemplate ? {reviewedNotesTemplate} : {}),
    ...(contributorMode ? {contributorMode} : {}),
    ...(legacyNotesTemplate ? {
      legacyNotesTemplateSourceSha:legacyNotesTemplate.sourceSha,
      ...(legacyNotesTemplate.controllerSha ? {legacyNotesTemplateControllerSha:legacyNotesTemplate.controllerSha} : {}),
    } : {}),
    deliverySha256: hash(deliveryBytes), templateSha256: hash(template), units }) as BuildPipelineRecord;
  return { status: 'ADMITTED' as const, record };
}

async function pipelineNotesTemplate(record: BuildPipelineRecord, sourceDirectory: string, controllerDirectory?: string,
  controllerIo: EvidenceTransport = nativeEvidenceTransport(undefined)) {
  let template = await localGitSnapshot.file(sourceDirectory, record.sourceSha, productReleaseTemplatePath);
  if (!template && record.delivery.buildWorkflow !== undefined && controllerDirectory)
    template = await localGitSnapshot.file(controllerDirectory, record.controllerSha, sharedReleaseTemplatePath);
  if (record.legacyNotesTemplateSourceSha && template)
    template = await legacyNotesTemplateBytes({
      sourceSha:record.legacyNotesTemplateSourceSha,sha256:record.templateSha256,
      ...(record.legacyNotesTemplateControllerSha ? {controllerSha:record.legacyNotesTemplateControllerSha} : {}),
    },template,localHistoricalNotesTemplate(sourceDirectory,controllerIo));
  if (record.reviewedNotesTemplate && template) {
    const reviewed = await reviewedConditionalReleaseTemplate(template.toString('utf8'), record.reviewedNotesTemplate.template);
    if (reviewed !== record.reviewedNotesTemplate.template) fail('reviewed notes template source');
    template = Buffer.from(reviewed);
  }
  if (!template || hash(template) !== record.templateSha256) fail('notes template source');
  const text = template.toString('utf8');
  if (isConditionalTemplate(text) !== (record.noteFormat === 'conditional')) fail('notes template format');
  if (record.noteFormat === 'conditional' && !await isAdoptedOrganizationReleaseTemplate(text)) fail('adopted notes template');
  return text;
}

export async function pipelineNotes(record: BuildPipelineRecord, unitId: string, sourceDirectory: string, controllerDirectory?: string,
  controllerIo?: EvidenceTransport) {
  return renderPipelineNotes(record, unitId, sourceDirectory, await pipelineNotesTemplate(record, sourceDirectory, controllerDirectory, controllerIo));
}

export async function pipelineExpectedNotes(record: BuildPipelineRecord, unitId: string, sourceDirectory: string, controllerDirectory: string) {
  const template = await pipelineNotesTemplate(record, sourceDirectory, controllerDirectory);
  if (isConditionalTemplate(template) || record.legacyNotesTemplateSourceSha) return renderPipelineNotes(record, unitId, sourceDirectory, template);
}

async function renderPipelineNotes(record: BuildPipelineRecord, unitId: string, sourceDirectory: string, template: string) {
  const unit = record.units.find(unit => unit.id === unitId), delivery = record.delivery.units.find(unit => unit.id === unitId);
  if (!unit || !delivery) fail('notes unit');
  const read = async (path: string) => { const bytes = await localGitSnapshot.file(sourceDirectory, record.sourceSha, path); if (!bytes) fail('missing notes source'); return bytes.toString('utf8'); };
  const settings = JSON.parse(await read('release-please-config.json')), options = { ...settings, ...settings.packages[delivery.path] };
  const changelogPath = options['changelog-path'] ?? 'CHANGELOG.md'; assertDeliveryPath(changelogPath);
  const changelogFile = delivery.path === '.' ? changelogPath : `${delivery.path}/${changelogPath}`;
  const changelog = await read(changelogFile);
  const publicNames=new Set(channelFiles(delivery,'github-release',unit.assets.map(asset=>({id:asset.id,path:asset.name}))));
  const { sourceLinkLabel, sourceUrl, commitUrl } = committedVersionNotes(changelog, unit.version, record.fullName, record.sourceSha, unit.tag,
    template.includes('{{controllerSha}}') ? undefined : changelogFile);
  return renderFrozenReleaseNotes(template, { repository: record.fullName, unitId, version: unit.version, tag: unit.tag, sourceSha: record.sourceSha,
    githubDisabled:delivery.channels.some(channel=>channel.id==='github-release' && !channel.required),
    displayName: delivery.displayName, controllerSha: record.controllerSha, notes: await read(delivery.notesPath), sourceLinkLabel, sourceUrl, commitUrl, contributors: unit.contributors,
    repositoryAuthors: record.delivery.repositoryAuthors, ...(record.contributorMode ? {contributorMode:record.contributorMode} : {}),
    selectedDownloads: publicNames, assets: unit.assets.filter(asset=>publicNames.has(asset.name)).map(asset => ({ ...asset, description: delivery.assets.find(item => item.id === asset.id)?.description })), channels: delivery.channels.filter(channel=>channel.required && channel.id!=='github-release') });
}
function fail(reason: string): never { throw new Error(`RELEASE_PIPELINE: ${reason}`); }
function assertReviewedNotesPath(unit: DeliveryUnit, identity: { notesPath?: string } | undefined): void {
  if (!identity || (identity.notesPath ?? `.release-notes/${unit.id}.md`) !== unit.notesPath)
    fail('reviewed release notes path');
}
const positive = (value: string | undefined) => { if (!value || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) fail('positive native ID'); return Number(value); };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export type NativePages = (path: string, collection: 'jobs' | 'artifacts') => Promise<any[]>;
/** Official pagination reads one response at a time, outside gh's aggregate stdout limit. */
export async function nativePages(path: string, collection: 'jobs' | 'artifacts', client?: Octokit): Promise<any[]> {
  if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[1-9][0-9]*\/(?:artifacts|attempts\/[1-9][0-9]*\/jobs)\?per_page=100$/.test(path)
    || path.split('/').some(part => part === '.' || part === '..') || !path.endsWith(`/${collection}?per_page=100`)) fail('pagination endpoint');
  if (!client) {
    const token = process.env.GH_TOKEN;
    if (!token?.trim() || /[\r\n\0]/.test(token)) fail('pagination credential');
    client = new Octokit({ auth: token, request: { timeout: 120_000 },
      log: { debug() {}, info() {}, warn() {}, error() {} } });
  }
  const result: any[] = [], ids = new Set<number>();
  let total: number | undefined, canonicalRepositoryId: number | undefined;
  const repository = path.split('/').slice(1, 3).join('/'), repositoryPath = `/repos/${repository}`;
  const request = client.request.defaults({headers: {'x-github-api-version': GITHUB_API_VERSION}});
  const expectedUrl = new URL(request.endpoint(`GET /${path}`).url);
  const checkedRequest = Object.assign(async (options: Parameters<typeof request>[0]) => {
    const resolved = request.endpoint(options), url = new URL(resolved.url);
    if (url.origin !== expectedUrl.origin || url.username || url.password || url.hash) fail('pagination link left collection');
    if (url.pathname !== expectedUrl.pathname) {
      const alias = /^\/repositories\/([1-9][0-9]*)(\/.*)?$/.exec(url.pathname);
      if (!alias || (alias[2] ?? '') !== expectedUrl.pathname.slice(repositoryPath.length)) fail('pagination link left collection');
      if (canonicalRepositoryId === undefined) {
        const metadata = (await request(`GET ${repositoryPath}`)).data;
        if (!Number.isSafeInteger(metadata?.id) || metadata.id < 1 || metadata.full_name !== repository) fail('pagination repository identity');
        canonicalRepositoryId = metadata.id;
      }
      if (alias[1] !== String(canonicalRepositoryId)) fail('pagination repository identity');
    }
    for (const key of expectedUrl.searchParams.keys()) {
      if (JSON.stringify(url.searchParams.getAll(key)) !== JSON.stringify(expectedUrl.searchParams.getAll(key))) fail('pagination query');
    }
    if ([...url.searchParams.keys()].some(key => !expectedUrl.searchParams.has(key) && key !== 'page')) fail('pagination query');
    // Follow only the verified collection, retaining the original named request path.
    const normalized = new URL(expectedUrl); normalized.search = url.search;
    const response = await request({ ...resolved, url: normalized.href });
    if (!response.data || !Array.isArray(response.data[collection])) fail('pagination collection');
    return response;
  }, request);
  for await (const response of client.paginate.iterator(checkedRequest, `GET /${path}`)) {
    const rows = response.data as unknown as any[] & { total_count?: number; incomplete_results?: boolean };
    if (!Array.isArray(rows) || !Number.isSafeInteger(rows.total_count) || rows.total_count! < 0
      || rows.incomplete_results === true || total !== undefined && rows.total_count !== total) fail('pagination');
    total = rows.total_count;
    for (const row of rows) {
      if (!row || !Number.isSafeInteger(row.id) || row.id < 1 || ids.has(row.id)) fail('duplicate or invalid pagination ID');
      ids.add(row.id); result.push(row);
    }
    if (result.length > total!) fail('pagination count');
  }
  if (total === undefined || result.length !== total) fail('incomplete pagination');
  return result;
}
export async function pipelineProducers(record: PipelineSource, gh: GhCommand = nativeGhCommand, pages: NativePages = nativePages) {
  assertPipelineSource(record);
  const run = JSON.parse(await gh(['api', `repos/${record.fullName}/actions/runs/${record.runId}`]));
  if (run.id !== record.runId || run.repository?.id !== record.repositoryId || run.head_repository?.id !== record.repositoryId
    || run.head_sha !== record.sourceSha || run.event !== record.event || run.run_attempt !== record.attempt) fail('run identity');
  const jobs: Parameters<typeof selectReleaseProducers>[2]['jobs'] = [];
  const attempts: NativeJobAttempt[] = [];
  for (let attempt = 1; attempt <= record.attempt; attempt++) {
    const native = await pages(`repos/${record.fullName}/actions/runs/${record.runId}/attempts/${attempt}/jobs?per_page=100`, 'jobs');
    if (native.some(job => job.run_id !== record.runId || job.head_sha !== record.sourceSha || job.run_attempt !== attempt)) fail('producer job source');
    attempts.push({ attempt, jobs: native.map(jobFact) });
  }
    for (const job of originalJobExecutions(attempts)) {
      const build = record.unit.builds.find(build => job.name === build.jobName); if (!build) continue;
      jobs.push({ id: job.id, runId: job.runId, attempt: job.runAttempt, buildId: build.id, sourceSha: job.headSha, controllerSha: record.controllerSha, status: job.status, conclusion: job.conclusion });
    }
  const artifacts = await pages(`repos/${record.fullName}/actions/runs/${record.runId}/artifacts?per_page=100`, 'artifacts');
  const after = JSON.parse(await gh(['api', `repos/${record.fullName}/actions/runs/${record.runId}`]));
  for (const key of ['id', 'head_sha', 'event', 'run_attempt', 'status', 'updated_at']) {
    if (after[key] !== run[key]) fail('run changed during pagination; reread current run');
  }
  if (after.repository?.id !== record.repositoryId || after.head_repository?.id !== record.repositoryId) fail('run changed during pagination');
  return selectReleaseProducers(record.unit, { ...record, unitId: record.unit.id }, { complete: true, jobs,
    artifacts: artifacts.map(artifact => ({ id: artifact.id, name: artifact.name, runId: artifact.workflow_run?.id, expired: artifact.expired, digest: artifact.digest })) });
}
export async function pipelineCollect(record: PipelineSource, selection: Awaited<ReturnType<typeof pipelineProducers>>, rawDirectory: string, outputDirectory: string) {
  assertPipelineSource(record);
  await mkdir(outputDirectory, { recursive: false });
  const names = record.unit.assets;
  for (const producer of selection.producers) {
    const build = record.unit.builds.find(build => build.id === producer.buildId); if (!build) fail('unknown producer');
    const directory = join(rawDirectory, producerArtifactName({ ...record, runId:producer.runId??record.runId, unitId: record.unit.id }, build.id, producer.attempt));
    if (!(await lstat(directory)).isDirectory() || (await lstat(directory)).isSymbolicLink()) fail('producer directory');
    const expected = build.expectedArtifacts.map(id => names.find(asset => asset.id === id)!.name).sort();
    if (JSON.stringify((await readdir(directory)).sort()) !== JSON.stringify(expected)) fail('producer file set');
    for (const name of expected) { await fileDigest(directory, name); await copyFile(join(directory, name), join(outputDirectory, name), 1); }
  }
  if (JSON.stringify((await readdir(outputDirectory)).sort()) !== JSON.stringify(names.map(asset => asset.name).sort())) fail('collected file set');
}
export async function pipelineDownloadProducers(record: PipelineSource, selection: Awaited<ReturnType<typeof pipelineProducers>>, rawDirectory: string, policyDirectory: string, home: string, gh: GhCommand = nativeGhCommand) {
  assertPipelineSource(record);
  await mkdir(home, { recursive: true });
  await mkdir(rawDirectory, { recursive: false });
  try {
    for (const producer of selection.producers) {
      const build = record.unit.builds.find(item => item.id === producer.buildId); if (!build) fail('unknown producer');
      await downloadNativeArtifact({ fullName: record.fullName, artifactId: producer.artifactId, digest: selection.digests[String(producer.artifactId)]!,
        names: build.expectedArtifacts.map(id => record.unit.assets.find(asset => asset.id === id)!.name),
        directory: join(rawDirectory, producerArtifactName({ ...record, runId:producer.runId??record.runId, unitId: record.unit.id }, build.id, producer.attempt)),
        policyDirectory, home: join(home, String(producer.artifactId)) });
    }
    const current = JSON.parse(await gh(['api', `repos/${record.fullName}/actions/runs/${record.runId}`]));
    if (current.id !== record.runId || current.repository?.id !== record.repositoryId || current.head_repository?.id !== record.repositoryId
      || current.head_sha !== record.sourceSha || current.event !== record.event || current.run_attempt !== record.attempt) fail('run changed during producer download');
  } catch (error) {
    await rm(rawDirectory, {recursive:true, force:true});
    throw error;
  }
}
/** Validate frozen producer A/S against the retained build record; execution B/R cannot replace it. */
export async function pipelineFrozenManifest(record: BuildPipelineRecord, unitId: string, directory: string) {
  if (parsePipelineRecord(record).kind !== 'build') fail('build record required');
  const unit = record.units.find(value => value.id === unitId); if (!unit) return fail('unit identity');
  const manifest: unknown = JSON.parse(await readFile(join(directory, 'artifact-manifest.json'), 'utf8')); validateProductManifest(manifest);
  if (manifest.repositoryId !== record.repositoryId || manifest.fullName !== record.fullName || manifest.unitId !== unitId
    || manifest.cycleId !== record.cycleId || manifest.requestKey !== record.requestKey || manifest.sourceSha !== record.sourceSha
    || manifest.controllerSha !== record.controllerSha || manifest.buildRef !== record.buildRef || manifest.runId !== record.runId
    || manifest.buildWorkflow !== record.delivery.buildWorkflow
    || manifest.attempt > record.runAttempt || manifest.tag !== unit.tag || manifest.version !== unit.version || manifest.packageVersion !== unit.packageVersion
    || manifest.deliverySha256 !== record.deliverySha256 || manifest.templateSha256 !== record.templateSha256
    || JSON.stringify(manifest.toolLocks) !== JSON.stringify(record.toolLocks)) fail('final manifest identity');
  const mapping = (items: { id: string; name: string }[]) => JSON.stringify(items.map(item => [item.id, item.name]).sort());
  if (mapping(unit.assets) !== mapping(manifest.artifacts.map(asset => ({ id: asset.id, name: asset.path })))
    || manifest.producers.length !== unit.builds.length || new Set(manifest.producers.map(item => item.buildId)).size !== unit.builds.length
    || manifest.producers.some(item => !unit.builds.some(build => build.id === item.buildId) || (item.runId??manifest.runId)===manifest.runId && item.attempt > manifest.attempt)) fail('frozen producer mapping');
  await verifySealedArtifacts(directory, manifest); return manifest;
}
async function publicationTarget(record: PublishPipelineRecord, unitId: string, directory: string, appBotId: number) {
  if (parsePipelineRecord(record).kind !== 'publish') fail('publish record required');
  const release = record.releases.find(item => item.unitId === unitId); if (!release) return fail('release identity');
  const manifest = await pipelineFrozenManifest(record.build, unitId, directory);
  if ((await fileDigest(directory, 'artifact-manifest.json')).sha256 !== release.manifestDigest) fail('frozen manifest digest');
  return { manifest, directory, releaseId: release.releaseId, appBotId, delivery:record.build.delivery.units.find(unit=>unit.id===unitId)! };
}
/** This is also the exact-Release fallback when the original Actions artifact has expired. */
export async function pipelineVerifyPublished(record: PublishPipelineRecord, unitId: string, directory: string, appBotId: number,
  gh: GhCommand = nativeGhCommand, download: ReleaseDownload = nativeReleaseDownload(process.env.GH_TOKEN)) {
  if (parsePipelineRecord(record).kind !== 'publish') fail('publish record required');
  const binding = record.releases.find(value => value.unitId === unitId), unit = record.build.units.find(value => value.id === unitId);
  if (!binding || !unit) return fail('published unit identity');
  const fullName = record.build.fullName, release = JSON.parse(await gh(['api', `repos/${fullName}/releases/${binding.releaseId}`]));
  if (release.id !== binding.releaseId || release.tag_name !== unit.tag || release.author?.id !== appBotId
    || release.draft !== false || release.immutable !== true) fail('published release identity');
  const pages = JSON.parse(await gh(['api', '--paginate', '--slurp', `repos/${fullName}/releases/${binding.releaseId}/assets?per_page=100`]));
  if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page))) fail('release asset inventory');
  const delivery=record.build.delivery.units.find(candidate=>candidate.id===unitId)!;
  const assets=pages.flat(), names=channelFiles(delivery,'github-release',unit.assets.map(asset=>({id:asset.id,path:asset.name})));
  if (JSON.stringify(assets.map(asset => asset.name).sort()) !== JSON.stringify(names) || new Set(assets.map(asset => asset.id)).size !== assets.length
    || assets.some(asset => !Number.isSafeInteger(asset.id) || asset.id < 1 || asset.state !== 'uploaded')) fail('release asset set');
  if (names.length !== unit.assets.length + 4) {
    const home=await mkdtemp(join(tmpdir(),'steward-verify-freeze-'));
    try {
      const freeze=await pipelineRecoverFinal(pipelineSource(record.build,unitId),directory,process.cwd(),home,gh);
      if(!freeze.found) return fail('original full freeze unavailable for partial publication');
      return await new NativeGitHubRelease(gh,download).verify(await publicationTarget(record,unitId,directory,appBotId));
    } finally {await rm(home,{recursive:true,force:true});}
  }
  const anonymous=await releaseReadIsAnonymous(gh,fullName,record.build.repositoryId);
  await mkdir(directory, { recursive: false });
  for (const asset of assets) await download(fullName, asset.id, join(directory, asset.name), anonymous);
  return new NativeGitHubRelease(gh, download).verify(await publicationTarget(record, unitId, directory, appBotId));
}

function workflowGitHubDelivery(workflow:any) {
  const jobs=Object.values(workflow?.jobs??{}) as {name?:string;steps?:any[]}[];
  const deliver=jobs.filter(job=>Array.isArray(job.steps)&&job.steps.some(step=>step?.id===githubDeliveryStep));
  if(!deliver.length)return null;
  const steps=deliver[0]!.steps!,uploads=steps.filter(step=>step?.id===githubDeliveryStep);
  const selected=uploads[0],prefix='delivery-github-release-';
  const explicit=/^(?:freeze|delivery)\/([a-z][a-z0-9-]*)$/.exec(deliver[0]!.name??'')?.[1];
  const isUpload=(step:any)=>typeof step?.uses==='string'&&step.uses.startsWith('actions/upload-artifact@');
  if(deliver.length!==1||uploads.length!==1||selected.name!==githubDeliveryJobStep||!/^actions\/upload-artifact@[a-f0-9]{40}$/.test(selected.uses??'')
    ||!matchesDeliveryName(selected.with?.name,'github-release',explicit)
    ||![undefined,false,'false'].includes(selected.with.overwrite))
    fail('GitHub delivery workflow step');
  for(const step of jobs.flatMap(job=>job.steps??[]).filter(step=>step!==selected&&isUpload(step))) {
    const other=String(step.with?.name??'artifact').match(/^[A-Za-z0-9_.-]+/)?.[0]??'';
    if(prefix.startsWith(other)||other.startsWith(prefix))fail('ambiguous GitHub delivery upload name');
  }
  const freezeJob=jobs.find(job=>job.steps?.some(step=>step?.name==='business-freeze'&&isUpload(step)));
  return {sealed:Boolean(freezeJob),sameJob:freezeJob===deliver[0]};
}

type DeliveryRun=Pick<PipelineSource,'fullName'|'sourceSha'|'repositoryId'|'runId'|'attempt'>;
export async function githubDeliveryArtifact(record:DeliveryRun,unitId:string,jobName:string,pages:NativePages,retainedAttempt?:number,
  resolveBuildAttempt?:DeliveryBuildAttempt):Promise<WorkflowDeliveryReceipt> {
  return workflowDeliveryArtifact(record,unitId,jobName,'github-release',githubDeliveryJobStep,pages,retainedAttempt,resolveBuildAttempt);
}

const deliverySteps={
  'github-release':githubDeliveryJobStep,
  'ghcr-assets':'Upload GHCR assets delivery',
  winget:'Upload WinGet delivery',
} as const;
type WorkflowChannel=keyof typeof deliverySteps;
type WorkflowHandoff={units:Map<string,Map<WorkflowChannel,string>>;attestations:Map<string,Set<WorkflowChannel>>;
  paths:Map<string,Map<WorkflowChannel,string[]>>;attested:boolean};
function matchesDeliveryName(name:unknown,channel:WorkflowChannel,unit?:string) {
  if(typeof name!=='string')return false;
  const actual=name.replace(/\$\{\{\s*([a-z_.]+)\s*}}/g,'${{$1}}');
  const prefix='delivery-'+channel+'-${{github.repository_id}}-'+(unit??'${{matrix.unit}}')+'-';
  const suffix='-${{github.run_id}}-${{github.run_attempt}}';
  return [prefix+'${{github.sha}}'+suffix,prefix+'${{inputs.source_sha}}'+suffix].includes(actual);
}
class WorkflowDeliveryUnavailable extends Error {}
function isWorkflowDeliveryUnavailable(error:unknown) {
  if(error instanceof WorkflowDeliveryUnavailable)return true;
  if(error instanceof EvidenceReadError)return [404,410,429,500,502,503,504].includes(error.status);
  return error instanceof Error && /^ARTIFACT_DOWNLOAD_HTTP_(404|410|429|500|502|503|504)$/.test(error.message);
}
function unavailable(message:string):never { throw new WorkflowDeliveryUnavailable('RELEASE_PIPELINE: '+message); }
function deliveryPaths(value:unknown) {
  return typeof value==='string'?value.split(/\r?\n/).map(path=>path.trim()).filter(Boolean):[];
}

type DeliveryMatrixRow=Record<string,unknown>&{unit:string};
function matrixDeliveryRows(matrix:unknown):DeliveryMatrixRow[] {
  // Only concrete unit rows establish channel ownership. Platform targets can be gathered in a separate job.
  const rows=staticMatrixRows(matrix,16_384);
  if(!rows?.length||!rows.every((row):row is DeliveryMatrixRow=>typeof row.unit==='string')
    ||new Set(rows.map(row=>row.unit)).size!==rows.length)fail('workflow delivery unit matrix');
  return rows;
}

function assertFlatWorkflowSelection(paths:string[],files:{path:string}[]) {
  const rules=paths.map(path=>{
    const excluded=path.startsWith('!'),source=excluded?path.slice(1):path;
    const leaf=source.split(/[\\/]/).at(-1)!;
    return {excluded,leaf,directory:source.slice(0,source.length-leaf.length)};
  });
  const directory=rules[0]!.directory;
  const literal=directory.replace(/^\$\{\{\s*(?:runner\.temp|github\.workspace)\s*\}\}/i,'');
  const sharedDirectory=/^[-\w.:/\\ ]*$/.test(literal)&&rules.every(rule=>rule.directory===directory);
  const includes=rules.filter(rule=>!rule.excluded).map(rule=>rule.leaf);
  // A bare path can also be a directory which the upload action uses as its archive root.
  // A same-directory wildcard or two distinct sibling search paths establish the parent as root.
  const parentIsRoot=sharedDirectory&&(includes.some(leaf=>leaf.includes('*'))||new Set(includes.map(leaf=>leaf.toLowerCase())).size>1);
  const simple=(leaf:string)=>/^[-\w.*]+$/.test(leaf)&&leaf!=='.'&&leaf!=='..'&&leaf.indexOf('*')===leaf.lastIndexOf('*');
  if(!parentIsRoot||rules.some(({leaf})=>!simple(leaf)))return;
  const matches=(name:string,leaf:string)=>{
    const [prefix,suffix]=leaf.split('*');
    return suffix===undefined?name===prefix:
      name.length>=prefix!.length+suffix.length&&name.startsWith(prefix!)&&name.endsWith(suffix);
  };
  const selected=(name:string)=>rules.findLast(rule=>matches(name,rule.leaf))?.excluded===false;
  if(files.some(file=>!selected(file.path))||rules.some(({excluded,leaf})=>
    !excluded&&!leaf.includes('*')&&selected(leaf)&&!files.some(file=>file.path===leaf)))
    throw new WorkflowDeliveryValidationError('RN_DELIVERY_SELECTION: workflow delivery file selection');
}

export function applyWorkflowDelivery(delivery:DeliveryConfig,bytes:Uint8Array):WorkflowHandoff {
  const document=parseDocument(new TextDecoder('utf-8',{fatal:true}).decode(bytes),{uniqueKeys:true});
  if(document.errors.length)fail('source workflow');
  const workflow=document.toJS({maxAliasCount:0}),jobs=Object.values(workflow?.jobs??{}) as any[];
  if(!jobs.length)fail('workflow delivery jobs');
  const known=new Map(delivery.units.map(unit=>[unit.id,new Map<WorkflowChannel,string>()]));
  const pathsByUnit=new Map(delivery.units.map(unit=>[unit.id,new Map<WorkflowChannel,string[]>()]));
  const attestations=new Map<string,Set<WorkflowChannel>>();
  const submissions=new Set<unknown>();
  const allSteps=jobs.flatMap(job=>job.steps??[]);
  if(allSteps.some(step=>step?.name==='business-freeze' && /^actions\/upload-artifact@/.test(step.uses??'')))
    fail('workflow-owned product must deliver its files');
  for(const job of jobs)for(const step of job.steps??[]) {
    const channel=(typeof step?.id==='string' ? step.id.slice('upload-'.length) : '') as WorkflowChannel;
    if(step?.id!=='upload-'+channel||!Object.hasOwn(deliverySteps,channel))continue;
    const explicit=/^delivery\/([a-z][a-z0-9-]*)$/.exec(job.name??'')?.[1];
    const matrix=/^delivery\/\$\{\{\s*matrix\.unit\s*}}$/.test(job.name??'');
    const rows:DeliveryMatrixRow[]=explicit?[{unit:explicit}]:matrix?matrixDeliveryRows(job.strategy?.matrix):[];
    const location=channel==='github-release'?'github':step.env?.STEWARD_CHANNEL_LOCATION;
    const proof=step.env?.STEWARD_DELIVERY_ATTESTED;
    const paths=deliveryPaths(step.with?.path);
    if(!rows.length||rows.some(({unit})=>!known.has(unit)||known.get(unit)!.has(channel))
      ||typeof location!=='string'||!location||/[\r\n\0]/.test(location)
      ||step.name!==deliverySteps[channel]||!/^actions\/upload-artifact@[a-f0-9]{40}$/.test(step.uses??'')
      ||!matchesDeliveryName(step.with?.name,channel,explicit)
      ||!paths.length
      ||![undefined,false,'false'].includes(step.with.overwrite)
      ||![undefined,true,'true'].includes(proof))fail('workflow channel delivery step');
    const attested=proof===true||proof==='true'||paths.length>0&&job.steps.some((candidate:any)=>
      /^actions\/attest(?:-build-provenance)?@[a-f0-9]{40}$/.test(candidate?.uses??'')
      &&JSON.stringify(deliveryPaths(candidate.with?.['subject-path']).sort())===JSON.stringify([...paths].sort()));
    for(const row of rows) {
      const id=row.unit;
      known.get(id)!.set(channel,location);
      const selected=matrix?deliveryPaths(paths.join('\n').replace(/\$\{\{\s*matrix\.([A-Za-z_][\w-]*)\s*}}/g,
        (expression,field:string)=>typeof row[field]==='string'?row[field]:expression)):paths;
      pathsByUnit.get(id)!.set(channel,selected);
      if(attested) {
        let channels=attestations.get(id);
        if(!channels)attestations.set(id,channels=new Set());
        channels.add(channel);
      }
    }
    submissions.add(step);
  }
  const adoptedChannels=new Set([...known.values()].flatMap(channels=>[...channels.keys()]));
  for(const step of allSteps.filter(step=>!submissions.has(step)&&/^actions\/upload-artifact@/.test(step?.uses??''))) {
    const name=String(step.with?.name??'artifact').match(/^[A-Za-z0-9_.-]+/)?.[0]??'';
    for(const channel of adoptedChannels) {
      const prefix='delivery-'+channel+'-';
      if(prefix.startsWith(name)||name.startsWith(prefix))fail('ambiguous workflow delivery upload name');
    }
  }
  for(const unit of delivery.units)unit.channels=[...known.get(unit.id)!].map(([id,location])=>({id,location,required:true}));
  return {units:known,attestations,paths:pathsByUnit,attested:attestations.size>0};
}

type DeliveryBuildAttempt=(producerAttempt:number,jobId:number)=>Promise<number|null>;
async function workflowDeliveryArtifact(record:DeliveryRun,unitId:string,jobName:string,channel:WorkflowChannel,stepName:string,
  pages:NativePages,retainedAttempt?:number,resolveBuildAttempt?:DeliveryBuildAttempt):Promise<WorkflowDeliveryReceipt> {
  const {repositoryId,fullName,runId,sourceSha}=record,prefix='repos/'+fullName+'/actions/runs/'+runId;
  const name=['delivery',channel,repositoryId,unitId,sourceSha,runId,''].join('-');
  const artifacts=await pages(prefix+'/artifacts?per_page=100','artifacts');
  const entries=artifacts.filter(item=>typeof item.name==='string'&&(retainedAttempt===undefined
    ?item.name.startsWith(name):item.name===name+retainedAttempt));
  const seen=new Set<number>(),ordered=entries.map(artifact=>{
    const attemptText=artifact.name.slice(name.length),attempt=Number(attemptText);
    if(!Number.isSafeInteger(attempt)||attempt<1||attempt>record.attempt||String(attempt)!==attemptText||seen.has(attempt)
      ||!Number.isSafeInteger(artifact.id)||artifact.id<1||!/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
      ||artifact.workflow_run?.id!==runId||artifact.workflow_run?.head_sha!==sourceSha)fail('GitHub delivery artifact identity: '+unitId);
    seen.add(attempt);return {artifact,attempt};
  }).sort((a,b)=>a.attempt-b.attempt);
  for(const {artifact,attempt} of ordered) {
    const jobs=await pages(prefix+'/attempts/'+attempt+'/jobs?per_page=100','jobs'),matches=jobs.filter(job=>job.name===jobName);
    const job=matches[0];
    if(matches.length!==1||job.run_id!==runId||job.run_attempt!==attempt||job.head_sha!==sourceSha||job.status!=='completed')
      fail('GitHub delivery artifact provenance: '+unitId);
    if(job.conclusion!=='success')continue;
    const steps=job.steps?.filter((step:any)=>step.name===stepName),step=steps?.[0];
    if(steps?.length!==1||step?.status!=='completed'||step.conclusion!=='success')
      fail('GitHub delivery artifact provenance: '+unitId);
    const buildAttempt=resolveBuildAttempt?await resolveBuildAttempt(attempt,job.id):attempt;
    if(buildAttempt===null)continue;
    if(!Number.isSafeInteger(buildAttempt)||buildAttempt<attempt||buildAttempt>record.attempt)fail('workflow delivery build attempt');
    if(artifact.expired===true)unavailable('expired '+channel+' artifact: '+unitId);
    if(artifact.expired!==false)fail('GitHub delivery artifact expiry evidence');
    const created=Date.parse(artifact.created_at),started=Date.parse(step.started_at),completed=Date.parse(step.completed_at);
    if(![created,started,completed].every(Number.isFinite)||created<started||created>completed)fail('GitHub delivery artifact chronology');
    return {runId,attempt,...(buildAttempt===attempt?{}:{buildAttempt}),artifactId:artifact.id,digest:artifact.digest};
  }
  return unavailable('successful '+(channel==='github-release'?'GitHub delivery':channel)+' artifact missing: '+unitId);
}

async function readWorkflowBuild(context:EvidenceContext,request:CycleRecord['dispatches'][number],reader:NativeEvidenceReader,attempt?:number) {
  const path='actions/runs/'+request.canonicalRunId+(attempt===undefined?'':'/attempts/'+attempt);
  const run=verifyExecutionSource(nativeRunFact(await reader.json(path)),{...context,request});
  if(attempt!==undefined&&run.runAttempt!==attempt)fail('original workflow build attempt identity');
  return run;
}
const successfulBuild=(run:Awaited<ReturnType<typeof readWorkflowBuild>>)=>run.status==='completed'&&run.conclusion==='success';

export async function selectWorkflowGithubDelivery(context:EvidenceContext,reader:NativeEvidenceReader,pages:NativePages,successAttempt?:number) {
  const {cycle}=context,units=githubUnits(cycle),requests=cycle.dispatches.filter(dispatch=>dispatch.purpose==='build');
  const request=requests[0];
  if(!cycle.officialRelease||units.length!==1||requests.length!==1||!request?.canonicalRunId)
    fail('official GitHub delivery binding');
  const unit=units[0]!,frozen=unit.githubDelivery;
  const run=await readWorkflowBuild(context,request,reader,frozen?(frozen.buildAttempt??frozen.attempt):successAttempt);
  if(!successfulBuild(run)) fail('completed product Run required');
  const jobName='delivery/'+unit.id;
  const receipt=await githubDeliveryArtifact({fullName:context.repository,repositoryId:context.repositoryId,
    sourceSha:cycle.sourceSha,runId:run.id,attempt:run.runAttempt},unit.id,jobName,pages,frozen?.attempt,
    workflowDeliveryBuildAttempt(context,request,reader,run,jobName,pages,Boolean(frozen)));
  if(frozen&&!sameWorkflowDelivery(receipt,frozen)) fail('workflow delivery receipt changed');
  return {...receipt, name:['delivery','github-release',context.repositoryId,unit.id,cycle.sourceSha,receipt.runId,receipt.attempt].join('-')};
}

function workflowDeliveryBuildAttempt(context:EvidenceContext,request:CycleRecord['dispatches'][number],reader:NativeEvidenceReader,
  build:Awaited<ReturnType<typeof readWorkflowBuild>>,jobName:string,pages:NativePages,retained:boolean):DeliveryBuildAttempt {
  const ref='repos/'+context.repository+'/actions/runs/'+build.id;
  const jobsByAttempt=new Map<number,Promise<NativeJobAttempt>>();
  const jobs=(attempt:number)=>{
    let value=jobsByAttempt.get(attempt);
    if(!value) {
      value=pages(ref+'/attempts/'+attempt+'/jobs?per_page=100','jobs').then(rows=>{
        const selected=rows.filter(job=>job.name===jobName).map(jobFact);
        if(selected.length>1||selected.some(job=>job.runId!==build.id||job.runAttempt!==attempt||job.headSha!==context.cycle.sourceSha))
          fail('workflow delivery job origin');
        return {attempt,jobs:selected};
      });
      jobsByAttempt.set(attempt,value);
    }
    return value;
  };
  return async (producerAttempt,jobId)=>{
    if(producerAttempt===build.runAttempt)return producerAttempt;
    const producer=await readWorkflowBuild(context,request,reader,producerAttempt);
    if(!retained&&successfulBuild(producer))return producerAttempt;
    if(producer.status!=='completed')return null;
    const attempts:NativeJobAttempt[]=[];
    for(let attempt=1;attempt<=build.runAttempt;attempt++)attempts.push(await jobs(attempt));
    // A failed-job rerun may carry the original successful delivery. New or changed
    // executions at the same job name cannot inherit an earlier artifact.
    const origin=originalJobExecutions(attempts).at(-1);
    return origin?.runAttempt===producerAttempt&&origin.id===jobId?build.runAttempt:null;
  };
}

function workflowReleaseType(settings:any,delivery:DeliveryConfig,unitId:string):string {
  const unit=delivery.units.find(value=>value.id===unitId);
  const type=unit&&(settings?.packages?.[unit.path]?.['release-type']??settings?.['release-type']);
  if(typeof type!=='string'||!type)fail('workflow native release type');
  return type;
}

async function readWorkflowChannel(context:EvidenceContext,unit:CycleRecord['units'][number],channelId:WorkflowChannelReceipt['channelId'],
  handoff:WorkflowHandoff,releaseType:string,directory:string,controllerDirectory:string,token:string,io:EvidenceTransport,
  download:typeof downloadWorkflowArtifact,gh:GhCommand) {
  const {cycle}=context,reader=new NativeEvidenceReader(io,context.repository);
  const requests=cycle.dispatches.filter(request=>request.purpose==='build'&&request.canonicalRunId!==null);
  if(requests.length===0)unavailable('original channel build required');
  if(requests.length!==1)fail('conflicting original channel builds');
  const request=requests[0]!,selected=unit.channelDeliveries?.find(item=>item.channelId===channelId);
  const frozen=selected?.delivery;
  const run=await readWorkflowBuild(context,request,reader,frozen?.buildAttempt??frozen?.attempt);
  if(!successfulBuild(run))unavailable('original channel build not ready');
  const prefix='repos/'+context.repository+'/';
  const pages:NativePages=async(path,field)=>{
    if(!path.startsWith(prefix))fail('native page target');
    return reader.pages(path.slice(prefix.length).replace('?per_page=100',''),field);
  };
  const jobName='delivery/'+unit.id;
  const receipt=await workflowDeliveryArtifact({fullName:context.repository,sourceSha:cycle.sourceSha,repositoryId:context.repositoryId,
    runId:run.id,attempt:run.runAttempt},unit.id,jobName,channelId,deliverySteps[channelId],pages,frozen?.attempt,
    workflowDeliveryBuildAttempt(context,request,reader,run,jobName,pages,Boolean(frozen)));
  if(selected&&!sameWorkflowDelivery(selected.delivery,receipt))fail('frozen channel receipt changed');
  await download({fullName:context.repository,artifactId:receipt.artifactId,digest:receipt.digest,directory,
    policyDirectory:controllerDirectory,home:directory+'-download'},token);
  const artifacts=await workflowFiles(directory);
  if(selected&&JSON.stringify(selected.assets)!==JSON.stringify(artifacts))fail('frozen channel bytes changed');
  // Product channel jobs consume the original bytes already inspected by the central freeze.
  if(!selected) {
    assertFlatWorkflowSelection(handoff.paths.get(unit.id)!.get(channelId)!,artifacts);
    await inspectWorkflowFiles(directory,artifacts,releaseType,unit.version,controllerDirectory);
  }
  const attested=handoff.attestations.get(unit.id)?.has(channelId)===true;
  const manifest:WorkflowReleaseManifest={schemaVersion:4,repositoryId:context.repositoryId,fullName:context.repository,cycleId:cycle.id,
    unitId:unit.id,version:unit.version,packageVersion:unit.version,tag:unit.tag,sourceSha:cycle.sourceSha,buildWorkflow:dispatchWorkflow(request),
    buildRef:'refs/heads/'+request.ref,workflowId:run.workflowId,runId:run.id,attempt:receipt.buildAttempt??receipt.attempt,delivery:receipt,attested,artifacts};
  validateWorkflowManifest(manifest);
  if(channelId==='winget'&&(artifacts.length!==1||!/\.(?:exe|msi|msix|appx|msixbundle|appxbundle)$/i.test(artifacts[0]!.path)
    ||!unit.assets.some(asset=>asset.path===artifacts[0]!.path&&asset.sha256===artifacts[0]!.sha256&&asset.size===artifacts[0]!.size)))
    fail('WinGet requires the exact published installer');
  if(attested) {
    const adapter=new NativeGitHubRelease(gh);
    for(const asset of artifacts)await adapter.verifyAttestation({manifest,directory,releaseId:unit.releaseId,appBotId:context.appBotId},join(directory,asset.path));
  }
  return {manifest,frozen:{channelId,delivery:receipt,assets:artifacts}};
}

export async function prepareWorkflowChannelReceipts(context:EvidenceContext,root:string,controllerDirectory:string,token:string,
  history:{path:string;commit:string;value:unknown}[],io:EvidenceTransport=nativeEvidenceTransport(token),
  download:typeof downloadWorkflowArtifact=downloadWorkflowArtifact,gh:GhCommand=args=>nativeGhCommand(args,token)) {
  const {delivery,handoff,releasePlease}=await readCycleDelivery(context,history,io);
  if(!handoff)return {receipts:[],missing:[],rejected:[]};
  assertRegisteredAdapters(context.repositoryId,context.repository,delivery);
  const reader=new NativeEvidenceReader(io,context.repository);
  const receipts:{unitId:string;frozen:WorkflowChannelReceipt}[]=[],missing:{unitId:string;channelId:string}[]=[];
  const rejected:{unitId:string;channelId:string;reason:string}[]=[];
  for(const {unitId,channelId} of context.cycle.requiredChannels) {
    if(channelId!=='ghcr-assets'&&channelId!=='winget')fail('workflow channel implementation');
    const unit=context.cycle.units.find(unit=>unit.id===unitId)!;
    if(unit.channelDeliveries?.some(receipt=>receipt.channelId===channelId))continue;
    if(unit.releaseId===null||(await reader.json('releases/'+unit.releaseId)).draft===true) {
      missing.push({unitId,channelId});
      continue;
    }
    await verifyContinuationReleases(context,io,new Set([unitId]));
    try {
      const directory=join(root,unitId+'-'+channelId);
      const releaseType=workflowReleaseType(releasePlease,delivery,unitId);
      const {frozen}=await readWorkflowChannel(context,unit,channelId,handoff,releaseType,directory,controllerDirectory,token,io,download,gh);
      receipts.push({unitId,frozen});
    } catch(error) {
      if(error instanceof WorkflowDeliveryValidationError)rejected.push({unitId,channelId,reason:error.message});
      else if(isWorkflowDeliveryUnavailable(error))missing.push({unitId,channelId});
      else throw error;
    }
  }
  return {receipts,missing,rejected};
}

async function workflowFiles(directory:string) {
  const artifacts=[];
  for(const name of (await readdir(directory)).sort()) {
    const file=await fileDigest(directory,name);
    artifacts.push({id:'file-'+hash(Buffer.from(name)).slice(0,40),...file});
  }
  return artifacts;
}

async function inspectWorkflowFiles(directory:string,files:{path:string}[],releaseType:string,version:string,controller:string) {
  for(const file of files)await inspectWorkflowAsset(join(directory,file.path),releaseType,version,controller,directory);
}

export async function verifyWorkflowDelivery(selection:string[],staged:string,sealed:string,unit:DeliveryUnit,manifest:ProductReleaseManifest) {
  const artifacts=manifest.artifacts.filter(asset=>selection.includes(asset.path));
  if(!artifacts.length||new Set(selection).size!==selection.length)fail('GitHub delivery requires a business file');
  for(const name of selection) {
    const actual=await fileDigest(staged,name),original=await fileDigest(sealed,name);
    if(actual.size!==original.size||actual.sha256!==original.sha256)fail('GitHub delivery bytes: '+name);
  }
  const github=unit.channels.find(channel=>channel.id==='github-release')??{id:'github-release',required:true,location:'github'};
  const selected={...github,artifactIds:artifacts.map(asset=>asset.id),metadata:selection.filter(name=>!artifacts.some(asset=>asset.path===name))};
  return {...unit,channels:[...unit.channels.filter(channel=>channel.id!=='github-release'),selected]};
}

type PublicationUnit={unitId:string;directory:string;manifest:ProductReleaseManifest|WorkflowReleaseManifest;delivery:DeliveryUnit;
  build:BuildPipelineRecord|null;githubDelivery?:WorkflowDeliveryReceipt;publicBody?:string;
  archive:{artifactId:number;digest:string;runId:number;attempt:number;producerAttempt:number}|null};

async function prepareWorkflowPublication(options:{
  context:EvidenceContext;delivery:DeliveryConfig;units:CycleRecord['units'];versions:Map<string,string>;releasePlease:any;
  reader:NativeEvidenceReader;pages:NativePages;source:(path:string)=>Promise<string>;template:string;officialBody?:string;
  root:string;controllerDirectory:string;token:string;history:{path:string;commit:string;value:unknown}[];
  handoff:WorkflowHandoff;unavailable?:(unitId:string)=>void;reject?:(unitId:string,reason:string)=>void;
  selectedDelivery?:WorkflowDeliveryReceipt;
},download:typeof downloadWorkflowArtifact) {
  const {context,delivery,units,versions,releasePlease,reader,pages,source,root,controllerDirectory,token,history,handoff}=options;
  const {cycle}=context,requests=cycle.dispatches.filter(dispatch=>dispatch.purpose==='build');
  if(requests.length!==1||requests[0]!.canonicalRunId===null)
    return {status:'WAIT' as const,reason:'BUILD_BINDING_REQUIRED',publishInvoked:false as const};
  const request=requests[0]!;
  const hasFrozen=units.some(unit=>unit.githubDelivery);
  const selected=options.selectedDelivery;
  const latest=units.some(unit=>!unit.githubDelivery)?await readWorkflowBuild(context,request,reader,selected?.buildAttempt??selected?.attempt).catch(error=>{
    if(!hasFrozen||!isWorkflowDeliveryUnavailable(error))throw error;
    return null;
  }):null;
  if(latest&&!successfulBuild(latest)&&!hasFrozen)
    return {status:'WAIT' as const,reason:'BUILD_RUN_NOT_READY',publishInvoked:false as const};
  const merged=cycle.officialRelease?null:await decodeCandidateDocument(mergedCandidateChunks(history,cycle.id));
  if(merged&&(merged.cycleId!==cycle.id||merged.sourceSha!==cycle.sourceSha||merged.pull.number!==cycle.prNumber
    ||merged.session.identity?.authorsDigest!==hash(Buffer.from(JSON.stringify(delivery.repositoryAuthors)))))fail('workflow delivery reviewed source');
  const template = merged ? await reviewedConditionalReleaseTemplate(options.template, merged.session.identity.noteTemplate) : '';
  const conditional = isConditionalTemplate(template);
  if (merged && merged.session.identity.noteTemplate !== (conditional ? template : undefined)) fail('frozen candidate template');
  const contributorMode = conditional ? merged?.session.identity.contributorMode : undefined;
  if(cycle.officialRelease && (options.officialBody===undefined || !options.officialBody.trim()
    || hash(Buffer.from(options.officialBody))!==cycle.officialRelease.bodyDigest))fail('official release body');
  const records:PublicationUnit[]=[];
  for(const target of units) {
    const unit=delivery.units.find(unit=>unit.id===target.id);
    if(!unit?.channels.some(channel=>channel.id==='github-release'))fail('workflow GitHub delivery channel');
    const packageVersion=versions.get(unit.id);
    if(!packageVersion || !merged && unit.path!=='.')fail('workflow delivery unit data');
    const identity=merged?.session.identity.units.find((item: {id:string})=>item.id===unit.id);
    if(merged&&!identity)fail('workflow delivery unit data');
    if(identity)assertReviewedNotesPath(unit, identity);
    const contributors=identity?replayReleaseContributors(identity,delivery.repositoryAuthors,
      contributorMode ?? (conditional ? 'recorded' : undefined)):null;
    if(contributors&&JSON.stringify(contributors)!==JSON.stringify(identity.contributors))fail('workflow delivery contributor identity');
    const directory=join(root,unit.id);
    let nativeReceipt:WorkflowDeliveryReceipt;
    try {
      const frozen=target.githubDelivery??selected,jobName='delivery/'+unit.id;
      const run=target.githubDelivery
        ?await readWorkflowBuild(context,request,reader,target.githubDelivery.buildAttempt??target.githubDelivery.attempt):latest;
      if(!run||!successfulBuild(run))unavailable('original GitHub delivery build not ready: '+unit.id);
      nativeReceipt=await githubDeliveryArtifact({fullName:context.repository,repositoryId:context.repositoryId,sourceSha:cycle.sourceSha,
        runId:run.id,attempt:run.runAttempt},unit.id,jobName,pages,frozen?.attempt,
        workflowDeliveryBuildAttempt(context,request,reader,run,jobName,pages,Boolean(frozen)));
      if(frozen&&!sameWorkflowDelivery(nativeReceipt,frozen)||selected&&!sameWorkflowDelivery(nativeReceipt,selected))
        fail('workflow delivery receipt changed');
      await download({fullName:context.repository,artifactId:nativeReceipt.artifactId,digest:nativeReceipt.digest,directory,
        policyDirectory:controllerDirectory,home:join(root,'download-'+unit.id)},token);
    } catch(error) {
      if(!options.unavailable||!isWorkflowDeliveryUnavailable(error))throw error;
      options.unavailable(target.id);
      continue;
    }
    const artifacts=await workflowFiles(directory);
    try {
      if(!target.githubDelivery)assertFlatWorkflowSelection(handoff.paths.get(unit.id)!.get('github-release')!,artifacts);
      const releaseType=workflowReleaseType(releasePlease,delivery,unit.id);
      await inspectWorkflowFiles(directory,artifacts,releaseType,packageVersion,controllerDirectory);
    } catch(error) {
      if(!options.reject||!(error instanceof WorkflowDeliveryValidationError))throw error;
      options.reject(target.id,error.message);
      continue;
    }
    const attested=handoff.attestations.get(unit.id)?.has('github-release')===true;
    const manifest:WorkflowReleaseManifest={schemaVersion:4,repositoryId:context.repositoryId,fullName:context.repository,cycleId:cycle.id,
      unitId:unit.id,version:target.version,packageVersion,tag:target.tag,sourceSha:cycle.sourceSha,buildWorkflow:dispatchWorkflow(request),
      buildRef:'refs/heads/'+request.ref,workflowId:request.workflowId,runId:nativeReceipt.runId,attempt:nativeReceipt.buildAttempt??nativeReceipt.attempt,
      delivery:nativeReceipt,attested,artifacts};
    validateWorkflowManifest(manifest);
    if (!contributors) {
      if (options.officialBody===undefined) fail('official release body');
      assertSelectedReleaseDownloads(options.officialBody,context.repository,target.tag,new Set(releaseAssetNames({manifest,delivery:unit})));
      records.push({unitId:unit.id,directory,manifest,delivery:unit,build:null,archive:null,githubDelivery:nativeReceipt,publicBody:options.officialBody});
      continue;
    }
    const config={...releasePlease,...releasePlease.packages[unit.path]},changelog=config['changelog-path']??'CHANGELOG.md';
    assertDeliveryPath(changelog);
    const changelogFile=unit.path==='.'?changelog:unit.path+'/'+changelog;
    const links=committedVersionNotes(await source(changelogFile),target.version,context.repository,cycle.sourceSha,target.tag,
      template.includes('{{controllerSha}}')?undefined:changelogFile);
    const publicBody=renderFrozenReleaseNotes(template,{repository:context.repository,unitId:unit.id,version:target.version,tag:target.tag,
      sourceSha:cycle.sourceSha,controllerSha:cycle.controllerSha,displayName:unit.displayName,notes:await source(unit.notesPath),...links,
      contributors:contributors.contributors,repositoryAuthors:delivery.repositoryAuthors,
      ...(contributorMode ? {contributorMode} : {}),channels:[],
      assets:artifacts.map(file=>({id:file.id,name:file.path,build:'delivery'}))});
    records.push({unitId:unit.id,directory,manifest,delivery:unit,build:null,archive:null,githubDelivery:nativeReceipt,publicBody});
  }
  return records;
}

/** Central preparation only reads S, exact native freeze objects and formal Release bytes. */
export async function pipelinePreparePublication(context: EvidenceContext, root: string, controllerDirectory: string, token: string,
  gh: GhCommand = args => nativeGhCommand(args, token), io: EvidenceTransport = nativeEvidenceTransport(token),
  controllerIo:EvidenceTransport=nativeEvidenceTransport(undefined),download:ReleaseDownload=nativeReleaseDownload(token),
  history:{path:string;commit:string;value:unknown}[]=[],unitIds?:ReadonlySet<string>,
  workflowDownload=downloadWorkflowArtifact,unavailable?:(unitId:string)=>void,reject?:(unitId:string,reason:string)=>void,officialBody?:string,
  selectedDelivery?:WorkflowDeliveryReceipt) {
  const { cycle } = context, reader = new NativeEvidenceReader(io, context.repository);
  const units=githubUnits(cycle).filter(unit=>!unitIds||unitIds.has(unit.id));
  if(selectedDelivery&&(!cycle.officialRelease||units.length!==1))fail('official workflow delivery selection');
  if(unitIds&&units.length!==unitIds.size)fail('unknown publication unit');
  const original=await readCycleDelivery(context,history,io);
  if(original.legacy) {
    const records:{build:null;unitId:string;directory:string;manifest:ReleaseManifest}[]=[];
    for(const unit of units) {
      if(unit.releaseId===null)fail('legacy existing release required');
      const manifest:unknown=JSON.parse(original.legacy.manifests.find(m=>m.unitId===unit.id)!.content);validateReleaseManifest(manifest);
      const release=await reader.json(`releases/${unit.releaseId}`),assets=await reader.pages(`releases/${unit.releaseId}/assets`,'');
      if(release.id!==unit.releaseId||release.tag_name!==unit.tag||release.author?.id!==context.appBotId
        ||JSON.stringify(assets.map(a=>a.name).sort())!==JSON.stringify(unit.assets.map(a=>a.path).sort())||assets.some(a=>a.state!=='uploaded'))fail('legacy release asset identity');
      const directory=join(root,unit.id);await mkdir(directory);
      const anonymous=release.draft===false&&await releaseReadIsAnonymous(gh,context.repository,context.repositoryId);
      for(const asset of assets)await download(context.repository,asset.id,join(directory,asset.name),anonymous);
      await verifySealedArtifacts(directory,manifest);
      if((await fileDigest(directory,'artifact-manifest.json')).sha256!==unit.manifestDigest)fail('legacy manifest changed');
      records.push({build:null,unitId:unit.id,directory,manifest});
    }
    return records;
  }
  const source=(repository:string,sha:string,path:string)=>readNativeSourceFile(
    repository===context.repository?reader:new NativeEvidenceReader(controllerIo,repository),sha,path);
  const deliverySource = await source(context.repository, cycle.sourceSha, '.github/delivery.json');
  if (deliverySource.sha !== cycle.deliveryConfigSha) fail('frozen delivery source');
  const delivery=original.delivery;
  assertProductDelivery(delivery);
  const sharedTemplate=()=>source('splrad/steward',cycle.controllerSha,sharedReleaseTemplatePath);
  const currentTemplate=cycle.officialRelease?{bytes:Buffer.alloc(0)}:delivery.schemaVersion===3?await sharedTemplate():
    await source(context.repository,cycle.sourceSha,productReleaseTemplatePath).catch(error=>{
      if(delivery.buildWorkflow===undefined||!(error instanceof EvidenceReadError)||error.status!==404)throw error;
      return sharedTemplate();
    });
  let legacyNotesTemplate: LegacyNotesTemplate | undefined;
  const currentTemplateText = currentTemplate.bytes.toString('utf8');
  let reviewedNotesTemplate: BuildPipelineRecord['reviewedNotesTemplate'];
  let reviewedIdentity: {
    authorsDigest: string;
    noteTemplate?: string;
    contributorMode?: 'github-authors';
    units: (Parameters<typeof replayReleaseContributors>[0] & { id: string })[];
  } | null | undefined;
  if(delivery.schemaVersion!==3) {
    const chunks=mergedCandidateChunks(history,cycle.id);
    if(chunks.length) {
      const merged=await decodeCandidateDocument(chunks);
      if(merged.cycleId!==cycle.id||merged.sourceSha!==cycle.sourceSha||merged.pull.number!==cycle.prNumber)
        fail('candidate identity archive');
      legacyNotesTemplate=merged.legacyNotesTemplate;
      const reviewed = await reviewedConditionalReleaseTemplate(currentTemplateText, merged.session.identity.noteTemplate);
      if (reviewed !== currentTemplateText)
        reviewedNotesTemplate = {template:reviewed, sourceSha:merged.session.generated.baseSha};
      reviewedIdentity = merged.session.identity;
    }
  }
  const previousTemplate = historicalNotesTemplate(async (sha, path) => {
    try {
      return (await source(context.repository, sha, path)).bytes;
    } catch (error) {
      if (error instanceof EvidenceReadError && error.status === 404) return null;
      throw error;
    }
  }, controllerIo);
  const templateBytes=legacyNotesTemplate?await legacyNotesTemplateBytes(legacyNotesTemplate,currentTemplate.bytes,previousTemplate)
    :reviewedNotesTemplate?Buffer.from(reviewedNotesTemplate.template):currentTemplate.bytes;
  if (delivery.buildWorkflow !== cycle.buildWorkflow) fail('frozen delivery workflow');
  const workflow = await source(context.repository, cycle.sourceSha, delivery.buildWorkflow ?? defaultBuildWorkflow);
  const document = parseDocument(workflow.bytes.toString('utf8'), { uniqueKeys: true }); if (document.errors.length) fail('source workflow');
  const definition=document.toJS({maxAliasCount:0}),workflowDelivery=delivery.schemaVersion===3?null:workflowGitHubDelivery(definition);
  const matrix = definition?.jobs?.build?.strategy?.matrix?.include;
  const projection=await nativeDeliveryProjection(delivery,cycle.units,async path=>(await source(context.repository,cycle.sourceSha,path)).bytes,controllerDirectory,true);
  const pages: NativePages = async (path, field) => {
    const prefix = `repos/${context.repository}/`; if (!path.startsWith(prefix)) fail('native page target');
    return reader.pages(path.slice(prefix.length).replace('?per_page=100', ''), field);
  };
  if(workflowDelivery&&!workflowDelivery.sealed)fail('legacy workflow delivery requires its complete original freeze');
  const notesTemplate = templateBytes.toString('utf8');
  const conditional = isConditionalTemplate(notesTemplate);
  if (conditional && !await isAdoptedOrganizationReleaseTemplate(notesTemplate)) fail('adopted notes template');
  if(delivery.schemaVersion===3) {
    return prepareWorkflowPublication({context,delivery,units,versions:projection.versions,releasePlease:original.releasePlease,reader,pages,template:notesTemplate,
      source:async path=>{
        try {return (await source(context.repository,cycle.sourceSha,path)).bytes.toString('utf8');}
        catch(error) {
          if(error instanceof EvidenceReadError&&error.status===404)fail('frozen product file missing: '+path);
          throw error;
        }
      },
      root,controllerDirectory,token,history,handoff:original.handoff!,
      ...(officialBody===undefined?{}:{officialBody}),
      ...(selectedDelivery?{selectedDelivery}:{}),
      ...(unavailable?{unavailable}:{}),...(reject?{reject}:{})},workflowDownload);
  }
  if (conditional && !reviewedIdentity) fail('frozen candidate identity required');
  if (reviewedIdentity?.noteTemplate !== (conditional ? notesTemplate : undefined)) fail('frozen candidate template');
  const contributorMode = conditional ? reviewedIdentity?.contributorMode : undefined;
  const reviewedContributors = new Map<string, BuildPipelineRecord['units'][number]['contributors']>();
  if (conditional && reviewedIdentity) {
    if (reviewedIdentity.authorsDigest !== hash(Buffer.from(JSON.stringify(delivery.repositoryAuthors))))
      fail('frozen identity mismatch');
    for (const unit of units) {
      const identity = reviewedIdentity.units.find(item => item.id === unit.id);
      if (!identity || !Array.isArray(identity.contributors?.contributors))
        fail('frozen contributor identity required');
      const contributors = replayReleaseContributors(identity, delivery.repositoryAuthors, contributorMode ?? 'recorded');
      if (JSON.stringify(contributors) !== JSON.stringify(identity.contributors)) fail('frozen identity mismatch');
      reviewedContributors.set(unit.id, contributors.contributors);
    }
  }
  if (!Array.isArray(matrix) || !matrix.length) fail('native producer matrix');
  const toolLocks = { 'controller/mise.lock': hash((await source('splrad/steward', cycle.controllerSha, 'mise.lock')).bytes),...projection.toolLocks };
  const records:PublicationUnit[]=[];
  for (const unit of units) {
    const declared = delivery.units.find(value => value.id === unit.id); if (!declared) return fail('publication unit');
    const packageVersion=projection.versions.get(unit.id)!;
    const builds = matrix.filter(row => row.unit === unit.id).map(row => ({ id: row.target, jobName: `build/${row.target}/${unit.id}`, expectedArtifacts: row.assets }));
    const assets = [...deliveryAssetNames(declared, unit.version, packageVersion)].map(([id, name]) => {
      const producer = builds.filter(build => build.expectedArtifacts?.includes(id)); if (producer.length !== 1) fail('asset producer');
      return { id, name, build: producer[0]!.id };
    });
    const names = [...assets.map(asset => asset.name), 'sbom.spdx.json', 'release-notes.md', 'artifact-manifest.json', 'SHA256SUMS'];
    const directory = join(root, unit.id), candidates: { source: PipelineSource; artifactId: number; digest: string }[] = [];
    const useWorkflowDelivery=workflowDelivery&&!declared.channels.some(channel=>channel.id==='github-release'&&!channel.required);
    let archive: {artifactId:number;digest:string;runId:number;attempt:number;producerAttempt:number} | null=null;
    let chosen:PipelineSource|undefined;
    let formal: any[] | null = null, anonymous=false;
    if (unit.releaseId !== null&&!useWorkflowDelivery) {
      const release = await reader.json(`releases/${unit.releaseId}`), remote = await reader.pages(`releases/${unit.releaseId}/assets`, '');
      if (release.id !== unit.releaseId || release.tag_name !== unit.tag || release.author?.id !== context.appBotId) fail('bound release identity');
      const selected = channelFiles(declared, 'github-release', assets.map(asset => ({id:asset.id, path:asset.name})));
      if (JSON.stringify(remote.map(asset => asset.name).sort()) === JSON.stringify(selected) && remote.every(asset => asset.state === 'uploaded')) {
        if (selected.length === names.length) formal = remote;
      }
      else if (!release.draft) fail('formal frozen bytes missing');
      if(formal!==null&&release.draft===false)anonymous=await releaseReadIsAnonymous(gh,context.repository,context.repositoryId);
    }
    if (formal === null) {
      const requests = cycle.dispatches.filter(value => value.purpose === 'build');
      if (!requests.length || requests.some(request => request.canonicalRunId === null))
        return {status:'WAIT' as const, reason:'BUILD_BINDING_REQUIRED', publishInvoked:false as const};
      for (const request of requests) {
        const run = verifyExecutionSource(nativeRunFact(await reader.json(`actions/runs/${request.canonicalRunId}`)), { ...context, request });
        if (run.status !== 'completed' || run.conclusion !== 'success')
          return {status:'WAIT' as const, reason:'BUILD_RUN_NOT_READY', publishInvoked:false as const};
        const pipeline: PipelineSource = { repositoryId: context.repositoryId, fullName: context.repository, sourceSha: cycle.sourceSha,
          controllerSha: cycle.controllerSha, runId: run.id, attempt: run.runAttempt, ref: `refs/heads/${request.ref}`, event: run.event, toolLocks,
          inspectJob: `freeze/${unit.id}`, unit: { id: unit.id, version: unit.version, packageVersion, tag: unit.tag,
            deliverySha256: hash(deliverySource.bytes), templateSha256: hash(templateBytes), builds, assets } };
        const frozen = await findFrozenFinal(pipeline, pages); if (frozen) candidates.push({ source: pipeline, ...frozen });
      }
      if (candidates.length !== 1) fail('unique final freeze required');
      const frozen = candidates[0]!;
      chosen=frozen.source;
      const verified = await pipelineDownloadPhase(frozen.source, frozen.artifactId, frozen.digest, 'final', directory, controllerDirectory, join(root, `download-${unit.id}`), gh, token);
      archive={artifactId:frozen.artifactId,digest:frozen.digest,runId:frozen.source.runId,attempt:frozen.source.attempt,producerAttempt:verified.producerAttempt};
    } else {
      // Once bound, the exact Release is the byte source even after Actions retention expires.
      await mkdir(directory);
      for (const asset of formal) await download(context.repository, asset.id, join(directory, asset.name), anonymous);
    }
    const m: unknown = JSON.parse(await readFile(join(directory, 'artifact-manifest.json'), 'utf8')); validateProductManifest(m);
    const request = cycle.dispatches.find(value => value.requestKey === m.requestKey && value.canonicalRunId === m.runId && value.purpose === 'build');
    if (!request || m.cycleId !== cycle.id || m.sourceSha !== cycle.sourceSha || m.controllerSha !== cycle.controllerSha) fail('frozen canonical producer');
    const build = parsePipelineRecord({ schemaVersion: 1, kind: 'build', repositoryId: context.repositoryId, fullName: context.repository,
      cycleId: cycle.id, requestKey: request.requestKey, sourceSha: cycle.sourceSha, controllerSha: cycle.controllerSha, buildRef: `refs/heads/${request.ref}`,
      runId: m.runId, runAttempt: m.attempt, toolLocks, delivery, deliverySha256: hash(deliverySource.bytes), templateSha256: hash(templateBytes),
      ...(conditional ? {noteFormat: 'conditional'} : {}),
      ...(reviewedNotesTemplate ? {reviewedNotesTemplate} : {}),
      ...(contributorMode ? {contributorMode} : {}),
      ...(legacyNotesTemplate ? {
        legacyNotesTemplateSourceSha:legacyNotesTemplate.sourceSha,
        ...(legacyNotesTemplate.controllerSha ? {legacyNotesTemplateControllerSha:legacyNotesTemplate.controllerSha} : {}),
      } : {}),
      units: [{ id: unit.id, version: unit.version, packageVersion, tag: unit.tag, builds, assets, contributors:reviewedContributors.get(unit.id)??[] }] }) as BuildPipelineRecord;
    await pipelineFrozenManifest(build, unit.id, directory);
    if (unit.manifestDigest !== null && unit.manifestDigest !== (await fileDigest(directory, 'artifact-manifest.json')).sha256) fail('frozen manifest changed');
    let selected=declared,publicBody:string|undefined,githubDelivery:WorkflowDeliveryReceipt|undefined;
    if(useWorkflowDelivery) {
      if(!chosen||!archive)fail('GitHub delivery requires the exact freeze Run');
      const jobName=workflowDelivery!.sameJob?chosen.inspectJob:'delivery/'+unit.id;
      githubDelivery=await githubDeliveryArtifact(chosen,unit.id,jobName,pages,unit.githubDelivery?.attempt);
      if(unit.githubDelivery&&!sameWorkflowDelivery(unit.githubDelivery,githubDelivery))fail('frozen GitHub delivery changed');
      const staging=join(root,'github-release-'+unit.id);
      await downloadNativeArtifact({fullName:context.repository,artifactId:githubDelivery.artifactId,digest:githubDelivery.digest,
        names,directory:staging,policyDirectory:controllerDirectory,home:join(root,'download-github-'+unit.id),allowSubset:true},token);
      const selection=(await readdir(staging)).sort();
      selected=await verifyWorkflowDelivery(selection,staging,directory,declared,m);
      const original=new Set(channelFiles(declared,'github-release',m.artifacts));
      const priorDownloads=assets.filter(asset=>original.has(asset.name)).map(asset=>({
        ...asset,description:declared.assets.find(item=>item.id===asset.id)?.description,
      }));
      if(!conditional && priorDownloads.length!==assets.length&&selection.some(name=>m.artifacts.some(asset=>asset.path===name)&&!original.has(name)))
        fail('legacy download block requires all workflow assets');
      publicBody=projectFrozenReleaseDownloads(notesTemplate,await readFile(join(directory,'release-notes.md'),'utf8'),
        {assets:priorDownloads,repository:context.repository,tag:unit.tag},new Set(selection));
    }
    records.push({build,unitId:unit.id,directory,manifest:m,delivery:selected,archive,
      ...(publicBody===undefined?{}:{publicBody}),...(githubDelivery===undefined?{}:{githubDelivery})});
  }
  return records;
}
export async function pipelineDownloadPhase(record: PipelineSource, artifactId: number, digest: string, phase: 'collected' | 'evidence' | 'final', directory: string, policyDirectory: string, home: string, gh: GhCommand = nativeGhCommand, token: string | undefined = process.env.GH_TOKEN) {
  assertPipelineSource(record);
  if (!['collected', 'evidence', 'final'].includes(phase) || !Number.isSafeInteger(artifactId) || artifactId < 1) fail('phase artifact identity');
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) fail('phase artifact source');
  const artifact = JSON.parse(await gh(['api', `repos/${record.fullName}/actions/artifacts/${artifactId}`]));
  const prefix = `${phase}-${record.repositoryId}-${record.unit.id}-${record.sourceSha}-${record.runId}-`;
  const attempt = typeof artifact.name === 'string' && artifact.name.startsWith(prefix) ? artifact.name.slice(prefix.length) : '';
  if (artifact.id !== artifactId || artifact.workflow_run?.id !== record.runId || artifact.workflow_run?.head_sha !== record.sourceSha || artifact.expired !== false
    || !/^[1-9][0-9]*$/.test(attempt) || Number(attempt) > record.attempt || artifact.digest !== digest) fail('phase artifact source');
  const names = record.unit.assets.map(asset => asset.name);
  if (phase !== 'collected') names.push('sbom.spdx.json', 'release-notes.md', 'artifact-manifest.json', 'SHA256SUMS');
  await downloadNativeArtifact({ fullName: record.fullName, artifactId, digest, names, directory, policyDirectory, home }, token);
  if (phase !== 'collected') {
    const input: unknown = JSON.parse(await readFile(join(directory, 'artifact-manifest.json'), 'utf8'));
    if ((input as { schemaVersion: number }).schemaVersion === 3) validateProductManifest(input); else validateReleaseManifest(input);
    const manifest = input as ReleaseManifest | ProductReleaseManifest;
    if (manifest.runId !== record.runId || manifest.attempt !== Number(attempt) || manifest.sourceSha !== record.sourceSha
      || (manifest.schemaVersion === 3 ? manifest.controllerSha : manifest.policySha) !== record.controllerSha
      || manifest.repositoryId !== record.repositoryId || manifest.fullName !== record.fullName || manifest.unitId !== record.unit.id || manifest.tag !== record.unit.tag
      || manifest.version !== record.unit.version || manifest.packageVersion !== record.unit.packageVersion
      || (manifest.schemaVersion === 3 ? manifest.deliverySha256 : manifest.descriptorSha256) !== record.unit.deliverySha256 || manifest.templateSha256 !== record.unit.templateSha256
      || JSON.stringify(manifest.toolLocks) !== JSON.stringify(record.toolLocks)) fail('downloaded manifest identity');
    const assetMapping = (assets: { id: string; name: string }[]) => assets.map(asset => [asset.id, asset.name]).sort((a, b) => a[0]!.localeCompare(b[0]!));
    if (JSON.stringify(assetMapping(record.unit.assets)) !== JSON.stringify(assetMapping(manifest.artifacts.map(asset => ({ id: asset.id, name: asset.path })))))
      fail('downloaded manifest asset mapping');
    if (manifest.producers.length !== record.unit.builds.length
      || new Set(manifest.producers.map(producer => producer.buildId)).size !== record.unit.builds.length
      || new Set(manifest.producers.map(producer => producer.jobId)).size !== manifest.producers.length
      || new Set(manifest.producers.map(producer => producer.artifactId)).size !== manifest.producers.length
      || manifest.producers.some(producer => !record.unit.builds.some(build => build.id === producer.buildId) || (producer.runId??manifest.runId)===manifest.runId && producer.attempt > manifest.attempt))
      fail('downloaded manifest producer mapping');
    await verifySealedArtifacts(directory, manifest);
  }
  return { artifactId, digest, phase, producerAttempt: Number(attempt) };
}

/** A previously uploaded final set is immutable even when its job response was lost. */
export async function findFrozenFinal(record: PipelineSource, pages: NativePages = nativePages, phase: 'final' | 'evidence' = 'final') {
  assertPipelineSource(record);
  const artifacts = await pages(`repos/${record.fullName}/actions/runs/${record.runId}/artifacts?per_page=100`, 'artifacts');
  const prefix = `${phase}-${record.repositoryId}-${record.unit.id}-${record.sourceSha}-${record.runId}-`;
  const candidates = artifacts.filter(artifact => typeof artifact.name === 'string' && artifact.name.startsWith(prefix));
  if (!candidates.length) return null;
  if (candidates.length !== 1) fail('ambiguous frozen final set');
  const candidate = candidates[0], attempt = candidate.name.slice(prefix.length);
  if (!Number.isSafeInteger(candidate.id) || candidate.id < 1 || candidate.workflow_run?.id !== record.runId
    || candidate.workflow_run?.head_sha !== record.sourceSha || candidate.expired !== false
    || !/^[1-9][0-9]*$/.test(attempt) || Number(attempt) > record.attempt || !/^sha256:[a-f0-9]{64}$/.test(candidate.digest)) fail('frozen final identity');
  // Build jobs can upload artifacts too: bind recovery to the completed trusted
  // inspect job's server timestamps, after every product build has terminated.
  const jobs = await pages(`repos/${record.fullName}/actions/runs/${record.runId}/attempts/${attempt}/jobs?per_page=100`, 'jobs');
  const inspections = jobs.filter(job => job.name === (phase === 'final' ? record.inspectJob : `evidence/${record.unit.id} / inspect`));
  if (inspections.length !== 1) fail('frozen inspect job identity');
  const inspection = inspections[0], created = Date.parse(candidate.created_at), started = Date.parse(inspection.started_at), completed = Date.parse(inspection.completed_at);
  if (!Number.isSafeInteger(inspection.id) || inspection.id < 1 || inspection.run_id !== record.runId || inspection.head_sha !== record.sourceSha || inspection.status !== 'completed'
    || ![created, started, completed].every(Number.isFinite) || started >= created || created > completed || Number(attempt) > record.attempt) fail('frozen inspect job provenance');
  return { artifactId: candidate.id as number, digest: candidate.digest as string };
}
export async function pipelineRecoverFinal(record: PipelineSource, directory: string, policyDirectory: string, home: string, gh: GhCommand = nativeGhCommand, pages: NativePages = nativePages) {
  const frozen = await findFrozenFinal(record, pages);
  if (!frozen) return { found: false as const };
  await pipelineDownloadPhase(record, frozen.artifactId, frozen.digest, 'final', directory, policyDirectory, home, gh);
  return { found: true as const, ...frozen };
}
/** A continuation consumes an earlier canonical freeze without changing its manifest or producer run. */
export async function pipelineRecoverCycleFinal(record: BuildPipelineRecord, unitId: string, cycle: CycleRecord,
  directory: string, controllerDirectory: string, home: string, gh: GhCommand = nativeGhCommand, pages: NativePages = nativePages) {
  if (cycle.id !== record.cycleId || cycle.sourceSha !== record.sourceSha || cycle.controllerSha !== record.controllerSha) fail('recovery cycle identity');
  const bot = JSON.parse(await gh(['api', '--method', 'GET', 'users/splrad-steward%5Bbot%5D']));
  if (bot.type !== 'Bot' || bot.login !== 'splrad-steward[bot]') fail('recovery native bot');
  const sources: PipelineSource[] = [], seen = new Set<number>();
  let runId: number | null = record.runId;
  while (runId !== null) {
    if (seen.has(runId)) fail('recovery continuation loop'); seen.add(runId);
    const requests = cycle.dispatches.filter(request => request.purpose === 'build' && request.canonicalRunId === runId);
    if (requests.length !== 1) fail('recovery canonical request');
    const request = requests[0]!;
    if (runId === record.runId && request.requestKey !== record.requestKey || request.inputs.controller_sha !== record.controllerSha) fail('recovery frozen request');
    const run = verifyExecutionSource(nativeRunFact(JSON.parse(await gh(['api', '--method', 'GET', `repos/${record.fullName}/actions/runs/${runId}`]))),
      { repository: record.fullName, repositoryId: record.repositoryId, appBotId: bot.id, cycle, request });
    if (run.id === record.runId && run.runAttempt !== record.runAttempt || run.id !== record.runId && run.status !== 'completed') fail('recovery native run state');
    const source = pipelineSource(record, unitId); source.runId = run.id; source.attempt = run.runAttempt;
    sources.push(source); runId = request.continuationOfRunId;
  }
  const candidates: { source: PipelineSource; artifactId: number; digest: string }[] = [];
  for (const source of sources) { const frozen = await findFrozenFinal(source, pages); if (frozen) candidates.push({ source, ...frozen }); }
  if (candidates.length > 1) fail('multiple frozen sets across continuation');
  if (!candidates.length) return { found: false as const };
  const frozen = candidates[0]!;
  await pipelineDownloadPhase(frozen.source, frozen.artifactId, frozen.digest, 'final', directory, controllerDirectory, home, gh);
  return { found: true as const, artifactId: frozen.artifactId, digest: frozen.digest, producerRunId: frozen.source.runId };
}
