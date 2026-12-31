import { temporaryDirectoryCleanup } from './temporary-directory.ts';
import {parseAcceptanceTarget} from '../bootstrap-acceptance.mjs';
import {replaceScanOutput} from '../private-scan-output.mjs';
import {assertActionInputs,reusableActions,verifyReusableLock} from '../private-reusable-actions.mjs';
import {rebaseLock,writeLockProposal} from '../private-lock-proposal.mjs';
import {effectiveLock} from '../private-lock-exception.mjs';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {dependencyMode,loadPolicy,inventory,checkInventory,highFindings,requireOnline,actionFindings,newActions,newPackageFindings,newTools,assertInputScope,assertModelJobsScope,assertGovernanceOnlyScope,assertCopierInputs,copierTitleBytes,licenseFacts} from '../private-dependency-policy.mjs';
import {reviewLockSnapshot,upstreamReference,verifyUpstreamRelease,run,checkModelManifest,assertVerifiedActionTag,main,docker} from '../validation-private-dependencies.mjs';
import {nodeFindings,miseFindings,miseVersions,archiveInventory,privateNodeTools} from '../private-tool-security.mjs';
import {npmToolLock} from '../npm-tool-lock.mjs';
import {assertNpmSelection,prepareSettingsMise,syncMiseProfile} from '../settings-mise-runtime.mjs';
import {readFile,writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import YAML from 'yaml';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const SHA='a'.repeat(40),OTHER='b'.repeat(40),policy=await loadPolicy();
const lock={lockfileVersion:3,packages:{'':{name:'fixture'},'node_modules/demo':{version:'1.0.0',resolved:'https://registry.npmjs.org/demo/-/demo-1.0.0.tgz',dev:true}}};
const packageResult={package:{name:'demo',version:'1.0.0',ecosystem:'npm'}};

const syncWorkflow = '.github/workflows/settings-sync.yml';
const validation = YAML.parse(await readFile(new URL('../../.github/workflows/pr-validation-native.yml',import.meta.url),'utf8'));
const nativeInstall = validation.jobs.dependency.steps.find(step => step.id === 'settings-mise');
function syncFixture() {
  return {jobs:{sync:{'runs-on':validation.jobs.dependency['runs-on'],steps:[
    {uses:'actions/checkout@'+SHA,with:{ref:'${{ github.workflow_sha }}'}},
    {uses:nativeInstall.uses,env:{MISE_SAFE:'1',MISE_NODE_COMPILE:'false'},with:{version:'2026.11.15',env:false}},
    {run:'npm ci','working-directory':'.safe-settings-code'},
    {run:'npm run full-sync','working-directory':'.safe-settings-code'},
  ]}}};
}
const workflowBytes = doc => Buffer.from(YAML.stringify(doc));

test('settings sync resolves installer and npm consumer filters with Actions precedence',()=>{
  const doc = syncFixture(), job = doc.jobs.sync;
  doc.env = {MISE_ENABLE_TOOLS:'node',MISE_DISABLE_TOOLS:'unused'};
  job.env = {MISE_ENABLE_TOOLS:'node,npm:npm'};
  Object.assign(job.steps[1].env,{MISE_ENABLE_TOOLS:'node,npm'});
  job.steps[3].env = {MISE_ENABLE_TOOLS:''};
  const profile = syncMiseProfile(workflowBytes(doc));
  assert.deepEqual(profile.filters,{MISE_ENABLE_TOOLS:'node,npm',MISE_DISABLE_TOOLS:'unused'});
  assert.deepEqual(profile.consumers.map(c=>c.filters.MISE_ENABLE_TOOLS),['node,npm:npm','']);
  assert.ok(profile.consumers.every(c=>c.directory==='.safe-settings-code' && c.filters.MISE_DISABLE_TOOLS==='unused'));
  assert.equal(profile.args,'--locked');
  assert.deepEqual(syncMiseProfile(workflowBytes(syncFixture())).consumers,[{directory:'.safe-settings-code',filters:{}}]);
  job.steps[3].env.MISE_ENABLE_TOOLS='${{ inputs.tools }}';
  assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/LITERAL_FILTER/);
  const shellFilter = syncFixture();
  shellFilter.jobs.sync.steps[3].run = 'MISE_ENABLE_TOOLS=node,npm npm run full-sync';
  assert.throws(()=>syncMiseProfile(workflowBytes(shellFilter)),/declare tool filters/);
});

test('settings runtime stages exact tool blobs for version, lock and filter changes only',async t=>{
  const temporary = await mkdtemp(join(tmpdir(),'settings-mise-test-'));
  t.after(()=>rm(temporary, temporaryDirectoryCleanup));
  const base = syncFixture(), graph = Buffer.from('fixture graph\n'), graphDir = '.mise/locks/npm-npm/12.2.3';
  const files = new Map([['mise.toml','[tools]\n'],['mise.lock','lockfile_version = 3\n'],
    [graphDir+'/package.json','{}\n'],[graphDir+'/aube-lock.yaml',graph]]);
  const config = {settings:{lockfile:true,lockfile_platforms:['linux-x64','windows-x64'],node:{compile:false}}};
  const node = {version:'26.13.1',specifiers:['latest']}, npm = {version:'12.2.3',specifiers:['latest'],
    aube:{path:graphDir,digest:'sha256:'+createHash('sha256').update(graph).digest('hex')}};
  let attempt = 0;
  async function prepare(changes,edit=()=>{}) {
    const head = syncFixture(); edit(head);
    const root = join(temporary,String(++attempt));
    const env = {GITHUB_ENV:root+'-env',GITHUB_OUTPUT:root+'-output'};
    const result = await prepareSettingsMise({changes,workflow:syncWorkflow,baseWorkflow:workflowBytes(base),
      readHead:path=>path===syncWorkflow ? workflowBytes(head) : files.get(path),
      config,lock:{lockfile_version:3},node,npm,root,env,contract:policy.administrators[0]});
    return {result,root,env};
  }
  assert.equal((await prepare(['README.md'])).result,undefined);
  assert.equal((await prepare([syncWorkflow],head=>{head.name='New display name';})).result,undefined);
  const earlyNpm = head => {
    const steps = head.jobs.sync.steps;
    steps.unshift(steps.splice(2,1)[0]);
  };
  await assert.rejects(prepare([syncWorkflow],earlyNpm),/NPM_BEFORE_INSTALL/);
  await assert.rejects(prepare(['mise.lock'],earlyNpm),/NPM_BEFORE_INSTALL/);
  await assert.rejects(prepare([syncWorkflow],head=>{head.jobs.sync.steps[1].if='${{ inputs.install }}';}),/CONDITIONAL_INSTALL/);
  await assert.rejects(prepare([syncWorkflow],head=>{head.jobs.extra={steps:[{run:'npm ci'}]};}),/NPM_WITHOUT_INSTALL/);
  await assert.rejects(prepare([syncWorkflow],head=>{head.env={MISE_CONFIG_FILE:'alternate.toml'};}),/UNSUPPORTED_ENV_MISE_CONFIG_FILE/);
  await assert.rejects(prepare([syncWorkflow],head=>{head.jobs.sync.steps[3].env={MISE_ENV:'staging'};}),/UNSUPPORTED_ENV_MISE_ENV/);
  await assert.rejects(prepare([syncWorkflow],head=>{head.jobs.sync.steps[3].env={MISE_LOCKED:'false'};}),/ENV_MISE_LOCKED/);
  const bump = await prepare([syncWorkflow],head=>{head.jobs.sync.steps[1].with.version='2026.11.16';});
  assert.equal(bump.result.mise,'2026.11.16');
  assert.ok((await readFile(bump.env.GITHUB_ENV,'utf8')).split('\n').includes('MISE_TRUSTED_CONFIG_PATHS='+join(bump.root,'project')));
  const filtered = await prepare([syncWorkflow],head=>{head.jobs.sync.env={MISE_ENABLE_TOOLS:'node,npm'};});
  assert.match(await readFile(filtered.env.GITHUB_ENV,'utf8'),/^MISE_ENABLE_TOOLS=node,npm$/m);
  const consumer = await prepare([syncWorkflow],head=>{head.jobs.sync.steps[3].env={MISE_DISABLE_TOOLS:'npm:npm'};});
  assert.equal(JSON.parse(await readFile(join(consumer.root,'plan.json'),'utf8')).profile.consumers.length,2);
  await assert.rejects(prepare([syncWorkflow],head=>{head.jobs.sync.steps[1].uses='jdx/mise-action@'+OTHER;}),/ACTION_MISMATCH/);
  for (const [path,bytes] of files) {
    const build = await prepare([path]);
    assert.equal(build.result.version,npm.version);
    assert.deepEqual(await readFile(join(build.root,'project',path)),Buffer.from(bytes));
  }
});

test('the actual CLI must belong to the freshly installed npm even when another npm has the locked version',()=>{
  const data = join(tmpdir(),'fresh-mise','data'), installed = join(data,'installs','npm-npm','12.2.3');
  const cli = join(installed,'npm','bin','npm-cli.js'), bundled = join(data,'installs','node','bin','npm-cli.js');
  assert.doesNotThrow(()=>assertNpmSelection(data,installed,cli,'12.2.3','12.2.3'));
  assert.throws(()=>assertNpmSelection(data,installed,cli,'12.2.3','11.20.0'),/11.20.0/);
  assert.throws(()=>assertNpmSelection(data,installed,bundled,'12.2.3','12.2.3'),/own installation/);
  assert.throws(()=>assertNpmSelection(data,undefined,bundled,'12.2.3','12.2.3'),/own installation/);
});

test('npm with shell separators or no arguments still requires a successful installation',()=>{
  for (const run of ['npm','(npm)','npm&&echo ok',"'npm'","npm;","npm|cat"]) {
    const doc=syncFixture(); doc.jobs.sync.steps.unshift({run});
    assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/NPM_BEFORE_INSTALL/,run);
  }
  const doc=syncFixture();
  doc.jobs.sync.steps[3].if='${{ always() }}';
  assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/CONDITIONAL_INSTALL/);
  delete doc.jobs.sync.steps[3].if;
  doc.jobs.sync.steps[3].env={Path:'/opt/other/bin'};
  assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/PATH_OVERRIDE/);
  delete doc.jobs.sync.steps[3].env;
  doc.env={PATH:'/opt/node/bin'};
  assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/PATH_OVERRIDE/);
  delete doc.env;
  doc.jobs.sync.steps.splice(2,0,{run:'echo /opt/node/bin >> "$GITHUB_PATH"'});
  assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/PATH_OVERRIDE/);
});

test('sync consumers use a declared directory and the path prepared by the reviewed installer',()=>{
  for (const run of ['NPM=npm; "$NPM" ci','/opt/tool/npm ci','node /opt/npm/bin/npm-cli.js ci']) {
    const doc=syncFixture(); doc.jobs.sync.steps.unshift({run});
    assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/NPM_BEFORE_INSTALL/,run);
    doc.jobs.sync.steps.shift(); doc.jobs.sync.steps[3].run=run;
    assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/DIRECT_NPM/,run);
  }
  for (const run of ['cd .safe-settings-code && npm ci','pushd sub && npm run sync','npm --prefix other ci','npm -C other ci']) {
    const doc=syncFixture(); doc.jobs.sync.steps[3].run=run;
    assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/DIRECT_NPM/,run);
  }
  const doc=syncFixture();
  doc.jobs.sync.steps.splice(3,0,{uses:'actions/setup-node@'+SHA});
  assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/UNMODELED_ACTION/);
  doc.jobs.sync.steps.splice(3,1);
  doc.jobs.sync.steps.push({uses:'some/sync-action@'+SHA});
  assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/UNMODELED_ACTION/);
  doc.jobs.sync.steps.pop();
  doc.jobs.sync.steps[1].env.MISE_DISABLE_TOOLS='npm:npm';
  const profile=syncMiseProfile(workflowBytes(doc));
  assert.equal(profile.filters.MISE_DISABLE_TOOLS,'npm:npm');
  assert.deepEqual(profile.consumers[0].filters,{});
});

test('sync uses the workflow commit and only reviewed preparations can change the runtime before npm',()=>{
  const changes = [
    root=>{root.with.ref='main';}, root=>{root.with.repository='other/repository';},
    root=>{root.with['sparse-checkout']='some-file';}, root=>{root.with.path='.mise';}, root=>{root.if=false;},
  ];
  for (const change of changes) {
    const doc=syncFixture(); change(doc.jobs.sync.steps[0]);
    assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/SOURCE_CHECKOUT|WORKING_DIRECTORY/);
  }
  for (const run of ['mise use node@latest','mise install','mise --config-file other.toml ls','bash prepare.sh']) {
    const doc=syncFixture(); doc.jobs.sync.steps.splice(2,0,{shell:'bash',run});
    assert.throws(()=>syncMiseProfile(workflowBytes(doc)),/UNMODELED_PREPARATION/,run);
  }
  const doc=syncFixture(), run='sha256sum package-lock.json';
  doc.jobs.sync.steps.splice(2,0,{shell:'bash',run});
  const contract={runtimePreparations:[{phase:'after-install',directory:'.',sha256:createHash('sha256').update(run).digest('hex')}]};
  assert.doesNotThrow(()=>syncMiseProfile(workflowBytes(doc),contract));
  doc.jobs.sync.steps[2].run+='\nmise install';
  assert.throws(()=>syncMiseProfile(workflowBytes(doc),contract),/UNMODELED_PREPARATION/);
});

const reusableUse='splrad/steward/.github/workflows/product-release.yml@'+SHA;
const reusablePath='.github/workflows/product-release.yml',actionLockPath='.github/workflows/actions.lock';
function reusableFiles(){return new Map([
 [reusablePath,Buffer.from(YAML.stringify({on:{workflow_call:{}},jobs:{release:{steps:[{uses:'jdx/mise-action@'+SHA}]}}}))],
 ['.github/workflows/other.yml',Buffer.from('on: push\njobs: {}\n')],
 [actionLockPath,Buffer.from('complete original native lock bytes')],
]);}
function reusableIO(files=reusableFiles()){return {
 loadSource:async sha=>{assert.equal(sha,SHA);return files;},
 verifyLock:async actual=>{assert.equal(actual,files);assert.equal(actual.size,3);return {stdout:'verified',stderr:'retained warning'};},
 inventory:async text=>{assert.equal(text,'complete original native lock bytes');return [{repo:'jdx/mise-action',sha:SHA},{repo:'transitive/action',sha:OTHER}];},
};}
test('reusable uses its exact source inventory; all locked transitive actions and native diagnostics survive',async()=>{
 const nested=await reusableActions(reusableUse,reusableIO());
 assert.equal(nested.sha,SHA);assert.equal(nested.actions.length,2);assert.equal(nested.native.stderr,'retained warning');
 assert.match(nested.lockSha256,/^[a-f0-9]{64}$/);
 const caller={jobs:{run:{steps:[{uses:'jdx/mise-action@'+OTHER}]}}};
 assertActionInputs(caller,[{repo:'jdx/mise-action',sha:OTHER}]);
 assert.throws(()=>assertActionInputs(caller,nested.actions),/ACTION_INPUT_UNCOVERED/);
 assert.throws(()=>assertActionInputs(YAML.parse(nested.bytes.toString()),[{repo:'jdx/mise-action',sha:OTHER}]),/ACTION_INPUT_UNCOVERED/);
});
test('private PR title resolves only the approved reusable workflow and its locked actions',async()=>{
 const path='.github/workflows/pr-title-reusable.yml',use='splrad/steward/'+path+'@'+SHA;
 const bytes=await readFile(new URL('../../'+path,import.meta.url));
 const action=YAML.parse(bytes.toString()).jobs.title.steps[0].uses;
 const [repo,pin]=action.split('@'),files=reusableFiles();files.set(path,bytes);
 await assert.rejects(reusableActions(use,reusableIO(files)),/REUSABLE_IDENTITY/);
 const nested=await reusableActions(use,{
  workflow:'pr-title-reusable',
  loadSource:async sha=>{assert.equal(sha,SHA);return files;},
  verifyLock:async actual=>{assert.equal(actual,files);return {stdout:'valid',stderr:''};},
  inventory:async(_lock,sourcePath)=>{assert.equal(sourcePath,path);return [{repo,sha:pin}];},
 });
 assert.equal(nested.sourcePath,path);assert.equal(nested.sha,SHA);
});
test('reusable cannot borrow missing coverage from the consumer or another source',async()=>{
 await assert.rejects(reusableActions(reusableUse,{...reusableIO(),inventory:async()=>[{repo:'jdx/mise-action',sha:OTHER}]}),/ACTION_INPUT_UNCOVERED/);
});
test('Copier title caller must carry the source SHA selected by its adopted template tag',async()=>{
 const path='.github/workflows/pr-title.yml';
 const source=await readFile(new URL('../../templates/repository/'+path+'.jinja',import.meta.url));
 const expected=copierTitleBytes(source,SHA);
 const files=new Map([[path,expected],['.copier-answers.yml',Buffer.from('_src_path: https://github.com/splrad/steward.git\n_commit: v0.1.13\n')]]);
 const resolve=()=>new Map([[path,expected]]);
 assertCopierInputs(files,resolve,[path]);
 files.set(path,copierTitleBytes(source,OTHER));
 assert.throws(()=>assertCopierInputs(files,resolve,[path]),/COPIER_TEMPLATE_BYTES/);
 for(const changed of [Buffer.concat([source,source]),Buffer.concat([source,Buffer.from('{% raw %}')])])
  assert.throws(()=>copierTitleBytes(changed,SHA),/COPIER_TITLE_TEMPLATE/);
});
test('reusable rejects a missing source lock before any inventory can be substituted',async()=>{
 const files=reusableFiles();files.delete(actionLockPath);
 await assert.rejects(reusableActions(reusableUse,{...reusableIO(files),inventory:async()=>{assert.fail('must not run');}}),/REUSABLE_ACTION_LOCK_REQUIRED/);
});
test('native lock failure and online identity/unknown failures propagate without a partial success',async()=>{
 for(const stage of ['verifyLock','inventory'])for(const code of ['NATIVE_LOCK_INVALID','ACTION_IDENTITY','ACTION_VERSION_UNRESOLVED']){
  await assert.rejects(reusableActions(reusableUse,{...reusableIO(),[stage]:async()=>{throw Error(code);}}),new RegExp(code));
 }
 await assert.rejects(reusableActions(reusableUse,{...reusableIO(),verifyLock:async()=>{throw Error('NATIVE_FAILED');}}),error=>{
  assert.equal(error.reusableSource.sha,SHA);assert.equal(error.reusableSource.stage,'native-lock');
  assert.match(error.reusableSource.lockSha256,/^[a-f0-9]{64}$/);return error.message==='NATIVE_FAILED';
 });
});
test('reusable wrong owner, non-SHA, untrusted source and nested workflow remain rejected',async()=>{
 for(const use of [reusableUse.replace('splrad/steward','other/steward'),reusableUse.replace(SHA,'main')]){
  await assert.rejects(reusableActions(use,{...reusableIO(),loadSource:async()=>assert.fail('must not load')}),/LIFECYCLE_REUSABLE_IDENTITY/);
 }
 await assert.rejects(reusableActions(reusableUse,{...reusableIO(),loadSource:async()=>{throw Error('ANCESTRY_REJECTED');}}),/ANCESTRY_REJECTED/);
 const files=reusableFiles();files.set(reusablePath,Buffer.from(YAML.stringify({on:{workflow_call:{}},jobs:{nested:{uses:reusableUse}}})));
 await assert.rejects(reusableActions(reusableUse,reusableIO(files)),/LIFECYCLE_REUSABLE_NESTING/);
});
test('native source verification uses full unedited inputs and an isolated exact source root',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'reusable-lock-test-')),files=reusableFiles();
 try{
  const result=await verifyReusableLock(files,directory,{GH_REPO:'wrong/repo',GH_ACTIONS_LOCK_REPO_ROOT:'wrong',GH_CONFIG_DIR:'trusted-tool'},(command,args,cwd,env)=>{
   assert.equal(command,'gh');assert.deepEqual(args,['actions-lock','--verify','--no-interactive','--json']);assert.equal(cwd,directory);
   assert.equal(env.GH_REPO,'splrad/steward');assert.equal(env.GH_ACTIONS_LOCK_REPO_ROOT,directory);assert.equal(env.GH_CONFIG_DIR,'trusted-tool');
   return {stdout:'{"valid":true}',stderr:'warning'};
  });
  assert.equal(result.stderr,'warning');for(const [path,bytes] of files)assert.deepEqual(await readFile(join(directory,path)),bytes);
  await assert.rejects(verifyReusableLock(new Map([['../escape.yml',Buffer.from('x')],[actionLockPath,Buffer.from('x')]]),directory,{},()=>assert.fail()),/REUSABLE_LOCK_INPUT_PATH/);
 }finally{await rm(directory, temporaryDirectoryCleanup);}
});
test('read-only native verification cannot silently rewrite source bytes',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'reusable-lock-test-')),files=reusableFiles();
 try{
  await assert.rejects(verifyReusableLock(files,directory,{},()=>{
   run(process.execPath,['-e','require("node:fs").writeFileSync(".github/workflows/actions.lock","changed")'],directory,process.env);
   return {stdout:'{"valid":true}',stderr:''};
  }),/REUSABLE_LOCK_INPUT_CHANGED/);
 }finally{await rm(directory, temporaryDirectoryCleanup);}
});

for(const stdout of ['{"valid":false}','{}','not JSON','null','[]','true','{"valid":"true"}','{"valid":1}']){
 test(`native verification rejects exit-zero invalid structured result: ${stdout}`,async()=>{
  const directory=await mkdtemp(join(tmpdir(),'reusable-lock-result-'));
  try{
   await assert.rejects(verifyReusableLock(reusableFiles(),directory,{},()=>({stdout,stderr:''})),/REUSABLE_LOCK_RESULT_/);
  }finally{await rm(directory, temporaryDirectoryCleanup);}
 });
}
test('only configured private administrator identity selects replacement; other private products remain native',()=>{
 assert.equal(dependencyMode({repository:{id:12,full_name:'org/product',private:true}},policy),'native');
 assert.equal(dependencyMode({repository:{id:1447987054,full_name:'splrad/steward-settings',private:true}},policy),'private-administrator');
 for(const repository of [{id:1447987054,full_name:'fork/settings',private:true},{id:1447987054,full_name:'splrad/steward-settings',private:false}])assert.throws(()=>dependencyMode({repository},policy),/TARGET_IDENTITY/);
});
test('complete inventory reconciles unique package versions while retaining dev; zero, missing and unresolved packages fail',()=>{
 assert.equal([...inventory(lock).values()][0].scope,'development');
 const nested=structuredClone(lock);nested.packages['node_modules/parent/node_modules/demo']=structuredClone(lock.packages['node_modules/demo']);
 assert.deepEqual(checkInventory(nested,{results:[{packages:[packageResult]}]}),{lockEntries:2,uniquePackages:1,complete:true});
 assert.throws(()=>checkInventory(lock,{results:[]}),/INCOMPLETE/);
 assert.throws(()=>inventory({lockfileVersion:3,packages:{}}),/NO_PACKAGES/);
 const local=structuredClone(lock);delete local.packages['node_modules/demo'].resolved;assert.throws(()=>inventory(local),/NPM_SOURCE/);
});
test('new high/critical are blocked, license unknown and lower severity are not silently promoted',()=>{
 for(const severity of ['HIGH','CRITICAL'])assert.equal(highFindings({results:[{packages:[{...packageResult,licenses:[],vulnerabilities:[{id:'GHSA-test',database_specific:{severity}}]}]}]}).length,1);
 assert.deepEqual(highFindings({results:[{packages:[{...packageResult,licenses:[],vulnerabilities:[{id:'GHSA-test',database_specific:{severity:'LOW'}}]}]}]}),[]);
 assert.throws(()=>highFindings({results:[{packages:[{...packageResult,vulnerabilities:[{id:'unknown'}]}]}]}),/UNKNOWN_SEVERITY/);
});
test('online scan requires token and cannot inherit an offline downgrade',()=>{
 for(const env of [{},{GH_TOKEN:''},{GH_TOKEN:'test',ZIZMOR_OFFLINE:'1'},{GH_TOKEN:'test',ZIZMOR_NO_ONLINE_AUDITS:'1'}])assert.throws(()=>requireOnline(env));
 requireOnline({GH_TOKEN:'test'});
});
function finding(severity='High'){return {ident:'known-vulnerable-actions',determinations:{severity},locations:[{symbolic:{annotation:'GHSA-cxww-7g56-2vh6',key:{Local:{verbatim_path:'scan.yml'}},route:{route:[{Key:'jobs'},{Key:'test'},{Key:'steps'},{Index:0},{Key:'uses'}]}}}]};}
test('Actions findings bind to source repository, exact SHA and GHSA; changed SHA is not swallowed by same advisory',()=>{
 const docs=new Map([['scan.yml',{jobs:{test:{steps:[{uses:'actions/download-artifact@'+SHA}]}}}]]);
 const base=actionFindings([finding()],docs),head=[{...base[0],sha:OTHER}];assert.equal(newActions(base,head).length,1);assert.equal(newActions(base,base).length,0);assert.equal(newActions(base,[]).length,0);
 assert.equal(newActions(base,[{...base[0],repository:'different/action'}]).length,1);
 assert.throws(()=>actionFindings([finding('Unknown')],docs),/ACTION_SEVERITY/);
 assert.throws(()=>actionFindings([finding()],new Map()),/ACTION_LOCATION/);
});
test('upstream source is immutable and unique; path collisions and unrecognized input fail',()=>{
 const item=policy.administrators[0];const document={jobs:{sync:{steps:[{uses:'actions/checkout@'+SHA,with:{repository:item.upstream,ref:OTHER,path:'.safe-settings-code'}}]}}};
 assert.equal(upstreamReference(YAML.stringify(document),item).sha,OTHER);
 document.jobs.sync.steps[0].with.ref='main';assert.throws(()=>upstreamReference(YAML.stringify(document),item),/UPSTREAM_SHA/);
 document.jobs.sync.steps[0].with.ref=OTHER;document.jobs.sync.steps.push(structuredClone(document.jobs.sync.steps[0]));assert.throws(()=>upstreamReference(YAML.stringify(document),item),/UPSTREAM_REFERENCE/);
 assertInputScope(['mise.lock','safe-settings/settings.yml','.mise/locks/npm/12.2.1/aube-lock.yaml',
   '.mise/locks/npm-npm/12.2.3/package.json','release-pauses.json']);
 for(const file of ['package.json','requirements.txt','.npmrc','safe-settings/validator.js','.github/workflows/extra.yml',
   'other/release-pauses.json','release-pauses.js'])assert.throws(()=>assertInputScope([file]),/INPUT_UNCOVERED/);
 assert.throws(()=>assertGovernanceOnlyScope(['release-pauses.json']),/GOVERNANCE_INPUT_UNCOVERED/);
});
test('both npm lock layouts bind exactly one registry tool and its own graph',()=>{
 for (const [key,dir] of [['npm','npm'],['npm:npm','npm-npm']]) {
  const toolPath='.mise/locks/'+dir+'/12.2.3';
  const config={tools:{[key]:'latest',node:'latest'},tool_alias:{node:'core:node'},settings:{node:{compile:false}}};
  if(key==='npm')config.tool_alias.npm='npm:npm';
  const npm={version:'12.2.3',backend:'npm:npm',aube:{path:toolPath}};
  const lock={lockfile_version:3,tools:{node:[{version:'26.13.1',backend:'core:node'}],[key]:[npm]}};
  assert.equal(privateNodeTools(config,lock).toolPath,toolPath);
  const other=key==='npm'?'npm:npm':'npm';
  assert.throws(()=>privateNodeTools(config,{...lock,tools:{...lock.tools,[other]:[npm]}}),/MISE_LOCK_SCOPE/);
  assert.throws(()=>privateNodeTools(config,{...lock,tools:{...lock.tools,[key]:[{...npm,backend:'npm:other'}]}}),/TOOL_BACKENDS/);
  assert.throws(()=>privateNodeTools(config,{...lock,tools:{...lock.tools,[key]:[{...npm,aube:{path:'elsewhere'}}]}}),/NPM_LOCK_PATH/);
 }
});
test('official supplier ranges use semver, preserve severity, and reject unknown data',()=>{
 const feed={one:{vulnerable:'<26.12.1',patched:'>=26.12.1',severity:'high',cve:'CVE-fixture'}};
 assert.equal(nodeFindings('26.12.0',feed).length,1);assert.equal(nodeFindings('26.12.1',feed).length,0);
 const advisory={ghsa_id:'GHSA-fixture',severity:'critical',vulnerabilities:[{package:{name:'mise',ecosystem:'rust'},vulnerable_version_range:'>=2025.9.13',patched_versions:'2026.10.0'}]};
 assert.equal(miseFindings('2026.9.18',[advisory]).length,1);assert.equal(miseFindings('2026.10.18',[advisory]).length,0);
 advisory.severity='unknown';assert.throws(()=>miseFindings('2026.9.18',[advisory]),/MISE_SEVERITY/);
});
test('tool execution errors are not clean scan results',()=>{
 assert.throws(()=>run(process.execPath,['-e','process.exit(2)'],process.cwd(),process.env,[0,1]),/TOOL_FAILED/);
 assert.throws(()=>run('nonexistent-private-scan-executable',[],process.cwd(),process.env),/TOOL_FAILED/);
});
test('workflow keeps private execution under dependency job, fixed policy source and native review elsewhere',async()=>{
 const workflow=YAML.parse(await readFile(new URL('../../.github/workflows/pr-validation-native.yml',import.meta.url),'utf8'));
 assert.deepEqual(Object.keys(workflow.jobs),['scope','source','governance','dependency','docs','summary']);
 assert.equal(workflow.jobs.scope.outputs.source,"${{ steps.identity.outputs.productApplicable }}");
 assert.equal(workflow.jobs.source.if,"needs.scope.outputs.source == 'true'");
 const steps=workflow.jobs.dependency.steps;
 assert.equal(steps.find(s=>s.uses?.startsWith('actions/dependency-review-action@')).if,"needs.scope.outputs.dependency-mode == 'native'");
 const scan=steps.find(s=>s.name==='Scan private administrator dependencies');assert.equal(scan.if,"startsWith(needs.scope.outputs.dependency-mode, 'private-')");assert.equal(scan['working-directory'],'policy');
 const verifier=steps.find(s=>s.name==='Install trusted reusable workflow lock verifier');
 assert.equal(verifier.if,scan.if);
 assert.match(verifier.run,/cat policy\/config\/actions-lock-version\.txt/);assert.match(verifier.run,/--pin "\$ACTIONS_LOCK_VERSION"/);
 assert.equal(verifier.env.GH_CONFIG_DIR,scan.env.GH_CONFIG_DIR);assert.ok(steps.indexOf(verifier)<steps.indexOf(scan));
 assert.equal(workflow.permissions['security-events'],undefined);
 assert.equal(steps.find(s=>s.with?.path==='policy').with.ref,'${{ job.workflow_sha }}');
 assert.equal(steps.find(s=>s.with?.path==='policy').with['fetch-depth'],0);
});

test('licenses are factual changes and unknowns, never a new allowlist gate',()=>{
 const base={results:[{source:{path:'lock'},packages:[{...packageResult,licenses:['MIT']}]}]};
 const head={results:[{source:{path:'lock'},packages:[{...packageResult,licenses:[]}]}]};
 const report=licenseFacts(base,head);assert.equal(report.changes.length,1);assert.equal(report.unknown.length,1);assert.equal(report.blocking,false);
});

test('administrator scans cannot be skipped by paths-filter; native filters include tool lock-only changes',async()=>{
 const workflow=YAML.parse(await readFile(new URL('../../.github/workflows/pr-validation-native.yml',import.meta.url),'utf8'));
 assert.equal(workflow.jobs.scope.outputs.dependency,"${{ startsWith(steps.identity.outputs.dependencyMode, 'private-') && 'true' || steps.scope.outputs.dependency }}");
 const filter=YAML.parse(workflow.jobs.scope.steps.find(s=>s.id==='scope').with.filters);assert(filter.dependency.includes('.mise/**'));
 for(const path of ['SECURITY.md','.github/SECURITY.md','docs/SECURITY.md','.copier-answers.yml']){
   assert(filter.security_policy.includes(path),path);
 }
 assert.equal(workflow.jobs.scope.outputs.governance,"${{ steps.scope.outputs.security_policy == 'true' && 'true' || steps.scope.outputs.governance }}");
 assert.equal(workflow.jobs.governance.if,"needs.scope.outputs.governance == 'true'");
 // Every administrator PR is scanned, even an unknown manifest or a documentation-only change.
 assert.equal(workflow.jobs.dependency.if,"needs.scope.outputs.dependency == 'true'");
});

test('existing Renovate regex manager extracts the scanner stable version and digest',async()=>{
 const config=JSON.parse(await readFile(new URL('../../.github/renovate.json',import.meta.url),'utf8'));
 const manager=config.customManagers.find(m=>m.depNameTemplate==='ghcr.io/google/osv-scanner-action');assert.equal(manager.datasourceTemplate,'docker');
 const text=await readFile(new URL('../../config/private-dependency-security.json',import.meta.url),'utf8');
 const match=new RegExp(manager.matchStrings[0]).exec(text);assert.match(match.groups.currentValue,/^v[0-9]+\.[0-9]+\.[0-9]+$/);assert.equal(JSON.parse(text).osvImage,`ghcr.io/google/osv-scanner-action:${match.groups.currentValue}@${match.groups.currentDigest}`);assert.match(match.groups.currentDigest,/^sha256:[a-f0-9]{64}$/);
 assert.equal(new RegExp(manager.matchStrings[0]).exec(text.replace(match.groups.currentValue,'latest')),null);
});

test('official reporter null-results means no new findings only after complete scans and reporter mode',()=>{
 const empty={results:null,experimental_config:{licenses:{summary:false,allowlist:null}}};
 assert.deepEqual(highFindings(empty,{emptyReporter:true}),[]);assert.throws(()=>highFindings(empty),/REPORTER_JSON/);assert.throws(()=>highFindings({}, {emptyReporter:true}),/REPORTER_JSON/);
});

test('all accepted workflows contribute mise versions and the runtime entry cannot omit mise',()=>{
 const doc=version=>({jobs:{run:{steps:[{uses:'jdx/mise-action@'+SHA,with:{version}}]}}});
 const documents=new Map([['runtime.yml',doc('2026.10.18')],['title.yml',doc('2026.9.18')]]);
 assert.deepEqual(miseVersions(documents,'runtime.yml'),['2026.10.18','2026.9.18']);
 const advisory={ghsa_id:'GHSA-fixture',severity:'high',vulnerabilities:[{package:{name:'mise',ecosystem:'rust'},vulnerable_version_range:'<2026.10.0',patched_versions:'2026.10.0'}]};
 assert.equal(miseVersions(documents,'runtime.yml').flatMap(v=>miseFindings(v,[advisory])).length,1);
 documents.set('runtime.yml',{jobs:{run:{steps:[]}}});assert.throws(()=>miseVersions(documents,'runtime.yml'),/MISE_RUNTIME_REQUIRED/);
 documents.set('runtime.yml',doc('2026.10.18'));documents.set('title.yml',doc('${{ inputs.version }}'));assert.throws(()=>miseVersions(documents,'runtime.yml'),/MISE_RUNTIME_VERSION/);
});
test('verified ref must be the unique longest matching tag, including equal length alternatives',()=>{
 assertVerifiedActionTag('v2.7.0',['v2','2.7.0','v2.7.0']);
 for(const tags of [['v2.7.0','x2.7.0'],['v2.7.0','v2.7.0-extra'],['v2','2.7.0']])assert.throws(()=>assertVerifiedActionTag('v2.7.0',tags),/ZIZMOR_TAG_AMBIGUOUS/);
});
test('real tar manifest inventory includes vendor paths and refuses unresolved manifests',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'private-archive-test-')),archive=join(directory,'npm.tgz'),python=process.env.PRIVATE_PYTHON??'python';
 try{
  const create=`import io,json,tarfile,sys
with tarfile.open(sys.argv[1],'w:gz') as archive:
 for path,data in [('package/package.json',{'name':'npm','version':'1.0.0'}),('package/dist/esm/package.json',{'type':'module'}),('package/vendor/extra/package.json',{'name':'extra','version':'2.0.0'} if sys.argv[2]=='valid' else {})]:
  body=json.dumps(data).encode();item=tarfile.TarInfo(path);item.size=len(body);archive.addfile(item,io.BytesIO(body))`;
  run(python,['-I','-c',create,archive,'valid'],directory,process.env);
  assert.deepEqual(archiveInventory(python,archive,run,process.env),{packages:[['extra','2.0.0'],['npm','1.0.0']],moduleScopes:['package/dist/esm/package.json']});
  run(python,['-I','-c',create,archive,'invalid'],directory,process.env);
  assert.throws(()=>archiveInventory(python,archive,run,process.env),/TOOL_FAILED/);
 }finally{await rm(directory, temporaryDirectoryCleanup);}
});
test('npm tool manifest and aube inventory must match the exact registry release',()=>{
 const version='12.2.3',id='npm@'+version,integrity='sha512-'+Buffer.alloc(64,1).toString('base64');
 const manifest={name:'mise-npm-install',private:true,dependencies:{npm:version}};
 const supplier={name:'npm',version,engines:{node:'>=26.0.0'},bundleDependencies:['cacache','semver'],
  dist:{integrity,tarball:'https://registry.npmjs.org/npm/-/npm-'+version+'.tgz'}};
 const lock={
  lockfileVersion:'9.0',
  settings:{autoInstallPeers:true,excludeLinksFromLockfile:false},
  importers:{'.':{dependencies:{npm:{specifier:version,version}}}},
  packages:{[id]:{resolution:{integrity},engines:supplier.engines,hasBin:true}},
  snapshots:{[id]:{bundledDependencies:['semver','cacache']}},
 };
 const validate=(pkg,document)=>npmToolLock(JSON.stringify(pkg),YAML.stringify(document),version,supplier);
 assert.equal(validate(manifest,lock),integrity);
 assert.throws(()=>validate({...manifest,scripts:{test:'echo unexpected'}},lock),/NPM_TOOL_MANIFEST/);
 for(const section of ['importers','packages','snapshots']){
  const extra={...lock,[section]:{...lock[section],unexpected:{}}};
  assert.throws(()=>validate(manifest,extra),/NPM_TOOL_INVENTORY/);
 }
 const wrongBundle={...lock,snapshots:{[id]:{bundledDependencies:['cacache','unexpected']}}};
 assert.throws(()=>validate(manifest,wrongBundle),/NPM_BUNDLED_INVENTORY/);
 const wrongDigest={...lock,packages:{[id]:{...lock.packages[id],resolution:{integrity:'sha512-unknown'}}}};
 assert.throws(()=>validate(manifest,wrongDigest),/NPM_TOOL_INVENTORY/);
});

test('preflight token failure still writes a failed evidence summary',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'private-preflight-test-'));
 try{
  await assert.rejects(main({PRIVATE_DEPENDENCY_EVIDENCE:directory}),/TOKEN_REQUIRED/);
  const report=JSON.parse(await readFile(join(directory,'summary.json'),'utf8'));
  assert.equal(report.complete,false);assert.equal(report.identity,null);assert.equal(report.error,'PRIVATE_DEPENDENCY_TOKEN_REQUIRED');
 }finally{await rm(directory, temporaryDirectoryCleanup);}
});

test('package identity and severity cannot be consumed by equal native advisory counts',()=>{
 const result=(version,name='demo',severity='HIGH',path='/input/package-lock.json')=>({results:[{source:{type:'lockfile',path},packages:[{package:{name,version,ecosystem:'npm'},vulnerabilities:[{id:'GHSA-fixture',database_specific:{severity}}]}]}]});
 const empty={results:null,experimental_config:{licenses:{}}};
 assert.equal(newPackageFindings(result('1.0.0'),result('1.0.0'),empty).length,0);
 for(const head of [result('1.1.0'),result('1.0.0','other'),result('1.0.0','demo','CRITICAL'),result('1.0.0','demo','HIGH','/input/npm-tool/bom.cdx.json')])assert.equal(newPackageFindings(result('1.0.0'),head,empty).length,1);
 assert.equal(newPackageFindings(result('1.0.0','demo','LOW'),result('1.0.0'),empty).length,1);
 assert.equal(newPackageFindings({results:[]},result('1.0.0'),result('1.0.0')).length,1);
});
test('severity upgrades remain new action and tool findings',()=>{
 const action={repository:'jdx/mise-action',sha:SHA,id:'GHSA-fixture',severity:'Low'};
 assert.equal(newActions([action],[{...action,severity:'High'}]).length,1);assert.equal(newActions([action],[action]).length,0);
 const tool={source:'jdx/mise',version:'2026.10.18',id:'GHSA-fixture',severity:'LOW'};
 assert.equal(newTools([tool],[{...tool,severity:'HIGH'}]).length,1);assert.equal(newTools([tool],[tool]).length,0);
});
test('mise runtime requires the exact action identity and complete SHA',()=>{
 for(const uses of ['jdx/mise-action-evil@'+SHA,'jdx/mise-action@v3','jdx/mise-action@'+SHA+'extra']){
  const docs=new Map([['runtime.yml',{jobs:{run:{steps:[{uses,with:{version:'2026.10.18'}}]}}}]]);
  assert.throws(()=>miseVersions(docs,'runtime.yml'),/MISE_RUNTIME_REQUIRED/);
 }
});


test('fixed lock exception reconstructs bytes and rejects missing, mismatched or extra inputs',async()=>{
 const digest=b=>createHash('sha256').update(b).digest('hex');
 const original=Buffer.from('{"version":1}\n'),expected=Buffer.from('{"version":2}\n');
 const patch=Buffer.from('diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1 +1 @@\n-{"version":1}\n+{"version":2}\n');
 const value={schemaVersion:1,upstream:'org/source',sourceSha:SHA,originalLockSha256:digest(original),patchSha256:digest(patch),effectiveLockSha256:digest(expected)};
 const directory=await mkdtemp(join(tmpdir(),'lock-exception-test-'));
 const attempt=async({change={},patchBytes=patch,manifestMissing=false,patchMissing=false,sourceSha=SHA,manifestHash,originalBytes=original,content=false}={})=>{
   await writeFile(join(directory,'package-lock.json'),originalBytes);
   await writeFile(join(directory,'package.json'),'unchanged');
   const common={...value}; delete common.sourceSha;
   const record=content ? {...common,schemaVersion:2,packageJsonSha256:digest('unchanged')} : value;
   const manifest=Buffer.from(JSON.stringify({...record,...change}));
   const item={upstream:value.upstream,lockException:{manifestPath:'safe-settings/upstream-lock-exception.json',patchPath:'safe-settings/upstream-package-lock.patch',manifestSha256:manifestHash??digest(manifest)}};
   if (content) item.runtimePreparations=[{manifestSha256:manifestHash??digest(manifest)}];
   return effectiveLock({directory,item,sourceSha,verifyRelease:async()=>({tag:'3.0.1',sha:sourceSha}),manifest:manifestMissing?null:manifest,patch:patchMissing?null:patchBytes});
 };
 try{
   assert.equal(await effectiveLock({manifest:null,patch:null}),null);
   assert.equal((await attempt()).effectiveLockSha256,digest(expected));
   assert.deepEqual(await readFile(join(directory,'package-lock.json')),expected);
   assert.equal(await readFile(join(directory,'package.json'),'utf8'),'unchanged');
   for(const option of [{manifestMissing:true},{patchMissing:true}])await assert.rejects(attempt(option),/FILES/);
   await assert.rejects(attempt({manifestHash:'0'.repeat(64)}),/MANIFEST_HASH/);
   await assert.rejects(attempt({sourceSha:OTHER}),/SOURCE/);
   for (const sourceSha of [SHA, OTHER]) {
     assert.equal((await attempt({content:true,sourceSha})).effectiveLockSha256,digest(expected));
   }
   for (const [options,reason] of [
     [{manifestHash:'0'.repeat(64)},/MANIFEST_HASH/],
     [{change:{packageJsonSha256:digest('different')}},/PACKAGE_HASH/],
     [{originalBytes:expected},/ORIGINAL_HASH/],
     [{patchBytes:Buffer.from('bad')},/PATCH_HASH/],
     [{change:{effectiveLockSha256:'0'.repeat(64)}},/RESULT_HASH/],
   ]) await assert.rejects(attempt({content:true,...options}),reason);
   await assert.rejects(attempt({change:{upstream:'org/other'}}),/SOURCE/);
   await assert.rejects(attempt({originalBytes:expected}),/ORIGINAL_HASH/);
   await assert.rejects(attempt({patchBytes:Buffer.from('bad')}),/PATCH_HASH/);
   await assert.rejects(attempt({change:{effectiveLockSha256:'0'.repeat(64)}}),/RESULT_HASH/);
   await assert.rejects(attempt({change:{extra:true}}),/SCHEMA/);
   const extra=Buffer.concat([patch,Buffer.from('diff --git a/extra b/extra\nnew file mode 100644\n--- /dev/null\n+++ b/extra\n@@ -0,0 +1 @@\n+unexpected\n')]);
   await assert.rejects(attempt({patchBytes:extra,change:{patchSha256:digest(extra)}}),/TARGET/);
 }finally{await rm(directory, temporaryDirectoryCleanup);}
});


test('content approval follows the checkout tag to the released commit and checks its installer', async () => {
  const code = 'echo fixture';
  const preparation = {phase:'after-install',directory:'.safe-settings-code',sha256:createHash('sha256').update(code).digest('hex')};
  const item = {...policy.administrators[0],runtimePreparations:[preparation]};
  const [root,tools] = syncFixture().jobs.sync.steps;
  const checkout = {uses:'actions/checkout@'+SHA,with:{repository:item.upstream,ref:OTHER,path:preparation.directory}};
  const step = {shell:'bash','working-directory':preparation.directory,run:code};
  const install = {run:'npm ci --ignore-scripts --no-audit --no-fund'};
  const sync = {run:'npm run full-sync'};
  const job = {defaults:{run:{'working-directory':preparation.directory}},steps:[root,checkout,tools,step,install,sync]};
  const workflow = YAML.stringify({jobs:{sync:job}});
  const tag = '3.0.1';
  const source = upstreamReference(workflow.replace('ref: '+OTHER,'ref: '+OTHER+' # '+tag),item);
  assert.equal(source.tag,tag);
  const release = {tag_name:tag,draft:false,prerelease:false};
  const commit = {type:'commit',sha:OTHER};
  const ref = {ref:'refs/tags/'+tag,object:commit};
  const attempt = (options={}) => verifyUpstreamRelease({...source,...options.source},item,preparation,async path => {
    const root = '/repos/'+item.upstream;
    if (path === root+'/releases/tags/'+tag) return {...release,...options.release};
    if (path === root+'/git/ref/tags/'+tag) return {...ref,...options.ref};
    if (path === root+'/git/tags/'+SHA) return {sha:SHA,object:commit};
    if (path === root+'/git/trees/'+OTHER) return {truncated:false,tree:[
      ...['package.json','package-lock.json'].map(path => ({path,type:'blob',mode:'100644'})),...(options.extraInputs??[])]};
    throw Error('unexpected request '+path);
  });
  assert.deepEqual(await attempt(),{tag,sha:OTHER});
  assert.deepEqual(await attempt({ref:{object:{type:'tag',sha:SHA}}}),{tag,sha:OTHER});
  for (const options of [{release:{draft:true}},{release:{prerelease:true}},{release:{tag_name:'other'}},
    {ref:{ref:'refs/heads/'+tag}},{ref:{object:{type:'commit',sha:SHA}}},{source:{tag:'3.0.1-rc.1'}},
    {source:{tag:undefined}}]) await assert.rejects(attempt(options),/LOCK_EXCEPTION_RELEASE/);
  for (const path of ['npm-shrinkwrap.json','.npmrc']) {
    await assert.rejects(attempt({extraInputs:[{path}]}),/LOCK_EXCEPTION_NPM_INPUTS/);
  }
  const changed = (steps,otherJobs={}) => {
    const jobs = {sync:{...job,steps},...otherJobs};
    const text = YAML.stringify({jobs}).replace('ref: '+OTHER,'ref: '+OTHER+' # '+tag);
    return attempt({source:upstreamReference(text,item)});
  };
  for (const invalid of [{if:'false'},{'working-directory':'other'},{'continue-on-error':true},
    {env:{NPM_CONFIG_IGNORE_SCRIPTS:'false'}},{run:install.run+'\necho extra'},{run:'npm ci'},{shell:'pwsh'}]) {
    await assert.rejects(changed([checkout,step,{...install,...invalid},sync]),/LOCK_EXCEPTION_INSTALL/);
  }
  for (const steps of [[checkout,step,install,install,sync],[checkout,step,install,sync,install],
    [step,install,checkout,sync],[checkout,step,install,{...sync,'working-directory':'other'}]]) {
    await assert.rejects(changed(steps),/LOCK_EXCEPTION_INSTALL/);
  }
  await assert.rejects(changed(job.steps,{other:{steps:[install]}}),/LOCK_EXCEPTION_INSTALL/);
  await assert.rejects(changed([{...checkout,if:'false'},step,install,sync]),/LOCK_EXCEPTION_CHECKOUT/);
  await assert.rejects(changed([checkout,step,install,{...sync,if:'always()'}]),/LOCK_EXCEPTION_INSTALL/);
  for (const extra of [{run:'echo extra',shell:'bash'},{uses:'org/other@'+SHA}]) {
    await assert.rejects(changed([root,checkout,tools,extra,step,install,sync]),/MISE_RUNTIME_UNMODELED/);
  }
  for (const env of [{NODE_OPTIONS:'--inspect'},{NPM_CONFIG_PREFIX:'other'}]) {
    for (const doc of [{env,jobs:{sync:job}},{jobs:{sync:{...job,env}}}]) {
      const text = YAML.stringify(doc).replace('ref: '+OTHER,'ref: '+OTHER+' # '+tag);
      await assert.rejects(attempt({source:upstreamReference(text,item)}),/SHELL_OVERRIDE|INSTALL_ENV/);
    }
  }
  for (const invalid of [{if:'false'},{run:'echo stale'}]) {
    await assert.rejects(changed([checkout,{...step,...invalid},install,sync]),/LOCK_EXCEPTION_RUNTIME_STEP/);
  }
});

test('failed trusted tools retain exit diagnostics without credential values',()=>{
 const secret='fixture-token-do-not-record';
 assert.throws(()=>run(process.execPath,['-e','console.error("scanner denied "+process.env.GH_TOKEN);process.exit(127)'],process.cwd(),{...process.env,GH_TOKEN:secret}),error=>{
   assert.equal(error.toolFailure.exitStatus,127);
   assert.match(error.toolFailure.stderr,/scanner denied \[REDACTED\]/);
   assert.ok(!error.toolFailure.stderr.includes(secret));
   return /TOOL_FAILED/.test(error.message);
 });
});

test('scan normalization replaces existing output and leaves only the final file',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'private-output-test-'));
 try{
  const path=join(directory,'osv.json');await writeFile(path,'original');
  await replaceScanOutput(path,{results:[]});
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),{results:[]});
  const {readdir}=await import('node:fs/promises');
  assert.deepEqual(await readdir(directory),['osv.json']);
 }finally{await rm(directory, temporaryDirectoryCleanup);}
});


test('Docker output permissions and sandbox arguments cover POSIX and Windows branches',async()=>{
 const fs=await import('node:fs'),child=await import('node:child_process');
 const {syncBuiltinESMExports}=await import('node:module');
 const originalSpawn=child.default.spawnSync,originalChmod=fs.default.chmodSync;
 const getgidDescriptor=Object.getOwnPropertyDescriptor(process,'getgid');
 const directory=await mkdtemp(join(tmpdir(),'private-docker-test-'));
 const calls=[],modes=[];
 try{
  child.default.spawnSync=(command,args)=>{calls.push({command,args});return {status:0,stdout:'',stderr:''};};
  fs.default.chmodSync=(path,mode)=>{modes.push({path,mode});return originalChmod(path,mode);};
  syncBuiltinESMExports();
  for(const posix of [true,false]){
   Object.defineProperty(process,'getgid',{configurable:true,value:posix?()=>123:undefined});
   docker('pinned-image','/root/osv-reporter',directory,directory,['--old=/input/osv.json'],false);
   const {command,args}=calls.at(-1);assert.equal(command,'docker');
   for(const flag of ['--cap-drop=ALL','--security-opt=no-new-privileges','--read-only','--network=none'])assert.ok(args.includes(flag));
   assert.equal(args[args.indexOf('--tmpfs')+1],'/tmp:rw,noexec,nosuid,size=128m');
   assert.ok(args.includes(directory+':/input:ro'));
   assert.ok(args.includes(directory+':/out'));
   if(posix){
    assert.equal(args[args.indexOf('--group-add')+1],String(fs.statSync(directory).gid));
    assert.deepEqual(modes,[{path:directory,mode:0o770}]);
    if(getgidDescriptor)assert.equal(fs.statSync(directory).mode&0o777,0o770);
   }else assert.ok(!args.includes('--group-add'));
  }
  assert.equal(modes.length,1);
 }finally{
  child.default.spawnSync=originalSpawn;fs.default.chmodSync=originalChmod;
  if(getgidDescriptor)Object.defineProperty(process,'getgid',getgidDescriptor);else delete process.getgid;
  syncBuiltinESMExports();await rm(directory, temporaryDirectoryCleanup);
 }
});

test('bootstrap control is exact nondependency data, with no executable or dependency extensions',()=>{
 assertInputScope(['acceptance/bootstrap-target.json']);
 for(const path of ['acceptance/other.json','acceptance/bootstrap-target.js','acceptance/package.json'])assert.throws(()=>assertInputScope([path]),/INPUT_UNCOVERED/);
 const target={schemaVersion:1,repositoryId:12,purpose:'bootstrap-only'};
 assert.equal(parseAcceptanceTarget(JSON.stringify(target)),12);
 for(const bad of [{...target,run:'execute'},{...target,dependencies:{}},{...target,repositoryId:0},null])assert.throws(()=>parseAcceptanceTarget(JSON.stringify(bad)),/^Error: BOOTSTRAP_ACCEPTANCE_TARGET_INVALID$/);
});

test('Copier admission requires trusted template bytes and original versioned answers',async()=>{
 const paths=['.github/labeler.yml','.github/workflows/pr-labeler.yml'];
 const templates=new Map(await Promise.all(paths.map(async path=>[path,await readFile(new URL('../../templates/repository/'+path,import.meta.url))])));
 const files=new Map(templates);files.set('.copier-answers.yml',Buffer.from('_src_path: https://github.com/splrad/steward.git\n_commit: v0.2.0\n'));
 assertInputScope([...files.keys()]);assertCopierInputs(files,ref=>ref==='v0.2.0'?templates:null);
 const adopted=new Map(files);
 adopted.set('.copier-answers.yml',Buffer.concat([files.get('.copier-answers.yml'),Buffer.from('product_repository: splrad/fixture\n')]));
 assertCopierInputs(adopted,()=>templates,paths,'splrad/fixture');
 assert.throws(()=>assertCopierInputs(adopted,()=>templates,paths,'splrad/other'),/COPIER_ANSWERS/);
 for(const tag of ['v1!2.3.5','v1.2.3.4','v1.2.3.post1','V1.2.3+local.1']){
  const versioned=new Map(files);versioned.set('.copier-answers.yml',Buffer.from('_src_path: https://github.com/splrad/steward.git\n_commit: '+tag+'\n'));
  assertCopierInputs(versioned,ref=>ref===tag?templates:null);
  assert.throws(()=>assertCopierInputs(versioned,()=>null),/COPIER_TEMPLATE_SOURCE/);
 }
 for(const tag of ['v1.2.3^{commit}','v1.2.3:path','v1.2.3/other','--help']){
  const invalid=new Map(files);invalid.set('.copier-answers.yml',Buffer.from('_src_path: https://github.com/splrad/steward.git\n_commit: '+tag+'\n'));
  assert.throws(()=>assertCopierInputs(invalid,()=>templates),/COPIER_ANSWERS/);
 }
 assert.throws(()=>assertCopierInputs(files,()=>null),/COPIER_TEMPLATE_SOURCE/);
 for(const path of paths){const changed=new Map(files);changed.set(path,Buffer.from('unreviewed'));assert.throws(()=>assertCopierInputs(changed,()=>templates),/COPIER_TEMPLATE_BYTES/);}
 for(const text of ['_src_path: https://example.invalid/template\n_commit: v0.2.0\n','_src_path: https://github.com/splrad/steward.git\n_commit: main\n','_src_path: https://github.com/splrad/steward.git\n_commit: v0.2.0\n_tasks: bad\n']){
  const changed=new Map(files);changed.set('.copier-answers.yml',Buffer.from(text));assert.throws(()=>assertCopierInputs(changed,()=>templates),/COPIER_ANSWERS/);
 }
 for(const path of ['.github/workflows/custom-labeler.yml','.copier-answers.yaml','.github/labeler.js'])assert.throws(()=>assertInputScope([path]),/INPUT_UNCOVERED/);
});

test('private governance registration binds native identity and rejects product inputs',()=>{
 const event={repository:{id:42,full_name:'splrad/fixture',private:true,owner:{id:302208797}}};
 assert.equal(dependencyMode(event,policy,'42'),'private-governance');
 assert.equal(dependencyMode(event,policy),'native');
 for(const id of ['43','true','042'])assert.throws(()=>dependencyMode(event,policy,id),/GOVERNANCE_REGISTRATION/);
 for(const repository of [{...event.repository,private:false},{...event.repository,owner:{id:1}},{...event.repository,full_name:'fork/fixture'}])assert.throws(()=>dependencyMode({repository},policy,'42'),/GOVERNANCE_REGISTRATION/);
 assertInputScope(['SECURITY.md']);
 assert.throws(()=>assertInputScope(['docs/SECURITY.md']),/INPUT_UNCOVERED/);
 assertGovernanceOnlyScope(['README.md','SECURITY.md','.copier-answers.yml','.github/workflows/pr-labeler.yml']);
 for(const path of ['.github/SECURITY.md','safe-settings/settings.yml','mise.lock','package-lock.json','package.json','src/index.js','.github/workflows/build.yml'])assert.throws(()=>assertGovernanceOnlyScope([path]),/GOVERNANCE_INPUT_UNCOVERED/);
});

test('select the model worker scanner only for the installed private repository',()=>{
  const repository={id:1477727154,full_name:'splrad/steward-model-jobs',private:true,owner:{id:302208797}};
  const policy={administrators:[]};
  assert.equal(dependencyMode({repository},policy),'private-model-jobs');
  for(const change of [{private:false},{full_name:'splrad/other'},{owner:{id:1}}]){
    assert.throws(()=>dependencyMode({repository:{...repository,...change}},policy),/MODEL_REPOSITORY_IDENTITY/);
  }
  assert.equal(dependencyMode({repository:{...repository,id:1}},policy),'native');
  assertModelJobsScope(['README.md','package.json','package-lock.json','.github/workflows/model.yml','session.test.mjs']);
  assertModelJobsScope(['.github/dependabot.yml']);
  assert.throws(()=>assertGovernanceOnlyScope(['.github/dependabot.yml']),/UNCOVERED/);
  for(const path of ['renovate.json','.github/renovate.json','.github/dependabot.yaml','requirements.txt','nested/package.json','other/package-lock.json','.github/workflows/unknown.yml']){
    assert.throws(()=>assertModelJobsScope([path]),/UNCOVERED/);
  }
});
test('model scanner requires matching declarations and installed lock entries',()=>{
  const pkg={name:'@splrad/steward-model-jobs',private:true,version:'1',dependencies:{sample:'1.0.0'}};
  const lock={packages:{'':{...pkg},'node_modules/sample':{version:'1.0.0'}}};
  checkModelManifest(pkg,lock);
  for(const invalid of [null,false,0,'',[]]){
    assert.throws(()=>checkModelManifest({...pkg,peerDependencies:invalid},lock),/MODEL_NPM_DECLARATION/);
    assert.throws(()=>checkModelManifest(pkg,{packages:{...lock.packages,'':{...pkg,peerDependencies:invalid}}}),/MODEL_NPM_DECLARATION/);
  }
  const range={...pkg,dependencies:{sample:'^1.0.0'}};
  checkModelManifest(range,{packages:{...lock.packages,'':range}});
  for(const spec of ['^2.0.0','file:../sample','git+https://example.invalid/sample.git','latest']){
    const manifest={...pkg,dependencies:{sample:spec}};
    assert.throws(()=>checkModelManifest(manifest,{packages:{...lock.packages,'':manifest}}),/MODEL_NPM_DECLARATION/);
  }
  assert.throws(()=>checkModelManifest({...pkg,dependencies:{sample:'2.0.0'}},lock),/MODEL_NPM_DECLARATION/);
  assert.throws(()=>checkModelManifest({...pkg,workspaces:['other']},lock),/MODEL_MANIFEST/);
  assert.throws(()=>checkModelManifest(pkg,{packages:{'':pkg}}),/MODEL_NPM_DECLARATION/);
  for(const [spec,entryName] of [['1.0.0','other'],['npm:other@1.0.0','sample']]){
    const manifest={...pkg,dependencies:{sample:spec}};
    assert.throws(()=>checkModelManifest(manifest,{packages:{'':manifest,'node_modules/sample':{name:entryName,version:'1.0.0'}}}),/MODEL_NPM_DECLARATION/);
  }
});

test('model updates cover the root package and Actions while leaving CLI resolution and Copier to their owners',()=>{
  const config=YAML.parse(readFileSync(new URL('../../config/private-model-jobs/dependabot.yml',import.meta.url),'utf8'));
  assert.equal(config.version,2);
  assert.deepEqual(config.updates.map(u=>[u['package-ecosystem'],u.directory]),[['npm','/'],['github-actions','/']]);
  const [npm,actions]=config.updates;
  for(const update of config.updates){
    assert.equal(update.schedule.interval,'weekly');
    assert.equal(update.schedule.timezone,'Asia/Shanghai');
    assert.ok(update['open-pull-requests-limit']>0);
  }
  assert.deepEqual(npm.ignore,[{'dependency-name':'@openai/codex',
    'update-types':['major','minor','patch'].map(kind=>'version-update:semver-'+kind)}]);
  assert.deepEqual(actions['exclude-paths'],['.github/workflows/pr-title.yml','.github/workflows/pr-labeler.yml']);
});

test('model dependency job compares Git snapshots from template adoption through npm updates',async t=>{
  const workspace=await mkdtemp(join(tmpdir(),'model-scan-test-'));
  const evidence=await mkdtemp(join(tmpdir(),'model-evidence-test-'));
  t.after(()=>Promise.all([workspace,evidence].map(path=>rm(path, temporaryDirectoryCleanup))));
  const git=(...args)=>childProcess.execFileSync('git',args,{cwd:workspace,encoding:'utf8'}).trim();
  git('init','--initial-branch=main');
  git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  function commit(message){
    git('add','--all');git('commit','--no-gpg-sign','--signoff','-m',message);
    return git('rev-parse','HEAD');
  }
  const repository={id:1477727154,full_name:'splrad/steward-model-jobs',private:true,owner:{id:302208797}};
  const env={VALIDATION_WORKSPACE:workspace,PRIVATE_DEPENDENCY_EVIDENCE:evidence,PRIVATE_ZIZMOR:'fixture-zizmor',
    GH_TOKEN:'fixture',GITHUB_REPOSITORY:repository.full_name,GITHUB_REPOSITORY_ID:String(repository.id),
    GITHUB_EVENT_NAME:'pull_request',GITHUB_EVENT_PATH:join(evidence,'event.json'),WORKFLOW_REPOSITORY:'splrad/steward',
    WORKFLOW_PATH:'.github/workflows/pr-validation-native.yml',WORKFLOW_SHA:OTHER};
  async function compare(base,head){
    git('update-ref','refs/remotes/origin/main',base);
    await writeFile(env.GITHUB_EVENT_PATH,JSON.stringify({repository,pull_request:{base:{repo:repository,ref:'main',sha:base},head:{sha:head}}}));
    return main(env,()=>OTHER);
  }
  const action='example/fixture-action';
  t.mock.method(globalThis,'fetch',async url=>{
    const path=new URL(url).pathname;
    if(path==='/repos/'+action)return Response.json({private:false,id:21,owner:{id:22}});
    if(path==='/repos/'+action+'/commits/v1.0.0')return Response.json({sha:SHA});
    throw Error('Unexpected fixture request: '+path);
  });
  const tools=[];
  const mock=t.mock.method(childProcess,'spawnSync',(command,args)=>{
    const success=stdout=>({status:0,stdout,stderr:''});
    if(command==='git' && args.includes('ls-remote'))return success(SHA+'\trefs/tags/v1.0.0\n');
    if(command==='fixture-zizmor')return success('[]');
    assert.equal(command,'docker');
    const entry=args[args.indexOf('--entrypoint')+1];
    const mount=suffix=>args.find(arg=>arg.endsWith(suffix)).slice(0,-suffix.length);
    const input=mount(':/input:ro'),output=mount(':/out');
    tools.push(entry);
    if(entry==='/root/osv-scanner'){
      const pkg=JSON.parse(readFileSync(join(input,'package-lock.json'),'utf8')).packages['node_modules/demo'];
      writeFileSync(join(output,'osv.json'),JSON.stringify({results:[{source:{path:'package-lock.json'},
        packages:[{package:{ecosystem:'npm',name:'demo',version:pkg.version}}]}]}));
    }else{
      assert.equal(entry,'/root/osv-reporter');
      writeFileSync(join(output,'new.json'),'{"results":[]}');
    }
    return success('');
  });
  syncBuiltinESMExports();
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports();});
  await writeFile(join(workspace,'README.md'),'Seed\n');
  const seed=commit('seed');
  await mkdir(join(workspace,'.github/workflows'),{recursive:true});
  await writeFile(join(workspace,'.github/workflows/actions.lock'),YAML.stringify({version:'v0.0.3',
    workflows:{},dependencies:{[action+'@'+SHA]:{commit:'sha1-'+SHA,ref:'v1.0.0',repo_id:21,owner_id:22}}}));
  const template=commit('adopt governance inputs');
  const adoption=await compare(seed,template);
  assert.equal(adoption.complete,true);
  assert.equal(adoption.snapshots.head.npmLockSha256,null);
  assert.deepEqual(adoption.snapshots.head.actions.map(item=>item.repo),[action]);
  assert.deepEqual(tools.splice(0),['/root/osv-reporter']);
  async function application(version){
    const manifest={name:'@splrad/steward-model-jobs',private:true,version:'1',dependencies:{demo:version}};
    const packages={'':manifest,'node_modules/demo':{version,resolved:'https://registry.npmjs.org/demo/-/demo-'+version+'.tgz'}};
    await writeFile(join(workspace,'package.json'),JSON.stringify(manifest));
    await writeFile(join(workspace,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages}));
    return commit('install '+version);
  }
  const first=await application('1.0.0');
  assert.equal((await compare(template,first)).snapshots.head.inventory.uniquePackages,1);
  assert.deepEqual(tools.splice(0),['/root/osv-scanner','/root/osv-reporter']);
  const next=await application('2.0.0');
  const update=await compare(first,next);
  assert.equal(update.complete,true);
  assert.notEqual(update.snapshots.base.npmLockSha256,update.snapshots.head.npmLockSha256);
  assert.deepEqual(tools.splice(0),['/root/osv-scanner','/root/osv-scanner','/root/osv-reporter']);
  const updater=join(workspace,'.github/dependabot.yml');
  const contract=readFileSync(new URL('../../config/private-model-jobs/dependabot.yml',import.meta.url),'utf8');
  await writeFile(updater,contract);
  const adopted=commit('enable managed version updates');
  const checked=await compare(next,adopted);
  assert.equal(checked.snapshots.base.dependabot,false);
  assert.equal(checked.snapshots.head.dependabot,true);
  assert.deepEqual(tools.splice(0),['/root/osv-scanner','/root/osv-scanner','/root/osv-reporter']);
  assert.equal((await compare(adopted,await application('2.0.1'))).complete,true);
  for(const invalid of ['',contract.replace('@openai/codex','demo'),contract.replace('pr-title.yml','test.yml'),
    contract.replace('directory: /','directory: /other'),contract+'    target-branch: elsewhere\n']){
    await writeFile(updater,invalid);
    await assert.rejects(compare(adopted,commit('invalid updater')),/MODEL_DEPENDABOT_CONFIG/);
  }
  await rm(updater);
  await assert.rejects(compare(adopted,commit('remove updater')),/MODEL_DEPENDABOT_REMOVED/);
  await rm(join(workspace,'package-lock.json'));
  await assert.rejects(compare(next,commit('remove lock')),/MODEL_NPM_PAIR/);
  await rm(join(workspace,'package.json'));
  await writeFile(updater,contract);
  const early=commit('adopt updater before the application');
  const setup=await compare(template,early);
  assert.equal(setup.snapshots.head.dependabot,true);
  assert.equal(setup.snapshots.head.npmLockSha256,null);
  await writeFile(join(workspace,'model.mjs'),'export {};\n');
  await assert.rejects(compare(early,commit('application with updater but without manifests')),/GOVERNANCE_INPUT_UNCOVERED/);
  await rm(updater);
  await assert.rejects(compare(template,commit('application without manifests')),/GOVERNANCE_INPUT_UNCOVERED/);
});

test('lock renewal keeps upstream additions and the approved fixes, and detects incompatible overlaps', () => {
  const entry = version => ({version,resolved:'https://registry.npmjs.org/demo/-/demo-'+version+'.tgz',integrity:'sha512-AAAA'});
  const bytes = packages => Buffer.from(JSON.stringify({lockfileVersion:3,packages:{'':{},...packages}}));
  const before = bytes({demo:entry('1.0.0'),removed:entry('1.0.0')});
  const approved = bytes({demo:entry('1.2.0')});
  const next = bytes({demo:entry('1.1.0'),added:entry('2.0.0'),removed:entry('1.0.0')});
  assert.deepEqual(JSON.parse(rebaseLock(before,approved,next)).packages,{'':{},added:entry('2.0.0'),demo:entry('1.2.0')});
  const superseded = bytes({demo:entry('1.3.0')});
  assert.deepEqual(rebaseLock(before,approved,superseded),superseded);
  assert.throws(()=>rebaseLock(before,approved,bytes({demo:{...entry('1.1.0'),dependencies:{x:'2'}}})),/PROPOSAL_OVERLAP/);
  assert.throws(()=>rebaseLock(before,approved,bytes({demo:{...entry('1.2.0'),integrity:'sha512-BBBB'}})),/PROPOSAL_OVERLAP/);
});

test('a proposed patch replays against the new release and requires a separate approved record', async t => {
  const root=await mkdtemp(join(tmpdir(),'lock-proposal-test-'));
  t.after(()=>rm(root,temporaryDirectoryCleanup));
  const bytes = packages => Buffer.from(JSON.stringify({lockfileVersion:3,packages:{'':{},...packages}},null,2)+'\n');
  const original=bytes({}), approved=bytes({demo:{version:'1.0.1'}}), next=bytes({new:{version:'2.0.0'}});
  const oldManifest=Buffer.from('old'), packageJson=Buffer.from('{}'), upstream='org/demo';
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  const oldPatch=Buffer.from('diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1 +1 @@\n-old\n+new\n');
  const run=digest(oldManifest)+' 1\\t1\\tpackage-lock.json';
  const output=join(root,'proposal');
  await writeLockProposal({original,approved,next,packageJson,upstream,oldManifest,oldPatch,run,output});
  const manifest=await readFile(join(output,'upstream-lock-exception.json'));
  const patch=await readFile(join(output,'upstream-package-lock.patch'));
  const {preparation,oldStat,newStat}=JSON.parse(await readFile(join(output,'review.json')));
  assert.equal(preparation.sha256,digest(run.replace(digest(oldManifest),digest(manifest)).replace(oldStat,newStat)));
  const item={upstream,lockException:{},runtimePreparations:[]};
  const input={item,sourceSha:SHA,directory:root,manifest,patch,verifyRelease:async()=>({sha:SHA})};
  await writeFile(join(root,'package.json'),packageJson);
  await writeFile(join(root,'package-lock.json'),next);
  await assert.rejects(effectiveLock(input),/LOCK_EXCEPTION_MANIFEST_HASH/);
  item.runtimePreparations.push(preparation);
  await effectiveLock(input);
  assert.deepEqual(await readFile(join(root,'package-lock.json')), rebaseLock(original,approved,next));
});

test('administrator upgrade snapshots generate a proposal, reject stale approval, and verify retirement separately',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'settings-upgrade-'));
  t.after(()=>rm(directory,temporaryDirectoryCleanup));
  const output=join(directory,'lock-proposal'),file=join(directory,'package-lock.json');
  const encode=value=>Buffer.from(JSON.stringify(value)+'\n');
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  const bytes=packages=>encode({lockfileVersion:3,packages:{'':{},...packages}});
  const fixed={demo:{version:'1.0.1'}}, original=bytes({}), approved=bytes(fixed), next=bytes({other:{version:'2.0.0'}});
  const oldPatch=Buffer.from('diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1 +1 @@\n-'+original+'+'+approved);
  const packageJson=Buffer.from('{}'), upstream=policy.administrators[0].upstream;
  const manifest=encode({schemaVersion:2,upstream,originalLockSha256:digest(original),effectiveLockSha256:digest(approved),
    packageJsonSha256:digest(packageJson),patchSha256:digest(oldPatch)});
  const code='echo '+digest(manifest)+' 1\\t1\\tpackage-lock.json';
  const prep={phase:'after-install',directory:'.safe-settings-code',sha256:digest(code),manifestSha256:digest(manifest)};
  const item={...policy.administrators[0],lockException:{...policy.administrators[0].lockException},runtimePreparations:[prep]};
  const [root,tools]=syncFixture().jobs.sync.steps;
  function source(sha,tag,apply){
    const checkout={uses:'actions/checkout@'+SHA,with:{repository:upstream,ref:sha,path:prep.directory}};
    const steps=[root,checkout,tools];
    if(apply)steps.push({shell:'bash','working-directory':prep.directory,run:code});
    steps.push({run:'npm ci --ignore-scripts --no-audit --no-fund'},{run:'npm run full-sync'});
    const workflow=YAML.stringify({jobs:{sync:{defaults:{run:{'working-directory':prep.directory}},steps}}});
    return upstreamReference(workflow.replace('ref: '+sha,'ref: '+sha+' # '+tag),item);
  }
  const old=source(SHA,'3.0.1',true), update=source(OTHER,'3.0.2',true);
  async function get(path){
    for(const s of [old,update]){
      if(path.endsWith('/releases/tags/'+s.tag))return {tag_name:s.tag,draft:false,prerelease:false};
      if(path.endsWith('/git/ref/tags/'+s.tag))return {ref:'refs/tags/'+s.tag,object:{type:'commit',sha:s.sha}};
      if(path.endsWith('/git/trees/'+s.sha))return {truncated:false,tree:['package.json','package-lock.json'].map(path=>({path,type:'blob',mode:'100644'}))};
    }
    assert.fail(path);
  }
  const common={directory,output,event:'pull_request',item,manifest,patch:oldPatch,get};
  await writeFile(join(directory,'package.json'),packageJson);await writeFile(file,original);
  const base=await reviewLockSnapshot({...common,side:'base',source:old});
  assert.deepEqual(base.effective,approved);
  await writeFile(file,next);
  const head={...common,side:'head',source:update,base};
  await assert.rejects(reviewLockSnapshot(head),/LOCK_EXCEPTION_ORIGINAL_HASH/);
  for(const name of ['review.json','upstream-package-lock.patch','upstream-lock-exception.json'])assert.ok((await readFile(join(output,name))).length);
  assert.deepEqual(await readFile(file),next);
  const removal={...head,manifest:null,patch:null};
  await assert.rejects(reviewLockSnapshot(removal),/LOCK_EXCEPTION_REMOVAL_STEP/);
  removal.source=source(OTHER,'3.0.2',false);
  await assert.rejects(reviewLockSnapshot(removal),/LOCK_EXCEPTION_REMOVAL_REVIEW/);
  const receipt=JSON.parse(await readFile(join(output,'review.json')));
  assert.equal(receipt.absorbed,false);
  const {status,absorbed,...binding}=receipt;
  item.lockException.reviewedRemovals=[{...binding,sourceSha:SHA}];
  await assert.rejects(reviewLockSnapshot(removal),/LOCK_EXCEPTION_REMOVAL_REVIEW/);
  item.lockException.reviewedRemovals=[binding];
  assert.equal((await reviewLockSnapshot(removal)).exception,null);
  delete item.lockException.reviewedRemovals;
  await writeFile(file,bytes({...fixed,other:{version:'2.0.0'}}));
  assert.equal((await reviewLockSnapshot(removal)).exception,null);
  assert.equal(JSON.parse(await readFile(join(output,'review.json'))).absorbed,true);
});
