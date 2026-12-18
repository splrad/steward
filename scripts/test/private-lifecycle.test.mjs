import { temporaryDirectoryCleanup } from './temporary-directory.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import YAML from 'yaml';
import {dependencyMode,loadPolicy,assertGovernanceOnlyScope} from '../private-dependency-policy.mjs';
import {assertLifecycleScope,assertLifecycleSnapshot,lifecycleSupport,lifecycleWorkflows,lifecycleMiseVersions,lifecycleReusable,assertLifecycleMissingActionLock,lifecycleUpdaters} from '../private-lifecycle-policy.mjs';
const SHA='a'.repeat(40),OLD='b'.repeat(40),activePolicy=await loadPolicy();
const loadControllerTemplate=(_sha,path)=>readFile(new URL(path.endsWith('steward-release-publish.yml')
 ? '../../templates/lifecycle-sample/legacy-release-publish.yml' : '../../'+path,import.meta.url));
const event={repository:{id:1448797077,full_name:'splrad/steward-e10-lifecycle-20261107',private:true,owner:{id:302208797}}};
async function sample(){
 const files=new Map();
 for(const path of lifecycleSupport)files.set(path,await readFile(new URL('../../templates/lifecycle-sample/'+path,import.meta.url)));
 for(const path of lifecycleWorkflows){
  const doc=YAML.parse((await loadControllerTemplate(SHA,'templates/release/'+path.split('/').at(-1))).toString());
  for(const job of Object.values(doc.jobs)){if(job.uses)job.uses='splrad/steward/.github/workflows/product-release.yml@'+SHA;for(const step of job.steps??[])if(step.with?.repository==='splrad/steward')step.with.ref=SHA;}
  files.set(path,Buffer.from(YAML.stringify(doc)));
 }
 for(const [path,text] of Object.entries({
  'acceptance-app.js':'/** @param {string} value */\nexport function sampleLabel(value) { return value === "ready" ? "就绪" : "等待"; }\n',
  'acceptance-app.test.js':'import {test} from "node:test"; import assert from "node:assert/strict"; import {sampleLabel} from "./dist/acceptance-app.js"; test("labels",()=>{assert.equal(sampleLabel("ready"),"就绪");assert.equal(sampleLabel("other"),"等待");});\n',
  VERSION:'0.0.0\n','release-please-config.json':JSON.stringify({'separate-pull-requests':false,'include-component-in-tag':false,packages:{'.':{'release-type':'simple','version-file':'VERSION'}}}),
  '.release-please-manifest.json':'{".":"0.0.0"}',
  '.github/delivery.json':JSON.stringify({schemaVersion:1,units:[{id:'app',path:'.',notesPath:'.release-notes/app.md',assets:[{id:'app',name:'app-${version}.zip',mediaType:'application/zip'}],channels:[]}],repositoryAuthors:[{id:44151430,evidence:'fixture author'}]})
 }))files.set(path,Buffer.from(text));
 return files;
}
test('lifecycle mode requires exact registered private identity without changing other governance admission',()=>{
 assert.deepEqual(activePolicy.lifecycleSamples,[]);
 const administrator={id:1447987054,full_name:'splrad/steward-settings',private:true};
 assert.equal(dependencyMode({repository:administrator},activePolicy),'private-administrator');
 assert.equal(dependencyMode(event,activePolicy),'native');
 const policy={...activePolicy,lifecycleSamples:[{repositoryId:event.repository.id,repository:event.repository.full_name}]};
 assert.equal(dependencyMode(event,policy,'1448797077'),'private-lifecycle');
 for(const registration of [undefined,'','1448797078'])assert.throws(()=>dependencyMode(event,policy,registration),/LIFECYCLE_IDENTITY/);
 for(const repository of [{...event.repository,private:false},{...event.repository,full_name:'splrad/other'},{...event.repository,owner:{id:1}}])assert.throws(()=>dependencyMode({repository},policy,'1448797077'),/LIFECYCLE_IDENTITY/);
 assert.equal(dependencyMode({repository:{...event.repository,id:42,full_name:'splrad/other'}},policy,'42'),'private-governance');
 assert.throws(()=>assertGovernanceOnlyScope(['acceptance-app.js']),/GOVERNANCE_INPUT_UNCOVERED/);
 for(const path of ['src/other.js','package-lock.yaml','mise.toml','.npmrc','.github/workflows/other.yml','dist/acceptance-app.js'])assert.throws(()=>assertLifecycleScope([path]),/GOVERNANCE_INPUT_UNCOVERED/);
});
test('empty governance base and complete dependency-free application are distinguished',async()=>{
 assert.equal((await assertLifecycleSnapshot(new Map([['README.md',Buffer.from('seed')]]),{side:'base'})).application,false);
 await assert.rejects(assertLifecycleSnapshot(new Map(),{side:'head'}),/HEAD_INCOMPLETE/);
 const files=await sample();
 assert.equal((await assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA})).npmPackages,0);
 files.delete('acceptance-app.test.js');await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA}),/APPLICATION_INCOMPLETE/);
});
test('dependency additions, lock divergence, lifecycle script changes and missing tests fail closed',async()=>{
 for(const path of lifecycleSupport){
  const files=await sample();files.set(path,Buffer.concat([files.get(path),Buffer.from(' ')]));
  await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA}),/SUPPORT_BYTES/);
 }
 const files=await sample();const pkg=JSON.parse(files.get('package.json'));pkg.dependencies={demo:'1.0.0'};files.set('package.json',Buffer.from(JSON.stringify(pkg)));
 await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA}),/SUPPORT_BYTES/);
});
test('release workflows must match trusted templates and controller ancestry',async()=>{
 const files=await sample();
 await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:OLD}),/CONTROLLER_UNTRUSTED/);
 const seen=[];await assertLifecycleSnapshot(files,{side:'head',controllerSha:OLD,loadControllerTemplate,verifyController:ref=>{seen.push(ref);return ref===SHA;}});assert.equal(seen.length,2);
 const doc=YAML.parse(files.get(lifecycleWorkflows[0]).toString());doc.on.push={};files.set(lifecycleWorkflows[0],Buffer.from(YAML.stringify(doc)));
 await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA}),/WORKFLOW_TEMPLATE/);
});
test('all admitted mise versions are collected; malformed versions fail',async()=>{
 const files=await sample();const docs=new Map(lifecycleWorkflows.map(p=>[p,YAML.parse(files.get(p).toString())]));
 const versions=lifecycleMiseVersions(docs);
 const source=YAML.parse(await readFile(new URL('../../.github/workflows/steward-source.yml',import.meta.url),'utf8'));
 const install=source.jobs.test.steps.find(step=>step.uses?.startsWith('jdx/mise-action@'));
 const expected=install.with.version;
 for(const [path,workflow] of docs) {
   assert.deepEqual(lifecycleMiseVersions(new Map([[path,workflow]])),[expected],path);
 }
 assert.deepEqual(versions,[expected]);
 const extraVersion = '2099.1.1';
 docs.set('extra',{jobs:{build:{steps:[{uses:'jdx/mise-action@'+SHA,with:{version:extraVersion}}]}}});
 assert.deepEqual(lifecycleMiseVersions(docs), [...new Set([...versions,extraVersion])].sort());
 docs.set('bad',{jobs:{a:{steps:[{uses:'jdx/mise-action@'+SHA,with:{version:'latest'}}]}}});assert.throws(()=>lifecycleMiseVersions(docs),/MISE_VERSION/);
});
test('actual sample compiles, tests emitted application, checks types and verifies repeatable output',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'lifecycle-contract-'));
 try{
  const files=await sample();for(const [path,bytes] of files){await mkdir(join(directory,path,'..'),{recursive:true});await writeFile(join(directory,path),bytes);}
  const env={...process.env};
  env.STEWARD_TEST_TOOLCHAIN_ROOT=await import('node:url').then(m=>m.fileURLToPath(new URL('../..',import.meta.url)));
  const run=(args,ok=true)=>{const result=spawnSync(process.execPath,args,{cwd:directory,env,encoding:'utf8',windowsHide:true});assert.equal(result.status===0,ok,result.stdout+result.stderr);};
  run(['scripts/verify.mjs','build']);run(['--test','acceptance-app.test.js']);run(['scripts/verify.mjs','types']);run(['scripts/verify.mjs','config']);run(['scripts/verify.mjs','dist']);
  await writeFile(join(directory,'dist/acceptance-app.js'),'corrupt');run(['scripts/verify.mjs','dist'],false);
  await writeFile(join(directory,'acceptance-app.js'),'/** @type {string} */ export const broken = 42;');run(['scripts/verify.mjs','types'],false);
 }finally{await rm(directory, temporaryDirectoryCleanup);}
});

test('only the trusted release reusable workflow is expanded; nested and unknown workflows fail',async()=>{
 const bytes=Buffer.from(JSON.stringify({
  on:{workflow_call:{}},jobs:{inspect:{'runs-on':'windows-2025',steps:[{run:'node inspect.mjs'}]}},
 }));
 const value=await lifecycleReusable('splrad/steward/.github/workflows/product-release.yml@'+SHA,(sha,path)=>{assert.equal(sha,SHA);assert.equal(path,'.github/workflows/product-release.yml');return bytes;});
 assert.equal(value.sha,SHA);assert(value.bytes.equals(bytes));
 await assert.rejects(lifecycleReusable('other/repo/.github/workflows/product-release.yml@'+SHA,()=>bytes),/REUSABLE_IDENTITY/);
 const doc=YAML.parse(bytes.toString());doc.jobs.inspect.uses='other/repo/.github/workflows/other.yml@'+SHA;
 await assert.rejects(lifecycleReusable('splrad/steward/.github/workflows/product-release.yml@'+SHA,()=>Buffer.from(YAML.stringify(doc))),/REUSABLE_NESTING/);
});

test('snapshot side is mandatory and generated notes alone do not imply an application',async()=>{
 const base=new Map([['README.md',Buffer.from('base')],['CHANGELOG.md',Buffer.from('history')],['.release-notes/app.md',Buffer.from('notes')]]);
 await assert.rejects(assertLifecycleSnapshot(base),/LIFECYCLE_SIDE/);
 assert.equal((await assertLifecycleSnapshot(base,{side:'base'})).application,false);
 await assert.rejects(assertLifecycleSnapshot(base,{side:'head'}),/HEAD_INCOMPLETE/);
 base.set('acceptance-app.js',Buffer.from('export const x=1;'));
 await assert.rejects(assertLifecycleSnapshot(base,{side:'base'}),/APPLICATION_INCOMPLETE/);
});
test('workflow registration reaches every identity revalidation and malformed mise refs fail closed',async()=>{
 const workflow=YAML.parse(await readFile(new URL('../../.github/workflows/pr-validation-native.yml',import.meta.url),'utf8'));
 assert.equal(workflow.env.PRIVATE_GOVERNANCE_REPOSITORY_ID,'${{ vars.STEWARD_PRIVATE_GOVERNANCE_REPOSITORY_ID }}');
 for(const job of Object.values(workflow.jobs))for(const step of job.steps??[]){
  if(/validation-(?:input|governance|docs|private-dependencies)\.mjs/.test(step.run??'')){
   const env={...workflow.env,...job.env,...step.env};
   assert.equal(env.PRIVATE_GOVERNANCE_REPOSITORY_ID,workflow.env.PRIVATE_GOVERNANCE_REPOSITORY_ID);
  }
 }
 for(const uses of ['jdx/mise-action@latest','jdx/mise-action@abcd','jdx/mise-action/sub@'+SHA]){
  assert.throws(()=>lifecycleMiseVersions(new Map([['bad',{jobs:{a:{steps:[{uses,with:{version:'2026.10.18'}}]}}}]])),/MISE_REFERENCE/);
 }
});

test('action lock remains admitted; only a non-executable pre-application base may omit it',async()=>{
 assertLifecycleScope(['.github/workflows/actions.lock']);
 const paths=['README.md','CHANGELOG.md','.release-notes/app.md'];
 const files=new Map(paths.map(path=>[path,Buffer.from('history')]));
 const snapshot=await assertLifecycleSnapshot(files,{side:'base'});
 assertLifecycleMissingActionLock(paths,{side:'base',application:snapshot.application});
 for(const input of [{side:'head',application:false},{side:'base',application:true}])assert.throws(()=>assertLifecycleMissingActionLock(paths,input),/ACTION_LOCK_REQUIRED/);
 assert.throws(()=>assertLifecycleMissingActionLock([...paths,'.github/workflows/pr-title.yml'],{side:'base',application:false}),/ACTION_LOCK_REQUIRED/);
});


test('updater inputs are an exact optional pair, never a general governance admission',async()=>{
 const files=await sample();
 for(const path of lifecycleUpdaters){
  assert.throws(()=>assertGovernanceOnlyScope([path]),/GOVERNANCE_INPUT_UNCOVERED/);
  files.set(path,await readFile(new URL('../../config/private-lifecycle/'+path.split('/').at(-1),import.meta.url)));
 }
 for(const path of lifecycleWorkflows){const doc=YAML.parseDocument(files.get(path).toString());for(const [id,job] of Object.entries(doc.toJS().jobs))if(job.uses)doc.getIn(['jobs',id,'uses'],true).comment=' steward/validated-controller';files.set(path,Buffer.from(doc.toString()));}
 assertLifecycleScope([...files.keys()]);
 await assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA});
 for(const path of lifecycleUpdaters){const partial=new Map(files);partial.delete(path);await assert.rejects(assertLifecycleSnapshot(partial,{side:'head',controllerSha:SHA}),/UPDATERS_INCOMPLETE/);}
 for(const mutate of [doc=>{doc.automerge=true;},doc=>{doc.customManagers[0].packageNameTemplate='https://github.com/other/repo.git';},
  doc=>{doc.customManagers[0].managerFilePatterns=['/.*/'];},doc=>{doc.postUpgradeTasks={commands:['echo changed']};}]){
  const changed=new Map(files),doc=JSON.parse(changed.get('.github/renovate.json'));
  mutate(doc);changed.set('.github/renovate.json',Buffer.from(JSON.stringify(doc)));
  await assert.rejects(assertLifecycleSnapshot(changed,{side:'head',controllerSha:SHA}),/UPDATER_CONTRACT/);
 }
 const changed=new Map(files),doc=YAML.parse(changed.get('.github/dependabot.yml').toString());
 doc.updates.push({'package-ecosystem':'npm',directory:'/',schedule:{interval:'daily'}});
 changed.set('.github/dependabot.yml',Buffer.from(YAML.stringify(doc)));
 await assert.rejects(assertLifecycleSnapshot(changed,{side:'head',controllerSha:SHA}),/UPDATER_CONTRACT/);
 assert.throws(()=>assertLifecycleScope(['.github/renovate.json5']),/GOVERNANCE_INPUT_UNCOVERED/);
});

async function sampleWithUpdaters(version){
 const files=await sample();
 for(const path of lifecycleUpdaters){
  let name=path.split('/').at(-1);
  if(version!=='v6')name=name==='renovate.json'?`history/renovate-${version}-base.json`:'history/dependabot-v5-base.yml';
  files.set(path,await readFile(new URL('../../config/private-lifecycle/'+name,import.meta.url)));
 }
 for(const path of lifecycleWorkflows){const doc=YAML.parseDocument(files.get(path).toString());for(const [id,job] of Object.entries(doc.toJS().jobs))if(job.uses)doc.getIn(['jobs',id,'uses'],true).comment=' steward/validated-controller';files.set(path,Buffer.from(doc.toString()));}
 return files;
}

for(const baseVersion of ['v1','v2','v3','v4','v5'])test(`updater migration accepts ${baseVersion} base and current v6 head`,async()=>{
 const base=await sampleWithUpdaters(baseVersion),head=await sampleWithUpdaters('v6');
 await assertLifecycleSnapshot(base,{side:'base',controllerSha:SHA});
 await assertLifecycleSnapshot(head,{side:'head',controllerSha:SHA});
 const current=JSON.parse(head.get('.github/renovate.json'));
 const controller=current.packageRules.find(rule=>rule.overridePackageName);
 assert.deepEqual(controller.matchDepNames,['splrad/steward']);assert.equal(controller.matchPackageNames,undefined);
 assert.equal(current.packageRules.find(rule=>rule.matchDepTypes?.includes('uses-with')).pinDigests,false);
 assert.equal(current.pinDigests,true);
});

for(const baseVersion of ['v1','v2','v3','v4','v5'])for(const headVersion of ['v1','v2','v3','v4','v5'])test(`updater migration rejects active ${headVersion} head from ${baseVersion} base`,async()=>{
 await assertLifecycleSnapshot(await sampleWithUpdaters(baseVersion),{side:'base',controllerSha:SHA});
 await assert.rejects(assertLifecycleSnapshot(await sampleWithUpdaters(headVersion),{side:'head',controllerSha:SHA}),/UPDATER_CONTRACT/);
});

for(const path of lifecycleUpdaters)test(`migration requires the new timezone in ${path} on the head`,async()=>{
 const head=await sampleWithUpdaters('v6'),previous=await sampleWithUpdaters('v5');
 head.set(path,previous.get(path));
 await assert.rejects(assertLifecycleSnapshot(head,{side:'head',controllerSha:SHA}),/UPDATER_CONTRACT/);
});

const updaterMutations={
 scope:doc=>{doc.customManagers[0].managerFilePatterns=['/.*/'];},
 owner:doc=>{doc.customManagers[0].packageNameTemplate='https://github.com/other/steward.git';},
 manager:doc=>{doc.enabledManagers.push('npm');},
 automerge:doc=>{doc.automerge=true;},
 workflowScope:doc=>{doc.packageRules[1].matchFileNames=['.github/workflows/*.yml'];},
 overrideOwner:doc=>{doc.packageRules[1].overridePackageName='https://github.com/other/steward.git';},
};
for(const [version,side] of [['v1','base'],['v2','base'],['v3','base'],['v4','base'],['v5','base'],['v6','base'],['v6','head']])for(const [name,mutate] of Object.entries(updaterMutations)){
 test(`updater ${version} ${side} rejects unrelated ${name} changes`,async()=>{
  const files=await sampleWithUpdaters(version),doc=JSON.parse(files.get('.github/renovate.json'));
  mutate(doc);files.set('.github/renovate.json',Buffer.from(JSON.stringify(doc)));
  await assert.rejects(assertLifecycleSnapshot(files,{side,controllerSha:SHA}),/UPDATER_CONTRACT/);
 });
}

test('historical updater base still requires the exact Dependabot contract and complete pair',async()=>{
 const files=await sampleWithUpdaters('v1'),partial=new Map(files);partial.delete('.github/dependabot.yml');
 await assert.rejects(assertLifecycleSnapshot(partial,{side:'base',controllerSha:SHA}),/UPDATERS_INCOMPLETE/);
 const doc=YAML.parse(files.get('.github/dependabot.yml').toString());doc.updates[0].directory='/other';
 files.set('.github/dependabot.yml',Buffer.from(YAML.stringify(doc)));
 await assert.rejects(assertLifecycleSnapshot(files,{side:'base',controllerSha:SHA}),/UPDATER_CONTRACT/);
});

test('official action SHA and strict mise versions can advance without relaxing workflow structure',async()=>{
 const files=await sample();let actions=0,mise=0;
 for(const path of lifecycleWorkflows){
  const doc=YAML.parse(files.get(path).toString());
  for(const job of Object.values(doc.jobs))for(const step of job.steps??[]){
   if(step.uses){step.uses=step.uses.replace(/@[a-f0-9]{40}$/, '@'+'c'.repeat(40));actions++;}
   if(step.uses?.startsWith('jdx/mise-action@')){step.with.version='2026.11.8';mise++;}
  }
  files.set(path,Buffer.from(YAML.stringify(doc)));
 }
 assert(actions>0);assert.equal(mise,11);
 await assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA});
 const docs=new Map(lifecycleWorkflows.map(path=>[path,YAML.parse(files.get(path).toString())]));
 assert.deepEqual(lifecycleMiseVersions(docs),['2026.11.8']);
 // Snapshot validation admits only slots. Official SHA/tag identity and supplier
 // advisory checks remain mandatory in validation-private-dependencies.mjs.
});

test('mutable slots do not permit action identity, paths, selectors, permissions or executable changes',async()=>{
 for(const mutate of [
  doc=>{Object.values(doc.jobs).find(j=>j.steps).steps.find(s=>s.uses).uses='other/repo@'+SHA;},
  doc=>{Object.values(doc.jobs).find(j=>j.steps).steps.find(s=>s.uses).uses='actions/checkout/sub@'+SHA;},
  doc=>{Object.values(doc.jobs).find(j=>j.steps).steps.find(s=>s.uses).uses='actions/checkout@main';},
  doc=>{for(const j of Object.values(doc.jobs))for(const s of j.steps??[])if(s.uses?.startsWith('jdx/mise-action@'))s.with.version='latest';},
  doc=>{doc.permissions={contents:'write'};},
  doc=>{Object.values(doc.jobs).find(j=>j.steps).steps.push({run:'echo changed'});},
 ]){
  const files=await sample(),path=lifecycleWorkflows[0],doc=YAML.parse(files.get(path).toString());mutate(doc);files.set(path,Buffer.from(YAML.stringify(doc)));
  await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA}),/LIFECYCLE_(ACTION_REFERENCE|MISE_VERSION|WORKFLOW_TEMPLATE)/);
 }
});

test('controller update group must cover both workflows and still bind trusted ancestry',async()=>{
 const files=await sample();let refs=0;
 for(const path of lifecycleWorkflows){
  const doc=YAML.parse(files.get(path).toString());
  for(const job of Object.values(doc.jobs)){
   if(job.uses){job.uses=job.uses.replace(SHA,OLD);refs++;}
   for(const step of job.steps??[])if(step.with?.repository==='splrad/steward'){step.with.ref=OLD;refs++;}
  }
  files.set(path,Buffer.from(YAML.stringify(doc)));
 }
 assert.equal(refs,12);
 await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA,verifyController:()=>false}),/CONTROLLER_UNTRUSTED/);
 await assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA,loadControllerTemplate,verifyController:sha=>sha===OLD});
 const ungrouped=await sample();ungrouped.set(lifecycleWorkflows[0],files.get(lifecycleWorkflows[0]));
 await assert.rejects(assertLifecycleSnapshot(ungrouped,{side:'head',controllerSha:SHA,loadControllerTemplate,verifyController:()=>true}),/CONTROLLER_GROUP/);
});


test('base and head use their own trusted controller templates, not the validator latest shape',async()=>{
 const base=await sample(),head=await sample();
 for(const path of lifecycleWorkflows){const doc=YAML.parse(base.get(path).toString());doc.name='Historical '+doc.name;for(const job of Object.values(doc.jobs)){if(job.uses)job.uses=job.uses.replace(SHA,OLD);for(const step of job.steps??[])if(step.with?.repository==='splrad/steward')step.with.ref=OLD;}base.set(path,Buffer.from(YAML.stringify(doc)));}
 const loaded=[];
 const load=async(sha,path)=>{loaded.push([sha,path]);const doc=YAML.parse((await loadControllerTemplate(sha,path)).toString());if(sha===OLD)doc.name='Historical '+doc.name;return Buffer.from(YAML.stringify(doc));};
 await assertLifecycleSnapshot(base,{side:'base',controllerSha:SHA,verifyController:sha=>sha===OLD,loadControllerTemplate:load});
 await assertLifecycleSnapshot(head,{side:'head',controllerSha:SHA,loadControllerTemplate:load});
 assert.equal(loaded.filter(([sha])=>sha===OLD).length,2);assert.equal(loaded.filter(([sha])=>sha===SHA).length,2);
 await assert.rejects(assertLifecycleSnapshot(base,{side:'base',controllerSha:SHA,verifyController:()=>true}),/TEMPLATE_SOURCE/);
 await assert.rejects(assertLifecycleSnapshot(base,{side:'base',controllerSha:SHA,verifyController:()=>true,loadControllerTemplate}),/WORKFLOW_TEMPLATE/);
 let called=false;await assert.rejects(assertLifecycleSnapshot(base,{side:'base',controllerSha:SHA,verifyController:()=>false,loadControllerTemplate:()=>{called=true;}}),/CONTROLLER_UNTRUSTED/);assert.equal(called,false);
});

test('configured updater requires the reusable controller named branch comment',async()=>{
 const files=await sample();for(const path of lifecycleUpdaters)files.set(path,await readFile(new URL('../../config/private-lifecycle/'+path.split('/').at(-1),import.meta.url)));
 await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA}),/CONTROLLER_BRANCH/);
 const path=lifecycleWorkflows[0],doc=YAML.parseDocument(files.get(path).toString());
 for(const [id,job] of Object.entries(doc.toJS().jobs))if(job.uses)doc.getIn(['jobs',id,'uses'],true).comment=' main';
 files.set(path,Buffer.from(doc.toString()));await assert.rejects(assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA}),/CONTROLLER_BRANCH/);
 for(const [id,job] of Object.entries(doc.toJS().jobs))if(job.uses)doc.getIn(['jobs',id,'uses'],true).comment=' steward/validated-controller';
 files.set(path,Buffer.from(doc.toString()));await assertLifecycleSnapshot(files,{side:'head',controllerSha:SHA});
});

 test('native Chinese presentation is exact and preserves all non-presentation v2 fields',async()=>{
 const keys=['prBodyTemplate','prBodyColumns','prBodyHeadingDefinitions','prFooter'];
 const old=JSON.parse((await sampleWithUpdaters('v2')).get('.github/renovate.json'));
 const files=await sampleWithUpdaters('v6'),current=JSON.parse(files.get('.github/renovate.json'));
 const central=JSON.parse(await readFile(new URL('../../.github/renovate.json',import.meta.url),'utf8'));
 assert.deepEqual(Object.fromEntries(Object.entries(current).filter(([key])=>!keys.includes(key))),{...old,timezone:'Asia/Shanghai'});
 for(const key of keys)assert.deepEqual(current[key],central[key]);
 assert.equal(Object.hasOwn(current,'prHeader'),false);
 assert.equal(Object.hasOwn(central,'prHeader'),false);
 for(const side of ['base','head'])for(const version of side==='base'?['v1','v2','v3','v4','v5','v6']:['v6']){
  const changed=await sampleWithUpdaters(version),doc=JSON.parse(changed.get('.github/renovate.json'));
  doc.unknownPresentationOption=true;changed.set('.github/renovate.json',Buffer.from(JSON.stringify(doc)));
  await assert.rejects(assertLifecycleSnapshot(changed,{side,controllerSha:SHA}),/UPDATER_CONTRACT/);
 }
 const changed=new Map(files),doc=JSON.parse(files.get('.github/renovate.json'));
 doc.prBodyTemplate='{{{header}}}{{{table}}}';changed.set('.github/renovate.json',Buffer.from(JSON.stringify(doc)));
 await assert.rejects(assertLifecycleSnapshot(changed,{side:'head',controllerSha:SHA}),/UPDATER_CONTRACT/);
 });
