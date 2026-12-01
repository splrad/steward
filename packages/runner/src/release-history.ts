import {createHash} from 'node:crypto';
import {completionMatchesCycle,decodeCompletionArchive,reconcileCycleHistory,type CompletionArchive,type CycleCompletionFact,type CycleHistoryFact,type RepairDecisionFact} from '../../core/src/release-history.js';
import {githubUnits,evaluateCompletion,type CycleRecord,type RepositoryRecord} from '../../core/src/release-observation.js';
import {validatePublication} from './release-publication.js';
import {readCycleDelivery} from './release-pipeline.js';
import {verifyExecutionSource} from './release-run.js';
import {archiveFile,NativeEvidenceReader,EvidenceReadError,nativeRunFact,type EvidenceContext,type EvidenceTransport} from './native-release-evidence.js';

interface ProtectedRecord {path:string;commit:string;value:any;content?:string}
export interface HistorySnapshot {
  repositoryId:number;repository:string;defaultBranch:string;appBotId:number;head:string;defaultHead:string;releaseAdoption:{sourceSha:string;prNumber:number}|null;
  reachable:string[];cycles:{value:CycleRecord}[];domainRecords:ProtectedRecord[];
  cycleHistory?:{commit:string;value:CycleRecord}[];
  repositoryHistory:{commit:string;committedAt:string;value:RepositoryRecord}[];
}
export function completionFile(value:CompletionArchive) {
  const content=JSON.stringify(value)+'\n',sha256=createHash('sha256').update(content).digest('hex');decodeCompletionArchive(Buffer.from(content));
  return {path:`evidence/completion/${sha256}.json`,content,sha256};
}
function archivedCompletion(record:ProtectedRecord, records:ProtectedRecord[], appBotId:number):CycleCompletionFact {
  const value=decodeCompletionArchive(Buffer.from(JSON.stringify(record.value)));
  if(completionFile(value).path!==record.path || value.source.units.some(unit=>unit.authorId!==appBotId)
    || !/^[a-f0-9]{40}$/.test(record.commit)) throw Error('completion provenance');
  const provenanceComplete=value.provenance.every(proof=>records.some(raw=>raw.path===proof.path && /^[a-f0-9]{40}$/.test(raw.commit)
    && raw.content!==undefined && createHash('sha256').update(raw.content).digest('hex')===proof.digest));
  return {cycleId:value.cycleId,source:value.source,observation:value.observation,kind:'historical',provenanceComplete};
}

/** A completed historical cycle can release its publication lock while its original proof still covers all known writes. */
export function publicationAlreadyCompleted(context:EvidenceContext, records:ProtectedRecord[], publications:ProtectedRecord[]) {
  const {cycle,repositoryId,appBotId}=context;
  const record=records.find(item=>item.path===cycle.completedEvidencePath);
  if(!record) return false;
  let fact:CycleCompletionFact;
  try {
    fact=archivedCompletion(record,records,appBotId);
    for(const publication of publications) validatePublication(context,publication);
  }
  catch { return false; } // The caller still reconciles this cycle against GitHub.
  const observed=Date.parse(fact.observation.observedAt);
  // A unit's completion archive may cite just one MATCH. Reconcile each individual
  // start with its own latest terminal observation before releasing the shared gate.
  const starts=publications.filter(record=>record.value.startEvidencePath===null);
  if(publications.some(({value})=>value.startEvidencePath!==null && !starts.some(start=>start.path===value.startEvidencePath)))return false;
  const settled=starts.every(start=>{
    const writes=publications.filter(({value})=>value.startEvidencePath===start.path);
    const latest=Math.max(...writes.map(({value})=>Date.parse(value.observedAt)));
    return latest>=Date.parse(start.value.observedAt) && writes.filter(({value})=>Date.parse(value.observedAt)===latest).every(({value})=>
      value.centralRun.id===start.value.centralRun.id && value.centralRun.runAttempt===start.value.centralRun.runAttempt
      && value.job.id===start.value.job.id && value.stepNumber===start.value.stepNumber && value.targetsDigest===start.value.targetsDigest
      && value.centralRun.status==='completed' && value.execution.outcome==='EFFECT_CONFIRMED'
      && start.value.targets.every((target:{unitId:string})=>value.objects.some((object:{unitId:string;releaseId:number;status:string})=>
        object.unitId===target.unitId && object.status==='MATCH' && cycle.units.some(unit=>unit.id===object.unitId && unit.releaseId===object.releaseId))));
  });
  return settled && cycle.publications.every(item=>starts.some(({value})=>value.centralRun.id===item.centralRunId
    && value.centralRun.runAttempt===item.centralRunAttempt && value.targets.some((target:{unitId:string})=>target.unitId===item.unitId)))
    && fact.provenanceComplete && completionMatchesCycle(repositoryId,cycle,fact.source)
    && publications.every(item=>Date.parse(item.value.observedAt)<=observed)
    && cycle.publications.every(item=>Date.parse(item.observedAt)<=observed && Date.parse(item.firstSentAt)<=observed)
    && evaluateCompletion(fact.source,fact.observation,fact.observation.observedAt).result==='PASS';
}

export async function verifyFrozenReceipts(context:EvidenceContext,records:ProtectedRecord[],io:EvidenceTransport,alreadyCompleted=false) {
  const {cycle}=context,reader=new NativeEvidenceReader(io,context.repository);
  const {delivery}=await readCycleDelivery(context,records,io);
  if(delivery.schemaVersion===3 && !cycle.requiredChannels.length && cycle.units.every(unit=>unit.githubDisabled)) {
    const builds=cycle.dispatches.filter(request=>request.purpose==='build'&&request.canonicalRunId!==null);
    if(builds.length!==1)throw Error('missing unique original build');
    const request=builds[0]!,identity={...context,request},runPath='actions/runs/'+request.canonicalRunId;
    let attempt=cycle.freezeBuildAttempt;
    if(attempt===undefined) {
      const deadline=cycle.freezeCompletedAt?Date.parse(cycle.freezeCompletedAt):Infinity;
      const archived=new Set<number>();
      for(const {path,commit,value} of records) {
        if(!path.startsWith('evidence/native/'+request.canonicalRunId+'-')||value.cycleId!==cycle.id
          ||value.run?.status!=='completed'||value.run.conclusion!=='success'||Date.parse(value.observedAt)>deadline)continue;
        if(value.repository!==context.repository||value.repositoryId!==context.repositoryId||value.sourceSha!==cycle.sourceSha
          ||value.requestKey!==request.requestKey||value.inputDigest!==request.inputDigest||!(/^[a-f0-9]{40}$/.test(commit))
          ||archiveFile(value).path!==path)throw Error('freeze build archive provenance');
        archived.add(verifyExecutionSource(value.run,identity).runAttempt);
      }
      if(cycle.freezeCompletedAt) {
        if(archived.size!==1)throw Error('original frozen build attempt is unproven');
        attempt=[...archived][0]!;
      } else {
        attempt=archived.size?Math.min(...archived):verifyExecutionSource(nativeRunFact(await reader.json(runPath)),identity).runAttempt;
      }
    }
    const run=verifyExecutionSource(nativeRunFact(await reader.json(runPath+'/attempts/'+attempt)),identity);
    if(run.runAttempt!==attempt)throw Error('frozen build attempt identity');
    if(run.conclusion!=='success'||run.status!=='completed')throw Error('BUILD_RUN_NOT_READY');
    return attempt;
  }
  if (!cycle.freezeOnly?.length) throw Error('missing freeze receipts');
  if(cycle.freezeOnly.some(receipt=>!delivery.units.some(declared=>declared.id===receipt.unitId &&
      declared.channels.some(channel=>channel.id==='github-release'&&!channel.required) && !declared.channels.some(channel=>channel.required))))
    throw Error('freeze-only configuration');
  for(const receipt of cycle.freezeOnly) {
    const request=cycle.dispatches.find(request=>request.purpose==='build' && request.canonicalRunId===receipt.runId)!;
    const run=nativeRunFact(await reader.json(`actions/runs/${receipt.runId}/attempts/${receipt.attempt}`));
    verifyExecutionSource(run,{...context,request});
    if(run.id!==receipt.runId || run.runAttempt!==receipt.attempt || run.conclusion!=='success' || run.status!=='completed')
      throw Error('freeze-only native run');
    try {
      const artifact=await reader.json(`actions/artifacts/${receipt.artifactId}`);
      const name=`final-${context.repositoryId}-${receipt.unitId}-${cycle.sourceSha}-${receipt.runId}-${receipt.producerAttempt}`;
      if(artifact.id!==receipt.artifactId || artifact.name!==name || artifact.digest!==receipt.archiveDigest
        || artifact.workflow_run?.id!==receipt.runId || artifact.workflow_run?.head_sha!==cycle.sourceSha
        || !(artifact.expired===false || (artifact.expired===true && alreadyCompleted)))throw Error('freeze-only native archive');
    } catch(error) {
      if(!(alreadyCompleted && error instanceof EvidenceReadError && error.status===404))throw error;
    }
  }
}
/** Full native PR enumeration is cross-checked with actual Git reachability and retained candidate identities. */
export async function inspectCycleHistory(snapshot:HistorySnapshot,io:EvidenceTransport,now:string,
  fresh?: (cycle:CycleRecord)=>Promise<CycleCompletionFact|undefined>,originalState?: (commit:string)=>Promise<{cycles:CycleRecord[];completions:CompletionArchive[]}>,
  verifySource?: (pr:any,cycle:CycleRecord|undefined)=>Promise<boolean>,handoff?:CycleRecord) {
  const reader=new NativeEvidenceReader(io,snapshot.repository),discovered:CycleHistoryFact[]=[],decisions:RepairDecisionFact[]=[],completions:CycleCompletionFact[]=[];
  const reasons:string[]=[],nativePulls:any[]=[],nativeDecisions:any[]=[];
  let complete=!!snapshot.releaseAdoption,repairActorId=0;
  // This proposal comes from the fixed adapter after it verifies the merged PR,
  // reviewed tree and archived generation. It is not an admitted old obligation.
  if(handoff&&snapshot.cycles.some(record=>record.value.id===handoff.id))throw new Error('RELEASE_HISTORY: handoff already admitted');
  const edgeCycles=snapshot.cycles.map(({value})=>structuredClone(value));
  const repository=await reader.json('');
  if(repository.id!==snapshot.repositoryId||repository.full_name!==snapshot.repository||repository.default_branch!==snapshot.defaultBranch
    ||repository.archived!==false||repository.disabled!==false)throw new Error('RELEASE_HISTORY: native repository identity');
  const head=async()=>({defaultHead:(await reader.json(`commits/${encodeURIComponent(snapshot.defaultBranch)}`)).sha,
    stateHead:(await reader.json('git/ref/heads/steward/release-state')).object?.sha});
  const before=await head();
  if(before.defaultHead!==snapshot.defaultHead||before.stateHead!==snapshot.head)complete=false;
  try {
    const closed=await reader.pages('pulls?state=closed&sort=created&direction=asc',''),pulls=new Map(closed.map(p=>[p.number,p]));
    // There is no recent-N window. Every reachable commit since the adopted boundary is covered.
    for(const commit of snapshot.reachable)for(const pr of await reader.pages(`commits/${commit}/pulls`,''))pulls.set(pr.number,pr);
    const candidates=snapshot.repositoryHistory.flatMap(record=>record.value.candidate?[record.value.candidate]:[]),branches=new Set(['steward/release-candidate',...candidates.map(c=>c.branch)]);
    for(const list of pulls.values()) {
      const known=candidates.some(c=>c.prNumber===list.number),possible=known||branches.has(list.head?.ref);
      if(!possible)continue;
      const pr=await reader.json(`pulls/${list.number}`);nativePulls.push(pr);
      if(!pr.merged)continue;
      if(pr.base?.repo?.id!==snapshot.repositoryId||pr.base?.ref!==snapshot.defaultBranch||pr.head?.repo?.id!==snapshot.repositoryId
        ||!branches.has(pr.head?.ref)||pr.user?.id!==snapshot.appBotId) {complete=false;reasons.push('CANDIDATE_IDENTITY_UNPROVEN');continue;}
      if(!snapshot.reachable.includes(pr.merge_commit_sha))continue;
      discovered.push({id:`pr-${pr.number}-${pr.merge_commit_sha}`,prNumber:pr.number,sourceSha:pr.merge_commit_sha,mergedAt:pr.merged_at});
      const cycle=snapshot.cycles.find(r=>r.value.prNumber===pr.number&&r.value.sourceSha===pr.merge_commit_sha)?.value
        ??(handoff&&handoff.prNumber===pr.number&&handoff.sourceSha===pr.merge_commit_sha?handoff:undefined);
      if(!verifySource||!await verifySource(pr,cycle)) {
        complete=false;reasons.push('NATIVE_SOURCE_VERSION_UNPROVEN');
      }
    }
  }catch{complete=false;reasons.push('NATIVE_HISTORY_UNAVAILABLE');}
  for(const record of snapshot.domainRecords.filter(record=>record.path.startsWith('evidence/completion/'))) {
    try {
      completions.push(archivedCompletion(record,snapshot.domainRecords,snapshot.appBotId));
    }catch{complete=false;reasons.push('COMPLETION_ARCHIVE_INVALID');}
  }
  if(handoff&&discovered.filter(fact=>fact.id===handoff.id&&fact.prNumber===handoff.prNumber&&fact.sourceSha===handoff.sourceSha).length!==1) {
    complete=false;reasons.push('HANDOFF_SOURCE_UNPROVEN');
  }
  const previous=discovered.filter(fact=>fact.id!==handoff?.id);
  const latest=[...previous].sort((a,b)=>a.mergedAt.localeCompare(b.mergedAt)).at(-1)?.id;
  const verifiedFreezes:string[]=[];
  for(const {value:cycle} of snapshot.cycles) {
    if(!cycle.freezeOnly&&!cycle.freezeCompletedAt)continue;
    try {
      const context={repository:snapshot.repository,repositoryId:snapshot.repositoryId,appBotId:snapshot.appBotId,cycle};
      await verifyFrozenReceipts(context,snapshot.domainRecords,io,Boolean(cycle.freezeCompletedAt) ||
        snapshot.repositoryHistory.some(entry=>entry.value.lastCompletedCycleId===cycle.id));
      verifiedFreezes.push(cycle.id);
    } catch {reasons.push('FROZEN_BUILD_SOURCE_UNAVAILABLE');}
  }
  for(const {value:cycle} of snapshot.cycles)if(githubUnits(cycle).length&&fresh&&(cycle.id===latest||!completions.some(fact=>fact.cycleId===cycle.id&&fact.provenanceComplete
    &&evaluateCompletion(fact.source,fact.observation,fact.observation.observedAt).result==='PASS'))) {
    try{const value=await fresh(cycle);if(value&&value.kind==='live')completions.push(value);}catch{reasons.push('FRESH_COMPLETION_UNAVAILABLE');}
  }
  // Re-read the actual source/PR identities after the observation window before adopting any derived cache.
  const after=await head();
  if(JSON.stringify(before)!==JSON.stringify(after))complete=false;
  for(const pr of nativePulls) {
    const current=await reader.json(`pulls/${pr.number}`);
    if(JSON.stringify([current.base?.repo?.id,current.base?.ref,current.head?.repo?.id,current.head?.ref,current.merged,current.merge_commit_sha])
      !==JSON.stringify([pr.base?.repo?.id,pr.base?.ref,pr.head?.repo?.id,pr.head?.ref,pr.merged,pr.merge_commit_sha]))complete=false;
  }
  const result=reconcileCycleHistory({repositoryId:snapshot.repositoryId,inventoryComplete:complete,cycles:edgeCycles,discovered:previous,
    completions,decisions,repairActorId,now,verifiedFreezes});
  return {...result,inventoryComplete:complete,defaultHead:before.defaultHead,stateHead:before.stateHead,discovered,nativePulls,nativeDecisions,
    verifiedDecisions:decisions,edgeCycles,readReasons:reasons,pendingHandoff:handoff?.id??null};
}
