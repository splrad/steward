import {execFileSync} from 'node:child_process';
import {appendFile,mkdtemp,readFile,writeFile} from 'node:fs/promises';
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

export async function lockProductController(env, command=execFileSync) {
  const id = Number(env.GITHUB_REPOSITORY_ID), runId=env.GITHUB_RUN_ID;
  const entry = consumers.find(record => record.id === id && record.repository === env.GITHUB_REPOSITORY);
  if (!entry || !/^[1-9][0-9]*$/.test(runId)) throw Error('PRODUCT_CONTROLLER_REGISTRATION');
  const promoted=command('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  if (env.FROZEN_SHA && env.GITHUB_ACTOR_ID!=='301115370') throw Error('PRODUCT_CONTROLLER_DISPATCH');
  const receiptPath=join(env.RUNNER_TEMP,'controller-receipt.json');
  const api=path=>JSON.parse(command('gh',['api','repos/'+entry.repository+'/actions/runs/'+runId+'/'+path],{encoding:'utf8'}));
  let selected = env.FROZEN_SHA || consumerController(id,promoted);
  let record = true;
  if (env.GITHUB_RUN_ATTEMPT !== '1') {
    const name='steward-controller-'+runId;
    const list=api('artifacts?name='+name);
    if (list.total_count===1 && list.artifacts[0]?.name===name && !list.artifacts[0].expired) {
      const directory=await mkdtemp(join(env.RUNNER_TEMP,'controller-recovery-'));
      command('gh',['run','download',runId,'--repo',entry.repository,'--name',name,'--dir',directory]);
      selected=recoveredController(JSON.parse(await readFile(join(directory,'controller-receipt.json'),'utf8')),env);
      record=false;
    } else {
      // A failure before recording admitted no product work. A missing successful receipt is ambiguous.
      if (list.total_count!==0) throw Error('PRODUCT_CONTROLLER_RECEIPT');
      for (let attempt=1;attempt<Number(env.GITHUB_RUN_ATTEMPT);attempt++) {
        for(let page=1;;page++) {
          const {jobs}=api('attempts/'+attempt+'/jobs?per_page=100&page='+page);
          if (jobs.some(job=>job.name.endsWith('Resolve product controller') && job.conclusion==='success'))
            throw Error('PRODUCT_CONTROLLER_RECEIPT');
          if (jobs.length<100) break;
        }
      }
    }
  }
  if (!valid(selected)) throw Error('PRODUCT_CONTROLLER_VERSION');
  if (selected !== promoted) {
    const refs=command('git',['ls-remote','--refs','https://github.com/splrad/steward.git','refs/tags/controller-v*'],{encoding:'utf8'});
    if (!publishedController(refs,selected)) throw Error('PRODUCT_CONTROLLER_UNPUBLISHED');
  }
  if (record) await writeFile(receiptPath,JSON.stringify({repository:entry.repository,repositoryId:String(id),runId,sha:selected}),{flag:'wx'});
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
