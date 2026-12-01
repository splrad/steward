import {consumerController} from './product-controller.mjs';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import YAML from 'yaml';
import {NativeEvidenceReader,recordedProductController,decodePagesMaintenance,assertPagesProgress,pagesRecordPath,maintenanceFailed,nativeGhCommand,nativeReleaseDownload} from '../packages/runner/dist/index.js';
import {currentPagesSource,pagesDeployment,assertPagesRun} from './pages-runtime.mjs';
import {pagesContent,pagesDispatchInputs,pagesRunName,pagesWorkflow,verifyPagesRelease} from './select-pages-source.mjs';
import {writeReleaseRecords} from './release-record.mjs';

const check=(v,c)=>{if(!v)throw Error('PAGES_'+c);};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const hash=v=>createHash('sha256').update(v).digest('hex');
const positive=v=>Number.isSafeInteger(v)&&v>0;
const utc=v=>{check(typeof v==='string'&&Number.isFinite(Date.parse(v)),'TIME');return new Date(v).toISOString();};
const runFacts=r=>[r.id,r.workflow_id,r.repository?.id,r.head_repository?.id,r.path,r.head_sha,r.head_branch,r.event,r.run_attempt,r.status,r.conclusion,r.updated_at];

export function pagesGitStore({repositoryId,refresh,writeDirectory,defaultBranch,token,identity},write=writeReleaseRecords) {
  const current=async()=>{const s=await refresh();check(s.snapshot.repositoryId===repositoryId&&s.snapshot.targetRef==='steward/governance-state','STATE_SCOPE');return s;};
  const find=(s,path)=>s.snapshot.domainRecords.find(r=>r.path===path)??null;
  return {
    async load(path){return find(await current(),path)?.value??null;},
    async dispatchController(workflowId,inputDigest){
      const state=await current();
      const matches=state.snapshot.domainRecords.filter(item=>item.path.startsWith('maintenance/pages/dispatch-')
        &&item.value?.workflowId===workflowId && item.value?.source?.inputDigest===inputDigest);
      const pins=new Set(matches.map(item=>decodePagesMaintenance(Buffer.from(item.content),repositoryId,item.path).source.controllerSha));
      check(pins.size<=1,'STATE_SOURCE');
      return [...pins][0];
    },
    async save(value,expected) {
      const path=pagesRecordPath(value),content=JSON.stringify(value)+'\n';decodePagesMaintenance(Buffer.from(content),repositoryId,path);
      const state=await current(),previous=find(state,path);check(same(previous?.value??null,expected),'STATE_CHANGED');
      if(previous)assertPagesProgress(previous.value,value);
      if(previous?.content===content&&state.snapshot.currentPaths.includes(path))return;
      await mkdir(writeDirectory,{recursive:true});
      const result=await write({directory:join(writeDirectory,hash(JSON.stringify([state.snapshot.head,path,content]))),remote:state.remote,repositoryId,defaultBranch,
        targetRef:'steward/governance-state',writer:'pages',expectedHead:state.snapshot.head,allowedPaths:[path],identity,
        changes:[{path,content,sha256:hash(content),previousSha256:state.snapshot.currentPaths.includes(path)?hash(await state.readBytes(path)):null}]},{token});
      check(['APPLIED','UNCHANGED'].includes(result.status),'ARCHIVE_UNCONFIRMED');
      const after=await current();check(after.snapshot.currentPaths.includes(path)&&find(after,path)?.content===content,'ARCHIVE_READBACK');
    }
  };
}

/** Complete bounded discovery, including old queued/rerun entries without a created lower bound. */
export async function pagesRunInventory(reader,workflow,source,start,end) {
  const window=async(low,high)=>{
    const p=`actions/workflows/${workflow.id}/runs?created=${new Date(low*1000).toISOString()}..${new Date(high*1000).toISOString()}`;
    const first=await reader.json(p+'&per_page=100');check(Number.isSafeInteger(first.total_count)&&first.total_count>=0,'INVENTORY');
    if(first.total_count>=1000){check(low<high,'WINDOW_SATURATED');const mid=Math.floor((low+high)/2);return [...await window(low,mid),...await window(mid+1,high)];}
    const rows=await reader.pages(p,'workflow_runs');check(rows.length<1000,'WINDOW_CHANGED');
    check(rows.every(r=>Date.parse(utc(r.created_at))>=low*1000&&Date.parse(r.created_at)<(high+1)*1000),'WINDOW_SOURCE');return rows;
  };
  const all=await window(start,end);
  for(const status of ['requested','queued','in_progress','waiting','pending']) {
    const p=`actions/workflows/${workflow.id}/runs?status=${status}`,first=await reader.json(p+'&per_page=100');
    check(Number.isSafeInteger(first.total_count)&&first.total_count<1000,'ACTIVE_SATURATED');
    all.push(...await reader.pages(p,'workflow_runs'));
  }
  const unique=new Map();
  for(const r of all) {
    check(positive(r.id)&&r.workflow_id===workflow.id&&r.path===pagesWorkflow&&r.repository?.id===source.repositoryId&&r.head_repository?.id===source.repositoryId,'INVENTORY_SOURCE');
    const prior=unique.get(r.id);check(!prior||same(runFacts(prior),runFacts(r)),'INVENTORY_CHANGED');unique.set(r.id,r);
  }
  return [...unique.values()].filter(r=>r.head_sha===source.sourceSha&&r.head_branch===source.ref.replace(/^refs\/(heads|tags)\//,'')
    &&(source.mode==='default-branch'?['push','workflow_dispatch']:['release','workflow_dispatch']).includes(r.event)
    &&r.display_title===(r.event==='workflow_dispatch'?pagesRunName(source):`Pages ${source.mode} ${source.sourceSha} ${r.event==='release'?source.releaseId:r.id}`)).sort((a,b)=>a.id-b.id);
}

export async function sourceOptions(reader,repository,controllerSha,appBotId) {
  const read=async name=>{
    const response=await reader.io.request('GET',reader.path(`actions/variables/${name}`));
    if(response.status===404)return '';
    check(response.status===200,'VARIABLE_UNAVAILABLE');const value=JSON.parse(Buffer.from(response.bytes));
    check(value.name===name&&typeof value.value==='string','VARIABLE');return value.value;
  };
  const mode=await read('STEWARD_DOCS_SOURCE');
  const buildOnly=await read('STEWARD_PAGES_BUILD_ONLY');
  check(['','true','false'].includes(buildOnly),'BUILD_ONLY');
  let unitId='',declared=false,defaultSha;
  if(mode) {
    check(['default-branch','release'].includes(mode),'MODE');
    const branch=await reader.json('git/ref/heads/'+encodeURIComponent(repository.default_branch));
    check(branch.ref==='refs/heads/'+repository.default_branch && branch.object?.type==='commit' && /^[a-f0-9]{40}$/.test(branch.object.sha),'DEFAULT_HEAD');
    defaultSha=branch.object.sha;
    const workflow=YAML.parse((await pagesContent(reader,pagesWorkflow,defaultSha)).toString('utf8'));
    const source=workflow?.env?.STEWARD_DOCS_SOURCE;
    declared=source!==undefined && source!=='' &&
      !['${{ vars.STEWARD_DOCS_SOURCE }}',"${{ vars.STEWARD_DOCS_SOURCE || 'default-branch' }}"].includes(source);
    if(declared && source!==mode)return {status:'SOURCE_MODE_CONFLICT'};
    if(mode==='release') {
      unitId=await read('STEWARD_DOCS_UNIT');
      if(declared && (!unitId || workflow.env.STEWARD_DOCS_UNIT!==unitId))return {status:'SOURCE_UNIT_CONFLICT'};
    }
  }
  return {reader,repositoryId:repository.id,mode,unitId,controllerSha,appBotId,declared,defaultSha,...(buildOnly==='true'?{buildOnly:true}:{})};
}

/** Fixed product Pages consumer. Records and API writes remain in this repository; no release cycle mutation. */
export async function servicePages({io,repository,store,coordinator,appBotId,token,completion,readPolicy,centralReader},ports={}) {
  // The trusted caller selects the enrolled repository. A completion cannot select a different one.
  if(completion!==undefined)check(completion&&completion.repositoryId===repository.id&&positive(completion.workflowId)
    &&positive(completion.runId)&&positive(completion.attempt),'COMPLETION_IDENTITY');
  const now=ports.now??Date.now,started=now(),deadline=started+3*60_000;let requests=0;
  const scopedTransport=transport=>({request:async(method,path,...args)=>{
    check(now()<deadline&&requests++<800,'READ_BUDGET');
    check(path===`/repos/${repository.full_name}`||path.startsWith(`/repos/${repository.full_name}/`),'API_SCOPE');
    if(method==='POST')check(new RegExp(`^/repos/${repository.full_name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}/actions/(?:workflows/[1-9][0-9]*/dispatches|runs/[1-9][0-9]*/rerun)$`).test(path),'WRITE_SCOPE');
    return transport.request(method,path,...args);
  },...(transport.anonymous?{anonymous:()=>scopedTransport(transport.anonymous())}:{})});
  const bounded=scopedTransport(io);
  const reader=new NativeEvidenceReader(bounded,repository.full_name);
  const sitePolicy=registration=>registration?.adoption==='central'?registration.policy.site:undefined;
  const disabled=registration=>{
    const site=sitePolicy(registration);
    return registration?.adoption==='paused'||(site!==undefined && site?.mode!=='build-and-deploy');
  };
  let previousSelection;
  const originalController=async()=>{
    const prior=await store.load('maintenance/pages/'+completion.runId+'.json');
    if(prior?.workflowId===completion.workflowId && prior.runId===completion.runId)return prior.source.controllerSha;
    const run=await reader.json('actions/runs/'+completion.runId);
    check(run.id===completion.runId && run.workflow_id===completion.workflowId && run.path===pagesWorkflow &&
      run.repository?.id===repository.id && run.head_repository?.id===repository.id,'COMPLETION_IDENTITY');
    if(run.event==='workflow_dispatch'){
      const digest=/^Pages (?:default-branch|release) [a-f0-9]{40} ([a-f0-9]{64})$/.exec(run.display_title)?.[1];
      const frozen=digest && await store.dispatchController(completion.workflowId,digest);
      if(frozen)return frozen;
    }
    return recordedProductController(reader,{id:run.id,runAttempt:run.run_attempt,repositoryId:repository.id,headSha:run.head_sha});
  };
  const current=ports.currentSource??(async()=>{
    const publicRepository=repository.private===false;
    let registration;
    if(!publicRepository&&readPolicy)registration=await readPolicy();
    if(disabled(registration))return {status:'DISABLED'};
    const options=await sourceOptions(reader,repository,coordinator.controllerSha,appBotId);
    if(options.status)return options;
    if(options.buildOnly)return {status:'BUILD_ONLY'};
    if(publicRepository&&readPolicy&&options.mode) {
      if(!options.declared)registration=await readPolicy();
      else {
        const marker=await bounded.request('GET',reader.path('contents/.github/steward-central-policy?ref='+options.defaultSha));
        check(marker.status===200||marker.status===404,'REPOSITORY_POLICY_UNAVAILABLE');
        if(marker.status===200)registration=await readPolicy();
      }
    }
    if(disabled(registration))return {status:'DISABLED'};
    const site=sitePolicy(registration);
    if(site)check(site.workflow===pagesWorkflow&&site.source===options.mode
      &&(site.unit??'')===options.unitId,'REPOSITORY_POLICY_CONFLICT');
    if(!options.mode)return {status:'DISABLED'};
    return currentPagesSource({...options,publicOnly:completion!==undefined},{
      selectedController:async()=>{
        if(completion){
          previousSelection??=originalController();
          const frozen=await previousSelection;
          if(frozen)return frozen;
        }
        const ref=await centralReader.json('git/ref/heads/steward/validated-controller');
        check(ref.ref==='refs/heads/steward/validated-controller' && ref.object?.type==='commit'
          && /^[a-f0-9]{40}$/.test(ref.object.sha),'CONTROLLER_SOURCE');
        const records=JSON.parse((await pagesContent(centralReader,'config/governance/controller-update-consumers.json',ref.object.sha)).toString());
        check(records.some(record=>record.id===repository.id && record.repository===repository.full_name),'CONTROLLER_REGISTRATION');
        return consumerController(repository.id,ref.object.sha,records);
      },
      verifyRelease:input=>verifyPagesRelease(input,{gh:args=>nativeGhCommand(args,token),download:nativeReleaseDownload(token)})});
  });
  const desired=await current();if(desired.status!=='READY')return {status:desired.status};
  const source=desired.source;check(source.repositoryId===repository.id&&source.repository===repository.full_name,'REPOSITORY');
  const workflow=await reader.json('actions/workflows/pages.yml');check(positive(workflow.id)&&workflow.path===pagesWorkflow,'WORKFLOW');
  if(workflow.state!=='active')return {status:'DISABLED'};
  if(completion&&completion.workflowId!==workflow.id)return {status:'STALE'};
  const deployment=await (ports.deployment??pagesDeployment)(reader,source,{anySource:true});
  if(deployment?.sourceSha===source.sourceSha&&deployment?.inputDigest===source.inputDigest)return {status:'SATISFIED'};
  // A later real site deployment distinguishes a legitimate return to an older source from a duplicate wake.
  // Its native identity is local maintenance context; dispatch inputs stay exactly the four baseline fields.
  const siteDeploymentId=deployment?.deploymentId??null;
  const path=pagesRecordPath({kind:'DISPATCH',source,siteDeploymentId}),prior=await store.load(path);
  if(prior)check(prior.workflowId===workflow.id&&same(prior.source,source),'STATE_SOURCE');
  const inventory=()=>pagesRunInventory(reader,workflow,source,Math.floor(started/1000)-30*86400,Math.floor(now()/1000));
  // A completion can only recover its original Run. Inventory is scoped to this product
  // and source and preserves duplicate/active Run suppression across both entry points.
  if(completion&&prior?.runId&&prior.runId!==completion.runId)return {status:'STALE'};
  const allRuns=await inventory();
  const runs=allRuns.filter(r=>r.status!=='completed'||!deployment||Date.parse(r.created_at)>=Date.parse(deployment.deployedAt));
  if(runs.some(r=>r.status!=='completed'))return {status:'WAIT'};
  const bound=prior?.runId?await reader.json(`actions/runs/${prior.runId}`):null;
  if(bound)assertPagesRun(bound,source,workflow.id);
  let run;
  if(completion) {
    run=runs.find(r=>r.id===completion.runId);
    if(!run||run.run_attempt!==completion.attempt||!maintenanceFailed(run.conclusion))return {status:'STALE'};
  }else {
    run=bound&&maintenanceFailed(bound.conclusion)?bound:runs.find(r=>maintenanceFailed(r.conclusion));
  }
  const stamp=()=>new Date(now()).toISOString();
  const record=prior??{schemaVersion:1,kind:'DISPATCH',repositoryId:repository.id,workflowId:workflow.id,source,runId:null,runAttempt:0,siteDeploymentId,createdAt:stamp(),observedAt:stamp(),requests:[]};
  if(run) {
    assertPagesRun(run,source,workflow.id);
    if(run.status!=='completed')return {status:'WAIT'};
    // Bind once: neither duplicate events nor cache loss may reset the original Run's recovery budget.
    if(record.runId===null){const bound={...record,runId:run.id,observedAt:stamp()};await store.save(bound,prior);}
    if(!maintenanceFailed(run.conclusion))return {status:'UNKNOWN'};
    const runPath=`maintenance/pages/${run.id}.json`,old=await store.load(runPath);
    const value={schemaVersion:1,kind:'RUN',repositoryId:repository.id,workflowId:workflow.id,source,runId:run.id,runAttempt:run.run_attempt,siteDeploymentId:old?old.siteDeploymentId:siteDeploymentId,
      createdAt:utc(run.created_at),observedAt:stamp(),requests:old?.requests??[]};
    await store.save(value,old);
    if(run.run_attempt>=3||value.requests.length>=2)return {status:'EXHAUSTED'};
    if(now()-Date.parse(value.createdAt)>30*86400_000)return {status:'EXPIRED'};
    const last=value.requests.at(-1);
    if(completion&&last?.fromAttempt===run.run_attempt&&last.responseStatus!==201)return {status:'UNKNOWN'};
    if(last?.fromAttempt===run.run_attempt&&(last.responseStatus===201||last.coordinatorRunId===coordinator.runId&&last.coordinatorRunAttempt===coordinator.runAttempt
      ||now()-Date.parse(last.requestedAt)<60_000))return {status:'WAIT'};
    const fresh=await current();if(fresh.status!=='READY'||!same(fresh.source,source))return {status:'STALE'};
    const active=await reader.json('actions/workflows/pages.yml');if(active.id!==workflow.id||active.state!=='active')return {status:'DISABLED'};
    const before=await reader.json(`actions/runs/${run.id}`);if(!same(runFacts(before),runFacts(run)))return {status:'WAIT'};
    const claim=structuredClone(value);claim.requests.push({fromAttempt:run.run_attempt,requestedAt:stamp(),coordinatorRunId:coordinator.runId,coordinatorRunAttempt:coordinator.runAttempt,responseStatus:null});claim.observedAt=stamp();
    await store.save(claim,value);check(same(await store.load(runPath),claim),'CLAIM_CHANGED');
    const claimedSource=await current();if(claimedSource.status!=='READY'||!same(claimedSource.source,source))return {status:'STALE'};
    if(!same(runFacts(await reader.json(`actions/runs/${run.id}`)),runFacts(run)))return {status:'WAIT'};
    if((await reader.json('actions/workflows/pages.yml')).state!=='active')return {status:'DISABLED'};
    let response;try{response=await bounded.request('POST',reader.path(`actions/runs/${run.id}/rerun`));}catch{}
    const result=structuredClone(claim);result.requests.at(-1).responseStatus=response?.status??null;result.observedAt=stamp();await store.save(result,claim);
    const after=await reader.json(`actions/runs/${run.id}`);assertPagesRun(after,source,workflow.id);
    return {status:after.run_attempt>run.run_attempt?'ACCEPTED':'UNKNOWN'};
  }
  if(record.requests.length>=3)return {status:'EXHAUSTED'};
  const last=record.requests.at(-1);
  const accepted=last&&runs.some(r=>r.event==='workflow_dispatch'&&Date.parse(r.created_at)>=Date.parse(last.requestedAt));
  if(last&&(last.responseStatus===204&&!accepted||last.coordinatorRunId===coordinator.runId&&last.coordinatorRunAttempt===coordinator.runAttempt||now()-Date.parse(last.requestedAt)<60_000))return {status:'WAIT'};
  if(runs.some(r=>!['success','skipped'].includes(r.conclusion)||now()-Date.parse(r.updated_at)<60_000))return {status:'WAIT'};
  const fresh=await current();if(fresh.status!=='READY'||!same(fresh.source,source))return {status:'STALE'};
  const active=await reader.json('actions/workflows/pages.yml');if(active.id!==workflow.id||active.state!=='active')return {status:'DISABLED'};
  if((await inventory()).some(r=>r.status!=='completed'||maintenanceFailed(r.conclusion)&&(!deployment||Date.parse(r.created_at)>=Date.parse(deployment.deployedAt))))return {status:'WAIT'};
  const claim=structuredClone(record);claim.requests.push({fromAttempt:0,requestedAt:stamp(),coordinatorRunId:coordinator.runId,coordinatorRunAttempt:coordinator.runAttempt,responseStatus:null});claim.observedAt=stamp();
  await store.save(claim,prior);check(same(await store.load(path),claim),'CLAIM_CHANGED');
  const claimedSource=await current();if(claimedSource.status!=='READY'||!same(claimedSource.source,source))return {status:'STALE'};
  if((await inventory()).some(r=>r.status!=='completed'||maintenanceFailed(r.conclusion)&&(!deployment||Date.parse(r.created_at)>=Date.parse(deployment.deployedAt))))return {status:'WAIT'};
  if((await reader.json('actions/workflows/pages.yml')).state!=='active')return {status:'DISABLED'};
  let response;try{response=await bounded.request('POST',reader.path(`actions/workflows/${workflow.id}/dispatches`),undefined,{ref:source.ref,inputs:{...pagesDispatchInputs(source),...(desired.centralController?{controller_sha:source.controllerSha}:{})}});}catch{}
  const result=structuredClone(claim);result.requests.at(-1).responseStatus=response?.status??null;result.observedAt=stamp();await store.save(result,claim);
  const after=await inventory();return {status:after.some(r=>r.event==='workflow_dispatch'&&Date.parse(r.created_at)>=Date.parse(claim.requests.at(-1).requestedAt))?'ACCEPTED':'UNKNOWN'};
}
