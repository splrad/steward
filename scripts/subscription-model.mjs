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
const model = 'gpt-6.2-sol';
const workerSha = 'ae0d066428a14ae956cac7080ed30f8dbb126541';
const run = promisify(execFile);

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
  return new Octokit({auth:token,request:{headers:{'x-github-api-version':apiVersion.version}},
    log:{debug(){},info(){},warn(){},error(){}}});
}

export async function preflightWorker(github) {
  try {
    const {data}=await github.rest.repos.get(repository);
    if(data.id!==1477727154 || !data.private || data.archived || data.disabled) throw Error('WAIT_AUTH');
    const {data:main}=await github.rest.git.getRef({...repository,ref:'heads/main'});
    if(main.object.type!=='commit' || main.object.sha!==workerSha) throw Error('MODEL_WORKER_REVISION');
    return {status:'READY',models:[model]};
  }catch(error){
    if([401,403,404].includes(error.status)) throw Error('WAIT_AUTH');
    if(['WAIT_AUTH','MODEL_WORKER_REVISION'].includes(error.message)) throw error;
    throw Error('RESPONSE_UNKNOWN');
  }
}

// GitHub may acknowledge a dispatch before the run and its evaluated title are visible.
// Only read after the single POST. A private receipt must match the complete run identity.
export async function findModelRun(github, key, receiptId, pause = delay) {
  const expectedId = receiptId == null ? null : Number(receiptId);
  if (expectedId !== null && (!Number.isSafeInteger(expectedId) || expectedId < 1)) {
    throw Error('RESPONSE_UNKNOWN');
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    let rows;
    try {
      const {data} = await github.rest.actions.listWorkflowRuns({
        ...repository, workflow_id:'model.yml', event:'workflow_dispatch', branch:'main',
        head_sha:workerSha, per_page:100,
      });
      rows = data.workflow_runs;
    } catch (error) {
      if (![404, 500, 502, 503, 504].includes(error.status)) throw error;
      rows = [];
    }
    const matches = rows.filter(row => row.display_title === 'Model '+key &&
      row.repository?.id === 1477727154 && row.head_sha === workerSha &&
      row.event === 'workflow_dispatch' && row.head_branch === 'main' &&
      row.path === '.github/workflows/model.yml');
    if (matches.length > 1 || (matches.length === 1 && expectedId !== null && matches[0].id !== expectedId)) {
      throw Error('RESPONSE_UNKNOWN');
    }
    if (matches.length === 1) return matches[0].id;
    if (attempt < 14) await pause(2500);
  }
  throw Error('RESPONSE_UNKNOWN');
}

export function subscriptionClient(token) {
  const github=privateClient(token);
  const preflight=()=>preflightWorker(github);
  async function call(purpose, input) {
    await preflight();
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
        const {data} = await github.request('POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches',{
          ...repository,workflow_id:'model.yml',ref:'main',headers:{'x-github-api-version':apiVersion.version},
          inputs:{key,purpose,digest,chunks:JSON.stringify(chunks),worker_sha:workerSha}});
        receiptId = data?.workflow_run_id;
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
        // A transport or server error can arrive after GitHub accepted the request.
      }
      const id = await findModelRun(github, key, receiptId);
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
        if (report.key !== key || report.digest !== digest || report.purpose !== purpose || report.model !== model ||
            report.effort !== (purpose === 'quality' ? 'low':'medium')) throw Error('RESPONSE_UNKNOWN');
        if (['WAIT_AUTH','WAIT_QUOTA','CONTENT_CONTEXT_LIMIT'].includes(report.status)) throw Error(report.status);
        if (report.status !== 'RETURNED' || typeof report.text !== 'string') throw Error('RESPONSE_UNKNOWN');
        return {text:report.text,model,usage:report.usage ?? null};
      } finally { await rm(dir,{recursive:true,force:true}); }
    } catch (error) {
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

export async function deferClassification(token,inputs){
  return deferOn(privateClient(token),inputs);
}
async function deferOn(github,inputs){
  const locator=classificationLocator(inputs);
  await github.rest.checks.create({...repository,name:pendingName,head_sha:anchor,
    external_id:locator.delivery,status:'in_progress',output:{title:pendingName,summary:locator.group}});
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
    const inputs=classificationLocator({delivery:check.external_id,group:check.output?.summary});
    // Claim before sending. If the dispatch response is lost a maintainer can reconcile by delivery.
    await github.rest.checks.update({...repository,check_run_id:check.id,status:'completed',conclusion:'neutral',
      output:{title:'PR classification retry reserved',summary:inputs.group}});
    if(seen.has(inputs.delivery))continue;
    seen.add(inputs.delivery);
    try{
      await central.rest.actions.createWorkflowDispatch({owner:'splrad',repo:'steward',workflow_id:'pr-release-impact.yml',ref:'main',inputs});
    }catch(error){
      if([401,403,404,409,422,429].includes(error.status))await deferOn(github,inputs);
      else await github.rest.checks.update({...repository,check_run_id:check.id,status:'completed',conclusion:'action_required',
        output:{title:'PR classification dispatch needs reconciliation',summary:inputs.group}});
      throw Error('CLASSIFICATION_RETRY_DISPATCH_UNCONFIRMED');
    }
  }
  return seen.size;
}
