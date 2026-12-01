import {expect,it,vi} from 'vitest';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load=(script:string)=>import(pathToFileURL(resolve('scripts',script)).href);
const {diagnostic,atStep,confirmStateWrite,sanitizedFailure}=await load('workflow-diagnostic.mjs');
const {qualityNativeIO}=await load('quality-language-summary.mjs');
const secret='PRIVATE_FIXTURE_CANARY';

it('reports only the public operation and HTTP status for a failed native quality read',async()=>{
  const transport=async()=>new Response(JSON.stringify({message:secret}),{
    status:403,headers:{'content-type':'application/json','x-private':secret},
  });
  const io=qualityNativeIO('test/product',secret,transport);
  const error=await atStep('summarize',()=>io.get('/repos/test/product/pulls/1/reviews')).catch((e:unknown)=>e);
  expect(diagnostic(error,'entry')).toEqual({stage:'summarize/read-reviews',reason:'HTTP_403'});
});

it('retains a lost check-write diagnostic even when the caller reconciles it by reading back',async()=>{
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  try {
    const io=qualityNativeIO('test/product',secret,async()=>new Response(JSON.stringify({message:secret}),{status:422}));
    const body={name:'SPLRAD Quality 中文说明',status:'completed',conclusion:'neutral',head_sha:'a'.repeat(40),
      external_id:'splrad-quality:test',output:{title:'SPLRAD Quality 中文说明',summary:secret}};
    await expect(io.writeCheck(body,null)).rejects.toThrow();
    expect(warn.mock.calls).toEqual([[JSON.stringify({stage:'create-quality-check',reason:'HTTP_422'})]]);
  }finally{warn.mockRestore();}
});

it('keeps state-write reasons and drops arbitrary messages, causes, process output and headers',async()=>{
  expect(diagnostic(new Error('QUALITY_OUTPUT_LIMIT'),'translation')).toEqual({stage:'translation',reason:'QUALITY_OUTPUT_LIMIT'});
  const input=Object.assign(new Error('QUALITY_'+secret),{stderr:secret,stdout:secret,
    response:{headers:{authorization:secret}},cause:new Error(secret)});
  expect(diagnostic(input,'read-state')).toEqual({stage:'read-state',reason:'UNCLASSIFIED'});
  const err=await atStep('save',()=>confirmStateWrite({status:'UNKNOWN',reason:'REMOTE_READ_UNAVAILABLE'},'UNCONFIRMED')).catch((e:unknown)=>e);
  expect(diagnostic(err,'entry')).toEqual({stage:'save',reason:'REMOTE_READ_UNAVAILABLE'});
  const wrapped=sanitizedFailure('RELEASE_RECORD: validation or local operation failed',err,'state-write');
  expect(diagnostic(wrapped,'entry')).toEqual(diagnostic(err,'entry'));
  expect(diagnostic(Object.assign(input,{code:128}),'git-fetch').reason).toBe('PROCESS_EXIT_128');
  input.stderr='fatal: '+secret+' The requested URL returned error: 503';
  expect(diagnostic(input,'git-fetch')).toEqual({stage:'git-fetch',reason:'HTTP_503'});
});

it.each([['quality-language-summary.mjs','read-quality-event'],['maintenance-event.mjs','read-maintenance-event']])(
  'captures a safe failure from the normal %s entry', async(script,stage)=>{
    vi.stubEnv('GITHUB_EVENT_PATH',resolve(secret,'missing-event.json'));
    try {
      const {main}=await load(script);
      const failure=await main().catch((error:unknown)=>diagnostic(error,'entry'));
      expect(failure).toEqual({stage,reason:'ENOENT'});
    }finally{vi.unstubAllEnvs();}
  });
