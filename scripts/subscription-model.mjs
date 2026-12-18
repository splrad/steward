import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { Octokit } from '@octokit/rest';
import { qualityBatchInput, validateQualityOutput } from '../packages/runner/dist/index.js';
import apiVersion from '../config/github-api.json' with {type:'json'};

const repository = {owner:'splrad',repo:'steward-model-jobs'};
const anchor = '93e8eaa278419b8b9b5ba7178f1f1317b7f91882';
const workerTests = {id:435581626, path:'.github/workflows/test.yml'};
const run = promisify(execFile);
const reportedModel = value => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);

export function readModelResult(report, {key,digest,purpose}) {
  if (report.key !== key || report.digest !== digest || report.purpose !== purpose) throw Error('RESPONSE_UNKNOWN');
  // Older workers only used the subscription and did not record a provider.
  const provider = report.provider === undefined ? 'chatgpt' : report.provider;
  if (!['chatgpt','copilot'].includes(provider) || (provider === 'copilot'
      ? report.fallbackReason !== 'SUBSCRIPTION_EXHAUSTED' : report.fallbackReason !== undefined)) throw Error('RESPONSE_UNKNOWN');
  // Authentication can fail before the job has a model catalog.
  if (provider === 'chatgpt' && report.status === 'RATE_LIMITED') throw Error('WAIT_QUOTA');
  if (['WAIT_AUTH','WAIT_QUOTA','CONTENT_CONTEXT_LIMIT'].includes(report.status)) throw Error(report.status);
  if (report.status !== 'RETURNED' || typeof report.text !== 'string' || !reportedModel(report.model)) throw Error('RESPONSE_UNKNOWN');
  const result={text:report.text,model:report.model,provider,usage:report.usage ?? null};
  if (provider === 'copilot') return result;

  // The verified worker owns the account catalog. Legacy jobs reported only
  // the selected model and the task's requested reasoning effort.
  const preferred=purpose==='quality'?'low':'medium';
  const {requestedModel,effort,effortSource,cliVersion}=report;
  if (requestedModel===undefined && effortSource===undefined && cliVersion===undefined) {
    if (effort!==preferred) throw Error('RESPONSE_UNKNOWN');
    return result;
  }
  if (report.provider!=='chatgpt' || !reportedModel(requestedModel) || !reportedModel(cliVersion) ||
      !reportedModel(effort) || effortSource!==(effort===preferred?'task':'default')) throw Error('RESPONSE_UNKNOWN');
  return {...result,requestedModel,effort,effortSource,cliVersion};
}

export function encodeInput(input) {
  const bytes = Buffer.from(input);
  if(bytes.length>8*1024*1024)throw Error('CONTENT_CONTEXT_LIMIT');
  const encoded = gzipSync(bytes).toString('base64');
  return { digest:createHash('sha256').update(bytes).digest('hex'), parts:encoded.match(/.{1,48000}/g) };
}

// The private installation token can dispatch jobs and stage chunks as private checks.
// The payload never enters a public workflow input, artifact, or log.
function privateClient(token) {
  if (!token) throw Error('WAIT_AUTH');
  const github = new Octokit({auth:token,log:{debug(){},info(){},warn(){},error(){}}});
  github.hook.before('request',options=>{options.headers['x-github-api-version']=apiVersion.version;});
  return github;
}

export async function preflightWorker(github, pause = delay) {
  try {
    const {data}=await github.rest.repos.get(repository);
    if(data.id!==1477727154 || !data.private || data.archived || data.disabled) throw Error('WAIT_AUTH');
    const {data:branch} = await github.rest.repos.getBranch({...repository, branch:'main'});
    const workerSha = branch.commit.sha;
    if (branch.name !== 'main' || !branch.protected || !/^[a-f0-9]{40}$/.test(workerSha)) {
      throw Error('MODEL_WORKER_REVISION');
    }
    let proof;
    for (let attempt = 0; attempt < 30; attempt++) {
      const {data:runs} = await github.rest.actions.listWorkflowRuns({...repository,
        workflow_id:workerTests.id, branch:'main', event:'push', head_sha:workerSha, per_page:1});
      proof = runs.workflow_runs[0];
      if (proof?.status === 'completed') break;
      if (attempt < 29) await pause(5000);
    }
    if (!proof || proof.workflow_id !== workerTests.id || proof.path !== workerTests.path ||
        proof.repository?.id !== data.id || proof.head_repository?.id !== data.id ||
        proof.head_sha !== workerSha || proof.head_branch !== 'main' || proof.event !== 'push' ||
        proof.status !== 'completed' || proof.conclusion !== 'success') throw Error('MODEL_WORKER_REVISION');
    const {data:attempt} = await github.rest.actions.listJobsForWorkflowRunAttempt({...repository,
      run_id:proof.id, attempt_number:proof.run_attempt, per_page:100});
    if (attempt.total_count !== attempt.jobs.length || !attempt.jobs.some(job =>
      job.name === 'test' && job.head_sha === workerSha && job.status === 'completed' && job.conclusion === 'success')) {
      throw Error('MODEL_WORKER_REVISION');
    }
    return {status:'READY', workerSha};
  }catch(error){
    if([401,403,404].includes(error.status)) throw Error('WAIT_AUTH');
    if(['WAIT_AUTH','MODEL_WORKER_REVISION'].includes(error.message)) throw error;
    throw Error('RESPONSE_UNKNOWN');
  }
}

// GitHub may acknowledge a dispatch before the run and its evaluated title are visible.
// Only read after the single POST. A private receipt must match the complete run identity.
export async function findModelRun(github, key, receiptId, workerSha, pause = delay) {
  const expectedId = receiptId == null ? null : Number(receiptId);
  if (expectedId !== null && (!Number.isSafeInteger(expectedId) || expectedId < 1)) {
    throw Error('RESPONSE_UNKNOWN');
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    let rows;
    try {
      const {data} = await github.rest.actions.listWorkflowRuns({
        ...repository, workflow_id:'model.yml', event:'workflow_dispatch', branch:'main',
        per_page:100,
      });
      rows = data.workflow_runs;
    } catch (error) {
      if (![404, 500, 502, 503, 504].includes(error.status)) throw error;
      rows = [];
    }
    const matches = rows.filter(row => row.display_title === 'Model '+key &&
      row.repository?.id === 1477727154 &&
      row.event === 'workflow_dispatch' && row.head_branch === 'main' &&
      row.path === '.github/workflows/model.yml');
    if (matches.length > 1 || (matches.length === 1 && expectedId !== null && matches[0].id !== expectedId)) {
      throw Error('RESPONSE_UNKNOWN');
    }
    if (matches.length === 1) {
      const row = matches[0];
      if (row.head_sha === workerSha) return row.id;
      if (row.status === 'completed') {
        // workflow_dispatch accepts a branch or tag. Rebind only with native evidence
        // that the private worker's SHA guard skipped every step of the original job.
        const {data} = await github.rest.actions.listJobsForWorkflowRunAttempt({...repository,
          run_id:row.id, attempt_number:row.run_attempt, per_page:100});
        const [job] = data.jobs;
        if (data.total_count === 1 && data.jobs.length === 1 && job.name === 'generate' &&
            job.head_sha === row.head_sha && job.status === 'completed' && job.conclusion === 'skipped' &&
            Array.isArray(job.steps) && job.steps.length === 0) throw Error('MODEL_WORKER_MOVED_BEFORE_EXECUTION');
        throw Error('RESPONSE_UNKNOWN');
      }
    }
    if (attempt < 14) await pause(2500);
  }
  throw Error('RESPONSE_UNKNOWN');
}

// Cache by selection policy and classifier revision. A catalog rotation must not
// repeat a successful classification or relabel its historical model.
export async function cachedClassification(github, {input, scope, rules, force, delivery, infer}) {
  if (!/^[a-f0-9]{40}$/.test(rules)) throw Error('IMPACT_RULES');
  const key = createHash('sha256').update(JSON.stringify([scope, 'codex-default', rules, input])).digest('hex');
  const name = 'PR impact ' + key;
  const records = await github.paginate(github.rest.checks.listForRef,{...repository, ref:anchor, app_id:4243096,
    check_name:name, status:'completed', filter:'all', per_page:100});
  const successes = records.filter(check => check.app?.id === 4243096 && check.head_sha === anchor &&
    check.name === name && check.conclusion === 'success' && (check.external_id===key || check.external_id?.startsWith(key+'/')));
  const receipt = force ? key+'/'+delivery : key;
  if (force && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(delivery)) throw Error('IMPACT_DELIVERY');
  // A deferred label write must not spend another model call for the same manual request.
  if (successes.length && (!force || successes.some(check=>check.external_id===receipt))) {
    const latest=successes.reduce((a,b)=>a.id>b.id?a:b);
    const decision=latest.output?.summary;
    if (!['eligible','internal'].includes(decision)) throw Error('IMPACT_CACHE_RECORD');
    let identity;
    try { identity=JSON.parse(latest.output?.text); } catch { throw Error('IMPACT_CACHE_RECORD'); }
    if (!['chatgpt','copilot'].includes(identity?.provider) || !reportedModel(identity.model)) throw Error('IMPACT_CACHE_RECORD');
    return {text:JSON.stringify({decision,reason:'Reused verified classification'}),model:identity.model,provider:identity.provider};
  }
  const result = await infer();
  const {decision, reason} = JSON.parse(result.text);
  if (!['eligible','internal'].includes(decision) || typeof reason !== 'string' || !reason.trim()) throw Error('IMPACT_RESULT');
  await github.rest.checks.create({...repository, head_sha:anchor, name, external_id:receipt,
    status:'completed', conclusion:'success', output:{title:'Verified PR classification',summary:decision,
      text:JSON.stringify({provider:result.provider,model:result.model})}});
  return result;
}

export function dispatchModelWorkflow(github, {key, purpose, digest, chunks, workerSha}) {
  return github.request('POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches', {
    ...repository, workflow_id:'model.yml', ref:'main',
    inputs:{key, purpose, digest, chunks:JSON.stringify(chunks), worker_sha:workerSha, github_api_version:apiVersion.version}
  });
}

export function subscriptionClient(token) {
  const github=privateClient(token);
  const preflight=()=>preflightWorker(github);
  async function callOnce(purpose, input, classification) {
    const {workerSha} = await preflight();
    if (purpose === 'classify' && classification) {
      const {data:file} = await github.rest.repos.getContent({...repository, path:'model.mjs', ref:workerSha});
      if (file.type !== 'file' || file.path !== 'model.mjs') throw Error('IMPACT_RULES');
      return cachedClassification(github, {...classification, input, rules:file.sha,
        infer:()=>dispatch(purpose,input,workerSha)});
    }
    return dispatch(purpose,input,workerSha);
  }
  async function dispatch(purpose,input,workerSha) {
    const key = randomUUID(), {digest,parts} = encodeInput(input);
    const chunks = [];
    let dispatched = false, finished = false;
    try {
      for (const [index,summary] of parts.entries()) {
        const {data} = await github.rest.checks.create({...repository,name:'Steward model input',
          head_sha:workerSha,external_id:key+'/'+index,status:'completed',conclusion:'neutral',
          output:{title:'Private model input',summary}});
        chunks.push(data.id);
      }
      // A lost dispatch response is ambiguous. Never repeat this POST here.
      dispatched = true;
      let receiptId;
      try {
        const {data} = await dispatchModelWorkflow(github, {key,purpose,digest,chunks,workerSha});
        receiptId = data?.workflow_run_id;
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
        // A transport or server error can arrive after GitHub accepted the request.
      }
      const id = await findModelRun(github, key, receiptId, workerSha);
      const deadline = Date.now()+45*60_000;
      for (;;) {
        const {data} = await github.rest.actions.getWorkflowRun({...repository,run_id:id});
        if (data.event !== 'workflow_dispatch' || data.head_branch !== 'main' || data.repository.id !== 1477727154 ||
            data.head_sha !== workerSha || data.display_title !== 'Model '+key) throw Error('RESPONSE_UNKNOWN');
        if (data.status === 'completed') {
          finished = true;
          if (data.conclusion !== 'success') throw Error('RESPONSE_UNKNOWN');
          break;
        }
        if (Date.now() >= deadline) throw Error('RESPONSE_UNKNOWN');
        await delay(8000);
      }
      const dir = await mkdtemp(join(tmpdir(),'steward-model-result-'));
      try {
        await run('gh',['run','download',String(id),'--repo','github.com/splrad/steward-model-jobs',
          '--name','model-'+key,'--dir',dir],{env:{PATH:process.env.PATH,GH_TOKEN:token,GH_HOST:'github.com',HOME:dir},
          timeout:90_000,windowsHide:true});
        const report = JSON.parse(await readFile(join(dir,'result.json'),'utf8'));
        return readModelResult(report,{key,digest,purpose});
      } finally { await rm(dir,{recursive:true,force:true}); }
    } catch (error) {
      if (error.message === 'MODEL_WORKER_MOVED_BEFORE_EXECUTION') { finished = true; throw error; }
      if (['WAIT_AUTH','WAIT_QUOTA','CONTENT_CONTEXT_LIMIT'].includes(error.message)) throw error;
      throw Error('RESPONSE_UNKNOWN');
    } finally {
      // Allow an already dispatched job to finish reading, even after a caller timeout.
      if (!dispatched || finished) for (const id of chunks) {
        await github.rest.checks.update({...repository,check_run_id:id,
          output:{title:'Private model input',summary:'Consumed'}}).catch(()=>{});
      }
    }
  }
  async function call(purpose,input,classification) {
    try { return await callOnce(purpose,input,classification); }
    catch (error) {
      if (error.message !== 'MODEL_WORKER_MOVED_BEFORE_EXECUTION') throw error;
      return callOnce(purpose,input,classification);
    }
  }
  return {preflight,call};
}

export function subscriptionQualityClient(token) {
  const client = subscriptionClient(token);
  return {preflight:client.preflight,async call(segments) {
    const result = await client.call('quality',qualityBatchInput(segments));
    return {items:validateQualityOutput(JSON.parse(result.text),segments),model:result.model,usage:result.usage};
  }};
}

const pendingName='Deferred PR release classification';
export function classificationLocator({delivery,group}){
  if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(delivery) || !/^[a-f0-9]{64}$/.test(group))
    throw Error('INVALID_CLASSIFICATION_LOCATOR');
  return {delivery,group};
}

function retryRecord(check) {
  const raw = check.output?.summary ?? '';
  if (!raw.startsWith('{')) return classificationLocator({delivery:check.external_id, group:raw});
  const record = JSON.parse(raw);
  const locator = classificationLocator({delivery:check.external_id, group:record.group});
  const {repositoryId, number, head} = record;
  if (![repositoryId,number].every(n => Number.isSafeInteger(n) && n > 0) || !/^[a-f0-9]{40}$/.test(head)) {
    throw Error('INVALID_CLASSIFICATION_LOCATOR');
  }
  return {...locator, repositoryId, number, head, force:record.force === true};
}

export async function readRetryTarget(token, id, group) {
  const {data:check} = await privateClient(token).rest.checks.get({...repository,check_run_id:id});
  if (check.id !== id || check.app?.id !== 4243096 || check.head_sha !== anchor || check.name !== pendingName ||
      !['in_progress','completed'].includes(check.status)) throw Error('INVALID_CLASSIFICATION_LOCATOR');
  const record = retryRecord(check);
  if (!record.repositoryId || record.group !== group) throw Error('INVALID_CLASSIFICATION_LOCATOR');
  return check.status === 'completed' ? null : record;
}

export async function finishRetry(token,id) {
  await privateClient(token).rest.checks.update({...repository,check_run_id:id,status:'completed',conclusion:'success'});
}

export async function deferClassification(token, inputs, target) {
  return deferOn(privateClient(token), {...inputs,repositoryId:target.repositoryId,number:target.number,head:target.head,force:inputs.force === true});
}
async function deferOn(github, record) {
  const {delivery,group} = classificationLocator(record);
  const summary = record.repositoryId ? JSON.stringify({group,repositoryId:record.repositoryId,number:record.number,head:record.head,...(record.force ? {force:true} : {})}) : group;
  await github.rest.checks.create({...repository,name:pendingName,head_sha:anchor,
    external_id:delivery,status:'in_progress',output:{title:pendingName,summary}});
}

export async function resumeClassifications(privateToken,dispatchToken){
  return resumePending(privateClient(privateToken),privateClient(dispatchToken));
}
export async function resumePending(github,central){
  const checks=await github.paginate(github.rest.checks.listForRef,{...repository,ref:anchor,check_name:pendingName,
    app_id:4243096,filter:'all',per_page:100,status:'in_progress'});
  const seen=new Set();
  for(const check of checks){
    if(check.app?.id!==4243096||check.head_sha!==anchor||check.name!==pendingName||check.status!=='in_progress') continue;
    const record=retryRecord(check);
    const inputs={delivery:record.repositoryId ? 'retry-'+check.id : record.delivery,group:record.group};
    if (record.repositoryId) {
      const saved = JSON.parse(check.output.summary);
      if (Number(saved.nextAttemptAt) > Date.now()) continue;
      // The receiver acknowledges this item after applying or retiring it. A cancelled runner
      // or lost dispatch response leaves it recoverable. Repeated deliveries share one PR queue.
      const summary = JSON.stringify({...saved,nextAttemptAt:Date.now()+60*60_000});
      await github.rest.checks.update({...repository,check_run_id:check.id,
        output:{title:pendingName,summary}});
      await central.rest.actions.createWorkflowDispatch({owner:'splrad',repo:'steward',
        workflow_id:'pr-release-impact.yml',ref:'main',inputs});
      seen.add(record.delivery);
      continue;
    }
    // Claim before sending. If the dispatch response is lost a maintainer can reconcile by delivery.
    await github.rest.checks.update({...repository,check_run_id:check.id,status:'completed',conclusion:'neutral',
      output:{title:'PR classification retry reserved',summary:check.output.summary}});
    if(seen.has(record.delivery))continue;
    seen.add(record.delivery);
    try{
      await central.rest.actions.createWorkflowDispatch({owner:'splrad',repo:'steward',workflow_id:'pr-release-impact.yml',ref:'main',inputs});
    }catch(error){
      if([401,403,404,409,422,429].includes(error.status))await deferOn(github,record);
      else await github.rest.checks.update({...repository,check_run_id:check.id,status:'completed',conclusion:'action_required',
        output:{title:'PR classification dispatch needs reconciliation',summary:check.output.summary}});
      throw Error('CLASSIFICATION_RETRY_DISPATCH_UNCONFIRMED');
    }
  }
  return seen.size;
}
