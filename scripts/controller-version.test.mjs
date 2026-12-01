import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import YAML from 'yaml';
import {consumerController,verifiedPagesCheckout,checkoutProductController,lockProductController,recoveredController,publishedController,supportsProductRuntime,verifyProductRollbacks,resolverUse,resolvedPin} from './product-controller.mjs';
import {pagesDefinition} from './pages-runtime.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publishPromotedSources} from './governance-promotion.mjs';
import {
  bootstrapControllerVersion, controllerTagPrefix, controllerVersionNumber, latestControllerVersion, publishControllerVersion,
} from './controller-version.mjs';

const appId = 5639432;
const sha = n => n.toString(16).padStart(40, '0');
const ref = number => controllerTagPrefix + number;
const branch = 'refs/heads/steward/validated-controller';
const refValue = (name, commit) => ({ref: name, object: {type: 'commit', sha: commit}});

function fixture({versions = 999, target = 1000, loseResponse = false} = {}) {
  const tags = new Map(Array.from({length: versions}, (_, index) => [ref(index + 1), sha(index + 1)]));
  const history = [];
  const source = {target};
  const conditions = {repository_id: {repository_ids: [1296724484]}, ref_name: {include: ['refs/tags/controller-v*', 'refs/tags/controller-v*/**/*'], exclude: []}};
  const baseRule = {source: 'splrad', source_type: 'Organization', target: 'tag', enforcement: 'active', conditions};
  const rules = {
    26970367: {id: 26970367, source: 'splrad', source_type: 'Organization', target: 'branch', enforcement: 'active',
      conditions: {repository_id: {repository_ids: [1296724484]}, ref_name: {include: [branch], exclude: []}},
      bypass_actors: [{actor_id: appId, actor_type: 'Integration', bypass_mode: 'always'}],
      rules: [{type: 'creation'}, {type: 'update', parameters: {update_allows_fetch_and_merge: false}}]},
    26970366: {id: 26970366, source: 'splrad', source_type: 'Organization', target: 'tag', enforcement: 'active',
      conditions: {repository_id: {repository_ids: [1296724484]}, ref_name: {include: ['refs/tags/steward/validated-controller'], exclude: []}},
      bypass_actors: [], rules: [{type: 'creation'}, {type: 'deletion'},
        {type: 'update', parameters: {update_allows_fetch_and_merge: false}}]},
    26970365: {id: 26970365, source: 'splrad', source_type: 'Organization', target: 'branch', enforcement: 'active',
      conditions: {repository_id: {repository_ids: [1296724484]}, ref_name: {include: [branch], exclude: []}},
      bypass_actors: [], rules: [{type: 'deletion'}, {type: 'non_fast_forward'}]},
    27857927: {...baseRule, id: 27857927, bypass_actors: [], rules: [
      {type: 'deletion'}, {type: 'update', parameters: {update_allows_fetch_and_merge: false}},
    ]},
    27857928: {...baseRule, id: 27857928, bypass_actors: [
      {actor_id: appId, actor_type: 'Integration', bypass_mode: 'always'},
    ], rules: [{type: 'creation'}]},
  };
  const io = {async request(method, path, body) {
    if (path.startsWith('/orgs/splrad/rulesets/')) return {status: 200, value: rules[path.split('/').at(-1)]};
    if (path.endsWith('/git/ref/heads/steward%2Fvalidated-controller')) {
      return {status: 200, value: refValue(branch, sha(source.target))};
    }
    if (path.endsWith('/git/refs/heads/steward%2Fvalidated-controller')) {
      assert.equal(method, 'PATCH');
      assert.equal(body.force, false);
      history.push(body);
      source.target = Number.parseInt(body.sha, 16);
      return {status: 200, value: refValue(branch, body.sha)};
    }
    if (path.endsWith('/git/matching-refs/tags/')) {
      return {status: 200, value: [...tags].map(([name, commit]) => refValue(name, commit))};
    }
    if (path.includes('/compare/')) {
      const [base, head] = path.split('/').at(-1).split('...');
      return {status: 200, value: {status: base < head ? 'ahead' : 'behind',
        base_commit: {sha: base}, merge_base_commit: {sha: base}}};
    }
    if (path.includes('/git/ref/tags/')) {
      const name = 'refs/tags/' + path.split('/').at(-1);
      return tags.has(name) ? {status: 200, value: refValue(name, tags.get(name))} : {status: 404};
    }
    assert.equal(path, '/repos/splrad/steward/git/refs');
    assert.equal(method, 'POST');
    history.push(body);
    tags.set(body.ref, body.sha);
    if (loseResponse) throw Error('lost response');
    return {status: 201};
  }};
  const read = async () => [...tags].filter(([name]) => name.startsWith(controllerTagPrefix))
    .sort(([a], [b]) => a.localeCompare(b)).map(([name, commit]) => commit + '\t' + name).join('\n');
  return {io, source, rules, history, read};
}

test('finds the highest numeric version in a Git ref list of more than one thousand entries', async () => {
  const data = fixture({versions: 1105});
  assert.deepEqual(latestControllerVersion(await data.read()), {number: 1105, tag: 'controller-v1105', sha: sha(1105)});
  assert.equal(controllerVersionNumber('controller-v1000'), 1000);
  assert.equal(controllerVersionNumber('controller-v0100'), null);
});
test('publishes version 1000 once and recovers a lost write by exact readback', async () => {
  const data = fixture({loseResponse: true});
  const publish = () => publishControllerVersion(data.io, sha(1000), appId, async () => {}, data.read);
  assert.deepEqual(await publish(), {status: 'PUBLISHED', tag: 'controller-v1000', sha: sha(1000)});
  assert.deepEqual(await publish(), {status: 'ALREADY_PUBLISHED', tag: 'controller-v1000', sha: sha(1000)});
  assert.deepEqual(data.history, [{ref: ref(1000), sha: sha(1000)}]);
});
test('records the previous protected source as the baseline before issuing its successor', async () => {
  const data = fixture({versions: 0, target: 101});
  assert.deepEqual(await bootstrapControllerVersion(data.io, appId, async () => {}, data.read),
    {status: 'PUBLISHED', tag: 'controller-v1', sha: sha(101)});
  data.source.target = 102;
  assert.deepEqual(await publishControllerVersion(data.io, sha(102), appId, async () => {}, data.read),
    {status: 'PUBLISHED', tag: 'controller-v2', sha: sha(102)});
  assert.equal(await bootstrapControllerVersion(data.io, appId, async () => {}, data.read), null);
});
test('refuses to number a moved source, a downgrade, or a namespace with widened permissions', async () => {
  const data = fixture();
  const publish = target => publishControllerVersion(data.io, sha(target), appId, async () => {}, data.read);
  await assert.rejects(publish(1001), /CONTROLLER_VERSION_SOURCE_MOVED/);
  data.source.target = 998;
  await assert.rejects(publish(998), /CONTROLLER_VERSION_NOT_DESCENDANT/);
  data.rules[27857928].conditions = structuredClone(data.rules[27857928].conditions);
  data.rules[27857928].conditions.ref_name.include.pop();
  await assert.rejects(publish(998), /CONTROLLER_VERSION_RULE_SCOPE/);
  data.rules[27857928].conditions.ref_name.include.push('refs/tags/controller-v*/**/*');
  data.rules[27857927].bypass_actors.push({actor_id: appId, actor_type: 'Integration', bypass_mode: 'always'});
  await assert.rejects(publish(998), /CONTROLLER_VERSION_RULE_SCOPE/);
  data.rules[27857927].bypass_actors.pop();
  data.rules[26970365].rules.pop();
  await assert.rejects(publish(998), /CONTROLLER_SOURCE_RULE_TYPES/);
  assert.equal(data.history.length, 0);
});

test('the production promotion coordinator records the baseline, advances the source, then publishes the successor once', async () => {
  const data = fixture({versions: 0, target: 101});
  const plan = {status: 'UNCHANGED', commit: sha(102), tags: {}};
  const records = [];
  const publish = () => publishPromotedSources(data.io, plan, sha(102), appId, async () => {},
    async value => records.push(value), data.read);
  await publish();
  assert.deepEqual(data.history, [
    {ref: ref(1), sha: sha(101)},
    {sha: sha(102), force: false},
    {ref: ref(2), sha: sha(102)},
  ]);
  const receipts = () => records.filter(value => /^(?:controller-version-(?:baseline|result)|controller-source-result)$/.test(value.kind))
    .map(({kind, status, tag}) => [kind, status, tag]);
  assert.deepEqual(receipts(), [
    ['controller-version-baseline', 'PUBLISHED', 'controller-v1'],
    ['controller-source-result', 'PUBLISHED', undefined],
    ['controller-version-result', 'PUBLISHED', 'controller-v2'],
  ]);
  records.length = 0;
  await publish();
  assert.equal(data.history.length, 3);
  assert.deepEqual(receipts(), [
    ['controller-source-result', 'ALREADY_PUBLISHED', undefined],
    ['controller-version-result', 'ALREADY_PUBLISHED', 'controller-v2'],
  ]);
});

test('version-rule failures leave template publication untouched before its write or already woken afterward', async () => {
  const data = fixture({versions: 0, target: 101});
  const target = sha(102);
  const tag = 'v1.0.1';
  const templateRef = 'refs/tags/' + tag;
  const newTemplate = {status: 'CREATE', commit: target, tag, tags: {}};
  let wakes = 0;
  let failVersionRules = true;
  const io = {async request(method, path, body) {
    if (path.endsWith('/rulesets/27857928') && failVersionRules) return {status: 503};
    if (path.endsWith('/dispatches')) {
      assert.equal(method, 'POST');
      assert.equal(body.event_type, 'steward-template-event');
      wakes++;
      failVersionRules = true;
      return {status: 204};
    }
    return data.io.request(method, path, body);
  }};
  const publish = plan => publishPromotedSources(io, plan, target, appId, async () => {}, async () => {}, data.read);

  await assert.rejects(publish(newTemplate), /CONTROLLER_VERSION_READ/);
  assert.deepEqual(data.history, []);
  assert.equal(wakes, 0);

  failVersionRules = false;
  await assert.rejects(publish(newTemplate), /CONTROLLER_VERSION_READ/);
  assert.deepEqual(data.history, [
    {ref: ref(1), sha: sha(101)}, {ref: templateRef, sha: target}, {sha: target, force: false},
  ]);
  assert.equal(wakes, 1);

  failVersionRules = false;
  await publish({status: 'UNCHANGED', commit: target, tags: {[templateRef]: target}});
  assert.equal(wakes, 1);
  assert.deepEqual(data.history.at(-1), {ref: ref(2), sha: target});
});

test('product runs follow promotion, recover attempt one and admit only published rollback revisions',async()=>{
  const old=sha(70),current=sha(71),repository={id:12,repository:'splrad/product'};
  assert.equal(consumerController(12,current,[repository]),current);
  const records=[{...repository,rollbackSha:old}];
  assert.equal(consumerController(12,current,records),old);
  assert.equal(consumerController(13,current,records),current);
  const env={GITHUB_REPOSITORY:'splrad/product',GITHUB_REPOSITORY_ID:'12',GITHUB_RUN_ID:'78'};
  const receipt={repository:'splrad/product',repositoryId:'12',runId:'78',sha:old};
  assert.equal(recoveredController(receipt,env),old);
  assert.throws(()=>recoveredController(receipt,{...env,GITHUB_RUN_ID:'79'}));
  const refs=old+'\trefs/tags/controller-v70\n';
  assert(publishedController(refs,old));
  assert(!publishedController(refs,current));
  await verifyProductRollbacks(records,async()=>refs,async selected=>selected===old);
  await assert.rejects(verifyProductRollbacks(records,async()=>refs,async()=>false),/ROLLBACK/);
  await assert.rejects(verifyProductRollbacks(records,async()=>'',async()=>true),/ROLLBACK/);
  await assert.rejects(verifyProductRollbacks([repository,repository]),/REGISTRATION/);
});

test('rollback requires a compatible protocol and the release, channel and Pages entry points',async()=>{
  let version=1,missing='';
  const git=async args=>args[0]==='show'?JSON.stringify({version}):args.slice(args.indexOf('--')+1).filter(path=>path!==missing).join('\n');
  assert(await supportsProductRuntime(sha(70),git));
  missing='packages/runner/dist/index.js';
  assert.equal(await supportsProductRuntime(sha(70),git),false);
  missing='';version=2;
  assert.equal(await supportsProductRuntime(sha(70),git),false);
});

test('current seeds resolve one controller and bind product delivery and Pages to its output',async()=>{
  const seed=async name=>readFile(new URL('../templates/release/'+name+'.yml',import.meta.url));
  const pages=await seed('pages');
  assert.equal(pagesDefinition(pages).controllerSha,resolvedPin);
  for(const bytes of [pages,await seed('steward-release-publish')]) {
    const workflow=YAML.parse(bytes.toString());
    assert.equal(workflow.jobs.controller.uses,resolverUse);
    for(const job of Object.values(workflow.jobs)) {
      for(const step of job.steps??[])if(step.with?.repository==='splrad/steward') {
        if (workflow.jobs.select) assert(verifiedPagesCheckout(job.steps,job.steps.indexOf(step)));
        else assert.equal(step.with.ref,resolvedPin);
        assert([job.needs].flat().includes('controller'));
      }
    }
  }
  const release=YAML.parse((await seed('steward-release-publish')).toString());
  assert.equal(release.jobs.delivery.name,'delivery/root');
  assert(release.jobs.delivery.steps.some(step=>step.id==='upload-github-release'));
});

test('the product entry selects the new promotion and recovers the previous run across runners',async t=>{
  let current=sha(70),saved,hasProducer=true,loggedId=80;
  const command=(exe,args)=>{
    if(exe==='git' && args[0]==='rev-parse') return current;
    if(exe==='git' && args[0]==='ls-remote') return sha(70)+'\trefs/tags/controller-v70\n';
    if(args.at(-1).endsWith('/logs')) return 'timestamp Steward selected controller '+sha(70)+'\ntimestamp Artifact download URL: https://github.com/splrad/LayerScape/actions/runs/17/artifacts/'+loggedId+'\n';
    if(args.at(-1).includes('/attempts/')) return JSON.stringify({jobs:hasProducer?[{id:71,run_id:17,run_attempt:1,
      name:'controller / Resolve product controller',conclusion:'success',steps:[{name:'Record selected controller for this run',conclusion:'success'}]}]:[]});
    if(exe==='gh' && args[0]==='api') return JSON.stringify({total_count:1,artifacts:[{id:80,name:'steward-controller-17',expired:false,
      workflow_run:{id:17},digest:'sha256:'+'a'.repeat(64)}]});
    assert.equal(args[1],'download');
    writeFileSync(join(args.at(-1),'controller-receipt.json'),saved);
  };
  async function runner(runId,attempt,extra={}) {
    const dir=await mkdtemp(join(tmpdir(),'product-controller-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const out=join(dir,'outputs');
    await lockProductController({RUNNER_TEMP:dir,GITHUB_OUTPUT:out,GITHUB_REPOSITORY:'splrad/LayerScape',
      GITHUB_REPOSITORY_ID:'1187527897',GITHUB_RUN_ID:runId,GITHUB_RUN_ATTEMPT:attempt,...extra},command);
    return {dir,output:await readFile(out,'utf8')};
  }
  const first=await runner('17','1');
  saved=await readFile(join(first.dir,'controller-receipt.json'),'utf8');
  assert.equal(first.output,'sha='+sha(70)+'\nrecord=true\n');
  current=sha(71);
  assert.equal((await runner('18','1')).output,'sha='+current+'\nrecord=true\n');
  assert.equal((await runner('17','2')).output,'sha='+sha(70)+'\nrecord=false\n');
  hasProducer=false;
  await assert.rejects(runner('17','2'),/RECEIPT/);
  hasProducer=true;loggedId=99;
  await assert.rejects(runner('17','2'),/RECEIPT/);
  loggedId=80;saved=saved.replace(sha(70),sha(71));
  await assert.rejects(runner('17','2'),/RECEIPT/);
  assert.equal((await runner('19','1',{GITHUB_ACTOR_ID:'301115370',FROZEN_SHA:sha(70)})).output,first.output);
  await assert.rejects(runner('19','1',{FROZEN_SHA:sha(70)}),/DISPATCH/);
  await assert.rejects(runner('19','1',{GITHUB_ACTOR_ID:'301115370',FROZEN_SHA:sha(22)}),/UNPUBLISHED/);
});

test('Pages only switches within the promoted history to an immutable version',()=>{
  const old=sha(70),promoted=sha(71);
  let head=promoted, tags='controller-v70';
  const git=args=>{
    if(args[0]==='rev-parse') return head;
    if(args[0]==='merge-base') {assert.deepEqual(args,['merge-base','--is-ancestor',old,'HEAD']);return '';}
    if(args[0]==='tag') return tags;
    assert.deepEqual(args,['-c','core.hooksPath=','switch','--detach',old]);head=old;
  };
  checkoutProductController(old,git);assert.equal(head,old);
  head=promoted;tags='other';assert.throws(()=>checkoutProductController(old,git),/UNPUBLISHED/);
  assert.equal(head,promoted);
});
