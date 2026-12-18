import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFile, mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';
import YAML from 'yaml';
import {assert} from './private-dependency-policy.mjs';

const filterKeys = ['MISE_ENABLE_TOOLS', 'MISE_DISABLE_TOOLS'];
const miseAction = /^jdx\/mise-action@[a-f0-9]{40}$/;
export const callsNpm = step => typeof step.run === 'string' && /\bnpm\b/i.test(step.run);
const when = step => String(step.if ?? 'success()').trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/,'$1');

function directNpm(run) {
  // Only replay direct commands whose executable and working directory are both known.
  const commands = run.trim().split(/[;&|()\n]+/).map(part => part.trim()).filter(Boolean);
  return commands.length > 0 && commands.every(part => /^(?:npm|"npm"|'npm')(?:[ \t]+[-\w.@/:=+]+)*$/.test(part)
    && !/(?:^|\s)(?:--prefix(?:=|\s|$)|-C)/.test(part));
}

function requiresSuccessfulInstall(installer, consumer) {
  const installed = when(installer), used = when(consumer);
  // Actions implicitly requires success unless the condition mentions a status function.
  const explicitlyRequiresSuccess = used === 'success()' || (/^success\(\)\s*&&/i.test(used) && !used.includes('||'));
  if (!explicitlyRequiresSuccess && /\b(?:always|failure|cancelled|success)\s*\(/i.test(used)) return false;
  if (['true','success()','always()'].includes(installed)) return true;
  return installed === used && !/\b(?:steps|env|job)\s*(?:\.|\[)/i.test(used);
}

function filters(env) {
  const result = {};
  const fixed = {MISE_SAFE:['1','true'], MISE_NODE_COMPILE:['0','false'], MISE_LOCKED:['1','true']};
  for (const [key,value] of Object.entries(env)) {
    assert(key.toUpperCase() !== 'PATH', 'MISE_RUNTIME_PATH_OVERRIDE');
    assert(!['BASH_ENV','ENV','SHELLOPTS','NODE_OPTIONS'].includes(key), 'MISE_RUNTIME_SHELL_OVERRIDE');
    if (!key.startsWith('MISE_') || filterKeys.includes(key)) continue;
    assert(Object.hasOwn(fixed,key), 'MISE_RUNTIME_UNSUPPORTED_ENV_'+key);
    assert(fixed[key].includes(String(value)), 'MISE_RUNTIME_ENV_'+key);
  }
  for (const key of filterKeys) {
    if (!Object.hasOwn(env, key)) continue;
    const value = env[key];
    assert(typeof value === 'string' && /^[a-zA-Z0-9_@:/., +\-]*$/.test(value)
      && !/[\r\n]/.test(value), 'MISE_RUNTIME_LITERAL_FILTER_' + key);
    result[key] = value;
  }
  return result;
}

function directory(value = '.') {
  assert(typeof value === 'string' && !/[\r\n]/.test(value) && (value === './' ||
    /^(?:\.\/)?[.\w-]+(?:\/[.\w-]+)*$/.test(value)) && !value.split('/').includes('..')
    && !value.split('/').includes('.mise'), 'MISE_RUNTIME_WORKING_DIRECTORY');
  return value.split('/').filter(part => part !== '.' && part !== '').join('/') || '.';
}

function actionBoolean(inputs, key, fallback) {
  const value = String(inputs[key] ?? fallback);
  assert(['true','false'].includes(value), 'MISE_RUNTIME_INPUT_' + key);
  return value;
}

function onlyKeys(record, keys) {
  return Object.keys(record ?? {}).every(key => keys.includes(key));
}

function requireSourceCheckout(steps, repository) {
  const checkouts = steps.filter(step => /^actions\/checkout@[a-f0-9]{40}$/.test(step.uses ?? ''));
  // A nested checkout must have a separate directory; tools come from the workflow's own root checkout.
  const roots = checkouts.filter(step => {
    const path = directory(step.with?.path);
    assert(!path.includes('/') && !['.config','mise.toml','mise.lock','.tool-versions','package.json'].includes(path), 'MISE_RUNTIME_SOURCE_CHECKOUT');
    return path === '.';
  });
  assert(roots.length === 1, 'MISE_RUNTIME_SOURCE_CHECKOUT');
  const [root] = roots, inputs = root.with ?? {};
  const own = inputs.repository === undefined || inputs.repository === repository ||
    /^\$\{\{\s*github\.repository\s*\}\}$/.test(inputs.repository);
  assert(own && /^\$\{\{\s*github\.workflow_sha\s*\}\}$/.test(inputs.ref) &&
    ['true','success()','always()'].includes(when(root)) && String(root['continue-on-error'] ?? false) === 'false' &&
    onlyKeys(inputs,['repository','ref','path','persist-credentials','fetch-depth','show-progress','clean']) &&
    String(inputs.clean ?? true) === 'true', 'MISE_RUNTIME_SOURCE_CHECKOUT');
}

// Only the Node/npm records whose official archives the dependency scanner verified may be installed.
function runnableLock(config, lock, node, npm, graph) {
  assert(onlyKeys(lock,['lockfile_version','tools']) && onlyKeys(config.settings.node,['compile'])
    && config.settings.lockfile === true && Array.isArray(config.settings.lockfile_platforms)
    && config.settings.lockfile_platforms.every(p => ['linux-x64','windows-x64'].includes(p)),
    'MISE_RUNTIME_CONFIG');
  assert(onlyKeys(node,['version','backend','specifiers','options','platforms.linux-x64','platforms.windows-x64'])
    && onlyKeys(node.options,['compile']) && [undefined,false,'false'].includes(node.options?.compile)
    && ['linux-x64','windows-x64'].every(p => onlyKeys(node['platforms.'+p],['url','checksum','checksum_source','provenance'])),
    'MISE_RUNTIME_NODE_RECORD');
  assert(onlyKeys(npm,['version','backend','specifiers','aube']) && onlyKeys(npm.aube,['path','digest'])
    && npm.aube.digest === 'sha256:'+createHash('sha256').update(graph).digest('hex'), 'MISE_RUNTIME_NPM_RECORD');
  for (const tool of [node,npm]) {
    assert(tool.specifiers?.every(s => s === 'latest' || s === tool.version), 'MISE_RUNTIME_SPECIFIERS');
  }
}

export function syncMiseProfile(bytes, contract = {}) {
  return syncMiseDocument(YAML.parse(bytes.toString()), contract);
}

export function syncMiseDocument(doc, contract) {
  const setups = Object.values(doc.jobs ?? {}).flatMap(job =>
    (job.steps ?? []).filter(step => miseAction.test(step.uses ?? '')).map(step => ({job, step})));
  assert(setups.length === 1, 'MISE_RUNTIME_REQUIRED');
  const [{job, step}] = setups;
  assert(!Object.values(doc.jobs).some(other => other !== job && other.steps?.some(callsNpm)), 'MISE_RUNTIME_NPM_WITHOUT_INSTALL');
  assert(job.container === undefined, 'MISE_RUNTIME_CONTAINER');
  assert(String(step['continue-on-error'] ?? false) === 'false', 'MISE_RUNTIME_INSTALL_FAILURE_IGNORED');
  const installedAt = job.steps.indexOf(step);
  requireSourceCheckout(job.steps.slice(0,installedAt),contract.repository);
  const lastNpm = job.steps.findLastIndex(callsNpm);
  const beforeNpm = job.steps.slice(0,lastNpm+1);
  assert(job.steps.every((candidate,index) => !candidate.uses || candidate === step ||
    (index < installedAt && /^actions\/checkout@[a-f0-9]{40}$/.test(candidate.uses)) ||
    (index > lastNpm && /^actions\/upload-artifact@[a-f0-9]{40}$/.test(candidate.uses))), 'MISE_RUNTIME_UNMODELED_ACTION');
  const runBeforeNpm = beforeNpm.map(candidate => candidate.run).filter(run => typeof run === 'string');
  assert(!runBeforeNpm.some(run => /\bGITHUB_(?:PATH|ENV)\b|\b(?:PATH|Path)\s*(?:\+?=|<<)|\b(?:export|unset)\s+(?:PATH|Path)\b/.test(run)),
    'MISE_RUNTIME_PATH_OVERRIDE');
  // Shell writes can persist into later steps through GITHUB_ENV. Keep the filter visible to both runs.
  assert(!runBeforeNpm.some(run => /\bMISE_[A-Z0-9_]+\s*(?:\+?=|<<)|\b(?:export|unset)\s+MISE_[A-Z0-9_]+\b/.test(run)),
    'MISE_RUNTIME_FILTER: declare tool filters and mise configuration in workflow, job or step env');
  for (const [index, candidate] of beforeNpm.entries()) {
    if (typeof candidate.run !== 'string' || callsNpm(candidate)) continue;
    const digest = createHash('sha256').update(candidate.run.trimEnd()).digest('hex');
    const cwd = directory(candidate['working-directory'] ?? job.defaults?.run?.['working-directory'] ?? doc.defaults?.run?.['working-directory']);
    const phase = index < installedAt ? 'before-install' : 'after-install';
    assert(candidate.shell === 'bash' && !Object.keys(candidate.env ?? {}).length &&
      contract.runtimePreparations?.some(p => p.sha256 === digest && p.directory === cwd && p.phase === phase),
      'MISE_RUNTIME_UNMODELED_PREPARATION: review the step before using it to prepare the sync toolchain');
  }
  const jobEnv = {...doc.env, ...job.env};
  const inputs = step.with ?? {};
  const installEnv = {...jobEnv, ...step.env};
  assert(['1','true'].includes(String(installEnv.MISE_SAFE)) && String(installEnv.MISE_NODE_COMPILE) === 'false',
    'MISE_RUNTIME_SAFE_INSTALL');
  assert(!inputs.mise_toml && !inputs.tool_versions && !inputs.plugins && !inputs.mise_env && !inputs.mise_dir
    && ['bootstrap','experimental'].every(key => actionBoolean(inputs,key,false) === 'false'), 'MISE_RUNTIME_ALTERNATE_CONFIGURATION');
  assert(inputs.sha256 === undefined || /^[a-f0-9]{64}$/.test(inputs.sha256), 'MISE_RUNTIME_BINARY_CHECKSUM');
  assert(typeof inputs.version === 'string' && /^\d+\.\d+\.\d+$/.test(inputs.version), 'MISE_RUNTIME_VERSION');
  const args = String(inputs.install_args ?? '').trim().split(/\s+/).filter(Boolean);
  assert(args.every(arg => ['--locked','node','npm','npm:npm'].includes(arg)), 'MISE_RUNTIME_INSTALL_ARGS');
  // mise-action adds --locked when it finds the project lockfile.
  if (!args.includes('--locked')) args.unshift('--locked');
  const consumers = [];
  for (const [index,consumer] of job.steps.entries()) {
    if (!callsNpm(consumer)) continue;
    assert(index > installedAt, 'MISE_RUNTIME_NPM_BEFORE_INSTALL');
    assert(requiresSuccessfulInstall(step,consumer), 'MISE_RUNTIME_CONDITIONAL_INSTALL');
    const shell = consumer.shell ?? job.defaults?.run?.shell ?? doc.defaults?.run?.shell ?? 'bash';
    assert(['bash','sh'].includes(shell) && directNpm(consumer.run),
      'MISE_RUNTIME_DIRECT_NPM: use a direct npm command and declare its working-directory on the step');
    const consumerDirectory = directory(consumer['working-directory'] ??
      job.defaults?.run?.['working-directory'] ?? doc.defaults?.run?.['working-directory']);
    const use = {directory:consumerDirectory, filters:filters({...jobEnv, ...consumer.env})};
    if (!consumers.some(existing => isDeepStrictEqual(existing, use))) consumers.push(use);
  }
  assert(consumers.length > 0, 'MISE_RUNTIME_NPM_CONSUMER');
  return {
    action:step.uses, runner:job['runs-on'], version:inputs.version, args:args.join(' '),
    directory:directory(inputs.working_directory ?? inputs.install_dir), install:actionBoolean(inputs,'install',true),
    env:actionBoolean(inputs,'env',true), shims:actionBoolean(inputs,'add_shims_to_path',true),
    reshim:actionBoolean(inputs,'reshim',false), checksum:inputs.sha256 ?? '',
    exportPath:actionBoolean(inputs,'export_path',true), filters:filters(installEnv), consumers,
  };
}

// Called only after both Git snapshots and their official supplier records have passed dependency review.
export async function prepareSettingsMise({changes, workflow, baseWorkflow, readHead, config, lock, node, npm, root, env, contract}) {
  const lockChanged = changes.some(path => path === 'mise.toml' || path === 'mise.lock' || path.startsWith('.mise/locks/'));
  if (!lockChanged && !changes.includes(workflow)) return;
  assert(contract?.workflow === workflow, 'MISE_RUNTIME_ADMINISTRATOR');
  const profile = syncMiseProfile(readHead(workflow),contract);
  if (!lockChanged && baseWorkflow) {
    let previous;
    try { previous = syncMiseProfile(baseWorkflow,contract); } catch { /* A PR can repair an unsupported base. */ }
    if (isDeepStrictEqual(previous, profile)) return;
  }
  const gate = YAML.parse(await readFile(new URL('../.github/workflows/pr-validation-native.yml',import.meta.url),'utf8'));
  assert(isDeepStrictEqual(profile.runner,gate.jobs.dependency['runs-on']), 'MISE_RUNTIME_RUNNER_MISMATCH');
  const installer = gate.jobs.dependency.steps.find(step => step.id === 'settings-mise');
  assert(profile.action === installer?.uses, 'MISE_RUNTIME_ACTION_MISMATCH: align the sync and validation mise-action revisions');
  const project = join(root, 'project');
  const graphPath = npm.aube.path + '/aube-lock.yaml';
  const graph = readHead(graphPath);
  runnableLock(config,lock,node,npm,graph);
  for (const path of ['mise.toml','mise.lock',npm.aube.path + '/package.json',graphPath]) {
    const target = join(project,path);
    await mkdir(dirname(target), {recursive:true});
    await writeFile(target, path === graphPath ? graph : readHead(path));
  }
  await mkdir(join(project,profile.directory), {recursive:true});
  await writeFile(join(root,'plan.json'), JSON.stringify({profile,version:npm.version}));
  // An absent enable-list and an explicitly empty list have different meanings to mise.
  const isolation = {
    MISE_DATA_DIR:join(root,'data'), MISE_CACHE_DIR:join(root,'cache'), MISE_STATE_DIR:join(root,'state'),
    MISE_CONFIG_DIR:join(root,'config'), MISE_TRUSTED_CONFIG_PATHS:project, ...profile.filters,
  };
  await appendFile(env.GITHUB_ENV, Object.entries(isolation).map(([key,value]) => key+'='+value+'\n').join(''));
  const options = {...profile, workingDirectory:join(project,profile.directory)};
  await appendFile(env.GITHUB_OUTPUT, 'runtime='+root+'\nverifier-node='+process.execPath+'\nsetup='+JSON.stringify(options)+'\n');
  return {version:npm.version, mise:profile.version};
}

function within(parent, file) {
  const path = relative(parent,file);
  return !!path && path !== '..' && !path.startsWith('..'+sep) && !isAbsolute(path);
}

export function assertNpmSelection(data, installed, cli, expected, actual) {
  if (actual !== expected || !installed || !within(join(data,'installs'),installed) || !within(installed,cli)) {
    throw Error(`Expected mise npm ${expected} in its own installation, got npm ${actual} at ${cli}`);
  }
}

export async function verifySettingsNpm(root, evidence) {
  const {profile,version} = JSON.parse(await readFile(join(root,'plan.json'),'utf8'));
  const data = await realpath(join(root,'data'));
  const report = {mise:profile.version, expectedNpm:version, consumers:[], complete:false};
  try {
    for (const consumer of profile.consumers) {
      const cwd = join(root,'project',consumer.directory);
      await mkdir(cwd,{recursive:true});
      // npm sets npm_execpath to the CLI it actually started, including when PATH selected a shim.
      await writeFile(join(cwd,'package.json'),JSON.stringify({private:true,scripts:{
        'probe-npm':'node -p "process.env.npm_execpath"',
      }}));
      // The install step's env expires in the sync workflow. Use each consumer's effective env here.
      const env = {HOME:join(root,'home'),PATH:process.env.PATH,MISE_DATA_DIR:data,
        MISE_STATE_DIR:join(root,'state'),MISE_CACHE_DIR:join(root,'cache'),MISE_CONFIG_DIR:join(root,'config'),
        MISE_TRUSTED_CONFIG_PATHS:join(root,'project'),MISE_SAFE:'1',MISE_LOCKED:'1',MISE_NODE_COMPILE:'false',...consumer.filters};
      const run = (command,args) => execFileSync(command,args,{cwd,env,encoding:'utf8',timeout:30000}).trim();
      assert(run('mise',['--version']).split(/\s+/)[0] === profile.version, 'MISE_RUNTIME_BINARY_VERSION');
      const actual = run('npm',['--version']);
      const cli = await realpath(run('npm',['run','--silent','probe-npm']));
      const inventory = JSON.parse(run('mise',['ls','--current','--json']));
      const [tool] = inventory['npm:npm'] ?? inventory.npm ?? [];
      const installed = tool?.active && tool.installed && tool.version === version
        ? await realpath(tool.install_path) : undefined;
      const result = {directory:consumer.directory, filters:consumer.filters, actualNpm:actual, cli, installed};
      report.consumers.push(result);
      assertNpmSelection(data,installed,cli,version,actual);
      console.log(`Verified mise ${profile.version} selected npm ${actual} at ${cli}`);
    }
    report.complete = true;
    return report;
  } finally {
    await writeFile(evidence,JSON.stringify(report,null,2)+'\n');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await verifySettingsNpm(process.argv[2],process.argv[3]);
}
