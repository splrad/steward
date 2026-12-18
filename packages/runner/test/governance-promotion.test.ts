import { temporaryDirectoryCleanup } from '../../../scripts/test/temporary-directory.js';
import {expect,it,vi} from 'vitest';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {generateKeyPairSync} from 'node:crypto';
import YAML from 'yaml';
const module=()=>import(pathToFileURL(resolve('scripts/governance-promotion.mjs')).href);
const P='a'.repeat(40),M='b'.repeat(40),T='c'.repeat(40);
const path='.github/workflows/pr-validation-native.yml';
function source(){
  const run={id:12,run_attempt:2,workflow_id:5,path,event:'push',head_branch:'main',head_sha:M,status:'completed',conclusion:'success',repository:{id:1296724484},head_repository:{id:1296724484}};
  const workflow={id:5,path,name:'SPLRAD Steward / Native Validation',state:'active'};
  const jobs=[{id:8,run_id:12,run_attempt:1,head_sha:M,name:'Scope',status:'completed',conclusion:'success'},
    {id:9,run_id:12,run_attempt:2,head_sha:M,name:'SPLRAD Validation',status:'completed',conclusion:'success'}];
  const fixture={main:M,run,workflow,jobs,calls:[] as string[],request:async(method:string,url:string)=>{
    fixture.calls.push(method+' '+url);expect(method).toBe('GET');
    if(url.endsWith('/commits/main'))return {status:200,value:{sha:fixture.main}};
    if(url.endsWith('/actions/workflows/5'))return {status:200,value:workflow};
    if(url.includes('/actions/workflows/5/runs?'))return {status:200,value:{total_count:1,workflow_runs:[run]}};
    if(url.endsWith('/actions/runs/12'))return {status:200,value:structuredClone(run)};
    if(url.includes('/jobs?'))return {status:200,value:{total_count:jobs.length,jobs}};
    throw Error('unregistered '+url);
  }};return fixture;
}
const input={workflowId:5,event:'workflow_run',sourceRunId:12,controllerSha:M,requiredJobs:['Scope','SPLRAD Validation']};
it('bounds GraphQL protection reads and propagates cancellation to transport',async()=>{
  const controller=new AbortController(),timeout=vi.spyOn(AbortSignal,'timeout').mockReturnValue(controller.signal);
  let observed:AbortSignal|undefined;
  const transport=async(_url:any,options:any)=>{
    observed=options.signal;
    return new Promise<Response>((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));
  };
  try{
    const io=(await module()).promotionIO('fixture-only',transport),pending=io.graphql('query { viewer { login } }');
    const rejection=expect(pending).rejects.toThrow('fixture timeout');
    await vi.waitFor(()=>expect(observed).toBe(controller.signal));
    expect(timeout).toHaveBeenCalledWith(60000);
    controller.abort(new Error('fixture timeout'));await rejection;
  }finally{timeout.mockRestore();}
});
it('accepts a scope-skipped job only with the trusted aggregate successful and keeps failures blocked',async()=>{
  const {selectPromotion}=await module(),f=source();
  f.jobs.push({...f.jobs[1]!,id:10,name:'Source linux',conclusion:'skipped'});
  const policy={...input,requiredJobs:[...input.requiredJobs,'Source linux'],skippableJobs:['Source linux']};
  expect(await selectPromotion(f,policy)).toMatchObject({status:'ELIGIBLE',jobIds:[8,9,10]});
  await expect(selectPromotion(f,{...policy,skippableJobs:[]})).rejects.toThrow('JOBS_INCOMPLETE');
  f.jobs[2]!.conclusion='failure';await expect(selectPromotion(f,policy)).rejects.toThrow('JOBS_INCOMPLETE');
  f.jobs[2]!.conclusion='skipped';f.jobs[1]!.conclusion='skipped';await expect(selectPromotion(f,policy)).rejects.toThrow('JOBS_INCOMPLETE');
  await expect(selectPromotion(f,{...policy,skippableJobs:['SPLRAD Validation']})).rejects.toThrow('SKIP_POLICY');
});
it.each(['workflow_run','schedule','workflow_dispatch'])('binds exact central native validation source and all required jobs: %s',async event=>{
  const f=source();expect(await (await module()).selectPromotion(f,{...input,event})).toMatchObject({status:'ELIGIBLE',sha:M,runId:12,runAttempt:2,jobIds:[8,9]});
});
it.each(['repository','fork','workflow','path','event','branch','attempt','missing','failed','skipped','duplicate','head'])('rejects mismatched or incomplete native validation evidence: %s',async kind=>{
  const f=source();
  if(kind==='repository')f.run.repository.id=2;if(kind==='fork')f.run.head_repository.id=2;
  if(kind==='workflow')f.run.workflow_id=6;if(kind==='path')f.run.path='other.yml';if(kind==='event')f.run.event='pull_request';
  if(kind==='branch')f.run.head_branch='other';if(kind==='attempt')f.jobs[0]!.run_attempt=3;
  if(kind==='missing')f.jobs.pop();if(kind==='failed')f.jobs[0]!.conclusion='failure';if(kind==='skipped')f.jobs[0]!.conclusion='skipped';
  if(kind==='duplicate')f.jobs.push({...f.jobs[0]!,id:10});if(kind==='head')f.jobs[0]!.head_sha=T;
  await expect((await module()).selectPromotion(f,input)).rejects.toThrow('PROMOTION_');
});
it('old main, inactive workflow and unvalidated latest main never acquire write authority',async()=>{
  const {selectPromotion}=await module();const f=source();f.main=T;expect(await selectPromotion(f,input)).toEqual({status:'STALE'});
  f.main=M;f.workflow.state='disabled_manually';expect(await selectPromotion(f,input)).toEqual({status:'DISABLED'});
  f.workflow.state='active';f.run.conclusion='failure';expect(await selectPromotion(f,input)).toEqual({status:'WAITING_VALIDATION'});
});
function rule(){return {id:18883080,name:'main',source:'splrad',source_type:'Organization',target:'branch',enforcement:'active',bypass_actors:[],
  conditions:{repository_name:{include:['~ALL'],exclude:[]},ref_name:{include:['~DEFAULT_BRANCH'],exclude:[]}},
  rules:[{type:'deletion'},{type:'pull_request',parameters:{future_platform_flag:true}},{type:'workflows',parameters:{do_not_enforce_on_create:true,workflows:[{repository_id:1296724484,path,sha:P},{repository_id:42,path:'other.yml',sha:T}]}}]};}
const shaBinding=(r:any)=>r.rules.find((v:any)=>v.type==='workflows').parameters.workflows[0];
function rulesFixture(mode='success'){
  let current=rule(),writes=0,reads=0;const records:any[]=[];
  return {records,get current(){return current;},get writes(){return writes;},record:async(r:any)=>{records.push(r);},request:async(method:string,_path:string,body:any)=>{
    expect(_path).toBe('/orgs/splrad/rulesets/18883080');
    if(method==='GET'){
      if(mode==='pre-change'&&++reads===2)current.conditions.repository_name.exclude.push('human' as never);
      return {status:200,value:structuredClone(current)};
    }
    expect(method).toBe('PUT');expect(Object.keys(body)).toEqual(['rules']);writes++;
    if(mode==='unchanged'&&writes===1)return {status:502};
    if(mode==='third'&&writes===1){shaBinding(current).sha=T;return {status:409};}
    current.rules=structuredClone(body.rules);
    if(mode==='external')current.conditions.repository_name.exclude.push('human' as never);
    if(mode==='lost')throw Error('lost response');
    return {status:200};
  }};
}
const compare={compare:async(before:string,after:string)=>({changed:before!==after})};
it.each(['success','lost','unchanged'])('promotes only registered workflow SHA with native reconciliation: %s',async mode=>{
  const f=rulesFixture(mode),assertCurrent=vi.fn(),beforeWrite=vi.fn(async()=>expect(f.writes).toBe(0));
  const result=await (await module()).promoteRequiredWorkflow(f,M,assertCurrent,f.record,{...compare,beforeWrite});
  expect(beforeWrite).toHaveBeenCalledWith(P,M,expect.any(Function));
  expect(result).toMatchObject({status:'ADOPTED',sha:M,controllerSha:M,targets:[{rulesetId:18883080,status:'ADOPTED',sha:M}]});expect(f.writes).toBe(mode==='unchanged'?2:1);
  expect(f.current.rules[1]).toEqual(rule().rules[1]);expect(f.current.rules[2]!.parameters!.workflows![1]).toEqual(rule().rules[2]!.parameters!.workflows![1]);
  expect(f.records.some(r=>r.kind==='rules-after')).toBe(true);
});
it('retains the effective workflow for an unchanged closure and never overwrites a third pin',async()=>{
  const {promoteRequiredWorkflow}=await module();
  const f=rulesFixture(),beforeWrite=vi.fn();
  const state=await promoteRequiredWorkflow(f,M,async()=>{},f.record,{compare:async(before:string,after:string)=>{
    expect([before,after]).toEqual([P,M]);return {changed:false};},beforeWrite});
  expect(state).toMatchObject({status:'UNCHANGED',sha:P,controllerSha:M});
  await state.verifyCurrent();
  expect(f.writes).toBe(0);expect(beforeWrite).not.toHaveBeenCalled();
  const drift=rulesFixture('third');
  await expect(promoteRequiredWorkflow(drift,M,async()=>{},drift.record,compare)).rejects.toThrow('VALIDATOR_PIN_MOVED');
  expect(drift.writes).toBe(1);expect(shaBinding(drift.current).sha).toBe(T);
});
it('leaves a validator rotation deferred during unresolved PR recovery and verifies the independent controller path',async()=>{
  const {promoteRequiredWorkflow}=await module(),f=rulesFixture();
  const result=await promoteRequiredWorkflow(f,M,async()=>{},f.record,{...compare,beforeWrite:async()=>false});
  expect(result).toMatchObject({status:'DEFERRED',sha:P,controllerSha:M});
  await result.verifyCurrent();
  expect(f.writes).toBe(0);
});
it('unmergeable concurrent rule change records before/after and stops; moved main cannot write',async()=>{
  const {promoteRequiredWorkflow}=await module(),f=rulesFixture('external');
  await expect(promoteRequiredWorkflow(f,M,async()=>{},f.record,compare)).rejects.toThrow('EXTERNAL_RULE_CHANGE');expect(f.writes).toBe(1);
  const other=rulesFixture();await expect(promoteRequiredWorkflow(other,M,async()=>{throw Error('MAIN_MOVED');},other.record,compare)).rejects.toThrow('MAIN_MOVED');expect(other.writes).toBe(0);
});
it('already adopted source is a read-only NOP',async()=>{
  const f=rulesFixture();shaBinding(f.current).sha=M;expect(await (await module()).promoteRequiredWorkflow(f,M,async()=>{},f.record)).toMatchObject({status:'ALREADY_ADOPTED',sha:M});expect(f.writes).toBe(0);
});
it.each(['success','lost','conflict','changed','first security adoption'])('template tags are create-only, exact commit bound and recover lost responses: %s',async mode=>{
  const refs:any={'refs/tags/v1.0.0':P},plan={status:'CREATE',commit:M,tag:'v1.0.1',tags:{...refs}};
  let writes=0;const io={request:async(method:string,url:string,body:any)=>{
    if(url.endsWith('matching-refs/tags/'))return {status:200,value:[
      {ref:'refs/tags/controller-v1000',object:{sha:P,type:'commit'}},
      ...Object.entries(refs).map(([ref,sha])=>({ref,object:{sha,type:'commit'}})),
    ]};
    if(method==='GET'){const value=refs['refs/tags/v1.0.1'];return value?{status:200,value:{ref:'refs/tags/v1.0.1',object:{type:'commit',sha:value}}}:{status:404};}
    expect(method).toBe('POST');expect(body).toEqual({ref:'refs/tags/v1.0.1',sha:M});writes++;refs[body.ref]=M;
    if(mode==='lost')throw Error('lost');return {status:201};
  }};
  if(mode==='conflict'){refs['refs/tags/v1.0.1']=T;plan.tags={...refs};}
  if(mode==='changed')refs['refs/tags/v2.0.0']=T;
  const api=await module();
  const execute=api.publishTemplateTag(io,{...plan,independentSecurityAdoption:mode==='first security adoption'},async()=>{},async()=>{});
  if(['conflict','changed'].includes(mode)){await expect(execute).rejects.toThrow('PROMOTION_');expect(writes).toBe(0);}
  else if(mode==='first security adoption'){
    const records:unknown[]=[];
    await api.wakePublishedTemplate(io,await execute,async()=>{},async(value:unknown)=>records.push(value));
    expect(records).toEqual([{kind:'template-wake',status:'INDEPENDENT_SECURITY_ADOPTION',tag:'v1.0.1',commit:M}]);
    expect(writes).toBe(1);
    for (const status of ['UNCHANGED','CREATE']) {
      const retry=await api.publishTemplateTag(io,{...plan,status,tags:{...refs},independentSecurityAdoption:true},async()=>{},async()=>{});
      expect(retry.status).toBe('ALREADY_PUBLISHED');
      const recovered:unknown[]=[];
      await api.wakePublishedTemplate(io,retry,async()=>{},async(value:unknown)=>recovered.push(value));
      expect(recovered).toEqual(records);
      expect(writes).toBe(1);
    }
  }else {expect(await execute).toEqual({status:'PUBLISHED',tag:'v1.0.1'});expect(writes).toBe(1);}
});
it('uses the independent Governance App, one repository, exact permissions and revokes on failure',async()=>{
  const {withGovernanceCredential}=await module(),privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}),calls:string[]=[];
  const permissions={organization_administration:'write',contents:'write',metadata:'read'};
  const transport=async(url:string,init:any)=>{
    const p=new URL(url).pathname;calls.push(init.method+' '+p);
    const data=p==='/app'?{id:765,slug:'splrad-governance'}:p==='/orgs/splrad/installation'?{id:99,app_id:765,account:{id:302208797}}:
      p==='/app/installations/99/access_tokens'?{token:'fixture',permissions}:p==='/installation/repositories'?{total_count:1,repositories:[{id:1296724484,full_name:'splrad/steward'}]}:null;
    if(p.endsWith('/access_tokens'))expect(JSON.parse(init.body)).toEqual({repository_ids:[1296724484],permissions});
    return p==='/installation/token'?new Response(null,{status:204}):new Response(JSON.stringify(data),{status:p.endsWith('/access_tokens')?201:200,headers:{'content-type':'application/json'}});
  };
  await expect(withGovernanceCredential({GOVERNANCE_APP_ID:'765',GOVERNANCE_APP_PRIVATE_KEY:privateKey},async()=>{throw Error('business failure');},transport)).rejects.toThrow('business failure');
  expect(calls.at(-1)).toBe('DELETE /installation/token');
});
it('records a journal API failure and cleanup failure without masking the first error',async()=>{
  const {withGovernanceCredential,recordPromotionFailure}=await module();
  const privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
  const calls:string[]=[],records:unknown[]=[];
  const record=async(value:unknown)=>{records.push(value);};
  const transport:typeof fetch=async(input,init)=>{
    const path=new URL(String(input)).pathname;
    const method=init?.method;
    const token=new Headers(init?.headers).get('authorization');
    calls.push(method+' '+path);
    if(path==='/app')return Response.json({id:765,slug:'splrad-governance'});
    if(path==='/orgs/splrad/installation')return Response.json({id:99,app_id:765,account:{id:302208797}});
    if(path.endsWith('/access_tokens')){
      const request=JSON.parse(String(init?.body));
      return request.repository_ids[0]===1447987054
        ?Response.json({message:'untrusted API response body'},{status:502})
        :Response.json({token:'fixture-controller',permissions:request.permissions},{status:201});
    }
    if(path==='/installation/repositories')return Response.json({total_count:1,repositories:[{id:1296724484,full_name:'splrad/steward'}]});
    if(path==='/installation/token'){
      expect(token).toBe('token fixture-controller');
      return Response.json({message:'another untrusted message'},{status:503});
    }
    throw Error('unregistered fixture');
  };
  const run=async()=>{
    try {
      await withGovernanceCredential({GOVERNANCE_APP_ID:'765',GOVERNANCE_APP_PRIVATE_KEY:privateKey},
        async(_io:unknown,withJournal:(work:unknown)=>Promise<unknown>)=>withJournal(vi.fn()),transport,record);
    }catch(error){await recordPromotionFailure(error,record);}
  };
  await expect(run()).rejects.toThrow('PROMOTION_UNAVAILABLE');
  expect(records).toEqual([
    {kind:'stage-failure',stage:'journal-token',errorKind:'HTTP',httpStatus:502},
    {kind:'stage-failure',stage:'controller-token-revoke',errorKind:'HTTP',httpStatus:503},
    {kind:'failure',code:'PROMOTION_UNAVAILABLE'}
  ]);
  expect(calls.filter(call=>call.startsWith('POST '))).toHaveLength(2);
  expect(calls.filter(call=>call.startsWith('DELETE '))).toHaveLength(1);
});
it('authenticates the shipped bot identity lookup when the anonymous IP bucket is exhausted',async()=>{
  const {promotionTransport}=await module();
  const {nativeReleaseApp}=await import(pathToFileURL(resolve('packages/runner/dist/index.js')).href);
  const {officialCandidateApp,candidateDiagnostic}=await import(pathToFileURL(resolve('scripts/official-candidate-event.mjs')).href);
  const privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
  const workflowAuthorization='Bearer workflow-read-fixture';
  const calls:string[]=[];
  let botReadLimited=false;
  const transport:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    const route=decodeURIComponent(url.pathname);
    const authorization=new Headers(init?.headers).get('authorization');
    calls.push(route);
    if(route==='/users/splrad-steward[bot]'&&url.origin==='https://api.github.com'){
      if(!authorization)return Response.json({message:'API rate limit exceeded'},{status:403});
      expect(authorization).toBe(workflowAuthorization);
      expect(init?.redirect).toBe('error');
      if(botReadLimited)return Response.json({message:'untrusted API detail'},{status:403,headers:{
        'x-ratelimit-remaining':'0','x-ratelimit-reset':'1795488000','retry-after':'61',
      }});
      return Response.json({id:301115370,type:'Bot'});
    }
    expect(authorization).not.toBe(workflowAuthorization);
    if(route==='/app')return Response.json({id:4243096,client_id:'Iv23liuSr0qd4WLJdZhH',slug:'splrad-steward'});
    if(route==='/orgs/splrad/installation')return Response.json({id:99,app_id:4243096,account:{id:302208797}});
    return Response.json({});
  };
  await expect(nativeReleaseApp(privateKey,transport)).rejects.toMatchObject({status:403});
  const authenticatedTransport=promotionTransport(transport,vi.fn(),'workflow-read-fixture');
  expect((await nativeReleaseApp(privateKey,authenticatedTransport)).appBotId).toBe(301115370);
  const env={STEWARD_CENTRAL_TOKEN:'workflow-read-fixture',STEWARD_APP_PRIVATE_KEY:privateKey};
  expect((await officialCandidateApp(env,transport)).appBotId).toBe(301115370);
  botReadLimited=true;
  await expect(officialCandidateApp(env,transport)).rejects.toMatchObject({status:403,candidateOperation:'app_bot_identity'});
  const diagnostic=await officialCandidateApp(env,transport).catch((error:unknown)=>candidateDiagnostic(error,'identify'));
  expect(diagnostic).toBe('OFFICIAL_CANDIDATE_STOPPED stage=identify operation=app_bot_identity status=403 rate_limit_remaining=0 rate_limit_reset=1795488000 retry_after_s=61');
  await authenticatedTransport('https://example.invalid/users/splrad-steward%5Bbot%5D',{method:'GET'});
  await authenticatedTransport('https://api.github.com/users/human-account',{method:'GET'});
  expect(calls.filter(path=>path.endsWith('/access_tokens'))).toEqual([]);
});
it.each([
  ['GET',502,2],['GET',503,2],['GET',504,2],['GET',403,1],['GET',429,1],['GET',404,1],
  ['POST',502,1],['PATCH',502,1],['PUT',502,1],['DELETE',502,1]
])('retries only a transient read, once (%s %s)',async(method,status,calls)=>{
  const {promotionTransport}=await module();
  const record=vi.fn();
  const fetcher=vi.fn(async()=>Response.json({message:'fixture'}, {status}));
  const response=await promotionTransport(fetcher,record)('https://api.github.com/repos/example/repository',{method});
  expect(response.status).toBe(status);
  expect(fetcher).toHaveBeenCalledTimes(calls);
  expect(record.mock.calls).toEqual(calls===2?[[{kind:'read-retry',httpStatus:status,delayMs:0}]]:[]);
});
it('recovers a transient journal read and defers a server window beyond the retry bound',async()=>{
  const {promotionTransport,promotionIO}=await module();
  const {validatorJournal}=await import(pathToFileURL(resolve('scripts/validator-revalidation.mjs')).href);
  const journal={schema:1,previous:'a'.repeat(40),validator:'b'.repeat(40),phase:'observe',pulls:[]};
  const original=vi.fn().mockResolvedValue(Response.json({}, {status:503}));
  const id='read-only-test-fixture';
  await expect(validatorJournal(promotionIO(id,original)).load()).rejects.toThrow('JOURNAL_READ');
  expect(original).toHaveBeenCalledTimes(1);
  const fetcher=vi.fn().mockResolvedValueOnce(Response.json({}, {status:503}))
    .mockResolvedValueOnce(Response.json({name:'STEWARD_VALIDATOR_REVALIDATION',value:JSON.stringify(journal)}));
  const record=vi.fn();
  await expect(validatorJournal(promotionIO(id,promotionTransport(fetcher,record))).load()).resolves.toEqual(journal);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(record).toHaveBeenCalledWith({kind:'read-retry',httpStatus:503,delayMs:0});
  fetcher.mockReset();
  fetcher.mockResolvedValue(Response.json({}, {status:503,headers:{'retry-after':'60'}}));
  await expect(validatorJournal(promotionIO(id,promotionTransport(fetcher,record))).load())
    .rejects.toMatchObject({message:'VALIDATOR_REVALIDATION_JOURNAL_READ',status:503});
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it.each(['seconds','date'])('waits for a short Retry-After expressed as %s',async(kind)=>{
  const {promotionTransport}=await module();
  const now=Date.UTC(2026,10,23,0);
  const original=vi.spyOn(Date,'now').mockReturnValue(now);
  try{
    const header=kind==='seconds'?'1':new Date(now+1000).toUTCString();
    const fetcher=vi.fn().mockResolvedValueOnce(Response.json({}, {status:503,headers:{'retry-after':header}}))
      .mockResolvedValueOnce(Response.json({}));
    const record=vi.fn();
    const start=performance.now();
    const result=await promotionTransport(fetcher,record)('https://api.github.com/example',{method:'GET'});
    expect(result.status).toBe(200);
    expect(performance.now()-start).toBeGreaterThanOrEqual(950);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]![1].signal).toBe(fetcher.mock.calls[1]![1].signal);
    expect(record).toHaveBeenCalledWith({kind:'read-retry',httpStatus:503,delayMs:1000});
  }finally{original.mockRestore();}
});
it('does not send the second GET when Retry-After outlasts the request signal',async()=>{
  const {promotionTransport}=await module();
  const fetcher=vi.fn().mockResolvedValue(Response.json({}, {status:503,headers:{'retry-after':'1'}}));
  const record=vi.fn();
  await expect(promotionTransport(fetcher,record)('https://api.github.com/example',
    {method:'GET',signal:AbortSignal.timeout(30)})).rejects.toMatchObject({name:'AbortError'});
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(record).not.toHaveBeenCalled();
});
it('reports a journal write response only when readback cannot confirm the mutation',async()=>{
  const {validatorJournal,epoch}=await import(pathToFileURL(resolve('scripts/validator-revalidation.mjs')).href);
  for(const persisted of [false,true]){
    let stored:string|null=null;
    const methods:string[]=[];
    const writer=validatorJournal({request:async(method:string,_path:string,body?:{value:string})=>{
      methods.push(method);
      if(method==='POST'){
        if(persisted)stored=body!.value;
        return {status:409};
      }
      return stored===null?{status:404}:{status:200,value:{name:'STEWARD_VALIDATOR_REVALIDATION',value:stored}};
    }});
    await writer.load();
    const result=writer.save(epoch('a'.repeat(40),'b'.repeat(40)));
    if(persisted)await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({message:'VALIDATOR_REVALIDATION_JOURNAL_WRITE',status:409});
    expect(methods).toEqual(['GET','GET','POST','GET']);
  }
});
it('wires trusted native validation and serialized promotion without upstream artifacts or caches',async()=>{
  const {validationJobNames}=await module(),native=YAML.parse(await readFile('.github/workflows/pr-validation-native.yml','utf8'));
  expect(validationJobNames(native)).toEqual(['Validation scope','Product CI evidence','Governance scans','Dependency review','Documentation links','SPLRAD Validation']);expect(JSON.stringify(native)).not.toMatch(/PRIVATE_KEY|environment|secrets\./);
  for(const [jobName,consumer] of [['governance','validation-governance.mjs'],['dependency','validation-private-dependencies.mjs']]){
    const steps=native.jobs[jobName!].steps;
    const checkout=steps.find((step:any)=>step.with?.path==='policy');
    expect(checkout.with).toMatchObject({repository:'${{ job.workflow_repository }}',ref:'${{ job.workflow_sha }}','fetch-depth':0});
    expect(steps.findIndex((step:any)=>step.run?.includes(consumer))).toBeGreaterThan(steps.indexOf(checkout));
  }
  const promote=YAML.parse(await readFile('.github/workflows/governance-promotion.yml','utf8')),bootstrap=YAML.parse(await readFile('.github/workflows/sync-managed.yml','utf8'));
  expect(promote.on.workflow_run).toEqual({workflows:['SPLRAD Steward / Native Validation'],types:['completed'],branches:['main']});
  expect(promote.on.schedule).toEqual([{cron:'37 9 * * *',timezone:'Asia/Shanghai'}]);expect(promote.jobs.promote.concurrency).toEqual(bootstrap.jobs.bootstrap.concurrency);
  expect(JSON.stringify(promote)).not.toMatch(/actions\/cache/);
  const receivers = [];
  for (const [name, job] of Object.entries(promote.jobs) as [string, any][]) {
    for (const step of job.steps) {
      if (!step.uses?.startsWith('actions/download-artifact@')) continue;
      receivers.push(name);
      expect(step.with).toEqual({'artifact-ids':'${{ needs.worker-build.outputs.artifact }}',
        path:'${{ runner.temp }}/promoted-worker','merge-multiple':true,'digest-mismatch':'error'});
    }
  }
  expect(receivers.sort()).toEqual(['worker-observe','worker-production']);
  const build = promote.jobs['worker-build'], observe = promote.jobs['worker-observe'], deploy = promote.jobs['worker-production'];
  expect(build.needs).toBe('promote'); expect(build.if).toBe("needs.promote.outputs.eligible == 'true'");
  expect(build.environment).toBeUndefined(); expect(observe.environment.name).toBe('steward-production-observer');
  expect(deploy.needs).toEqual(['worker-build','worker-observe']);
  expect(deploy.if).toBe("needs.worker-observe.outputs.changed == 'true'");
  expect(deploy.environment.name).toBe('steward-automation');
  expect(observe.outputs.allocation).toBe('${{ steps.compare.outputs.allocation }}');
  expect(deploy.steps.at(-1).env.STEWARD_OBSERVED_ALLOCATION).toBe('${{ needs.worker-observe.outputs.allocation }}');
  expect(deploy.concurrency).toMatchObject({group:'steward-production-worker-release','cancel-in-progress':false});
  expect(deploy.steps.at(-1).env.CLOUDFLARE_API_TOKEN).toBe('${{ secrets.CLOUDFLARE_WORKER_DEPLOY_TOKEN }}');
  expect(promote.jobs.promote.steps.filter((s:any)=>s.env?.GOVERNANCE_APP_PRIVATE_KEY)).toHaveLength(1);
  const preflight=promote.jobs.promote.steps.find((s:any)=>s.id==='source'),write=promote.jobs.promote.steps.find((s:any)=>s.env?.GOVERNANCE_APP_PRIVATE_KEY);
  expect(preflight.run).toBe('node scripts/governance-promotion.mjs --check-source');
  expect(JSON.stringify(preflight)).not.toMatch(/PRIVATE_KEY|secrets\./);
  expect(write.if).toBe("steps.source.outputs.eligible == 'true'");
  expect(promote.jobs.promote.steps.indexOf(preflight)).toBeLessThan(promote.jobs.promote.steps.indexOf(write));
});

it.each(['eligible','failed','moved','private-key','forged-preflight','transient','unavailable'])('preflight stays read-only and privileged entry independently verifies native facts: %s',async mode=>{
  const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
  const directory=await mkdtemp(join(tmpdir(),'promotion-preflight-'));
  try {
    const api=await module(),f=source(),definition=YAML.parse(await readFile('.github/workflows/pr-validation-native.yml','utf8'));
    f.jobs.splice(0,f.jobs.length,...api.validationJobNames(definition).map((name:string,i:number)=>({id:100+i,run_id:12,run_attempt:2,head_sha:M,name,status:'completed',conclusion:'success'})));
    const env:any={GITHUB_REPOSITORY:'splrad/steward',GITHUB_REPOSITORY_ID:'1296724484',GITHUB_REF:'refs/heads/main',STEWARD_CONTROLLER_SHA:M,GITHUB_RUN_ID:'50',GITHUB_EVENT_NAME:'workflow_run',SOURCE_VALIDATION_RUN_ID:'12',NATIVE_VALIDATION_WORKFLOW_ID:'5',GITHUB_TOKEN:'read-only-fixture',GITHUB_OUTPUT:join(directory,'output'),PROMOTION_EVIDENCE_DIRECTORY:directory};
    let mainReads=0;
    const transport=async(url:string,init:any)=>{
      expect(init.method).toBe('GET');
      const u=new URL(url);
      if(u.pathname.endsWith('/commits/main')){
        mainReads++;
        if(mode==='unavailable'||mode==='transient'&&mainReads===1)return Response.json({}, {status:503});
      }
      const r=await f.request(init.method,u.pathname+u.search);
      return Response.json(r.value,{status:r.status});
    };
    const events=async()=>(await readFile(join(directory,'observations.jsonl'),'utf8')).trim()
      .split('\n').map(line=>JSON.parse(line));
    const retry={kind:'read-retry',httpStatus:503,delayMs:0};
    if(mode==='failed')f.run.conclusion='failure';if(['moved','forged-preflight'].includes(mode))f.main=T;
    if(mode==='private-key'){
      env.GOVERNANCE_APP_PRIVATE_KEY='must-not-enter-preflight';
      await expect(api.preflight(env,transport)).rejects.toThrow('PREFLIGHT_PRIVILEGE');expect(f.calls).toEqual([]);return;
    }
    if(mode==='forged-preflight'){
      await writeFile(join(directory,'source-preflight.json'),JSON.stringify({status:'ELIGIBLE',sha:M}));
      await api.main({...env,GOVERNANCE_APP_PRIVATE_KEY:'must-not-be-used'},transport);
      expect(await readFile(join(directory,'observations.jsonl'),'utf8')).toContain('STALE');
      expect(f.calls.every(c=>c.startsWith('GET '))).toBe(true);return;
    }
    if(mode==='unavailable'){
      await expect(api.preflight(env,transport)).rejects.toThrow('PROMOTION_NATIVE_READ_503');
      expect(mainReads).toBe(2);
      expect(await events()).toEqual([
        retry,{kind:'stage-failure',stage:'source-preflight',errorKind:'HTTP',httpStatus:503},
        {kind:'failure',code:'PROMOTION_NATIVE_READ_503'}
      ]);
      await expect(readFile(env.GITHUB_OUTPUT,'utf8')).rejects.toHaveProperty('code','ENOENT');
      return;
    }
    const result=await api.preflight(env,transport);
    expect(result.status).toBe(mode==='failed'?'WAITING_VALIDATION':mode==='moved'?'STALE':'ELIGIBLE');
    if(mode==='transient'){
      expect(mainReads).toBe(3); // one recovery and the existing final main readback
      expect(await events()).toEqual([retry]);
    }
    expect(await readFile(env.GITHUB_OUTPUT,'utf8')).toBe(`eligible=${mode==='eligible'||mode==='transient'}\n`);
    expect(JSON.parse(await readFile(join(directory,'source-preflight.json'),'utf8'))).toEqual(result);
  }finally{await rm(directory, temporaryDirectoryCleanup);}
});
it('preserves failed HTTP status at both controller protection and validator read boundaries',async()=>{
  const {assertSourceProtection}=await import(pathToFileURL(resolve('scripts/controller-source.mjs')).href);
  const {promoteRequiredWorkflow}=await module();
  const io={request:async(method:string)=>{
    expect(method).toBe('GET');
    return {status:503,value:{}};
  }};
  await expect(assertSourceProtection(io,765)).rejects.toMatchObject({
    message:'CONTROLLER_SOURCE_READ_UNCONFIRMED',status:503
  });
  await expect(promoteRequiredWorkflow(io,M,vi.fn(),vi.fn(),compare)).rejects.toMatchObject({
    message:'PROMOTION_NATIVE_READ_503',status:503
  });
});
it('publishes one fixed template wake only after a new tag; unknown responses never retry',async()=>{
  const {wakePublishedTemplate}=await module();
  for(const status of ['UNCHANGED','ALREADY_PUBLISHED']){
    let writes=0;await wakePublishedTemplate({request:async()=>{writes++;}},{status},async()=>{},async()=>{});expect(writes).toBe(0);
  }
  const calls:any[]=[],records:any[]=[];let checked=0;
  await wakePublishedTemplate({request:async(...args:any[])=>{calls.push(args);return {status:204};}},{status:'PUBLISHED'},async()=>{checked++;},async(value:any)=>records.push(value));
  expect(checked).toBe(1);expect(calls).toEqual([['POST','/repos/splrad/steward/dispatches',{event_type:'steward-template-event',client_payload:{schemaVersion:1}}]]);
  expect(records).toEqual([{kind:'template-wake',status:'ACCEPTED'}]);
  let attempts=0;await expect(wakePublishedTemplate({request:async()=>{attempts++;throw Error('lost');}},{status:'PUBLISHED'},async()=>{},async()=>{})).rejects.toThrow('lost');expect(attempts).toBe(1);
  await expect(wakePublishedTemplate({request:async()=>{throw Error('must not write');}},{status:'PUBLISHED'},async()=>{throw Error('main moved');},async()=>{})).rejects.toThrow('main moved');
});

it.each(['CONTROLLER_SOURCE_TAG_COLLISION','CONTROLLER_SOURCE_NOT_DESCENDANT','CONTROLLER_SOURCE_WRITE_UNCONFIRMED','NATIVE_RULE_PARAMETERS_VALUE'])('preserves safe promotion failure evidence: %s',async code=>{
  const {recordPromotionFailure}=await module(),records:unknown[]=[];
  await expect(recordPromotionFailure(Error(code),async(value:unknown)=>records.push(value))).rejects.toThrow(code);
  expect(records).toEqual([{kind:'failure',code}]);
});
it('does not include arbitrary exception content in failure evidence',async()=>{
  const {recordPromotionFailure}=await module(),records:unknown[]=[];
  await expect(recordPromotionFailure(Error('private transport details'),async(value:unknown)=>records.push(value))).rejects.toThrow('PROMOTION_UNAVAILABLE');
  expect(records).toEqual([{kind:'failure',code:'PROMOTION_UNAVAILABLE'}]);
});

it('stops before writing when the default-branch protection changes',async()=>{
  const f=rulesFixture('pre-change');
  await expect((await module()).promoteRequiredWorkflow(f,M,async()=>{},f.record,compare)).rejects.toThrow('TARGET_PROTECTION_CHANGED');
  expect(f.writes).toBe(0);
});
it.each(['before tag write','after tag write'])('checks the adopted default-branch protection during publication: %s',async when=>{
  const {promoteRequiredWorkflow,publishTemplateTag}=await module();
  const f=rulesFixture();
  const {verifyCurrent}=await promoteRequiredWorkflow(f,M,async()=>{},f.record,compare);
  const plan={status:'CREATE',commit:M,tag:'v1.0.1',tags:{}};
  const tagRef={ref:'refs/tags/v1.0.1',object:{type:'commit',sha:M}};
  const writes:string[]=[];
  const io={async request(method:string,path:string){
    if(path.endsWith('/git/matching-refs/tags/'))return {status:200,value:writes.length?[tagRef]:[]};
    if(path.endsWith('/git/ref/tags/v1.0.1')){
      if(when==='before tag write')f.current.name='concurrent edit';
      return writes.length?{status:200,value:tagRef}:{status:404};
    }
    expect(method).toBe('POST');
    writes.push(path);
    shaBinding(f.current).sha=T;
    return {status:201,value:tagRef};
  }};
  const checkPublication=async()=>{
    await publishTemplateTag(io,plan,verifyCurrent,f.record);
    await verifyCurrent();
  };
  await expect(checkPublication())
    .rejects.toThrow(when==='before tag write'?'TARGET_PROTECTION_CHANGED':'TARGET_READBACK');
  expect(writes).toEqual(when==='before tag write'?[]:['/repos/splrad/steward/git/refs']);
});
it.each(['sha','protection'])('rejects default-branch drift during final evidence recording: %s',async kind=>{
  const f=rulesFixture();
  const record=async(value:any)=>{
    await f.record(value);
    if(value.kind!=='workflow-target-final')return;
    if(kind==='sha')shaBinding(f.current).sha=T;
    else f.current.name='concurrent final edit';
  };
  await expect((await module()).promoteRequiredWorkflow(f,M,async()=>{},record,compare))
    .rejects.toThrow(kind==='sha'?'TARGET_READBACK':'TARGET_PROTECTION_CHANGED');
});
