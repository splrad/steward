import {execFileSync} from 'node:child_process';
import {appendFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import consumers from '../config/governance/controller-update-consumers.json' with {type:'json'};

export const resolverUse = '$/.github/workflows/product-controller.yml';
export const resolvedPin = '${{ needs.controller.outputs.sha }}';
const valid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

export function consumerController(repositoryId, promoted, records=consumers) {
  const entry = records.find(record => record.id === repositoryId);
  const sha = entry?.rollbackSha ?? promoted;
  if (!valid(sha)) throw Error('PRODUCT_CONTROLLER_VERSION');
  return sha;
}

export function publishedController(refs, selected) {
  return valid(selected) && refs.split(/\r?\n/).some(line=>{
    const [sha,ref]=line.split('\t');
    return sha===selected && /^refs\/tags\/controller-v[1-9][0-9]*$/.test(ref);
  });
}

// Published controllers opt into the product entry and receipt contract at this version.
export async function supportsProductRuntime(sha, git) {
  const marker='config/governance/product-controller-protocol.json';
  const required=[marker,'scripts/product-controller.mjs','packages/runner/dist/index.js',
    'scripts/select-pages-source.mjs','scripts/pages-runtime.mjs','scripts/ghcr-package-state.ps1',
    'tools/template/pyproject.toml','tools/template/uv.lock','mise.lock','mise.toml','package-lock.json'];
  const tree=await git(['ls-tree','-r','--name-only',sha,'--',...required]);
  const paths=new Set(tree.trim().split(/\r?\n/));
  if (!required.every(path=>paths.has(path))) return false;
  return JSON.parse(await git(['show',sha+':'+marker])).version===1;
}

export async function verifyProductRollbacks(records, readRefs, supportsRuntime) {
  const ids = new Set(), names = new Set();
  let refs;
  for (const {id,repository,rollbackSha} of records) {
    if (!Number.isSafeInteger(id) || id < 1 || !/^splrad\/[\w.-]+$/.test(repository) ||
        ids.has(id) || names.has(repository.toLowerCase())) throw Error('PRODUCT_CONTROLLER_REGISTRATION');
    ids.add(id);
    names.add(repository.toLowerCase());
    if (rollbackSha === undefined) continue;
    refs ??= await readRefs();
    if (!publishedController(refs,rollbackSha) || !await supportsRuntime(rollbackSha)) throw Error('PRODUCT_CONTROLLER_ROLLBACK');
  }
}

export function recoveredController(receipt,env) {
  if (receipt.repository!==env.GITHUB_REPOSITORY || receipt.repositoryId!==env.GITHUB_REPOSITORY_ID ||
      receipt.runId!==env.GITHUB_RUN_ID || !valid(receipt.sha) || (env.FROZEN_SHA && env.FROZEN_SHA!==receipt.sha))
    throw Error('PRODUCT_CONTROLLER_RECEIPT');
  return receipt.sha;
}

async function readPriorSelection(env,run) {
  const {NativeEvidenceReader,nativeEvidenceTransport,recordedProductController}=await import('../packages/runner/dist/index.js');
  const reader=new NativeEvidenceReader(nativeEvidenceTransport(env.GH_TOKEN),env.GITHUB_REPOSITORY);
  return recordedProductController(reader,run);
}

export async function lockProductController(env, command=execFileSync, readSelection=readPriorSelection) {
  const id = Number(env.GITHUB_REPOSITORY_ID), runId=env.GITHUB_RUN_ID;
  const entry = consumers.find(record => record.id === id && record.repository === env.GITHUB_REPOSITORY);
  if (!entry || !/^[1-9][0-9]*$/.test(runId)) throw Error('PRODUCT_CONTROLLER_REGISTRATION');
  const promoted=command('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  if (env.FROZEN_SHA && env.GITHUB_ACTOR_ID!=='301115370') throw Error('PRODUCT_CONTROLLER_DISPATCH');
  const receiptPath=join(env.RUNNER_TEMP,'controller-receipt.json');
  let selected = env.FROZEN_SHA || consumerController(id,promoted);
  let record = true;
  if (env.GITHUB_RUN_ATTEMPT !== '1') {
    const previous=await readSelection(env,{repositoryId:id,id:Number(runId),headSha:env.GITHUB_SHA,runAttempt:Number(env.GITHUB_RUN_ATTEMPT)-1});
    if(previous!==null) {
      if(!valid(previous) || (env.FROZEN_SHA && previous!==env.FROZEN_SHA))throw Error('PRODUCT_CONTROLLER_RECEIPT');
      selected=previous;
      record=false;
    }
  }
  if (!valid(selected)) throw Error('PRODUCT_CONTROLLER_VERSION');
  if (selected !== promoted) {
    const refs=command('git',['ls-remote','--refs','https://github.com/splrad/steward.git','refs/tags/controller-v*'],{encoding:'utf8'});
    if (!publishedController(refs,selected)) throw Error('PRODUCT_CONTROLLER_UNPUBLISHED');
  }
  if (record) {
    await writeFile(receiptPath,JSON.stringify({repository:entry.repository,repositoryId:String(id),runId,sha:selected}),{flag:'wx'});
    process.stdout.write('Steward selected controller '+selected+'\n');
  }
  await appendFile(env.GITHUB_OUTPUT,'sha='+selected+'\nrecord='+record+'\n');
}
export const selectCheckoutCommand = 'node scripts/product-controller.mjs checkout';

export function verifiedPagesCheckout(steps,index) {
  const checkout=steps[index], select=steps[index+1];
  return checkout?.with?.repository==='splrad/steward' && checkout.with.ref==='steward/validated-controller' &&
    checkout.with.path==='controller' && checkout.with['fetch-depth']===0 && checkout.with['persist-credentials']===false &&
    select?.run===selectCheckoutCommand && select['working-directory']==='controller' &&
    !Object.hasOwn(select,'if') && !Object.hasOwn(select,'env') && !Object.hasOwn(select,'shell');
}

export function checkoutProductController(sha, git=(args)=>execFileSync('git',args,{encoding:'utf8'}).trim()) {
  if (!valid(sha)) throw Error('PRODUCT_CONTROLLER_VERSION');
  if (git(['rev-parse','HEAD'])===sha) return;
  git(['merge-base','--is-ancestor',sha,'HEAD']);
  const tags=git(['tag','--points-at',sha]).split(/\r?\n/);
  if (!tags.some(tag=>/^controller-v[1-9][0-9]*$/.test(tag))) throw Error('PRODUCT_CONTROLLER_UNPUBLISHED');
  git(['-c','core.hooksPath=','switch','--detach',sha]);
  if (git(['rev-parse','HEAD'])!==sha) throw Error('PRODUCT_CONTROLLER_CHECKOUT');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2]==='checkout') checkoutProductController(process.env.STEWARD_CONTROLLER_SHA);
  else await lockProductController(process.env);
}
