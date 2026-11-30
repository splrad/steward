import { readFile, readdir } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

it.each([
  ['quality-language-summary.yml', 'quality-summary', 'steward-release-notes'],
  ['pr-release-impact.yml', 'classify', 'steward-release-notes'],
  ['ai-identity-acceptance.yml', 'quality', 'steward-release-notes'],
  ['ai-identity-acceptance.yml', 'release', 'steward-release'],
])('%s routes its private model token only into its model consumer step', async (file, key, environment) => {
  const workflow = parse(await readFile(`.github/workflows/${file}`, 'utf8'));
  const job = workflow.jobs[key];
  expect(job.environment).toEqual({ name: environment, deployment: false });
  if (file === 'ai-identity-acceptance.yml') {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.on.workflow_dispatch.inputs.authorize_two_requests.default).toBe(false);
    for (const guard of ["github.repository == 'splrad/steward'", "github.repository_id == '1296724484'", "github.ref == 'refs/heads/main'",
      'github.run_attempt == 1', 'inputs.authorize_two_requests', 'inputs.approved_sha == github.sha', 'github.workflow_sha == github.sha']) {
      expect(job.if).toContain(guard);
    }
    expect(workflow.jobs.release.needs).toBe('quality');
  } else if (file === 'pr-release-impact.yml') {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.concurrency).toEqual({group:'pr-release-impact-${{ inputs.group }}','cancel-in-progress':false});
    for (const guard of ["github.actor_id == '301115370'", "github.repository_id == '1296724484'",
      "github.ref == 'refs/heads/main'", 'github.workflow_sha == github.sha']) expect(job.if).toContain(guard);
  } else {
    expect(job.if).toContain("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
  }
  expect(workflow.env).toBeUndefined();
  if (file === 'pr-release-impact.yml') expect(job.env).toEqual({ MISE_ENABLE_TOOLS: 'node,npm:npm' });
  else expect(job.env).toBeUndefined();
  const consumers = job.steps.filter((step: {env?: Record<string, string>}) => step.env?.STEWARD_MODEL_TOKEN);
  expect(consumers).toHaveLength(1);
  expect(consumers[0].env.STEWARD_MODEL_TOKEN).toBe('${{ steps.model-token.outputs.token }}');
  if (file === 'pr-release-impact.yml') {
    expect(consumers[0].run).toBe('node scripts/pr-release-impact.mjs');
    expect(job.permissions).toEqual({ contents: 'read' });
  }
  if (file === 'ai-identity-acceptance.yml') {
    expect(consumers[0].run).toBe(`node tools/quality-language/identity-acceptance.mjs ${key}`);
    expect(JSON.stringify(consumers[0])).not.toMatch(/secrets\./);
  }
  expect(job.permissions['copilot-requests']).toBeUndefined();
  expect(workflow.permissions['copilot-requests']).toBeUndefined();
  expect(Object.keys(workflow.on).every(event => ['push', 'schedule', 'workflow_dispatch'].includes(event))).toBe(true);
  const secretSteps = job.steps.filter((step: unknown) => step !== consumers[0] && /secrets\./.test(JSON.stringify(step)));
  expect(secretSteps).toHaveLength(1);
  const issue = secretSteps[0];
  expect(issue.id).toBe('model-token');
  expect(issue.with).toMatchObject({owner:'splrad',repositories:'steward-model-jobs','permission-actions':'write','permission-checks':'write'});
  expect(issue.with['private-key']).toBe('${{ secrets.STEWARD_APP_PRIVATE_KEY }}');
});

it('model jobs no longer grant repository Copilot request permission', async () => {
  const consumers: string[] = [];
  for (const file of await readdir('.github/workflows')) {
    if (!/\.ya?ml$/.test(file)) continue;
    const workflow = parse(await readFile(`.github/workflows/${file}`, 'utf8'));
    expect(workflow.permissions?.['copilot-requests']).toBeUndefined();
    for (const [key, job] of Object.entries(workflow.jobs) as [string, {permissions?: Record<string, string>}][]) {
      if (job.permissions?.['copilot-requests']) consumers.push(`${file}/${key}`);
    }
  }
  expect(consumers).toEqual([]);
});

it('claims each deferred delivery before dispatch and requeues only definite refusal',async()=>{
  const {resumePending}=await import(new URL('../../../scripts/subscription-model.mjs',import.meta.url).href);
  const delivery='883b6bea-5f15-4e06-a661-151c7a00cf45', group='f'.repeat(64);
  const check={id:1,app:{id:4243096},head_sha:'93e8eaa278419b8b9b5ba7178f1f1317b7f91882',
    name:'Deferred PR release classification',status:'in_progress',external_id:delivery,output:{summary:group}};
  for(const status of [200,403,503]){
    const calls:string[]=[];
    const github={paginate:async()=>[check,{...check,id:2},{...check,app:{id:1}}],
      rest:{checks:{listForRef:()=>{},update:async(r:any)=>{calls.push(r.conclusion==='action_required'?'reconcile':'reserve');},create:async()=>{calls.push('pending');}}}};
    const central={rest:{actions:{createWorkflowDispatch:async(request:any)=>{
      expect(request.inputs).toEqual({delivery,group});expect(request.ref).toBe('main');calls.push('dispatch');
      if(status!==200)throw Object.assign(Error(),{status});
    }}}};
    if(status===200){
      expect(await resumePending(github,central)).toBe(1);
      expect(calls).toEqual(['reserve','dispatch','reserve']);
    }else{
      await expect(resumePending(github,central)).rejects.toThrow('DISPATCH_UNCONFIRMED');
      expect(calls).toEqual(status===403?['reserve','dispatch','pending']:['reserve','dispatch','reconcile']);
    }
  }
});

it('reserves the full private wait and candidate delivery time after preparation',async()=>{
  const {jobs}=parse(await readFile('.github/workflows/release-candidate-event.yml','utf8'));
  const steps=jobs.event.steps;
  const index=steps.findIndex((step:any)=>step.run==='node scripts/official-candidate-event.mjs generate');
  expect(index).toBeGreaterThan(0);
  const preparation=steps.slice(0,index).reduce((sum:number,step:any)=>sum+step['timeout-minutes'],0);
  expect(steps[index]['timeout-minutes']).toBeGreaterThanOrEqual(55);
  expect(jobs.event['timeout-minutes']-preparation-steps[index]['timeout-minutes']).toBeGreaterThanOrEqual(20);
});

it('classifies inaccessible private requests before generation and keeps revision changes distinct',async()=>{
  const {preflightWorker}=await import(new URL('../../../scripts/subscription-model.mjs',import.meta.url).href);
  const repository={id:1477727154,private:true};
  for(const status of [401,403,404,502]){
    const fail=async()=>{throw Object.assign(Error('synthetic remote error'),{status});};
    for(const rest of [{repos:{get:fail}},{repos:{get:async()=>({data:repository})},git:{getRef:fail}}]){
      await expect(preflightWorker({rest})).rejects.toThrow(status===502?'RESPONSE_UNKNOWN':'WAIT_AUTH');
    }
  }
  const rest={repos:{get:async()=>({data:repository})},git:{getRef:async()=>({data:{object:{type:'commit',sha:'a'.repeat(40)}}})}};
  await expect(preflightWorker({rest})).rejects.toThrow('MODEL_WORKER_REVISION');
});

it('waits for a unique attributable model run after dispatch',async()=>{
  const {findModelRun}=await import(new URL('../../../scripts/subscription-model.mjs',import.meta.url).href);
  const key='sample';
  const row={id:46438847540,display_title:'Model '+key,head_branch:'main',event:'workflow_dispatch',
    repository:{id:1477727154},head_sha:'ae0d066428a14ae956cac7080ed30f8dbb126541',path:'.github/workflows/model.yml'};
  const client=(read:()=>Promise<unknown>)=>({rest:{actions:{listWorkflowRuns:read}}});
  const result=(...rows:unknown[])=>({data:{workflow_runs:rows}});
  const responses=[result({...row,display_title:'Steward subscription model'}),result({...row,path:'other'}),result(row)];
  let retries=0;
  const delayed=client(async()=>{
    if(retries++===0)throw Object.assign(Error(),{status:404});
    return responses.shift();
  });
  expect(await findModelRun(delayed,key,String(row.id),async()=>{})).toBe(row.id);
  expect(retries).toBe(4);
  const read=(...rows:unknown[])=>client(async()=>result(...rows));
  expect(await findModelRun(read(row),key,undefined)).toBe(row.id);
  await expect(findModelRun(read(row),key,row.id+1)).rejects.toThrow('RESPONSE_UNKNOWN');
  await expect(findModelRun(read(row,row),key,row.id)).rejects.toThrow('RESPONSE_UNKNOWN');
  await expect(findModelRun(read({...row,head_sha:'wrong'}),key,row.id,async()=>{})).rejects.toThrow('RESPONSE_UNKNOWN');
});
