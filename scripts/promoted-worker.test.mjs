import assert from 'node:assert/strict';
import {test} from 'node:test';
import {releaseWorker} from './promoted-worker.mjs';
import {servingDigest} from './worker-module-proof.mjs';

const source = 'a'.repeat(40);
const oldId = '11111111-1111-4111-8111-111111111111';
const nextId = '22222222-2222-4222-8222-222222222222';
const modules = contents => [{name:'index.js', content_type:'application/javascript+module',
  content_base64:Buffer.from(contents).toString('base64')}];

function fixture() {
  const metadata = {main_module:'index.js',compatibility_date:'2026-08-16',compatibility_flags:['nodejs_compat'],
    bindings:[{name:'APP_ID',type:'plain_text',text:'repo-default'}]};
  const old = {...metadata, id:oldId, migration_tag:'do-v1', usage_model:'standard', modules:modules('old'),
    bindings:[{name:'APP_ID',type:'plain_text',text:'123'},{name:'ORGANIZATION_ID',type:'plain_text',text:'456'},
      {name:'POLICY_SHA',type:'plain_text',text:source},{name:'SECRET',type:'secret_text'}]};
  const build = {metadata,modules:modules('new'),migrationTag:'do-v1'};
  build.digest = servingDigest({...metadata,modules:build.modules});
  const versions = new Map([[oldId,old]]);
  const deploy = id => ({id:crypto.randomUUID(),versions:[{version_id:id,percentage:100}]});
  const state = {current:deploy(oldId),writes:[],healthy:true};
  const history=[state.current];
  const io = {
    recent:async()=>history,
    latest:async()=>state.current,
    version:async id=>structuredClone(versions.get(id)),
    checkSource:async()=>{}, wait:async()=>{},
    health:async()=>({status:'ok',secretsReady:state.healthy || state.current.versions[0].version_id === oldId,
      version:state.current.versions[0].version_id,policySha:source,evaluatorSha:null,appId:123,organizationId:456}),
    upload:async data=>{
      state.writes.push('upload');
      assert.deepEqual(data.bindings,old.bindings.map(({name})=>({name,type:'inherit',version_id:oldId})));
      versions.set(nextId,{...data,id:nextId,bindings:structuredClone(old.bindings)});
      return {id:nextId};
    },
    activate:async id=>{
      state.writes.push(id);
      if (id === nextId) versions.get(id).migration_tag='do-v1';
      state.current=deploy(id);
      history.unshift(state.current);
      return state.current;
    },
  };
  return {io,build,state,old,versions,deploy};
}

test('compares live bytes without a deployment, even on retry from a different source revision',async()=>{
  const {io,build,state,old}=fixture();
  assert.equal((await releaseWorker(io,build,source,true)).status,'changed');
  old.modules=build.modules;
  assert.equal((await releaseWorker(io,build,source)).status,'unchanged');
  assert.deepEqual(state.writes,[]);
});

test('uploads once and verifies the selected version, modules, runtime and all bindings',async()=>{
  const {io,build,state}=fixture();
  const write=io.activate;
  io.activate=async id=>{await write(id);throw Error('lost acknowledgement');};
  const result=await releaseWorker(io,build,source);
  assert.deepEqual(result,{status:'deployed',previous:oldId,deployment:state.current.id,
    version:nextId,percentage:100,digest:build.digest});
  assert.deepEqual(state.writes,['upload',nextId]);
});

for (const kind of ['digest','source','binding','migration','setting','superseded','split','concurrent']) {
  test('keeps existing traffic when '+kind+' fails validation',async()=>{
    const {io,build,state,versions,deploy}=fixture();
    const upload=io.upload;
    io.upload=async data=>{
      const result=await upload(data), next=versions.get(nextId);
      if (kind==='digest') next.modules=modules('bad');
      if (kind==='source') next.annotations={'workers/tag':'c'.repeat(40)};
      if (kind==='binding') next.bindings.pop();
      if (kind==='migration') next.migrations.steps.push({deleted_classes:['Old']});
      if (kind==='setting') next.compatibility_flags=['unexpected'];
      if (kind==='superseded') io.checkSource=async()=>{throw Error('source moved');};
      if (kind==='concurrent') state.current=deploy(oldId);
      return result;
    };
    if (kind==='split') state.current.versions[0].percentage=50;
    await assert.rejects(releaseWorker(io,build,source));
    assert.deepEqual(state.writes,kind==='split'?[]:['upload']);
  });
}

test('restores and verifies the original production version on failed health',async()=>{
  const {io,build,state}=fixture();state.healthy=false;
  await assert.rejects(releaseWorker(io,build,source),/restored/);
  assert.deepEqual(state.writes,['upload',nextId,oldId]);
  assert.equal(state.current.versions[0].version_id,oldId);
});

test('does not roll back over a later deployment', async()=>{
  const {io,build,state,deploy}=fixture();
  const write=io.activate;
  io.activate=async id=>{const receipt=await write(id);state.current=deploy(oldId);return receipt;};
  await assert.rejects(releaseWorker(io,build,source),/changed/);
  assert.deepEqual(state.writes,['upload',nextId]);
});

test('deploys a reviewed compatibility change even when module bytes match',async()=>{
  const {io,build,old,versions}=fixture();
  old.modules=build.modules;
  build.metadata.compatibility_date='2026-11-01';
  assert.equal((await releaseWorker(io,build,source,true)).status,'changed');
  assert.equal((await releaseWorker(io,build,source)).status,'deployed');
  assert.equal(versions.get(nextId).compatibility_date,build.metadata.compatibility_date);
});

test('stops a schema migration before uploading a version',async()=>{
  const {io,build,state}=fixture();
  build.migrationTag='do-v2';
  await assert.rejects(releaseWorker(io,build,source),/migration tag/);
  assert.deepEqual(state.writes,[]);
});

test('recovers a lost switch response across stale reads and restores an unhealthy rollout',async()=>{
  const {io,build,state}=fixture();
  state.healthy=false;
  const write=io.activate;
  io.activate=async id=>{
    const previous=state.current;
    await write(id);
    let staleReads=2;
    io.latest=async()=>staleReads-- > 0 ? previous : state.current;
    throw Error('lost acknowledgement');
  };
  await assert.rejects(releaseWorker(io,build,source),/restored/);
  assert.deepEqual(state.writes,['upload',nextId,oldId]);
  assert.equal(state.current.versions[0].version_id,oldId);
});

test('applies explicit build limits and preserves production defaults when omitted',async()=>{
  const {io,build,old,versions}=fixture();
  old.modules=build.modules;
  build.metadata.limits={cpu_ms:40};
  assert.equal((await releaseWorker(io,build,source,true)).status,'changed');
  assert.equal((await releaseWorker(io,build,source)).status,'deployed');
  assert.deepEqual(versions.get(nextId).limits,{cpu_ms:40});
  assert.equal(versions.get(nextId).usage_model,old.usage_model);
});

test('reports an intervening external deployment and avoids an obsolete rollback',async()=>{
  const {io,build,state,deploy}=fixture();
  const history=io.recent;
  io.recent=async()=>[(await history())[0],deploy(oldId)];
  await assert.rejects(releaseWorker(io,build,source),/deployment history/);
  assert.deepEqual(state.writes,['upload',nextId]);
});

for (const change of ['deployment','version','split']) {
  test('refuses an observed allocation changed before the writer starts: '+change,async()=>{
    const {io,build,state,deploy}=fixture();
    const baseline=await releaseWorker(io,build,source,true);
    if(change==='deployment')state.current=deploy(oldId);
    if(change==='version')state.current.versions[0].version_id=nextId;
    if(change==='split')state.current.versions[0].percentage=50;
    await assert.rejects(releaseWorker(io,build,source,false,baseline));
    assert.deepEqual(state.writes,[]);
  });
}
test('normalizes omitted compatibility flags before and after activation',async()=>{
  const {io,build,old,versions}=fixture();
  delete build.metadata.compatibility_flags;
  delete old.compatibility_flags;
  const oldModules=old.modules;old.modules=build.modules;
  assert.equal((await releaseWorker(io,build,source,true)).status,'unchanged');
  old.modules=oldModules;
  const upload=io.upload;
  io.upload=async data=>{const next=await upload(data);delete versions.get(next.id).compatibility_flags;return next;};
  assert.equal((await releaseWorker(io,build,source)).status,'deployed');
});
