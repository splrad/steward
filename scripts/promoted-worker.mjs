import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {appendFile, readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import apiVersion from '../config/github-api.json' with {type:'json'};
import {builtDigest, servingDigest} from './worker-module-proof.mjs';
import {versionSource} from './deployment-receipts.mjs';

const worker = 'splrad-steward-runtime';
const healthURL = 'https://splrad-steward-runtime.alearner-5ef.workers.dev/health';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const runtimeKeys = ['compatibility_date', 'compatibility_flags', 'migration_tag', 'limits', 'usage_model'];
const runtime = version => ({...Object.fromEntries(runtimeKeys.filter(key => version[key] != null).map(key => [key, version[key]])),
  compatibility_flags:version.compatibility_flags ?? []});
// Four observations with 8s read timeouts bound verification and leave time for recovery.
const lastObservation = 3;
const bindings = version => [...version.bindings].sort((a,b) => a.name.localeCompare(b.name));

export async function readBundle(bytes) {
  const digest = await builtDigest(bytes);
  assert.ok(digest, 'Invalid Wrangler build');
  const boundary = bytes.subarray(2, bytes.indexOf('\r\n')).toString();
  const form = await new Response(bytes, {headers:{'content-type':'multipart/form-data; boundary='+boundary}}).formData();
  const metadata = JSON.parse(form.get('metadata'));
  const modules = [];
  for (const [name, part] of form) {
    if (name === 'metadata' || part.type === 'application/source-map') continue;
    modules.push({name, content_type:part.type, content_base64:Buffer.from(await part.arrayBuffer()).toString('base64')});
  }
  assert.equal(servingDigest({main_module:metadata.main_module,modules}), digest);
  return {digest, metadata, modules};
}

function onlyVersion(deployment) {
  assert.ok(uuid.test(deployment?.id) && deployment.versions?.length === 1 &&
    deployment.versions[0].percentage === 100 && uuid.test(deployment.versions[0].version_id),
    'Expected one production version serving 100%');
  return deployment.versions[0].version_id;
}

function checkHealth(health, version) {
  const live = Object.fromEntries(version.bindings.map(binding => [binding.name, binding.text]));
  assert.ok(health.status === 'ok' && health.secretsReady === true && health.version === version.id &&
    health.organizationId === Number(live.ORGANIZATION_ID) && health.appId === Number(live.APP_ID) &&
    health.policySha === live.POLICY_SHA && health.evaluatorSha === (live.WORKFLOW_EVALUATOR_SHA ?? null),
    'Production health does not match the selected Worker version');
}

async function activate(io, versionId, previousId) {
  try { return await io.activate(versionId); }
  catch (error) {
    // The POST may have succeeded before its response was lost.
    for (let attempt = 0; ; attempt++) {
      const observed = await io.latest();
      if (observed.id !== previousId) {
        if (onlyVersion(observed) === versionId) return observed;
        throw error;
      }
      if (attempt === lastObservation) throw error;
      await io.wait(5000);
    }
  }
}

async function confirm(io, deployment, version, previousId) {
  for (let attempt = 0; ; attempt++) {
    const current = await io.latest();
    if (current.id === previousId && attempt < lastObservation) { await io.wait(5000); continue; }
    assert.equal(current.id, deployment.id, 'Production deployment changed during verification');
    try { checkHealth(await io.health(), version); break; }
    catch (error) { if (attempt === lastObservation) throw error; await io.wait(5000); }
  }
  const current = await io.latest();
  assert.equal(current.id, deployment.id);
  assert.equal(onlyVersion(current), version.id);
}

function checkBaseline(deployment, baseline) {
  const version = onlyVersion(deployment);
  assert.ok(deployment.id === baseline.deployment && version === baseline.version && baseline.percentage === 100,
    'Production moved from the observed allocation');
}

export async function releaseWorker(io, build, source, observeOnly = false, observed) {
  assert.match(source, shaPattern);
  await io.checkSource();
  const previous = await io.latest();
  const oldId = onlyVersion(previous);
  const baseline = observed ?? {deployment:previous.id,version:oldId,percentage:100};
  checkBaseline(previous, baseline);
  const old = await io.version(oldId);
  assert.equal(old.id, oldId);
  const oldDigest = servingDigest(old);
  assert.ok(oldDigest, 'Unable to identify the live modules');
  assert.equal(old.migration_tag, build.migrationTag, 'Production Durable Object migration tag differs from the promoted config');
  const targetRuntime = {...runtime(old), compatibility_date:build.metadata.compatibility_date,
    compatibility_flags:build.metadata.compatibility_flags ?? []};
  for (const key of ['limits','usage_model']) {
    if (Object.hasOwn(build.metadata,key)) targetRuntime[key] = build.metadata[key];
  }
  // Resource identities are fixed. Plain-text defaults can be overridden in the production environment.
  for (const expected of build.metadata.bindings) {
    const actual = old.bindings.find(binding => binding.name === expected.name);
    assert.ok(actual && Object.entries(expected).every(([k,v]) =>
      (expected.type === 'plain_text' && k === 'text') || actual[k] === v), 'Production binding differs: '+expected.name);
  }
  await confirm(io, previous, old);
  if (oldDigest === build.digest && isDeepStrictEqual(runtime(old), targetRuntime)) {
    return {status:'unchanged', deployment:previous.id, version:oldId, percentage:100, digest:oldDigest};
  }
  if (observeOnly) return {status:'changed', ...baseline, digest:build.digest};
  checkBaseline(await io.latest(), baseline);
  const {migration_tag, ...settings} = targetRuntime;
  const upload = await io.upload({...settings,
    ...(migration_tag ? {migrations:{old_tag:migration_tag,new_tag:migration_tag,steps:[]}} : {}),
    main_module:build.metadata.main_module, modules:build.modules,
    bindings:old.bindings.map(({name}) => ({name,type:'inherit',version_id:oldId})),
    annotations:{'workers/message':'source-sha='+source, 'workers/tag':source}});
  assert.ok(uuid.test(upload.id) && upload.id !== oldId, 'Invalid uploaded version');
  const next = await io.version(upload.id);
  assert.equal(next.id, upload.id);
  assert.equal(versionSource(next), source);
  assert.equal(servingDigest(next), build.digest, 'Uploaded modules differ from the promoted build');
  assert.ok(isDeepStrictEqual(bindings(next), bindings(old)), 'Uploaded version changed production bindings');
  // Before activation Cloudflare returns pending migrations instead of the applied tag.
  // The only pending migration this module-only rollout accepts is an explicit no-op.
  const pending = next.migrations;
  if (pending) {
    assert.ok(migration_tag && pending.old_tag === migration_tag && pending.new_tag === migration_tag &&
      Object.entries(pending).every(([key,value]) => ['old_tag','new_tag'].includes(key) ||
        value == null || (Array.isArray(value) && !value.length)), 'Unexpected Durable Object migration');
  }
  assert.ok(isDeepStrictEqual(runtime({...next,migration_tag:next.migration_tag ?? pending?.new_tag}), targetRuntime),
    'Uploaded version changed production settings');
  await io.checkSource();
  checkBaseline(await io.latest(), baseline);
  const switched = await activate(io, next.id, previous.id);
  // An operator can deploy outside the workflow concurrency group. Never restore an
  // obsolete predecessor or declare success across an intervening deployment.
  for (let attempt = 0; ; attempt++) {
    const history = await io.recent();
    if (history[0]?.id === previous.id && attempt < lastObservation) { await io.wait(5000); continue; }
    assert.ok(history[0]?.id === switched.id && history[1]?.id === previous.id,
      'Unexpected deployment history after traffic switch; inspect production allocation');
    break;
  }
  try {
    assert.equal(onlyVersion(switched), next.id);
    await confirm(io, switched, next, previous.id);
    const serving = await io.version(next.id);
    assert.ok(serving.id === next.id && servingDigest(serving) === build.digest &&
      isDeepStrictEqual(bindings(serving), bindings(old)) && isDeepStrictEqual(runtime(serving), targetRuntime),
      'Serving version differs from verified production settings or modules');
  } catch (error) {
    const current = await io.latest();
    if (current.id === switched.id && onlyVersion(current) === next.id) {
      const rollback = await activate(io, oldId, switched.id);
      await confirm(io, rollback, old, switched.id);
      throw new Error('Worker rollout failed; restored '+oldId, {cause:error});
    }
    throw error;
  }
  return {status:'deployed', previous:oldId, deployment:switched.id, version:next.id, percentage:100, digest:build.digest};
}

export function productionIO(account, token, source, gitToken) {
  assert.match(account ?? '', /^[a-f0-9]{32}$/);
  assert.ok(token, 'Cloudflare deployment credential missing');
  const root = 'https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/';
  async function json(url, options={}) {
    const response = await fetch(url, {...options, redirect:'error', signal:AbortSignal.timeout(options.method === 'POST' ? 30000 : 8000)});
    if (!response.ok) {
      const codes = url.startsWith(root) ? (await response.json().catch(()=>({}))).errors?.map(e=>e.code) : [];
      throw new Error('HTTP '+response.status+' '+new URL(url).pathname+' '+(codes ?? []).join(','));
    }
    return response.json();
  }
  async function cf(path, data) {
    const result = await json(root+path, {method:data?'POST':'GET', headers:{authorization:'Bearer '+token,
      ...(data ? {'content-type':'application/json'} : {})}, ...(data ? {body:JSON.stringify(data)} : {})});
    assert.ok(result.success && result.result, 'Cloudflare operation failed');
    return result.result;
  }
  const versions='workers/'+worker+'/versions', deployments='scripts/'+worker+'/deployments';
  return {
    async checkSource() {
      const ref=await json('https://api.github.com/repos/splrad/steward/git/ref/heads/steward/validated-controller',
        {headers:{'X-GitHub-Api-Version':apiVersion.version,...(gitToken?{authorization:'Bearer '+gitToken}:{})}});
      assert.equal(ref.object.type,'commit');
      assert.equal(ref.object.sha, source, 'Controller has been superseded');
    },
    latest:async()=> (await cf(deployments+'?per_page=1')).deployments[0],
    recent:async()=> (await cf(deployments+'?per_page=2')).deployments,
    version:id=>cf(versions+'/'+id+'?include=modules'), upload:data=>cf(versions,data),
    async activate(id) {
      const receipt=await cf(deployments,{strategy:'percentage',versions:[{version_id:id,percentage:100}],
        annotations:{'workers/message':'Steward promoted source '+source}});
      assert.ok(uuid.test(receipt.id),'Invalid deployment receipt');
      return cf(deployments+'/'+receipt.id);
    },
    health:()=>json(healthURL), wait:delay,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, GH_TOKEN, STEWARD_CONTROLLER_SHA} = process.env;
  assert.ok(process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === '--observe'), 'Unexpected Worker release arguments');
  const build = await readBundle(await readFile(process.argv[2]));
  build.migrationTag = process.env.STEWARD_WORKER_MIGRATION_TAG;
  assert.ok(build.migrationTag, 'Missing expected Durable Object migration tag');
  const io = productionIO(CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, STEWARD_CONTROLLER_SHA, GH_TOKEN);
  const observe = process.argv[3] === '--observe';
  const baseline = observe ? undefined : JSON.parse(process.env.STEWARD_OBSERVED_ALLOCATION ?? 'null');
  if (!observe) assert.ok(baseline, 'Missing observed production allocation');
  const result = await releaseWorker(io,build,STEWARD_CONTROLLER_SHA,observe,baseline);
  if (observe && process.env.GITHUB_OUTPUT) {
    const allocation = JSON.stringify({deployment:result.deployment,version:result.version,percentage:result.percentage});
    await appendFile(process.env.GITHUB_OUTPUT, `changed=${result.status === 'changed'}\naccount=${CLOUDFLARE_ACCOUNT_ID}\nallocation=${allocation}\n`);
  }
  console.log(JSON.stringify(result));
}
