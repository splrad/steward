import {readFile,mkdir} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import YAML from 'yaml';
import {jobFact,originalJobExecutions,activeMaintenanceWorkflows,maintenanceJobKeys,maintenanceDisposition,maintenanceFailed,decodeMaintenanceRecord,assertMaintenanceProgress} from '../packages/runner/dist/index.js';
import {writeReleaseRecords} from './release-record.mjs';
import {centralRegistrationWorkflow, registrationRunName} from './repository-registration-policy.mjs';

import {atStep, confirmStateWrite, diagnostic, retryTransient, workflowError} from './workflow-diagnostic.mjs';

const repositoryId=1296724484;
const policyRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const check=(value,code)=>{if(!value)throw workflowError('MAINTENANCE_'+code);};
const hash=value=>createHash('sha256').update(value).digest('hex');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const definiteRejections=new Set([400,401,403,404,409,410,422,429]);
const positive=value=>Number.isSafeInteger(value)&&value>0;
const sha=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const utc=value=>{check(typeof value==='string'&&/(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value)),'TIME');return new Date(value).toISOString();};
const identity=r=>[r.id,r.workflow_id,r.repository?.id,r.head_repository?.id,r.path,r.head_sha,r.head_branch,r.event,r.created_at];
const observation=r=>[...identity(r),r.run_attempt,r.status,r.conclusion,r.updated_at];
const isRegistrationRun=run=>run.path===centralRegistrationWorkflow&&run.event==='repository_dispatch'
  &&run.display_title===registrationRunName;

export async function maintenanceDefinition(file) {
  check(activeMaintenanceWorkflows.includes(file),'WORKFLOW');
  const parsed=YAML.parseDocument(await readFile(join(policyRoot,'.github/workflows',file),'utf8'));
  check(!parsed.errors.length,'DEFINITION');const d=parsed.toJS({maxAliasCount:100}),keys=maintenanceJobKeys(file);
  const currentKeys=keys.filter(key=>key!=='automation-health'||Object.hasOwn(d.jobs,key));
  if(file==='sync-managed.yml'&&Object.hasOwn(d.jobs,'register')){
    check(!d.jobs.register.name&&!d.jobs.register.needs,'REGISTRATION_DEFINITION');
    currentKeys.push('register');
  }
  check(same(Object.keys(d.jobs).sort(),[...currentKeys].sort()),'DEFINITION_JOBS');
  const names={};
  for(const key of keys) {
    const j=d.jobs[key];
    if(!j&&key==='automation-health'){names[key]=key;continue;}
    const name=j.name??key;
    check(typeof name==='string'&&!name.includes('${{'),'DEFINITION_NAME');
    names[key]=name;
    // A failed health job must never drag successful business jobs into a rerun.
    const needs=Array.isArray(j.needs)?j.needs:j.needs?[j.needs]:[];
    check(key==='automation-health'?needs.length===0:!needs.includes('automation-health'),'HEALTH_DEPENDENCY');
  }
  // Runs created before retirement still occur in the maintenance lookback and saved records.
  const events = Object.keys(d.on);
  if (file === 'sync-managed.yml') events.push('push', 'schedule');
  return {file,names,events};
}
function source(run,workflow,definition,branch) {
  check(positive(run.id)&&positive(run.run_attempt)&&run.repository?.id===repositoryId&&run.head_repository?.id===repositoryId
    &&run.workflow_id===workflow.id&&run.path===workflow.path&&run.head_branch===branch&&sha(run.head_sha)
    &&definition.events.includes(run.event)&&(['push','schedule','workflow_dispatch','workflow_run'].includes(run.event)
      ||definition.file==='sync-managed.yml'&&run.event==='repository_dispatch'),'RUN_SOURCE');
  utc(run.created_at);utc(run.updated_at);
}
function jobsProjection(raw,run,definition) {
  check(Array.isArray(raw)&&raw.length>0&&new Set(raw.map(j=>j.id)).size===raw.length,'JOBS');
  for(const j of raw) check(j.run_id===run.id&&j.head_sha===run.head_sha&&positive(j.run_attempt)&&j.run_attempt<=run.run_attempt,'JOB_SOURCE');
  // Historical Sync Runs may still report the skipped registration job.
  if(definition.file==='sync-managed.yml')raw=raw.filter(j=>{
    if(j.name!=='register')return true;
    check(j.status==='completed'&&j.conclusion==='skipped','REGISTRATION_ROUTE');
    return false;
  });
  const originals=new Set(originalJobExecutions(Array.from({length:run.run_attempt},(_,i)=>({attempt:i+1,
    jobs:raw.filter(j=>j.run_attempt===i+1).map(jobFact)}))).map(j=>j.id));
  return raw.filter(j=>originals.has(j.id)).map(j=>{
    check(positive(j.id)&&j.run_id===run.id&&j.head_sha===run.head_sha&&positive(j.run_attempt)&&j.run_attempt<=run.run_attempt
      &&j.status==='completed'&&Array.isArray(j.steps),'JOB_SOURCE');
    const key=Object.keys(definition.names).find(k=>definition.names[k]===j.name);
    check(key,'UNREGISTERED_JOB');
    return {id:j.id,key,matrixIndex:null,attempt:j.run_attempt,conclusion:j.conclusion,empty:null,found:null};
  }).sort((a,b)=>a.attempt-b.attempt||a.id-b.id);
}

async function prepareMaintenanceRun({reader,workflow,definition,branch,runId,store,coordinator,expectedRun,beforePost,now=Date.now}) {
  check(activeMaintenanceWorkflows.includes(definition.file),'WORKFLOW');
  const run=await atStep('read-source-run',()=>reader.json(`actions/runs/${runId}`));source(run,workflow,definition,branch);check(run.id===runId,'RUN_ID');
  if(expectedRun) {
    check(same(identity(run),identity(expectedRun)),'EVENT_IDENTITY');
    if(run.run_attempt>expectedRun.run_attempt)return {status:'SUPERSEDED'};
    check(run.run_attempt===expectedRun.run_attempt,'EVENT_ATTEMPT');
    if(run.status==='completed')check(run.conclusion===expectedRun.conclusion,'EVENT_CONCLUSION');
  }
  if(run.status!=='completed')return {status:'WAIT',stage:'read-source-run',reason:'SOURCE_IN_PROGRESS'};
  if(isRegistrationRun(run))return {status:'REGISTRATION'};
  const jobs=jobsProjection(await atStep('read-source-jobs',()=>reader.pages(`actions/runs/${runId}/jobs?filter=all`,'jobs')),run,definition);
  const after=await atStep('read-source-run',()=>reader.json(`actions/runs/${runId}`));source(after,workflow,definition,branch);
  if(!same(observation(run),observation(after)))return {status:'WAIT',stage:'read-source-jobs',reason:'RUN_CHANGED'};
  const prior=await atStep('read-failure-record',()=>store.load(runId));
  const record=decodeMaintenanceRecord(Buffer.from(JSON.stringify({schemaVersion:1,repositoryId,workflowFile:definition.file,workflowId:workflow.id,runId,
    headSha:run.head_sha,headBranch:branch,event:run.event,createdAt:utc(run.created_at),runAttempt:run.run_attempt,conclusion:run.conclusion,
    jobs,observedAt:new Date(now()).toISOString(),requests:prior?.requests??[]})),repositoryId,`maintenance/${runId}.json`);
  if(prior)assertMaintenanceProgress(prior,record);
  let verifiedLegacyPromotion=false;
  if(record.workflowFile==='governance-promotion.yml'&&jobs.every(job=>job.key==='promote')) {
    // Job pagination alone cannot distinguish an incomplete response from the old one-job workflow.
    const file=await atStep('read-source-workflow',()=>reader.json(`contents/${workflow.path}?ref=${record.headSha}`));
    check(file.type==='file'&&file.path===workflow.path&&file.encoding==='base64'&&typeof file.content==='string','WORKFLOW_FILE');
    const bytes=Buffer.from(file.content,'base64');
    check(bytes.length===file.size&&createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')===file.sha,'WORKFLOW_BLOB');
    const sourceWorkflow=YAML.parse(bytes.toString('utf8'));
    verifiedLegacyPromotion=same(Object.keys(sourceWorkflow?.jobs??{}),['promote'])
      &&sourceWorkflow.jobs.promote.name===definition.names.promote;
  }
  const disposition=maintenanceDisposition(record,verifiedLegacyPromotion);
  // A health-only failure neither creates a maintenance failure record nor consumes a recovery request.
  if(disposition==='SATISFIED'&&!prior)return {status:'SATISFIED'};
  if(!prior&&disposition==='UNKNOWN')return {status:'UNKNOWN',stage:'evaluate-jobs',reason:'INCOMPLETE_EVIDENCE'};
  const unchanged=expectedRun&&prior&&same({...prior,observedAt:record.observedAt},record);
  if(!unchanged)await atStep('save-failure-record',()=>store.save(record,prior));
  if(disposition!=='FAILED')return disposition==='SATISFIED'?{status:disposition}
    :{status:disposition,stage:'evaluate-jobs',reason:disposition==='EXHAUSTED'?'RECOVERY_BUDGET_USED':'INCOMPLETE_EVIDENCE'};
  if(now()-Date.parse(record.createdAt)>30*24*60*60_000)return {status:'EXPIRED',stage:'evaluate-source-age',reason:'SOURCE_EXPIRED'};
  // A missing receipt (including old records) or a server error cannot prove rejection.
  const previous=record.requests.findLast(request=>request.fromAttempt===run.run_attempt);
  if(previous) {
    const rejected=definiteRejections.has(previous.responseStatus);
    const sameReceiver=previous.coordinatorRunId===coordinator.runId;
    if(!rejected || (sameReceiver && previous.coordinatorRunAttempt===coordinator.runAttempt) || (expectedRun && !sameReceiver)) {
      return {status:'UNKNOWN',stage:'reconcile-prior-request',reason:previous.responseStatus===null?'NO_RECEIPT':'HTTP_'+previous.responseStatus};
    }
  }
  if(!maintenanceFailed(run.conclusion))return {status:'UNKNOWN',stage:'evaluate-source-run',reason:'SOURCE_NOT_FAILED'};
  // A native failed-jobs rerun executes the original workflow revision.
  const retiredJob = record.jobs.findLast(job => job.key === 'automation-health');
  if (retiredJob && !['success', 'skipped'].includes(retiredJob.conclusion)) return {status:'UNKNOWN',stage:'evaluate-jobs',reason:'RETIRED_JOB_WOULD_RERUN'};
  if(beforePost)await atStep('verify-write-policy',beforePost);
  return {run,record:unchanged?prior:record};
}

export async function recoverMaintenanceRun(options) {
  const {reader,io,store,coordinator,runId,workflow,definition,branch,beforePost,expectedRun,
    wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now}=options;
  // A retry always re-reads native facts and the ledger, including a write whose response was lost.
  const prepared=await retryTransient(()=>atStep('prepare-recovery',()=>prepareMaintenanceRun(options)), 'prepare-recovery');
  if(prepared.status)return prepared;
  const {run,record}=prepared;
  const claim=structuredClone(record);
  claim.requests.push({fromAttempt:run.run_attempt,requestedAt:new Date(now()).toISOString(),coordinatorRunId:coordinator.runId,coordinatorRunAttempt:coordinator.runAttempt,responseStatus:null});
  claim.observedAt=claim.requests.at(-1).requestedAt;

  async function sourceReady() {
    const active=await atStep('verify-source-workflow',()=>reader.json(`actions/workflows/${workflow.id}`));
    if(active.id!==workflow.id||active.path!==workflow.path||active.state!=='active')return {status:'WAIT',stage:'verify-source-workflow',reason:'WORKFLOW_CHANGED'};
    const fresh=await atStep('verify-source-attempt',()=>reader.json(`actions/runs/${runId}`));
    source(fresh,workflow,definition,branch);
    if(!same(observation(fresh),observation(run)))return {status:'WAIT',stage:'verify-source-attempt',reason:'RUN_CHANGED'};
  }

  // This closure owns one exact reservation. Neither a restart nor another receiver inherits its
  // proof that POST has not started. Never include the POST in a retryable operation.
  let reservationStarted=false;
  const stop=await retryTransient(async()=>{
    const changed=await sourceReady();
    if(changed)return changed;
    // Only this live invocation can adopt a matching write after losing its acknowledgement.
    const alreadySaved=reservationStarted && same(await atStep('read-rerun-intent',()=>store.load(runId)),claim);
    if(!alreadySaved) {
      reservationStarted=true;
      await atStep('save-rerun-intent',()=>store.save(claim,record));
    }
    check(same(await atStep('confirm-rerun-intent',()=>store.load(runId)),claim),'CLAIM_CHANGED');
    const stale=await sourceReady();
    if(stale)return stale;
    if(beforePost)await atStep('verify-dispatch-policy',beforePost);
  }, 'reserve-rerun');
  if(stop)return stop;
  let response, sendFailure;
  try { response=await io.request('POST',reader.path(`actions/runs/${runId}/rerun-failed-jobs`)); }
  catch(error) { sendFailure=diagnostic(error,'send-rerun'); console.warn(JSON.stringify(sendFailure)); }
  const responseRecord=structuredClone(claim);responseRecord.requests.at(-1).responseStatus=response?.status??null;responseRecord.observedAt=new Date(now()).toISOString();
  await atStep('save-rerun-receipt',()=>store.save(responseRecord,claim));
  // An accepted request can become visible after either a 201 or a lost response.
  const delays=expectedRun&&!definiteRejections.has(response?.status)?[0,2000,4000,8000]:[0];
  for(const delay of delays) {
    if(delay)await wait(delay);
    const observed=await atStep('confirm-rerun',()=>reader.json(`actions/runs/${runId}`));source(observed,workflow,definition,branch);
    check(same(identity(observed),identity(run))&&observed.run_attempt>=run.run_attempt,'RERUN_SOURCE');
    if(observed.run_attempt>run.run_attempt)return {status:'ACCEPTED'};
  }
  if(sendFailure)return {status:'UNKNOWN',...sendFailure};
  const status=response?.status;
  if(status===201)return {status:'UNKNOWN',stage:'confirm-rerun',reason:'ACCEPTED_NOT_VISIBLE'};
  return {status:'UNKNOWN',stage:'send-rerun',reason:Number.isInteger(status)?'HTTP_'+status:'NO_RECEIPT'};
}

/** The store writes exactly one central maintenance path through the existing fast-forward connection. */
export function maintenanceGitStore({refresh,writeDirectory,defaultBranch,token,identity,beforePush},write=writeReleaseRecords) {
  const current=async()=>{const state=await atStep('load-ledger-snapshot',refresh);check(state.snapshot.repositoryId===repositoryId&&state.snapshot.targetRef==='steward/release-state','STATE_SCOPE');return state;};
  const find=(state,id)=>state.snapshot.domainRecords.find(r=>r.path===`maintenance/${id}.json`)??null;
  return {
    async load(id){return find(await current(),id)?.value??null;},
    async save(value,expected) {
      const path=`maintenance/${value.runId}.json`,content=JSON.stringify(value)+'\n';decodeMaintenanceRecord(Buffer.from(content),repositoryId,path);
      const state=await current(),previous=find(state,value.runId);
      check(same(previous?.value??null,expected),'STATE_CHANGED');
      if(previous)assertMaintenanceProgress(previous.value,value);
      if(previous?.content===content&&state.snapshot.currentPaths.includes(path))return;
      const previousSha256=state.snapshot.currentPaths.includes(path)?hash(await state.readBytes(path)):null;
      const directory=join(writeDirectory,hash(JSON.stringify([state.snapshot.head,path,content])));await mkdir(writeDirectory,{recursive:true});
      const result=await atStep('write-ledger',()=>write({directory,remote:state.remote,repositoryId,defaultBranch,targetRef:'steward/release-state',writer:'maintenance',
        expectedHead:state.snapshot.head,allowedPaths:[path],changes:[{path,content,sha256:hash(content),previousSha256}],identity},{token,beforePush}));
      confirmStateWrite(result,'MAINTENANCE_ARCHIVE_UNCONFIRMED');
      const readback=await atStep('read-back-ledger',current);check(readback.snapshot.currentPaths.includes(path)&&find(readback,value.runId)?.content===content,'ARCHIVE_READBACK');
    }
  };
}
