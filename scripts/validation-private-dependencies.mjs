import {parseAcceptanceTarget} from './bootstrap-acceptance.mjs';
import {replaceScanOutput} from './private-scan-output.mjs';
import {readFile,writeFile,mkdir,mkdtemp} from 'node:fs/promises';
import {chmodSync,statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve,join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import YAML from 'yaml';
import semver from 'semver';
import {validationController,validationFileInputs,git} from './validation-input.mjs';
import {assert,loadPolicy,checkInventory,highFindings,requireOnline,actionFindings,newActions,newPackageFindings,newTools,assertInputScope,assertGovernanceOnlyScope,assertModelJobsScope,modelDependabotPath,assertCopierInputs,copierTitleBytes,configurationCallers,licenseFacts} from './private-dependency-policy.mjs';
import {assertLifecycleScope,assertLifecycleSnapshot,lifecycleMiseVersions,assertLifecycleMissingActionLock} from './private-lifecycle-policy.mjs';
import {assertActionInputs,reusableActions,verifyReusableLock} from './private-reusable-actions.mjs';
import {miseFindings} from './private-tool-security.mjs';
import {scanTools,publicBytes} from './private-tool-security.mjs';
import {effectiveLock} from './private-lock-exception.mjs';
import {rebaseLock,writeLockProposal} from './private-lock-proposal.mjs';
import {callsNpm,syncMiseDocument} from './settings-mise-runtime.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
export function run(command,args,cwd,env,accepted=[0]){
  const r=spawnSync(command,args,{cwd,env,encoding:'utf8',shell:false,windowsHide:true,timeout:180000,maxBuffer:64*1024*1024});
  if(r.error||!accepted.includes(r.status)){
    let stderr=r.stderr??'';
    for(const [key,value] of Object.entries({...process.env,...env})){
      if(/TOKEN|SECRET|PASSWORD|PRIVATE_KEY|AUTHORIZATION/i.test(key)&&value)stderr=stderr.split(value).join('[REDACTED]');
    }
    const error=Error('PRIVATE_DEPENDENCY_TOOL_FAILED_'+command.replace(/[^a-zA-Z0-9]/g,'_'));
    error.toolFailure={tool:command,exitStatus:r.status,signal:r.signal,errorCode:r.error?.code??null,stderr:stderr.slice(-4000)};
    throw error;
  }
  return r;
}
function cleanEnv(){
  const env={};for(const key of ['PATH','Path','SystemRoot','WINDIR','TEMP','TMP','HOME','USERPROFILE','SSL_CERT_FILE','SSL_CERT_DIR'])
    if(process.env[key])env[key]=process.env[key];
  return env;
}
export async function github(path,token){
  assert(/^\/[A-Za-z0-9_%/?=&.,+:-]+$/.test(path),'API_PATH');
  const response=await fetch('https://api.github.com'+path,{headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(30000),redirect:'error'});
  assert(response.ok,'GITHUB_HTTP_'+response.status);return response.json();
}
export function tree(workspace,sha){
  return git(workspace,['ls-tree','-r','-z',sha]).toString().split('\0').filter(Boolean).map(line=>{
    const match=/^(\d+) blob ([a-f0-9]{40})\t(.+)$/.exec(line);assert(match,'TREE_ENTRY');
    assert(match[1]==='100644'||match[1]==='100755','SYMLINK_OR_SUBMODULE');
    return {mode:match[1],oid:match[2],path:match[3]};
  });
}
function blob(workspace,entries,path,optional=false){
  const e=entries.find(e=>e.path===path);if(!e){assert(optional,'MISSING_'+path);return null;}
  assert(e.mode==='100644','EXECUTABLE_INPUT');return git(workspace,['cat-file','blob',e.oid]);
}
export function upstreamReference(text,item){
  const document = YAML.parseDocument(text);
  if (document.errors.length) throw document.errors[0];
  const matches = [];
  const workflow = document.toJS();
  for (const [jobName,job] of Object.entries(workflow.jobs ?? {})) for (const [index,step] of (job.steps ?? []).entries()) {
    if(step.with?.repository!==item.upstream&&step.with?.path?.startsWith('.safe-settings-code'))assert(false,'UPSTREAM_PATH_COLLISION');
    if(step.with?.repository===item.upstream){
      assert(/^actions\/checkout@[a-f0-9]{40}$/.test(step.uses??''),'UPSTREAM_CHECKOUT');
      assert(step.with.path==='.safe-settings-code','UPSTREAM_PATH');
      assert(/^[a-f0-9]{40}$/.test(step.with.ref??''),'UPSTREAM_SHA');
      const ref = document.getIn(['jobs',jobName,'steps',index,'with','ref'],true);
      matches.push({sha:step.with.ref, tag:ref?.comment?.trim(), workflow,job,checkout:step});
    }
  }
  assert(matches.length===1,'UPSTREAM_REFERENCE');return matches[0];
}
// Resolve the actual tag ref. A same-named branch or a release's target branch is not the tag.
export async function verifyUpstreamRelease(source, item, preparation, get) {
  const {tag,sha,workflow,job,checkout} = source;
  assert(typeof tag === 'string' && /^v?\d+\.\d+\.\d+$/.test(tag) && semver.valid(tag), 'LOCK_EXCEPTION_RELEASE_TAG');
  const directory = preparation?.directory ?? '.safe-settings-code';
  const npmSteps = Object.values(workflow.jobs).flatMap(job => (job.steps ?? []).filter(callsNpm));
  const [install,sync] = npmSteps;
  const index = job.steps.indexOf(install);
  const step = job.steps[index-1];
  const defaults = {...workflow.defaults?.run,...job.defaults?.run};
  const effectiveDirectory = step => step['working-directory'] ?? defaults['working-directory'];
  assert(checkout.if === undefined && !checkout['continue-on-error'] && !checkout.env
    && !job.steps.slice(job.steps.indexOf(checkout)+1,index).some(step => step.uses?.startsWith('actions/checkout@'))
    && Object.keys(checkout.with).every(key => ['repository','ref','path','persist-credentials','fetch-depth'].includes(key)),
    'LOCK_EXCEPTION_CHECKOUT');
  assert(npmSteps.length === 2 && index > job.steps.indexOf(checkout) && job.steps.indexOf(sync) > index
    && install.run.trim() === 'npm ci --ignore-scripts --no-audit --no-fund' && sync.run.trim() === 'npm run full-sync'
    && [install,sync].every(step => effectiveDirectory(step) === directory
      && step.if === undefined && !step['continue-on-error'])
    && ['bash','sh'].includes(install.shell ?? defaults.shell ?? 'bash')
    && !Object.keys(install.env ?? {}).length,
    'LOCK_EXCEPTION_INSTALL');
  if(preparation){
    assert(step && step.shell === 'bash' && effectiveDirectory(step) === directory
      && step.if === undefined && !step['continue-on-error'] && !Object.keys(step.env ?? {}).length
      && typeof step.run === 'string' && hash(step.run.trimEnd()) === preparation.sha256, 'LOCK_EXCEPTION_RUNTIME_STEP');
  }else{
    const oldSteps=new Set(item.runtimePreparations.filter(p=>p.directory===directory).map(p=>p.sha256));
    assert(!job.steps.some(s=>typeof s.run==='string' && oldSteps.has(hash(s.run.trimEnd()))), 'LOCK_EXCEPTION_REMOVAL_STEP');
  }
  // The exception applies on push and to both PR snapshots, even when the tool lock is unchanged.
  syncMiseDocument(workflow,item);
  const inherited = {...workflow.env,...job.env};
  assert(Object.keys(inherited).every(key => ['MISE_SAFE','MISE_LOCKED','MISE_NODE_COMPILE',
    'MISE_ENABLE_TOOLS','MISE_DISABLE_TOOLS'].includes(key)), 'LOCK_EXCEPTION_INSTALL_ENV');
  const root = '/repos/' + item.upstream;
  const release = await get(root + '/releases/tags/' + tag);
  assert(release.tag_name === tag && release.draft === false && release.prerelease === false, 'LOCK_EXCEPTION_RELEASE');
  const ref = await get(root + '/git/ref/tags/' + tag);
  assert(ref.ref === 'refs/tags/' + tag, 'LOCK_EXCEPTION_RELEASE_TAG');
  let object = ref.object;
  for (let depth = 0; object?.type === 'tag' && depth < 8; depth++) {
    assert(/^[a-f0-9]{40}$/.test(object.sha), 'LOCK_EXCEPTION_TAG_OBJECT');
    const annotated = await get(root + '/git/tags/' + object.sha);
    assert(annotated.sha === object.sha, 'LOCK_EXCEPTION_TAG_OBJECT');
    object = annotated.object;
  }
  assert(object?.type === 'commit' && object.sha === sha, 'LOCK_EXCEPTION_RELEASE_COMMIT');
  const tree = await get(root + '/git/trees/' + sha);
  assert(tree.truncated === false && Array.isArray(tree.tree)
    && ['package.json','package-lock.json'].every(name => tree.tree.some(entry =>
      entry.path === name && entry.type === 'blob' && entry.mode === '100644'))
    && !tree.tree.some(entry => ['.npmrc','npm-shrinkwrap.json'].includes(entry.path)), 'LOCK_EXCEPTION_NPM_INPUTS');
  return {tag,sha};
}
export async function reviewLockSnapshot({side,event,source,item,directory,manifest,patch,base,output,get}){
  const verifyRelease=preparation=>verifyUpstreamRelease(source,item,preparation,get);
  const lockPath=join(directory,'package-lock.json');
  const original=await readFile(lockPath);
  if(side==='head' && base?.exception?.schemaVersion===2){
    const prior=base.exception;
    const packageJson=await readFile(join(directory,'package.json'));
    if(manifest===null && patch===null){
      const release=await verifyRelease(null);
      const receipt={previousManifestSha256:prior.manifestSha256,sourceSha:release.sha,
        packageJsonSha256:hash(packageJson),originalLockSha256:hash(original)};
      // A substantial upstream rework may supersede the fixes in a different form.
      // In that case a separate central review can approve this exact transition.
      const authorized=item.lockException.reviewedRemovals?.some(row=>
        Object.entries(receipt).every(([key,value])=>row[key]===value));
      let absorbed=false;
      try{absorbed=rebaseLock(base.original,base.effective,original).equals(original);}
      catch(error){if(error.message!=='PRIVATE_DEPENDENCY_PROPOSAL_OVERLAP')throw error;}
      await mkdir(output,{recursive:true});
      await writeFile(join(output,'review.json'),JSON.stringify({status:'review-removal',absorbed,...receipt},null,2)+'\n');
      assert(absorbed||authorized,'LOCK_EXCEPTION_REMOVAL_REVIEW');
    }else if(event==='pull_request' && source.sha!==base.ref && manifest?.equals(base.manifest) && patch?.equals(base.patch) &&
      (hash(original)!==prior.originalLockSha256 || hash(packageJson)!==prior.packageJsonSha256)){
      const preparation=item.runtimePreparations.find(step=>step.manifestSha256===prior.manifestSha256);
      assert(preparation,'LOCK_EXCEPTION_MANIFEST_HASH');
      await verifyRelease(preparation);
      const installIndex=source.job.steps.findIndex(callsNpm);
      await writeLockProposal({original:base.original,approved:base.effective,next:original,packageJson,upstream:item.upstream,
        oldManifest:manifest,oldPatch:patch,run:source.job.steps[installIndex-1].run,output});
    }
  }
  const exception=await effectiveLock({item,sourceSha:source.sha,directory,verifyRelease,manifest,patch});
  if(side==='base' && exception?.schemaVersion===2)
    return {exception,ref:source.sha,original,effective:await readFile(lockPath),manifest,patch};
  return {exception};
}

async function upstreamFiles(item,sha,directory,token){
  const repo=await github(`/repos/${item.upstream}`,token);assert(repo.private===false,'UPSTREAM_PRIVATE');
  const evidence={repository:item.upstream,repositoryId:repo.id,sha,files:{}};
  for(const name of ['package.json','package-lock.json']){
    const response=await fetch(`https://raw.githubusercontent.com/${item.upstream}/${sha}/${name}`,{signal:AbortSignal.timeout(30000),redirect:'error'});
    assert(response.ok,'UPSTREAM_LOCK_HTTP_'+response.status);
    const body=Buffer.from(await response.arrayBuffer());assert(body.length<16*1024*1024,'UPSTREAM_SIZE');
    JSON.parse(body.toString());await writeFile(join(directory,name),body);evidence.files[name]=hash(body);
  }
  return evidence;
}
export function docker(image,entry,input,output,args,network=true){
  const groups=[];
  if(typeof process.getgid==='function'){
    // The pinned image runs from /root. With all capabilities dropped, UID 0
    // cannot write a runner-owned 0755 bind mount. Share only this output
    // directory with the runner's group; retain read-only input/rootfs.
    chmodSync(output,0o770);groups.push('--group-add',String(statSync(output).gid));
  }
  try{
    return run('docker',['run','--rm','--cap-drop=ALL',...groups,'--security-opt=no-new-privileges','--read-only','--tmpfs','/tmp:rw,noexec,nosuid,size=128m',
      ...(network?[]:['--network=none']),'-v',`${input}:/input:ro`,'-v',`${output}:/out`,'--entrypoint',entry,image,...args],input,cleanEnv(),[0,1]);
  }catch(error){
    if(error.toolFailure)error.toolFailure.containerEntrypoint=entry;
    throw error;
  }
}
export function assertVerifiedActionTag(ref,matching){
  assert(matching.includes(ref)&&matching.every(tag=>tag===ref||tag.length<ref.length),'ZIZMOR_TAG_AMBIGUOUS');
}
const actionTags=new Map();
export async function actionsInventory(text,token,workflowPath){
  const lock=YAML.parse(text);assert(['v0.0.2','v0.0.3'].includes(lock.version)&&lock.dependencies&&lock.workflows,'ACTIONS_LOCK_FORMAT');
  const keys=new Set(workflowPath?lock.workflows[workflowPath]:Object.keys(lock.dependencies));
  if(workflowPath)assert(Array.isArray(lock.workflows[workflowPath]),'ACTION_WORKFLOW_LOCK_MISSING');
  const entries=[];
  for(const key of keys){
    const value=lock.dependencies[key];
    assert(value&&Array.isArray(value.uses??[]),'ACTION_LOCK_ENTRY');
    for(const child of value.uses??[])keys.add(child);
    const match=/^([\w.-]+\/[\w.-]+)(?:\/[^@]+)?@([^@]+)$/.exec(key);
    assert(match&&key.startsWith(match[1]+'@')&&/^sha1-[a-f0-9]{40}$/.test(value.commit??''),'ACTION_LOCK_ENTRY');
    // Verify server identity and ref/commit association; comments are never a version source.
    const repo=await github(`/repos/${match[1]}`,token);
    assert(!repo.private&&repo.id===value.repo_id&&repo.owner.id===value.owner_id,'ACTION_IDENTITY');
    assert(typeof value.ref==='string'&&/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value.ref),'ACTION_VERSION_UNRESOLVED');
    const commit=await github(`/repos/${match[1]}/commits/${encodeURIComponent(value.ref)}`,token);
    assert(commit.sha===value.commit.slice(5),'ACTION_REF_MISMATCH');
    if(!actionTags.has(match[1])){
      const refs=run('git',['-c','credential.helper=','-c','core.hooksPath=','ls-remote','--tags',`https://github.com/${match[1]}.git`],process.cwd(),{...cleanEnv(),GIT_TERMINAL_PROMPT:'0'}).stdout;
      actionTags.set(match[1],refs.split('\n').filter(Boolean).map(line=>line.trim().split(/\s+/)));
    }
    const matching=[...new Set(actionTags.get(match[1]).filter(([sha])=>sha===commit.sha).map(([,ref])=>ref.replace(/^refs\/tags\//,'').replace(/\^\{\}$/,'')))];
    // The upstream scanner chooses a longest matching tag. Require a unique longest tag equal to the verified ref,
    // rather than silently allowing its heuristic to select another release/version on the same commit.
    assertVerifiedActionTag(value.ref,matching);

    entries.push({key,repo:match[1],ref:value.ref,sha:commit.sha});
  }
  assert(entries.length>0,'ACTIONS_EMPTY');return entries;
}
export function checkModelManifest(manifest,lock){
  const record=value=>value!==null && typeof value==='object' && !Array.isArray(value);
  assert(record(manifest) && record(lock) && record(lock.packages),'MODEL_MANIFEST');
  const root=lock.packages?.[''];
  assert(record(root) && manifest.private===true && manifest.name==='@splrad/steward-model-jobs' && root.name===manifest.name &&
    root.version===manifest.version && !manifest.workspaces && !manifest.bundleDependencies && !manifest.bundledDependencies,'MODEL_MANIFEST');
  for(const field of ['dependencies','devDependencies','optionalDependencies','peerDependencies']){
    const declared=Object.hasOwn(manifest,field)?manifest[field]:{};
    const locked=Object.hasOwn(root,field)?root[field]:{};
    assert(record(declared) && record(locked) && Object.keys(declared).length===Object.keys(locked).length && Object.entries(declared).every(([name,spec])=>{
      const entry=lock.packages['node_modules/'+name];
      return typeof spec==='string' && locked[name]===spec && record(entry) &&
        (entry.name===undefined || entry.name===name) && semver.satisfies(entry.version,spec);
    }),'MODEL_NPM_DECLARATION');
  }
}
export async function main(env=process.env,resolveController=validationController){
  const out=resolve(env.PRIVATE_DEPENDENCY_EVIDENCE??'private-dependency-evidence');await mkdir(out,{recursive:true});
  const report={identity:null,scanner:null,snapshots:{},newHigh:[],coverage:[],complete:false};
  try{
    requireOnline(env);const workspace=resolve(env.VALIDATION_WORKSPACE??'target'),policy=await loadPolicy();
    const value=await validationFileInputs(workspace,env);assert(['private-administrator','private-governance','private-lifecycle','private-model-jobs'].includes(value.dependencyMode),'NOT_APPLICABLE');
    const modelWorker=value.dependencyMode==='private-model-jobs';
    const lifecycle=value.dependencyMode==='private-lifecycle';
    const governanceOnly=value.dependencyMode==='private-governance';
    const managedOnly=governanceOnly||lifecycle;
    const controller=fileURLToPath(new URL('..',import.meta.url));
    const approvedController=resolveController(controller,value.input.workflowSha);
    report.identity=value.input;report.scanner=policy.osvImage;
    const item=managedOnly||modelWorker?null:policy.administrators.find(x=>x.repositoryId===value.input.repositoryId);
    const temporary=await mkdtemp(join(tmpdir(),'steward-private-dependencies-'));
    let supplier;
    if(!modelWorker){
      supplier={nodeReleases:JSON.parse((await publicBytes('https://nodejs.org/dist/index.json')).toString()),
        nodeVulnerabilities:JSON.parse((await publicBytes('https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json')).toString()),miseAdvisories:[]};
      for(let page=1;page<=10;page++){const rows=await github(`/repos/jdx/mise/security-advisories?per_page=100&page=${page}`,env.GH_TOKEN);supplier.miseAdvisories.push(...rows);if(rows.length<100)break;assert(page<10,'MISE_ADVISORY_PAGINATION');}
      await writeFile(join(out,'supplier-data.json'),JSON.stringify(supplier));
    }
    let baseWorkflow, reviewedBase;
    for(const side of ['base','head']){
      const sha=value.input[side],entries=tree(workspace,sha);(modelWorker?assertModelJobsScope:lifecycle?assertLifecycleScope:governanceOnly?assertGovernanceOnlyScope:assertInputScope)(entries.map(e=>e.path));const snapshot={sha,upstream:null,actions:[],coverage:[]};report.snapshots[side]=snapshot;
      const managedPaths=managedOnly?['AGENTS.md','CONTRIBUTING.md','.github/labeler.yml','.github/release-template.md.mustache','.github/workflows/pr-labeler.yml','.github/workflows/pr-title.yml']:['.github/labeler.yml','.github/workflows/pr-labeler.yml'];
      if(managedOnly&&side==='head')assert([...managedPaths,'.copier-answers.yml'].every(path=>entries.some(e=>e.path===path)),'GOVERNANCE_HEAD_INCOMPLETE');
      managedPaths.push(...configurationCallers.filter(path=>entries.some(e=>e.path===path)));
      const files=new Map([...managedPaths,'.copier-answers.yml'].flatMap(path=>{
        const bytes=blob(workspace,entries,path,true);return bytes?[[path,bytes]]:[];
      }));
      assertCopierInputs(files,ref=>{
        // Resolve only a real version tag in the trusted policy checkout, never a target ref.
        const sha=git(controller,['rev-parse','--verify','refs/tags/'+ref+'^{commit}']).toString('utf8').trim();
        assert(/^[a-f0-9]{40}$/.test(sha),'COPIER_TEMPLATE_SOURCE');
        git(controller,['merge-base','--is-ancestor',sha,approvedController]);
        return new Map(managedPaths.map(path=>{
          const source='templates/repository/'+path;
          const read=ref=>git(controller,['show',sha+':'+ref]);
          if(path==='.github/workflows/pr-title.yml'&&git(controller,['ls-tree',sha,'--',source+'.jinja']).length)
            return [path,copierTitleBytes(read(source+'.jinja'),sha)];
          return [path,read(path==='CONTRIBUTING.md'?source+'.jinja':source)];
        }));
      },managedPaths,env.GITHUB_REPOSITORY);
      const control=blob(workspace,entries,'acceptance/bootstrap-target.json',true);
      if(control){assert(control.length<=1024,'CONTROL_SIZE');parseAcceptanceTarget(control.toString('utf8'));}
      if(lifecycle)snapshot.application=await assertLifecycleSnapshot(new Map(entries.map(e=>[e.path,blob(workspace,entries,e.path)])),{side,controllerSha:approvedController,verifyController:sha=>{
        git(controller,['merge-base','--is-ancestor',sha,approvedController]);return true;
      },loadControllerTemplate:(sha,path)=>{
        git(controller,['merge-base','--is-ancestor',sha,approvedController]);
        return git(controller,['show',sha+':'+path]);
      }});
      const input=join(temporary,side),output=join(out,side);await mkdir(input,{recursive:true});await mkdir(output,{recursive:true});
      const workflow=item?blob(workspace,entries,item.workflow,true):null;
      if(side==='base')baseWorkflow=workflow;
      let hasNpmInput=false;
      if(modelWorker){
        const updater=blob(workspace,entries,modelDependabotPath,true);
        snapshot.dependabot=updater!==null;
        if(side==='head'){
          // Allow adoption from a repository without configuration. Only the head
          // controls future updates, so an older base can still be upgraded.
          assert(!report.snapshots.base.dependabot||snapshot.dependabot,'MODEL_DEPENDABOT_REMOVED');
          if(updater!==null){
            const contract=await readFile(new URL('../config/private-model-jobs/dependabot.yml',import.meta.url));
            assert(updater.equals(contract),'MODEL_DEPENDABOT_CONFIG');
          }
        }
        const manifest=blob(workspace,entries,'package.json',true);
        const lock=blob(workspace,entries,'package-lock.json',true);
        if(manifest || lock){
          assert(manifest && lock,'MODEL_NPM_PAIR');
          checkModelManifest(JSON.parse(manifest), JSON.parse(lock));
          await writeFile(join(input,'package.json'),manifest);
          await writeFile(join(input,'package-lock.json'),lock);
          snapshot.npmLockSha256=hash(lock);
          hasNpmInput=true;
        }else{
          // A repository can adopt the shared governance files before introducing the npm application.
          // The updater was checked separately above. Application files still require both npm inputs.
          assertGovernanceOnlyScope(entries.map(entry=>entry.path).filter(path=>path!==modelDependabotPath));
          snapshot.npmLockSha256=null;
        }
      }
      if(!workflow&&!hasNpmInput){
        // An empty seed has no upstream dependency. Never substitute head for missing base.
        assert(managedOnly||modelWorker||side==='base','HEAD_RUNTIME_MISSING');
        assert(!entries.some(e=>['safe-settings/upstream-lock-exception.json','safe-settings/upstream-package-lock.patch'].includes(e.path)),'LOCK_EXCEPTION_WITHOUT_RUNTIME');
        await writeFile(join(output,'osv.json'),JSON.stringify({results:[]}));
      }else if(workflow){
        const source=upstreamReference(workflow.toString(),item);
        const ref=source.sha;
        snapshot.upstream=await upstreamFiles(item,ref,input,env.GH_TOKEN);
        const manifest=blob(workspace,entries,item.lockException?.manifestPath??'safe-settings/upstream-lock-exception.json',true);
        const patch=blob(workspace,entries,item.lockException?.patchPath??'safe-settings/upstream-package-lock.patch',true);
        const evaluated=await reviewLockSnapshot({side,event:env.GITHUB_EVENT_NAME,source,item,directory:input,manifest,patch,
          base:reviewedBase,output:join(out,'lock-proposal'),get:path=>github(path,env.GH_TOKEN)});
        snapshot.upstream.lockException=evaluated.exception;
        if(side==='base')reviewedBase=evaluated;
        snapshot.upstream.effectiveLockSha256=hash(await readFile(join(input,'package-lock.json')));
        snapshot.upstream.callerWorkflowSha256=hash(workflow);
        snapshot.upstream.installationBoundary='Declared checkout and lock bytes verified; shell/install behavior remains under normal protected PR review.';
      }
      if(workflow||hasNpmInput){
        await writeFile(join(input,'osv-scanner.toml'),'');
        docker(policy.osvImage,'/root/osv-scanner',input,output,['scan','source','--recursive','--no-ignore','--no-resolve','--all-packages','--licenses=','--config=/input/osv-scanner.toml','--format=json','--output-file=/out/osv.json','/input']);
        const scanned=JSON.parse(await readFile(join(output,'osv.json'),'utf8'));
        snapshot.inventory=checkInventory(JSON.parse(await readFile(join(input,'package-lock.json'),'utf8')),scanned);
        highFindings(scanned); // Unknown severity cannot disappear through a differential comparison.
      }
      // Existing native gh actions-lock verification remains mandatory in the governance job.
      const lock=blob(workspace,entries,'.github/workflows/actions.lock',(managedOnly||modelWorker)&&side==='base');
      if(!lock){
        if(lifecycle)assertLifecycleMissingActionLock(entries.map(e=>e.path),{side,application:snapshot.application.application});
        else assert(entries.every(e=>e.path==='README.md'),'GOVERNANCE_BASE_NOT_EMPTY');
      }
      const consumerActions=lock?await actionsInventory(lock.toString(),env.GH_TOKEN):[];
      snapshot.actions=[...consumerActions];
      const docs=[],documents=new Map(),workflowDocuments=new Map();
      const workflowInputs=entries.filter(e=>/^\.github\/workflows\/[^/]+\.ya?ml$/.test(e.path)).map(e=>({path:e.path,bytes:blob(workspace,entries,e.path),actions:consumerActions}));
      const reusableSeen=new Set();snapshot.reusable=[];
      for(const e of workflowInputs){
        const text=e.bytes.toString();const doc=YAML.parse(text);workflowDocuments.set(e.path,doc);
        for(const job of Object.values(doc.jobs??{})){
          if(job.uses){
            const title=e.path==='.github/workflows/pr-title.yml'
              &&/^splrad\/steward\/\.github\/workflows\/pr-title-reusable\.yml@[a-f0-9]{40}$/.test(job.uses);
            assert(title||lifecycle,'REUSABLE_WORKFLOW_UNCOVERED');
            if(!reusableSeen.has(job.uses)){
              const nested=await reusableActions(job.uses,{
                workflow:title?'pr-title-reusable':'product-release',
                loadSource:sha=>{
                  git(controller,['merge-base','--is-ancestor',sha,approvedController]);
                  const sourceEntries=tree(controller,sha);
                  return new Map(sourceEntries.filter(e=>/^\.github\/workflows\/[^/]+\.(?:ya?ml|lock)$/.test(e.path)).map(e=>[e.path,blob(controller,sourceEntries,e.path)]));
                },
                verifyLock:(files,sha)=>verifyReusableLock(files,join(temporary,side+'-controller-'+sha),{
                  ...cleanEnv(),GH_TOKEN:env.GH_TOKEN,...(env.GH_CONFIG_DIR?{GH_CONFIG_DIR:env.GH_CONFIG_DIR}:{})},run),
                inventory:(text,path)=>actionsInventory(text,env.GH_TOKEN,title?path:undefined),
              });
              reusableSeen.add(job.uses);workflowInputs.push(nested);snapshot.actions.push(...nested.actions);
              snapshot.reusable.push({sha:nested.sha,sha256:hash(nested.bytes),lockSha256:nested.lockSha256,actions:nested.actions,native:nested.native});
            }
          }
        }
        assertActionInputs(doc,e.actions);
        const path=join(input,e.path);await mkdir(join(input,'.github/workflows'),{recursive:true});await writeFile(path,text);docs.push(path);documents.set(path,doc);
      }
      // Include every locked action, not only the top-level workflow uses.
      const inventoryPath=join(input,'locked-actions.yml');await writeFile(inventoryPath,YAML.stringify({name:'Locked action inventory',on:'push',permissions:{contents:'read'},jobs:{inventory:{'runs-on':'ubuntu-latest',steps:snapshot.actions.map(x=>({uses:`${x.repo}@${x.sha}`}))}}}));docs.push(inventoryPath);documents.set(inventoryPath,YAML.parse(await readFile(inventoryPath,'utf8')));
      const tool=env.PRIVATE_ZIZMOR;assert(tool,'TRUSTED_ZIZMOR_REQUIRED');
      const processEnv={...cleanEnv(),GH_TOKEN:env.GH_TOKEN};
      const result=run(tool,['--no-config','--no-ignores','--strict-collection','--no-progress','--color','never','--format=json-v1',...docs],temporary,processEnv,[0,11,12,13,14]);
      assert(!/offline mode|no audit was performed/i.test(result.stderr),'ONLINE_AUDIT_INCOMPLETE');
      const findings=JSON.parse(result.stdout);assert(Array.isArray(findings),'ZIZMOR_JSON');
      snapshot.actionsFindings=actionFindings(findings,documents);
      await writeFile(join(output,'zizmor.json'),result.stdout);
      if(entries.some(e=>e.path==='mise.toml'||e.path==='mise.lock')){
        const settingsPull=!managedOnly&&side==='head'&&env.GITHUB_EVENT_NAME==='pull_request'
          ? {changes:value.input.changedPaths,baseWorkflow,root:join(temporary,'settings-runtime'),contract:item} : undefined;
        snapshot.tools=await scanTools({workspace,entries,blob,input,output,documents:workflowDocuments,requiredWorkflow:item.workflow,env,run,docker,image:policy.osvImage,github,supplier,settingsPull});
      }else{
        assert(modelWorker||managedOnly||(side==='base'&&!workflow),'HEAD_TOOL_INPUT_MISSING');snapshot.tools={};
        if(lifecycle){
          const versions=lifecycleMiseVersions(workflowDocuments);
          for(const version of versions)await github(`/repos/jdx/mise/releases/tags/v${version}`,env.GH_TOKEN);
          snapshot.tools.mise={versions,findings:versions.flatMap(version=>miseFindings(version,supplier.miseAdvisories))};
        }
        await writeFile(join(output,'npm-tool.json'),JSON.stringify({results:[]}));
      }
      const upstreamResult=JSON.parse(await readFile(join(output,'osv.json'),'utf8'));
      const npmResult=JSON.parse(await readFile(join(output,'npm-tool.json'),'utf8'));
      upstreamResult.results.push(...npmResult.results);
      highFindings(upstreamResult);
      await replaceScanOutput(join(output,'osv.json'),upstreamResult);
    }
    const comparison=join(out,'comparison');await mkdir(comparison,{recursive:true});
    docker(policy.osvImage,'/root/osv-reporter',out,comparison,['--old=/input/base/osv.json','--new=/input/head/osv.json','--output-files=json:/out/new.json','--fail-on-vuln=false'],false);
    const difference=JSON.parse(await readFile(join(comparison,'new.json'),'utf8'));report.reporterNewHigh=highFindings(difference,{emptyReporter:true});
    const baseResult=JSON.parse(await readFile(join(out,'base/osv.json'),'utf8')),headResult=JSON.parse(await readFile(join(out,'head/osv.json'),'utf8'));
    report.newHigh=newPackageFindings(baseResult,headResult,difference);
    report.licenses=licenseFacts(baseResult,headResult);
    report.newActionVulnerabilities=newActions(report.snapshots.base.actionsFindings,report.snapshots.head.actionsFindings);
    report.newToolFindings=newTools(['node','mise'].flatMap(k=>report.snapshots.base.tools[k]?.findings??[]),['node','mise'].flatMap(k=>report.snapshots.head.tools[k]?.findings??[]));
    report.coverage=modelWorker?{npm:'base and head npm locks reconciled with OSV; newly introduced high or critical advisories block the change',actions:'all locked actions checked with the existing online advisory audit'}:lifecycle?{npm:'exact dependency-free package and lock; no third-party npm packages',source:'normal Linux/Windows source jobs; trusted sample validation scripts',actions:'complete locked action inventory and online zizmor advisory audit',mise:'all declared workflow versions checked against supplier advisories',templates:'exact trusted Copier and updater contracts; trusted release workflow structure with validated action/mise/controller version slots'}:governanceOnly?{actions:'complete locked action inventory and online zizmor advisory audit',templates:'exact trusted version bytes; no product code, ecosystem manifests, administrator runtime or tool locks admitted'}:{node:'supplier security-wg',mise:'supplier repository advisories',npm:'verified release archive with bundled package reconciliation'};
    assert(report.newHigh.length===0,'NEW_HIGH_OR_CRITICAL');
    assert(!report.newActionVulnerabilities.some(x=>x.severity==='High'),'NEW_HIGH_ACTION');
    assert(!report.newToolFindings.some(x=>['HIGH','CRITICAL'].includes(x.severity)),'NEW_HIGH_TOOL');
    report.complete=true;return report;
  }catch(error){report.error=error.message;if(error.toolFailure)report.toolFailure=error.toolFailure;if(error.reusableSource)report.reusableSource=error.reusableSource;throw error;}
  finally{await writeFile(join(out,'summary.json'),JSON.stringify(report,null,2)+'\n');}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(e=>{console.error(e.message);process.exitCode=1;});
