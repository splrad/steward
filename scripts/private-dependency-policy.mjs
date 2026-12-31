import {readFile} from 'node:fs/promises';
import YAML from 'yaml';
import {registrationPath,registrationWorkflow} from './repository-registration-policy.mjs';
import {repositoryPolicyAdoptionPath} from './repository-policy-projection.mjs';
import {releasePausesPath} from './release-pauses.mjs';
export const assert=(ok,code)=>{if(!ok)throw Error('PRIVATE_DEPENDENCY_'+code);};
export async function loadPolicy(){
  const policy=JSON.parse(await readFile(new URL('../config/private-dependency-security.json',import.meta.url),'utf8'));
  assert(policy.schemaVersion===1&&Array.isArray(policy.administrators),'POLICY');
  assert(/^ghcr\.io\/google\/osv-scanner-action:v\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/.test(policy.osvImage),'SCANNER_PIN');
  for(const item of policy.administrators)assert(Number.isSafeInteger(item.repositoryId)&&item.repositoryId>0
    &&/^[\w.-]+\/[\w.-]+$/.test(item.repository)&&/^[\w.-]+\/[\w.-]+$/.test(item.upstream)
    &&/^\.github\/workflows\/[\w.-]+\.yml$/.test(item.workflow),'POLICY_TARGET');
  for(const item of policy.administrators)if(item.lockException)assert(
    item.lockException.manifestPath==='safe-settings/upstream-lock-exception.json'
    &&item.lockException.patchPath==='safe-settings/upstream-package-lock.patch'
    &&/^[a-f0-9]{64}$/.test(item.lockException.manifestSha256),'LOCK_EXCEPTION_POLICY');
  for (const item of policy.administrators) {
    const removals=item.lockException?.reviewedRemovals;
    if(removals!==undefined)assert(Array.isArray(removals)&&removals.every(row=>row&&
      Object.keys(row).sort().join(',')==='originalLockSha256,packageJsonSha256,previousManifestSha256,sourceSha'&&
      /^[a-f0-9]{40}$/.test(row.sourceSha)&&[row.originalLockSha256,row.packageJsonSha256,row.previousManifestSha256]
        .every(digest=>/^[a-f0-9]{64}$/.test(digest))),'LOCK_EXCEPTION_REMOVAL_POLICY');
    for (const step of item.runtimePreparations ?? []) {
      if (step.manifestSha256 === undefined) continue;
      assert(item.lockException && step.directory === '.safe-settings-code' && step.phase === 'after-install'
        && [step.sha256, step.manifestSha256].every(value => /^[a-f0-9]{64}$/.test(value)), 'LOCK_EXCEPTION_PREPARATION');
    }
  }
  assert(Array.isArray(policy.lifecycleSamples)&&policy.lifecycleSamples.length<=1
    &&policy.lifecycleSamples.every(sample=>Number.isSafeInteger(sample.repositoryId)&&sample.repositoryId>0
    &&/^splrad\/[\w.-]+$/.test(sample.repository)
    &&!policy.administrators.some(item=>item.repositoryId===sample.repositoryId)),'LIFECYCLE_POLICY');
  return policy;
}
export function dependencyMode(event,policy,registration){
  if(event.repository?.id===1477727154){
    assert(event.repository.full_name==='splrad/steward-model-jobs' && event.repository.private===true &&
      event.repository.owner?.id===302208797,'MODEL_REPOSITORY_IDENTITY');
    return 'private-model-jobs';
  }
  const sample=policy.lifecycleSamples?.find(x=>x.repositoryId===event.repository?.id);
  if(sample){
    assert(event.repository.full_name===sample.repository&&event.repository.private===true
      &&event.repository.owner?.id===302208797&&registration===String(sample.repositoryId),'LIFECYCLE_IDENTITY');
    return 'private-lifecycle';
  }
  const item=policy.administrators.find(x=>x.repositoryId===event.repository?.id);
  if(!item){
    if(registration===undefined||registration==='')return 'native';
    assert(typeof registration==='string'&&/^[1-9][0-9]*$/.test(registration)
      &&String(event.repository?.id)===registration&&event.repository.private===true
      &&event.repository.owner?.id===302208797&&/^splrad\/[\w.-]+$/.test(event.repository.full_name),'GOVERNANCE_REGISTRATION');
    return 'private-governance';
  }
  assert(event.repository.full_name===item.repository&&event.repository.private===true,'TARGET_IDENTITY');
  return 'private-administrator';
}
export function inventory(lock){
  assert(lock&&[2,3].includes(lock.lockfileVersion)&&lock.packages&&typeof lock.packages==='object','NPM_LOCK');
  const packages=new Map();
  for(const [path,pkg] of Object.entries(lock.packages)){
    if(!path)continue;
    assert(!pkg.link&&typeof pkg.version==='string'&&pkg.version.length>0,'NPM_UNRESOLVED');
    const name=pkg.name??path.split('node_modules/').at(-1);
    assert(name&&typeof pkg.resolved==='string'&&pkg.resolved.startsWith('https://registry.npmjs.org/'),'NPM_SOURCE');
    const key=JSON.stringify([name,pkg.version]);
    packages.set(key,{name,version:pkg.version,scope:pkg.dev===true?'development':pkg.dev===false?'runtime':'unknown'});
  }
  assert(packages.size>0,'NO_PACKAGES');return packages;
}
export function checkInventory(lock,result){
  const expected=inventory(lock),actual=new Set();
  assert(Array.isArray(result.results),'SCANNER_JSON');
  for(const group of result.results){assert(Array.isArray(group.packages),'SCANNER_JSON');for(const item of group.packages){
    assert(item.package?.ecosystem==='npm','UNEXPECTED_ECOSYSTEM');
    actual.add(JSON.stringify([item.package.name,item.package.version]));
  }}
  assert(expected.size===actual.size&&[...expected.keys()].every(k=>actual.has(k)),'INCOMPLETE_PACKAGES');
  return {lockEntries:Object.keys(lock.packages).length-1,uniquePackages:expected.size,complete:true};
}
export function highFindings(result,{emptyReporter=false}={}){
  if(emptyReporter&&result.results===null&&result.experimental_config?.licenses)result={...result,results:[]};
  assert(Array.isArray(result.results),'REPORTER_JSON');const findings=[];
  for(const group of result.results)for(const item of group.packages??[])for(const vuln of item.vulnerabilities??[]){
    const severity=vuln.database_specific?.severity?.toUpperCase();
    // Do not implement CVSS or ecosystem matching: missing database severity is unresolved.
    assert(['LOW','MODERATE','MEDIUM','HIGH','CRITICAL'].includes(severity),'UNKNOWN_SEVERITY');
    if(['HIGH','CRITICAL'].includes(severity))findings.push({source:group.source,package:item.package,id:vuln.id,severity});
  }
  return findings;
}
export function newPackageFindings(base,head,reported){
  // OSV Reporter first compares advisory occurrence counts, which can suppress a changed package version.
  // Reconcile the scanner's facts, without implementing advisory matching or version-range evaluation.
  const key=x=>JSON.stringify([x.source?.type,x.source?.path,x.package.ecosystem,x.package.name,x.package.version,x.id,x.severity]);
  const previous=new Set(highFindings(base).map(key));
  const exact=highFindings(head).filter(x=>!previous.has(key(x)));
  return [...new Map([...highFindings(reported,{emptyReporter:true}),...exact].map(x=>[key(x),x])).values()];
}
export function newTools(base,head){
  const key=x=>JSON.stringify([x.source,x.version,x.id,x.severity]);
  const previous=new Set(base.map(key));return head.filter(x=>!previous.has(key(x)));
}
export function requireOnline(env){
  assert(typeof env.GH_TOKEN==='string'&&env.GH_TOKEN.trim().length>0,'TOKEN_REQUIRED');
  assert(!env.ZIZMOR_OFFLINE&&!env.ZIZMOR_NO_ONLINE_AUDITS,'OFFLINE_FORBIDDEN');
}

export function actionFindings(findings,documents){
  assert(Array.isArray(findings),'ZIZMOR_JSON');const results=new Map();
  for(const finding of findings.filter(f=>f.ident==='known-vulnerable-actions')){
    const severity=finding.determinations?.severity;assert(['Low','Medium','High'].includes(severity),'ACTION_SEVERITY');
    let linked=false;
    for(const location of finding.locations??[]){
      const symbolic=location.symbolic,annotation=symbolic?.annotation;
      if(!/^GHSA-[a-z0-9-]+$/.test(annotation??''))continue;
      const file=symbolic.key?.Local?.verbatim_path,doc=documents.get(file);assert(doc,'ACTION_LOCATION');
      let value=doc;
      for(const element of symbolic.route?.route??[]){
        const key=Object.hasOwn(element,'Key')?element.Key:element.Index;
        assert(key!==undefined&&value!=null,'ACTION_ROUTE');value=value[key];
      }
      const match=/^([\w.-]+\/[\w.-]+)(?:\/[^@]+)?@([a-f0-9]{40})$/.exec(value??'');assert(match,'ACTION_REFERENCE');
      const item={repository:match[1],sha:match[2],id:annotation,severity};results.set(JSON.stringify([item.repository,item.sha,item.id]),item);linked=true;
    }
    assert(linked,'ACTION_ADVISORY_LINK');
  }return [...results.values()];
}
export function newActions(base,head){
  const key=x=>JSON.stringify([x.repository,x.sha,x.id,x.severity]);const old=new Set(base.map(key));return head.filter(x=>!old.has(key(x)));
}
export const configurationCallers=['.github/workflows/repository-configuration.yml','.github/workflows/repository-configuration-trial.yml'];
const configurationTemplatePaths=[...configurationCallers,'.github/repository-configuration.md','.github/ISSUE_TEMPLATE/config.yml'];

export function assertInputScope(paths){
  const allowed=/^(?:SECURITY\.md|AGENTS\.md|CONTRIBUTING\.md|README\.md|\.copier-answers\.yml|\.gitignore|mise\.(?:toml|lock)|\.github\/(?:labeler\.yml|dependabot\.yml|renovate\.json|release-template\.md\.mustache|workflows\/(?:actions\.lock|pr-labeler\.yml|pr-title\.yml|settings-sync\.yml))|\.mise\/locks\/npm(?:-npm)?\/\d+\.\d+\.\d+\/(?:aube-lock\.yaml|package\.json)|acceptance\/bootstrap-target\.json|safe-settings\/(?:deployment-settings\.yml|settings\.yml|upstream-lock-exception\.json|upstream-package-lock\.patch|repos\/[^/]+\.ya?ml))$/;
  assert(paths.every(path=>allowed.test(path)||configurationTemplatePaths.includes(path)||
    path===repositoryPolicyAdoptionPath||path===registrationWorkflow||path===releasePausesPath||
    registrationPath.test(path)),'INPUT_UNCOVERED');
}

export function licenseFacts(base,head){
  const collect=result=>new Map(result.results.flatMap(group=>group.packages.map(item=>[JSON.stringify([group.source?.path,item.package.name,item.package.version]),{package:item.package,licenses:[...(item.licenses??[])].sort()}])));
  const before=collect(base),after=collect(head),changes=[];
  for(const key of new Set([...before.keys(),...after.keys()])){
    const old=before.get(key),current=after.get(key);
    if(JSON.stringify(old?.licenses)!==JSON.stringify(current?.licenses))changes.push({package:(current??old).package,before:old?.licenses??null,after:current?.licenses??null});
  }
  return {changes,unknown:[...after.values()].filter(x=>!x.licenses.length),blocking:false};
}

// Newly admitted configuration/workflow bytes must come from the adopted trusted tag.
export function assertCopierInputs(files,resolveTemplate,paths=['.github/labeler.yml','.github/workflows/pr-labeler.yml'],repository){
  if(files.size===0)return;
  assert(files.has('.copier-answers.yml'),'COPIER_ANSWERS');
  const answers=YAML.parse(files.get('.copier-answers.yml').toString('utf8'));
  assert(answers&&Object.keys(answers).every(k=>['_commit','_src_path','product_repository'].includes(k))
    &&(!Object.hasOwn(answers,'product_repository') || typeof repository==='string' && answers.product_repository===repository)
    &&answers._src_path==='https://github.com/splrad/steward.git'
    &&typeof answers._commit==='string'&&/^v?\d[0-9a-z.!+_-]*$/i.test(answers._commit),'COPIER_ANSWERS');
  // This is a safe version-shaped tag name, not a second PEP 440 parser.
  // The resolver must bind refs/tags/<name> to an ancestor in the trusted checkout.
  const templates=resolveTemplate(answers._commit);
  assert(templates instanceof Map,'COPIER_TEMPLATE_SOURCE');
  for(const path of paths){
    if(files.has(path))assert(Buffer.isBuffer(templates.get(path))&&files.get(path).equals(templates.get(path)),'COPIER_TEMPLATE_BYTES');
  }
}

export function copierTitleBytes(source,sha){
  const marker='{{ _copier_conf.vcs_ref_hash }}';
  const parts=new TextDecoder('utf-8',{fatal:true}).decode(source).split(marker);
  // This template has one substitution. All other bytes are literal YAML.
  assert(parts.length===2&&parts.every(part=>!/\{[{%#]/.test(part)),'COPIER_TITLE_TEMPLATE');
  return Buffer.from(parts.join(sha));
}

// The model worker ships a single npm application. Unrecognized dependency inputs need an explicit scanner.
export const modelDependabotPath='.github/dependabot.yml';
export function assertModelJobsScope(paths){
  const worker=new Set([modelDependabotPath,'.gitignore','.github/product-ci.json','.github/workflows/model.yml','.github/workflows/test.yml',
    'bootstrap.py','package.json','package-lock.json','model.mjs','session.mjs','model.test.mjs','session.test.mjs']);
  assertGovernanceOnlyScope(paths.filter(path=>!worker.has(path)));
}
export function assertGovernanceOnlyScope(paths){
  const allowed=new Set(['README.md','AGENTS.md','CONTRIBUTING.md','SECURITY.md','.copier-answers.yml','.github/labeler.yml',
    ...configurationTemplatePaths,repositoryPolicyAdoptionPath,
      '.github/release-template.md.mustache','.github/workflows/pr-labeler.yml','.github/workflows/pr-title.yml','.github/workflows/actions.lock']);
  assert(paths.every(path=>allowed.has(path)),'GOVERNANCE_INPUT_UNCOVERED');
}
