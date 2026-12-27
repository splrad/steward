import { temporaryDirectoryCleanup } from './test/temporary-directory.ts';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {discoverPulls,epoch,reconcileValidators,validatorJournal} from './validator-revalidation.mjs';
import {compareValidatorSources} from './validator-source.mjs';
import {validationController} from './validation-input.mjs';
import {validatorPath} from './required-workflow-binding.mjs';
import {promotionIO} from './governance-promotion.mjs';
import {nativeReleaseApp} from '../packages/runner/dist/index.js';

const previous='a'.repeat(40),validator='b'.repeat(40),head='c'.repeat(40),bot=301115370;
const repo={id:44,full_name:'splrad/private-product',default_branch:'main'};
const path='/repos/'+repo.full_name;
const binding=(sha=validator)=>({ruleset_id:18883080,ruleset_source:'splrad',ruleset_source_type:'Organization',
  type:'workflows',parameters:{workflows:[{repository_id:1296724484,path:validatorPath,sha}]}});
const clone=structuredClone;

test('the shipped App bundle mints and revokes only the target repository revalidation credential',async()=>{
  const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
  const scopes=[],requests=[];
  const app=await nativeReleaseApp(key,async(input,init)=>{
    const path=new URL(input).pathname;
    requests.push(init.method+' '+path);
    if(path==='/app')return Response.json({id:4243096,client_id:'Iv23liuSr0qd4WLJdZhH',slug:'splrad-steward'});
    if(path==='/orgs/splrad/installation')return Response.json({id:123,app_id:4243096,account:{id:302208797}});
    if(path==='/users/splrad-steward%5Bbot%5D'||path==='/users/splrad-steward[bot]')return Response.json({id:bot,type:'Bot'});
    if(path.endsWith('/access_tokens')){
      const scope=JSON.parse(init.body);scopes.push(scope);
      return Response.json({token:'fixture-validator',expires_at:new Date(Date.now()+3600000).toISOString(),permissions:scope.permissions},{status:201});
    }
    if(path==='/installation/repositories')return Response.json({total_count:1,repositories:[{id:scopes.at(-1).repository_ids[0]}]});
    if(path==='/installation/token')return new Response(null,{status:204});
    assert.fail(path);
  });
  assert.equal(await app.forRepository(repo.id,async token=>token,'validator-revalidation'),'fixture-validator');
  // Replay a workflow file changed on both sides using the distributed issuer,
  // real REST adapter and the same writer purpose used by promotion.
  const f=fixture(),requestsToUpdate=[];
  f.pr.user={id:49699333};
  f.pr.head.ref='dependabot/github_actions/jdx/mise-action';
  f.io.withBranchWriter=op=>app.forRepository(repo.id,token=>op(promotionIO(token,async(input,init)=>{
    const url=new URL(input);
    const compared=comparison(init.method,url.pathname+url.search,'d'.repeat(40),previous);
    if(compared)return Response.json(compared.value);
    assert.equal(url.pathname,path+'/pulls/32/update-branch');
    assert.equal(init.method,'PUT');
    requestsToUpdate.push(JSON.parse(init.body));
    return scopes.at(-1).permissions.workflows==='write'
      ?Response.json({},{status:202})
      :Response.json({message:'Workflow write denied'},{status:403});
  })),'dependency-branch');
  assert.equal((await f.run()).pulls[0].reason,'synchronize');
  assert.deepEqual(requestsToUpdate,[{expected_head_sha:head}]);
  f.pr.head.sha='e'.repeat(40);
  f.addRun(78,validator,'completed','success');
  assert.equal((await f.run()).pulls.at(-1).run.job,780);
  assert.equal(requestsToUpdate.length,1);
  await app.forRepository(1447987054,async()=>{},'registration-write');
  assert.deepEqual(scopes,[
    {repository_ids:[repo.id],permissions:{metadata:'read',pull_requests:'write',actions:'read'}},
    {repository_ids:[repo.id],permissions:{metadata:'read',contents:'write',pull_requests:'write',workflows:'write'}},
    {repository_ids:[1447987054],permissions:{metadata:'read',contents:'write',pull_requests:'write'}},
  ]);
  assert.equal(requests.filter(x=>x==='DELETE /installation/token').length,3);
});

function fixture() {
  const state=epoch(previous,validator),changes=[],records=[],events=[],runs=[],files={},jobs=[];
  const pr={id:320,node_id:'PR_fixture',number:32,state:'open',draft:false,merged:false,mergeable:true,mergeable_state:'clean',title:'Existing policy PR',
    base:{ref:'main',repo},head:{ref:'author/policy-change',repo,sha:head},body:'User content'};
  const actor={id:bot};
  let value=null,mergeQueueReads=0,runtime={mergeQueue:false,crashAfterClose:false,crashAfterReopen:false};
  const io={async request(method,url,body){
    const u=new URL(url,'https://api.github.com'),route=u.pathname;
    if(route.includes('/actions/variables')) {
      assert.ok(route.startsWith('/repos/splrad/steward-settings/'));
      if(method!=='GET'){value=body.value;return {status:method==='POST'?201:204};}
      return value===null?{status:404}:{status:200,value:{name:'STEWARD_VALIDATOR_REVALIDATION',value}};
    }
    if(method==='PATCH'){
      assert.equal(route,path+'/pulls/32');
      assert.deepEqual(Object.keys(body),['state']);
      assert.notEqual(pr.state,body.state);
      if(body.state==='closed'&&runtime.loseClose)throw Error('close response not observed');
      changes.push(body.state);pr.state=body.state;
      events.push({id:events.length+1,event:pr.state==='closed'?'closed':'reopened',actor});
      return {status:200,value:clone(pr)};
    }
    assert.equal(method,'GET');
    if(route===path+'/pulls/32') {
      if(runtime.crashAfterClose&&pr.state==='closed'||runtime.crashAfterReopen&&changes.at(-1)==='open')throw Error('process interrupted');
      if(value&&JSON.parse(value).pulls[0]?.closeRequest==='pending'&&pr.state==='open')runtime.beforeClose?.();
      return {status:200,value:clone(pr)};
    }
    if(route===path+'/rules/branches/main')return {status:200,value:[{ruleset_id:18883080,type:'pull_request',
      ruleset_source:'splrad',ruleset_source_type:'Organization'},binding(),{ruleset_id:10,type:'deletion'}]};
    if(route===path+'/pulls')return {status:200,value:pr.state==='open'?[clone(pr)]:[]};
    if(route===path+'/issues/32/events')return {status:200,value:clone(events)};
    if(route===path+'/actions/runs')return {status:200,value:{total_count:runs.length,workflow_runs:clone(runs)}};
    if(route.includes('/attempts/')&&route.endsWith('/jobs')){
      const runId=Number(route.split('/').at(-4));
      const selected=jobs.filter(job=>job.run_id===runId);
      return {status:200,value:{total_count:selected.length,jobs:clone(selected)}};
    }
    if(route.startsWith(path+'/actions/runs/'))return {status:200,value:clone(runs.find(run=>route.endsWith(String(run.id))))};
    throw Error('Unexpected fixture path '+route);
  },async graphql(query,{id}){
    if(query.includes('WorkflowRun'))return {node:{file:files[id]}};
    const isInMergeQueue=runtime.mergeQueue||++mergeQueueReads>=(runtime.queueOnRead??Infinity);
    return {node:{id,number:pr.number,headRefOid:pr.head.sha,isInMergeQueue}};
  }};
  const journal=validatorJournal(io),app={discover:async()=>[repo]},ioFor=async(id,op)=>{
    assert.equal(id,repo.id);return op(io);
  };
  const run=async({draining=false}={})=>{
    const restored=await journal.load();
    await reconcileValidators(restored??state,app,ioFor,journal,async()=>{},async row=>records.push(row),{draining,now:()=>runtime.now??Date.now()});
    return journal.load();
  };
  const addRun=(id,source,status,conclusion,title,attempt=1)=>{
    const run={id,node_id:'WFR_'+id,path:validatorPath,event:'pull_request',repository:repo,head_repository:pr.head.repo,
      head_sha:pr.head.sha,head_branch:pr.head.ref,pull_requests:[],status,conclusion,run_attempt:attempt,
      display_title:title??`Native validation PR 32 / ${pr.head.sha} / main`};
    if(conclusion==='success')jobs.push({id:id*10,run_id:id,run_attempt:attempt,head_sha:pr.head.sha,name:'SPLRAD Validation',status,conclusion});
    runs.push(run);files[run.node_id]={path:validatorPath,repositoryFileUrl:`https://github.com/splrad/steward/blob/${source}/${validatorPath}`};
    return run;
  };
  return {state,pr,changes,records,events,runtime,run,addRun,io,app,ioFor,journal,jobs};
}

test('an actual rule shape with no per-rule ID limits discovery and private records stay in the private journal', async()=>{
  const f=fixture();
  await discoverPulls(f.app,f.ioFor,f.state);
  assert.equal(f.state.pulls[0].head,head);
  assert.equal(f.state.pulls[0].status,'queued');
  f.addRun(5,previous,'completed','success');
  f.addRun(6,validator,'completed','success',`Native validation PR 31 / ${head} / main`);
  let result=await f.run();
  assert.equal(result.pulls[0].status,'reopened');
  assert.deepEqual(f.changes,['closed','open']);
  await f.run();
  assert.deepEqual(f.changes,['closed','open']);
  const active=f.addRun(7,validator,'in_progress',null);
  result=await f.run();
  assert.equal(result.pulls[0].status,'in_progress');
  active.status='completed';active.conclusion='success';active.run_attempt=2;
  f.jobs.push({id:71,run_id:7,run_attempt:1,head_sha:head,name:'SPLRAD Validation',status:'completed',conclusion:'success'});
  assert.equal((await f.run()).pulls[0].status,'in_progress');
  Object.assign(f.jobs.at(-1),{id:72,run_attempt:2});
  result=await f.run();
  assert.deepEqual(result.pulls[0].run,{id:7,attempt:2,source:validator,head,status:'completed',conclusion:'success',job:72});
  assert.deepEqual(f.changes,['closed','open']);
  assert.equal(f.pr.body,'User content');
  assert.doesNotMatch(JSON.stringify(f.records),/private-product|author\/policy-change|PR_fixture|"head"|"job"/);
});

test('keeps dependency updates open across retries and validates the synchronized head',async()=>{
  for(const id of [49699333,29139614]){
    const f=fixture();
    f.pr.user={id};
    f.addRun(80,previous,'completed','success');
    for(let i=0;i<2;i++){
      const entry=(await f.run()).pulls[0];
      assert.deepEqual([entry.status,entry.reason],['waiting','dependency-managed']);
    }
    f.pr.head.sha='e'.repeat(40);
    f.addRun(81,validator,'completed','success');
    const {pulls}=await f.run();
    assert.deepEqual(pulls.map(row=>row.status),['superseded','success']);
    assert.equal(pulls[1].run.head,f.pr.head.sha);
    assert.equal(pulls[1].run.job,810);
    assert.equal(f.pr.state,'open');
    assert.deepEqual(f.changes,[]);
  }
});

function comparison(method,url,current,ancestor,tip=head) {
  if(method!=='GET')return null;
  if(url===path+'/git/ref/heads/main')return {status:200,value:{ref:'refs/heads/main',object:{type:'commit',sha:current}}};
  if(url===path+'/compare/'+current+'...'+tip+'?per_page=1')return {status:200,value:{
    base_commit:{sha:current},merge_base_commit:{sha:ancestor}}};
  return null;
}

test('refreshes only the bound bot branch and accepts the new native run after a lost response',async()=>{
  for(const [id,prefix] of [[49699333,'dependabot/'],[29139614,'renovate/']]){
    const f=fixture(),next='e'.repeat(40),writes=[];
    f.pr.user={id};
    f.pr.head.ref=prefix+'dependency-update';
    f.runtime.now=1_000_000;
    let message='update';
    f.io.withBranchWriter=operation=>operation({
      request:async(method,path)=>{
        const compared=comparison(method,path,previous,previous,f.pr.head.sha);
        if(compared)return compared;
        assert.equal(method,'GET');
        assert.ok(path.endsWith('/commits/'+f.pr.head.sha));
        return {status:200,value:{sha:f.pr.head.sha,commit:{message},author:{id:bot}}};
      },
      graphql:async(_query,{input})=>{
        assert.deepEqual(input.branch,{repositoryNameWithOwner:repo.full_name,branchName:f.pr.head.ref});
        assert.equal(input.expectedHeadOid,head);
        assert.deepEqual(input.fileChanges,{});
        writes.push(input);
        message=input.message.headline;
        f.pr.head.sha=next;
        throw Error('lost write response');
      },
    });
    const lost=await f.run();
    assert.equal(lost.pulls[0].status,'superseded');
    assert.equal(lost.pulls[1].head,next);
    await f.run();
    f.runtime.now+=150_000;
    await f.run();
    assert.equal(writes.length,1);
    f.addRun(88,validator,'completed','success');
    assert.equal((await f.run()).pulls.at(-1).status,'success');
    assert.deepEqual(f.changes,[]);
  }
});

test('uses the live base for dependency updates even with loose required checks',async()=>{
  for(const mergeState of ['behind','blocked','clean']){
    const f=fixture(),updates=[],current='d'.repeat(40);
    f.pr.user={id:49699333};
    f.pr.head.ref='dependabot/npm';
    f.pr.base.sha=previous;
    f.pr.mergeable_state=mergeState;
    f.io.withBranchWriter=operation=>operation({request:async(method,url,body)=>{
      const compared=comparison(method,url,current,previous);
      if(compared)return compared;
      updates.push({method,url,body});
      return {status:202};
    }});
    assert.equal((await f.run()).pulls[0].reason,'synchronize');
    await f.run();
    assert.deepEqual(updates,[{method:'PUT',url:path+'/pulls/32/update-branch',body:{expected_head_sha:head}}]);
    assert.deepEqual(f.changes,[]);
  }
});

function behindFixture(respond) {
  const f=fixture(),updates=[];
  f.pr.user={id:49699333};
  f.pr.head.ref='dependabot/github_actions/jdx/mise-action';
  f.runtime.now=1_000_000;
  f.io.withBranchWriter=operation=>operation({request:async(method,url,body)=>{
    const compared=comparison(method,url,'d'.repeat(40),previous,f.pr.head.sha);
    if(compared)return compared;
    assert.equal(method,'PUT');
    assert.equal(url,path+'/pulls/32/update-branch');
    assert.equal(body.expected_head_sha,f.pr.head.sha);
    updates.push(body);
    return respond(f,updates.length);
  }});
  return {...f,updates};
}

test('a workflow refusal stays private and pending without stopping independent work',async()=>{
  const f=behindFixture(()=>({status:403,value:{message:'refusing to allow a GitHub App to update workflow private.yml without workflows permission'}}));
  const entry=(await f.run()).pulls[0];
  assert.equal(entry.status,'waiting');
  assert.equal(entry.failure.httpStatus,403);
  assert.equal(entry.failure.category,'permission');
  assert.equal(entry.failure.code,'VALIDATOR_REVALIDATION_UPDATE_BRANCH');
  assert.equal(f.updates.length,1);
  assert.doesNotMatch(JSON.stringify(f.records),/private|\.yml|dependabot|refusing/);
  assert.ok(f.records.some(row=>row.kind==='validator-revalidation-pull-error'&&row.httpStatus===403));
  f.addRun(92,validator,'completed','success');
  const recovered=(await f.run()).pulls[0];
  assert.equal(recovered.status,'success');
  assert.equal(recovered.failure,undefined);
});

test('a stale 422 is read back, tracks the new head and never repeats the mutation',async()=>{
  const f=behindFixture(f=>{f.pr.head.sha='e'.repeat(40);return {status:422};});
  const result=await f.run();
  assert.deepEqual(result.pulls.map(x=>x.status),['superseded','waiting']);
  assert.equal(f.updates.length,1);
});

test('short rate limit retries once after checking the current PR, head and native run',async()=>{
  for(const mode of ['success','queue','existing','exhausted']){
    const f=behindFixture((f,count)=>{
      if(count===2&&mode==='success')return {status:202};
      if(mode==='queue')f.runtime.mergeQueue=true;
      if(mode==='existing')f.addRun(93,validator,'in_progress',null);
      return {status:429,retryAfterMs:0};
    });
    const entry=(await f.run()).pulls[0];
    assert.equal(f.updates.length,['success','exhausted'].includes(mode)?2:1);
    if(mode==='success')assert.equal(entry.reason,'synchronize');
    if(mode==='existing')assert.equal(entry.status,'in_progress');
    if(mode==='exhausted')assert.equal(entry.failure.category,'rate-limit');
  }
});

test('ambiguous update, denial and long cooldowns do not replay the write blindly',async()=>{
  for(const [response,category] of [[{status:503},'server'],[{status:422},'validation'],[{status:403,retryAfterMs:600000},'rate-limit'],[null,'transport']]){
    const f=behindFixture(()=>{if(!response)throw Error('private response');return response;});
    const result=(await f.run()).pulls[0];
    assert.equal(result.failure.category,category);
    await f.run();
    assert.equal(f.updates.length,1);
    if(category==='rate-limit')assert.ok(result.notBefore>=f.runtime.now+600000);
    assert.doesNotMatch(JSON.stringify(f.records),/private/);
  }
});

test('the REST adapter preserves only bounded retry timing from GitHub response headers',async()=>{
  for(const [status,headers,expected] of [
    [403,{},undefined],[403,{'x-ratelimit-remaining':'0'},60000],
    [429,{'retry-after':'7'},7000],[503,{'retry-after':'invalid'},60000],
  ]){
    const io=promotionIO('fixture-only',async()=>Response.json({message:'private'},{status,headers}));
    const response=await io.request('PUT',path+'/pulls/32/update-branch',{expected_head_sha:head});
    assert.equal(response.status,status);
    assert.equal(response.retryAfterMs,expected);
  }
});

test('a blocked workflow update still permits another PR to finish in the same journal',async()=>{
  const f=behindFixture(()=>({status:403}));
  await discoverPulls(f.app,f.ioFor,f.state);
  f.state.pulls.push({...f.state.pulls[0],number:33});
  await f.journal.load();
  await f.journal.save(f.state);
  const original=f.io.request;
  f.io.request=async(method,url,...args)=>url===path+'/pulls/33'
    ?{status:200,value:{...f.pr,number:33,state:'closed',merged:true}}:original(method,url,...args);
  assert.deepEqual((await f.run()).pulls.map(row=>row.status),['waiting','superseded']);
  assert.equal(f.records.at(-1).deferred,1);
});

test('PR, run and base reads honor the full rate window across journal reloads',async()=>{
  for(const [stage,status] of [['pull',403],['run',429],['base',403],['readback',429],['queue',403]]){
    const f=behindFixture(()=>({status:422}));
    const request=f.io.request;
    const throttled={status,retryAfterMs:600000};
    let reads=0;
    f.io.request=async(method,url,...args)=>{
      if(url===path+'/pulls/32'){
        reads++;
        if(stage==='pull'||stage==='readback'&&f.updates.length)return throttled;
      }
      if(stage==='run'&&url.includes('/actions/runs?'))return throttled;
      return request(method,url,...args);
    };
    if(stage==='base')f.io.withBranchWriter=operation=>operation({request:async()=>throttled});
    if(stage==='queue')f.io.graphql=promotionIO('fixture-only',async()=>
      Response.json({message:'private'},{status,headers:{'retry-after':'600'}})).graphql;
    const entry=(await f.run()).pulls[0];
    const detail=stage==='readback'?entry.failure.readback:entry.failure;
    assert.equal(detail.category,'rate-limit',stage);
    assert.equal(detail.httpStatus,status);
    assert.equal(entry.notBefore,f.runtime.now+600000);
    const calls=reads;
    f.runtime.now+=599999;
    await f.run();
    assert.equal(reads,calls,stage);
    f.runtime.now++;
    await f.run();
    assert.ok(reads>calls);
  }
});

test('the final dependency queue check defers without a write on GraphQL failure',async()=>{
  const f=behindFixture(()=>({status:202}));
  const query=f.io.graphql;
  let calls=0;
  f.io.graphql=async(...args)=>{
    if(++calls===2)throw Object.assign(Error('private'),{status:429,retryAfterMs:600000});
    return query(...args);
  };
  const entry=(await f.run()).pulls[0];
  assert.equal(calls,2);
  assert.equal(entry.failure.code,'VALIDATOR_REVALIDATION_MERGE_READ');
  assert.equal(entry.notBefore,f.runtime.now+600000);
  assert.equal(f.updates.length,0);
  assert.equal(f.records.at(-1).deferred,1);
});

test('an unavailable initial event history defers before preparing a close',async()=>{
  const f=fixture(),request=f.io.request;
  f.io.request=async(method,url,...args)=>url.startsWith(path+'/issues/32/events?')
    ?{status:502}:request(method,url,...args);
  const entry=(await f.run()).pulls[0];
  assert.equal(entry.status,'queued');
  assert.equal(entry.failure.code,'VALIDATOR_REVALIDATION_EVENTS_READ');
  assert.equal(entry.failure.httpStatus,502);
  assert.deepEqual(f.changes,[]);
  assert.equal(f.records.at(-1).deferred,1);
});

test('a long service cooldown defers even the readback until GitHub permits it',async()=>{
  const f=behindFixture(()=>({status:503,retryAfterMs:600000}));
  let calls=0;
  const request=f.io.request;
  f.io.request=async(method,url,...args)=>{
    if(url===path+'/pulls/32'&&f.updates.length)calls++;
    return request(method,url,...args);
  };
  const entry=(await f.run()).pulls[0];
  assert.equal(entry.failure.category,'server');
  f.runtime.now+=599999;
  await f.run();
  assert.equal(calls,0);
  f.runtime.now++;
  f.addRun(94,validator,'completed','success');
  assert.equal((await f.run()).pulls[0].status,'success');
  assert.equal(calls,1);
  assert.equal(f.updates.length,1);
});

test('a deferred PR does not mask a journal or promotion guard failure',async()=>{
  for(const kind of ['guard','journal']){
    const f=behindFixture(()=>({status:403}));
    await discoverPulls(f.app,f.ioFor,f.state);
    await f.journal.load();
    await f.journal.save(f.state);
    if(kind==='journal')f.journal.save=async()=>{throw Error('JOURNAL_WRITE');};
    const guard=async()=>{if(kind==='guard')throw Error('MAIN_MOVED');};
    await assert.rejects(reconcileValidators(f.state,f.app,f.ioFor,f.journal,guard,async()=>{}),/PULLS_PENDING/);
    assert.equal(f.updates.length,kind==='guard'?0:1);
  }
});

test('a temporary service error with a changed head is not retried on the successor',async()=>{
  const f=behindFixture(f=>{f.pr.head.sha='e'.repeat(40);return {status:503,retryAfterMs:0};});
  const result=await f.run();
  assert.equal(f.updates.length,1);
  assert.deepEqual(result.pulls.map(row=>row.status),['superseded','waiting']);
});

test('a failed PR readback stays pending and retains the original write error',async()=>{
  const f=behindFixture(f=>{
    const original=f.io.request;
    f.io.request=async(method,url,...args)=>url===path+'/pulls/32'?{status:502}:original(method,url,...args);
    return {status:422};
  });
  assert.equal((await f.run()).pulls[0].failure.httpStatus,422);
  assert.deepEqual(f.records.filter(x=>x.kind==='validator-revalidation-pull-error').map(x=>x.httpStatus),[422,502]);
  assert.equal(f.records.at(-1).deferred,1);
});

test('an unreadable live base or comparison never triggers a commit or update',async()=>{
  for(const bad of ['ref','comparison']){
    const f=fixture(),writes=[];
    f.pr.user={id:49699333};
    f.pr.head.ref='dependabot/npm';
    f.io.withBranchWriter=operation=>operation({request:async(method,url)=>{
      if(method!=='GET')writes.push(method);
      if(bad==='ref'||url.includes('/compare/'))return {status:404};
      return comparison(method,url,previous,previous);
    },graphql:async()=>writes.push('commit')});
    assert.equal((await f.run()).pulls[0].failure.code,'VALIDATOR_REVALIDATION_BASE_READ');
    assert.deepEqual(writes,[]);
  }
});

test('leaves a fork, draft, merge queue and an existing validator run alone',async()=>{
  for(const kind of ['fork','draft','queue','run']){
    const f=fixture();
    f.pr.user={id:49699333};
    f.pr.head.ref='dependabot/npm';
    if(kind==='fork')f.pr.head.repo={...repo,id:45};
    if(kind==='draft')f.pr.draft=true;
    if(kind==='queue')f.runtime.mergeQueue=true;
    if(kind==='run')f.addRun(91,validator,'in_progress',null);
    await f.run();
    assert.deepEqual(f.changes,[]);
  }
});

test('recovers a dependency PR already closed by the previous validator during journal replay',async()=>{
  const f=fixture();
  f.runtime.crashAfterClose=true;
  await assert.rejects(f.run(),/PULLS_PENDING/);
  f.pr.user={id:49699333};
  f.runtime.crashAfterClose=false;
  assert.equal((await f.run({draining:true})).pulls[0].status,'reopened');
  await f.run();
  assert.deepEqual(f.changes,['closed','open']);
  assert.equal(f.pr.state,'open');
});

test('recovers an App close exactly once after loss of the close or reopen readback',async()=>{
  const f=fixture();
  f.runtime.crashAfterClose=true;
  await assert.rejects(f.run(),/PULLS_PENDING/);
  assert.equal((await f.journal.load()).pulls[0].status,'prepared');
  assert.deepEqual(f.changes,['closed']);
  f.runtime.crashAfterClose=false;f.runtime.crashAfterReopen=true;
  await assert.rejects(f.run(),/PULLS_PENDING/);
  f.runtime.crashAfterReopen=false;
  assert.equal((await f.run()).pulls[0].status,'reopened');
  assert.deepEqual(f.changes,['closed','open']);
});

test('a blocked recovery keeps the HTTP status and the original close marker',async()=>{
  const f=fixture();
  f.runtime.crashAfterClose=true;
  await assert.rejects(f.run(),/PULLS_PENDING/);
  const prior=await f.journal.load();
  assert.equal(prior.pulls[0].status,'prepared');
  const request=f.io.request;
  f.io.request=async(method,url,...args)=>url===path+'/pulls/32'
    ?{status:403,value:{message:'private refusal'}}:request(method,url,...args);
  await assert.rejects(f.run({draining:true}),/PULLS_PENDING/);
  const error=f.records.filter(x=>x.kind==='validator-revalidation-pull-error').at(-1);
  assert.deepEqual(error,{kind:'validator-revalidation-pull-error',code:'VALIDATOR_REVALIDATION_PULL_READ',httpStatus:403,category:'blocking'});
  assert.deepEqual(await f.journal.load(),prior);
  assert.deepEqual(f.changes,['closed']);
});

test('a later human close never authorizes an App reopen',async()=>{
  const f=fixture();f.runtime.crashAfterClose=true;
  await assert.rejects(f.run(),/PULLS_PENDING/);
  f.runtime.crashAfterClose=false;
  f.events.push({id:2,event:'reopened',actor:{id:102}},{id:3,event:'closed',actor:{id:102}});
  assert.equal((await f.run()).pulls[0].status,'manual');
  assert.deepEqual(f.changes,['closed']);
  assert.equal(f.pr.state,'closed');
});

test('retains an unconfirmed close during rotation and restores it after its native event appears',async()=>{
  const f=fixture();f.runtime.loseClose=true;
  let state=await f.run();
  assert.equal(f.pr.state,'open');
  assert.equal(state.pulls[0].closeRequest,'unknown');
  state=await f.run({draining:true});
  assert.equal(state.pulls[0].status,'prepared');
  assert.deepEqual(f.changes,[]);
  f.pr.state='closed';f.events.push({id:1,event:'closed',actor:{id:bot}});
  state=await f.run({draining:true});
  assert.equal(state.pulls[0].status,'reopened');
  assert.deepEqual(f.changes,['open']);
});

test('an advancing head retains its predecessor evidence and reconciles the native Run for the new head',async()=>{
  const f=fixture();
  f.addRun(10,validator,'in_progress',null);
  assert.equal((await f.run()).pulls[0].run.id,10);
  const newer='d'.repeat(40);
  f.pr.head.sha=newer;
  let state=await f.run();
  assert.deepEqual(state.pulls.map(entry=>[entry.head,entry.status]),[[head,'superseded'],[newer,'waiting']]);
  assert.equal(state.pulls[0].run.id,10);
  await f.run();
  assert.deepEqual(f.changes,[]);
  f.addRun(11,validator,'completed','success');
  state=await f.run();
  assert.equal(state.pulls[1].status,'success');
  assert.equal(state.pulls[1].run.head,newer);
  assert.equal(state.pulls[1].run.job,110);
  assert.deepEqual(f.changes,[]);
});

test('tracks the current open PR source tuple even when a ref or repository changes at the same SHA',async()=>{
  const f=fixture();
  f.addRun(20,validator,'in_progress',null);
  assert.equal((await f.run()).pulls[0].run.id,20);
  f.pr.head.ref='author/renamed';
  f.pr.head.repo={...repo,id:45};
  const replacement=f.addRun(21,validator,'in_progress',null);
  const state=await f.run();
  assert.deepEqual(state.pulls.map(x=>[x.head,x.headRef,x.headRepo,x.status,x.run.id]),[
    [head,'author/policy-change',repo.id,'superseded',20],
    [head,'author/renamed',45,'in_progress',replacement.id]
  ]);
  assert.deepEqual(f.changes,[]);
});

test('a head change while the App close is outstanding restores the PR and tracks the new validation',async()=>{
  const f=fixture();f.runtime.crashAfterClose=true;
  await assert.rejects(f.run(),/PULLS_PENDING/);
  const newer='d'.repeat(40);
  f.pr.head.sha=newer;f.runtime.crashAfterClose=false;
  const state=await f.run();
  assert.deepEqual(state.pulls.map(entry=>[entry.head,entry.status]),[[head,'superseded'],[newer,'waiting']]);
  assert.deepEqual(f.changes,['closed','open']);
});

test('never cycles a PR with an exact pending or failed Run, a draft, merge management, or a release candidate',async()=>{
  for(const type of ['failed','running','draft','queue','autoMerge','official','officialPending','officialTagged']){
    const f=fixture();
    if(type==='failed')f.addRun(99,validator,'completed','failure');
    if(type==='running')f.addRun(99,validator,'queued',null);
    if(type==='draft')f.pr.draft=true;
    if(type==='queue')f.runtime.mergeQueue=true;
    if(type==='autoMerge')f.pr.auto_merge={enabled_at:'record'};
    if(type.startsWith('official')){f.pr.head.ref='release-please--branches--'+f.pr.base.ref;f.pr.user={id:301115370};}
    if(type==='officialPending')f.pr.labels=[{name:'autorelease: pending'}];
    if(type==='officialTagged')f.pr.labels=[{name:'autorelease: tagged'}];
    const expected=type==='failed'?'failure':type==='running'?'in_progress':'waiting';
    assert.equal((await f.run()).pulls[0].status,expected);
    assert.equal((await f.run()).pulls[0].status,expected);
    assert.deepEqual(f.changes,[]);
  }
});

test('legacy markers and labels cannot exempt an ordinary PR from verifier revalidation',async()=>{
  const f=fixture();
  f.pr.head.ref='steward/release-candidate';
  f.pr.labels=[{name:'release:editing'},{name:'autorelease: pending'}];
  f.pr.body='<!-- steward:candidate:'+('a'.repeat(64))+' -->';
  f.addRun(70,previous,'completed','success');
  await f.run();
  assert.deepEqual(f.changes,['closed','open']);
});

test('keeps the PR open when merge management appears immediately before the close',async()=>{
  const f=fixture();f.runtime.queueOnRead=3;
  const state=await f.run();
  assert.equal(state.pulls[0].status,'waiting');
  assert.equal(state.pulls[0].reason,'merge-management');
  assert.deepEqual(f.changes,[]);
});

test('parks conflicts, a behind base and unresolved mergeability without changing the PR',async()=>{
  for(const [mergeable,mergeable_state,reason] of [
    [false,'dirty','merge-conflict'],[true,'behind','base-behind'],[null,'unknown','mergeability-pending']
  ]){
    const f=fixture();
    Object.assign(f.pr,{mergeable,mergeable_state});
    f.addRun(60,previous,'completed','success');
    for(let retry=0;retry<2;retry++){
      const state=await f.run();
      assert.equal(state.pulls[0].status,'waiting');
      assert.equal(state.pulls[0].reason,reason);
      assert.equal(state.pulls[0].run,undefined);
    }
    assert.deepEqual(f.changes,[]);
  }
  const existing=fixture();
  existing.pr.mergeable_state='behind';
  existing.addRun(63,validator,'completed','failure',undefined,2);
  const observed=(await existing.run()).pulls[0];
  assert.equal(observed.status,'failure');
  assert.deepEqual(observed.run,{id:63,attempt:2,source:validator,head,status:'completed',conclusion:'failure'});
  assert.deepEqual(existing.changes,[]);
});

test('rechecks a newly behind base before a prepared close and records a later native synchronize',async()=>{
  const f=fixture();
  f.runtime.beforeClose=()=>{f.pr.mergeable_state='behind';};
  let state=await f.run();
  assert.equal(state.pulls[0].status,'waiting');
  assert.equal(state.pulls[0].reason,'base-behind');
  assert.equal(state.pulls[0].closeRequest,'rejected');
  assert.deepEqual(f.changes,[]);
  f.runtime.beforeClose=undefined;
  f.pr.head.sha='d'.repeat(40);
  f.pr.mergeable_state='clean';
  const native=f.addRun(61,validator,'completed','success',undefined,2);
  state=await f.run();
  assert.deepEqual(state.pulls.map(entry=>entry.status),['superseded','success']);
  assert.deepEqual(state.pulls[1].run,{id:native.id,attempt:2,source:validator,head:f.pr.head.sha,
    status:'completed',conclusion:'success',job:610});
  assert.deepEqual(f.changes,[]);
});

test('a historical reopen is still a single attempt after mergeability changes on the same head',async()=>{
  const f=fixture();
  assert.equal((await f.run()).pulls[0].status,'reopened');
  Object.assign(f.pr,{mergeable:false,mergeable_state:'dirty'});
  const waiting=(await f.run()).pulls[0];
  assert.equal(waiting.reason,'merge-conflict');
  assert.ok(waiting.reopenEvent);
  Object.assign(f.pr,{mergeable:true,mergeable_state:'clean'});
  await f.run();
  assert.deepEqual(f.changes,['closed','open']);
  f.addRun(62,validator,'completed','failure');
  assert.equal((await f.run()).pulls[0].status,'failure');
  assert.deepEqual(f.changes,['closed','open']);
});

test('keeps the original App reopen when a superseded head returns through a conflict',async()=>{
  const f=fixture();
  f.runtime.now=1_000;
  const first=(await f.run()).pulls[0];
  assert.equal(first.reopenEvent,2);
  f.pr.head.sha='d'.repeat(40);
  await f.run();
  f.pr.head.sha=head;
  Object.assign(f.pr,{mergeable:false,mergeable_state:'dirty'});
  const dirty=(await f.run()).pulls.at(-1);
  assert.equal(dirty.head,head);
  assert.equal(dirty.status,'waiting');
  assert.equal(dirty.reason,'merge-conflict');
  Object.assign(f.pr,{mergeable:true,mergeable_state:'clean'});
  f.runtime.now=200_000;
  await f.run();
  assert.deepEqual(f.changes,['closed','open']);
  assert.equal(dirty.reopenEvent,first.reopenEvent);
  f.addRun(64,validator,'completed','success',undefined,2);
  const returned=(await f.run()).pulls.at(-1);
  assert.equal(returned.status,'success');
  assert.equal(returned.reopenEvent,first.reopenEvent);
  assert.deepEqual(returned.run,{id:64,attempt:2,source:validator,head,status:'completed',conclusion:'success',job:640});
});

test('does not transfer an App reopen to a different PR source at the same SHA',async()=>{
  for(const source of [{ref:'author/renamed'},{repo:{...repo,id:45}}]){
    const f=fixture();
    const first=(await f.run()).pulls[0];
    assert.equal(first.reopenEvent,2);
    Object.assign(f.pr.head,source);
    const state=await f.run();
    assert.equal(state.pulls[0].status,'superseded');
    assert.equal(state.pulls[1].status,'waiting');
    assert.equal(state.pulls[1].reopenEvent,undefined);
    assert.deepEqual(f.changes,['closed','open']);
  }
});

test('validator compares the exact local execution graph in both trees and accepts a newer protected data source',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'steward-validator-'));
  t.after(()=>rm(directory, temporaryDirectoryCleanup));
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=','-c','core.autocrlf=false',...args],{cwd:directory,windowsHide:true,encoding:'utf8'}).trim();
  const file=async(path,bytes)=>{const target=join(directory,path);await mkdir(dirname(target),{recursive:true});await writeFile(target,bytes);};
  const commit=()=>{git('add','-A');git('commit','-qm','fixture');return git('rev-parse','HEAD');};
  git('init','-q','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@example.test');git('config','commit.gpgsign','false');
  await file(validatorPath,'name: Native\njobs:\n  test:\n    steps:\n      - run: node policy/scripts/a.mjs\n      - run: node target/scripts/irrelevant.mjs\n');
  await file('scripts/a.mjs',"import './b.mjs';\nimport './security-policy.mjs';\nexport const text='scripts/irrelevant.mjs';\n");
  await file('scripts/b.mjs',"new URL('../config/policy.json', import.meta.url);\n");
  await file('scripts/security-policy.mjs','export const taggedPolicy=true;\n');
  await file('config/review/security-common.md','original\n');
  await file('copier.yml','_subdirectory: templates\n');
  await file('config/policy.json','{}\n');
  await file('scripts/irrelevant.mjs','0\n');
  await file('.npmrc','engine-strict=true\n');
  const first=commit();
  await file('scripts/irrelevant.mjs','1\n');
  const unrelated=commit();
  assert.equal((await compareValidatorSources(directory,first,unrelated)).changed,false);
  await file('scripts/b.mjs',"new URL('../config/policy.json', import.meta.url);\nexport const changed=1;\n");
  const script=commit();
  assert.deepEqual((await compareValidatorSources(directory,first,script)).files,['scripts/b.mjs']);
  await file('scripts/c.mjs','export const future=1;\n');
  await file('scripts/b.mjs',"import './c.mjs';\n");
  await rm(join(directory,'config/policy.json'));
  const graph=commit();
  assert.deepEqual((await compareValidatorSources(directory,script,graph)).files,['config/policy.json','scripts/b.mjs','scripts/c.mjs']);
  await file('.npmrc','engine-strict=false\n');
  const npmPolicy=commit();
  assert.deepEqual((await compareValidatorSources(directory,graph,npmPolicy)).files,['.npmrc']);
  await file('.github/arbitre.yaml','profile: correctness\n');
  const scannerPolicy=commit();
  assert.deepEqual((await compareValidatorSources(directory,npmPolicy,scannerPolicy)).files,['.github/arbitre.yaml']);
  await file('config/review/security-common.md','updated\n');
  assert.deepEqual((await compareValidatorSources(directory,scannerPolicy,commit())).files,['config/review/security-common.md']);
  git('update-ref','refs/remotes/origin/steward/validated-controller',graph);
  git('checkout','--detach','-q',script);
  assert.equal(validationController(directory,script),graph);
  git('update-ref','refs/remotes/origin/steward/validated-controller',script);
  git('checkout','--detach','-q',graph);
  assert.equal(validationController(directory,graph),script);
  await file(validatorPath,'name: Native\njobs:\n  test:\n    steps:\n      - uses: ./policy/.github/actions/check\n');
  await file('.github/actions/check/action.yml','runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: bash "${{ github.action_path }}/inspect.sh"\n');
  await file('.github/actions/check/inspect.sh','true\n');
  const action=commit();
  await file('.github/actions/check/inspect.sh','false\n');
  const actionUpdate=commit();
  assert.deepEqual((await compareValidatorSources(directory,action,actionUpdate)).files,['.github/actions/check/inspect.sh']);
  await file(validatorPath,'name: Native\njobs:\n  test:\n    steps:\n      - working-directory: policy\n        run: ./scripts/check.sh\n      - working-directory: policy\n        run: pwsh -NoProfile -File scripts/check.ps1\n');
  await file('scripts/check.sh','true\n');
  await file('scripts/check.ps1','exit 0\n');
  const localCommands=commit();
  await file('scripts/check.sh','false\n');
  await file('scripts/check.ps1','exit 1\n');
  const updatedCommands=commit();
  assert.deepEqual((await compareValidatorSources(directory,localCommands,updatedCommands)).files,['scripts/check.ps1','scripts/check.sh']);
  await file(validatorPath,'name: Native\njobs:\n  test:\n    steps:\n      - working-directory: policy\n        run: npm run verify-local\n');
  const indirect=commit();
  await assert.rejects(compareValidatorSources(directory,updatedCommands,indirect),/INDIRECT_PACKAGE_COMMAND/);
  await file(validatorPath,'name: Native\njobs:\n  test:\n    steps:\n      - working-directory: policy\n        run: python -I -m scripts.check\n');
  const moduleCommand=commit();
  await assert.rejects(compareValidatorSources(directory,updatedCommands,moduleCommand),/INDIRECT_MODULE_COMMAND/);
  git('checkout','--detach','-q',graph);
  await file('scripts/c.mjs',"await import(process.env.LOCAL_MODULE);\n");
  const unresolved=commit();
  await assert.rejects(compareValidatorSources(directory,graph,unresolved),/DYNAMIC_MODULE/);
});
