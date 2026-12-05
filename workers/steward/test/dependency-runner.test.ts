import {createHmac} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {BoundedGitHub,CENTRAL} from '../src/bounded-recheck-github.js';
import {handleWebhook,type Env} from '../src/index.js';

const head='a'.repeat(40),base='b'.repeat(40);
const repository={id:CENTRAL.id,full_name:CENTRAL.name,owner:{id:302208797}};
const env={ORGANIZATION_ID:'302208797',INSTALLATION_ID:'41',STEWARD_WEBHOOK_SECRET:'test',
  VALIDATION_COORDINATOR:{idFromName:()=>1,get:()=>({fetch:async()=>Response.json({changed:false})})}} as unknown as Env;
const run={id:81,run_attempt:2,repository,head_repository:repository,workflow_id:424176722,
  path:'.github/workflows/steward-source.yml',event:'pull_request',status:'completed',conclusion:'failure',
  head_branch:'dependabot/npm_and_yarn/minimatch',head_sha:head,display_title:`Product CI 570 ${base} ${head}`};

async function deliver(overrides:object={},signed=true){
  const body=JSON.stringify({repository,installation:{id:41},action:'completed',workflow_run:{...run,...overrides}});
  const signature=createHmac('sha256',signed?'test':'invalid').update(body).digest('hex');
  return handleWebhook(new Request('https://unit.invalid/',{method:'POST',body,headers:{
    'x-github-event':'workflow_run','x-hub-signature-256':'sha256='+signature}}),env);
}
afterEach(()=>vi.restoreAllMocks());

it('dispatches the exact failed product attempt to main for each dependency bot branch',async()=>{
  const api=vi.spyOn(BoundedGitHub.prototype,'json').mockResolvedValue(null);
  for(const head_branch of [run.head_branch,'renovate/example']){
    await deliver({head_branch});
    expect(api).toHaveBeenLastCalledWith(CENTRAL.id,'/repos/splrad/steward/actions/workflows/dependency-runner.yml/dispatches',
      'POST',{ref:'main',inputs:{pull:'570',head,run_id:'81',attempt:'2'}});
  }
  expect(api).toHaveBeenCalledTimes(2);
});
it('ignores invalid signatures, fork runs, wrong producers, mismatched heads and successful checks',async()=>{
  const api=vi.spyOn(BoundedGitHub.prototype,'json').mockResolvedValue(null);
  expect((await deliver({},false)).status).toBe(401);
  for(const fields of [{head_repository:{id:1}},{workflow_id:1},{head_branch:'feature/example'},
    {head_sha:base},{event:'push'},{conclusion:'success'}])await deliver(fields);
  expect(api).not.toHaveBeenCalled();
});
