import {SqliteDurableStorage} from './bounded-storage.js';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { handleWebhook, refreshWorkflowContractChecks, ValidationCoordinator, type Env } from '../src/index.js';
import { legacyValidationRetired, nativeValidationProtectsDefault } from '../src/validation-retirement.js';
import { GitHubClient, GitHubRequestError, dispatchWorkflow } from '../support/github/index.js';

vi.mock('../support/github/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../support/github/index.js')>(),
  createInstallationToken: vi.fn(async () => 'test-token'),
  dispatchWorkflow: vi.fn(async () => undefined),
}));
vi.mock('../src/workflow-evaluator.js', () => ({
  evaluatorSha: () => 'b'.repeat(40),
  trustedContractAuthorities: vi.fn(async () => ({ repositories: {} })),
}));

const targets = [
  [1187527897, 'splrad/LayerScape', 'main'],
  [1296724484, 'splrad/steward', 'main'],
  [1296725317, 'splrad/.github', 'main'],
  [1440689456, 'splrad/steward-e08-controller', 'e08-channel-trunk'],
  [1440689534, 'splrad/steward-e08-product', 'main'],
  [1440689606, 'splrad/steward-e08-bootstrap', 'main'],
  [1447987054, 'splrad/steward-settings', 'main'],
  [1448797077, 'splrad/steward-e10-lifecycle-20261107', 'main'],
] as const;
const repositories = targets.map(([id, full_name, default_branch]) => ({ id, full_name, default_branch, owner: { id: 302208797 }, private: false }));
const env = (): Env => ({
  LEGACY_VALIDATION_RETIRED: 'true',
  ORGANIZATION_ID: '302208797', ORGANIZATION_LOGIN: 'splrad', APP_ID: '4243096', INSTALLATION_ID: '145952003',
  STEWARDSHIP_REPOSITORY: 'splrad/steward', POLICY_SHA: 'a'.repeat(40), WORKFLOW_EVALUATOR_SHA: 'b'.repeat(40),
  STEWARD_APP_PRIVATE_KEY: 'mocked', STEWARD_WEBHOOK_SECRET: 'test-secret',
});
const pull = (branch = 'main', id = 1296724484) => ({ number: 7, state: 'open', base: { ref: branch, repo: { id } }, head: { sha: 'c'.repeat(40), ref: 'feature', repo: { id } } });
const repositoryFor = (owner: string, name: string) => repositories.find(r => r.full_name === `${owner}/${name}`)!;
const request = (event: string, payload: object) => {
  const body = JSON.stringify({ organization: { id: 302208797 }, installation: { id: 145952003 }, ...payload });
  return new Request('https://runtime.test/github/webhook', { method: 'POST', body, headers: {
    'x-github-event': event, 'x-github-delivery': 'fixture',
    'x-hub-signature-256': `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`,
  } });
};
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network'); }));
  vi.spyOn(GitHubClient.prototype, 'getRepositoryById').mockImplementation(async id => repositories.find(r => r.id === id) ?? { id, full_name: 'splrad/unknown', default_branch: 'main', owner: { id: 302208797 } });
  vi.spyOn(GitHubClient.prototype, 'listOpenPullRequests').mockImplementation(async (owner, name) => {
    const r = repositoryFor(owner, name); return r ? [pull(r.default_branch, r.id)] : [];
  });
  vi.spyOn(GitHubClient.prototype, 'listInstallationRepositories').mockResolvedValue(repositories);
  vi.spyOn(GitHubClient.prototype, 'getPullRequest').mockImplementation(async (owner, name) => {
    const r = repositoryFor(owner, name); return pull(r.default_branch, r.id);
  });
  vi.spyOn(GitHubClient.prototype, 'listAllCheckRuns').mockResolvedValue([]);
  vi.spyOn(GitHubClient.prototype, 'createCheckRun').mockResolvedValue({});
  vi.spyOn(GitHubClient.prototype, 'updateCheckRun').mockResolvedValue({});
  vi.spyOn(GitHubClient.prototype, 'listPullsForCommit').mockImplementation(async (owner, name) => {
    const r = repositoryFor(owner, name); return [pull(r.default_branch, r.id)];
  });
  vi.spyOn(GitHubClient.prototype, 'getWorkflowRun').mockImplementation(async (owner, name) => {
    const repository = repositoryFor(owner, name);
    return { id: 10, workflow_id: 20, run_attempt: 1, repository, head_repository: repository,
      name: 'SPLRAD Steward / PR Validation', path: '.github/workflows/pr-validation.yml', event: 'pull_request',
      status: 'completed', conclusion: 'success', head_sha: 'c'.repeat(40), head_branch: 'feature', pull_requests: [{ number: 7 }],
      workflow_url: `https://api.github.com/repos/${owner}/${name}/actions/required_workflows/20`, html_url: 'https://github.com/example' };
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); });
const noGateWrites = () => {
  expect(GitHubClient.prototype.createCheckRun).not.toHaveBeenCalled();
  expect(GitHubClient.prototype.updateCheckRun).not.toHaveBeenCalled();
};

describe('exact legacy Gate consumer retirement', () => {
  it.each(['unavailable', 'invalid'])('preserves the pending check without dispatching retired classification when the retirement PR lookup is %s', async failure => {
    if (failure === 'unavailable') vi.mocked(GitHubClient.prototype.getPullRequest).mockRejectedValue(new Error('lookup unavailable'));
    else vi.mocked(GitHubClient.prototype.getPullRequest).mockResolvedValue(null as any);
    const response = await handleWebhook(request('pull_request', {
      action: 'opened', repository: repositories[1], pull_request: pull(),
    }), { ...env(), WORKFLOW_EVALUATOR_SHA: undefined });
    expect(response.status).toBe(202);
    expect(GitHubClient.prototype.createCheckRun).toHaveBeenCalledWith('splrad', 'steward', expect.objectContaining({
      name: 'PR Validation Gate', head_sha: 'c'.repeat(40), status: 'in_progress',
    }));
    expect(dispatchWorkflow).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workflow: 'pr-classification.yml' }));
  });

  it.each(repositories)('blocks queued DO producers for $full_name/$default_branch', async repository => {
    const coordinator = new ValidationCoordinator({} as DurableObjectState, env());
    for (const operation of ['pending', 'run', 'refresh']) {
      const response = await coordinator.fetch(new Request('https://validation.internal/', { method: 'POST', body: JSON.stringify({
        operation, repository, repositoryId: repository.id, pullNumber: 7, pull: pull(repository.default_branch, repository.id), workflowRunId: 10,
      }) }));
      expect(response.status).toBe(200);
    }
    noGateWrites();
    expect(GitHubClient.prototype.getWorkflowRun).toHaveBeenCalled();
    expect(GitHubClient.prototype.listAllCheckRuns).not.toHaveBeenCalled();
  });

  it.each(['opened', 'synchronize', 'reopened', 'edited'])('does not dispatch retired classification while retiring PR %s Gate with evaluator absent', async action => {
    const repository = repositories[1]!;
    expect((await handleWebhook(request('pull_request', { action, repository, pull_request: pull() }), { ...env(), WORKFLOW_EVALUATOR_SHA: undefined })).status).toBe(202);
    expect(dispatchWorkflow).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workflow: 'pr-classification.yml' }));
    noGateWrites();
  });

  it.each([
    [{ title: { from: 'before' } }, ['enqueue-refresh']],
    [{ body: { from: 'before' } }, ['enqueue-refresh']],
    [{ base: { ref: { from: 'release' } } }, ['enqueue-refresh', 'pending']],
  ] as const)('only reopens the pending path for a base change on edit', async (changes, expected) => {
    const operations: string[] = [];
    const coordinator = { idFromName: String, get: () => ({
      fetch: async (_url: string, init: RequestInit) => {
        operations.push(JSON.parse(String(init.body)).operation);
        return Response.json({changed:false});
      },
    }) } as unknown as DurableObjectNamespace;
    const response = await handleWebhook(request('pull_request', {
      action: 'edited', repository: repositories[1], pull_request: pull(), changes,
    }), {...env(), VALIDATION_COORDINATOR: coordinator});
    expect(response.status).toBe(202);
    expect(operations).toEqual(expected);
  });

  it.each(['submitted', 'edited', 'dismissed'])('retires review %s refresh', async action => {
    expect((await handleWebhook(request('pull_request_review', { action, repository: repositories[1], pull_request: pull() }), env())).status).toBe(202);
    noGateWrites();
  });
  it.each(['requested', 'in_progress', 'completed'])('retires workflow_run %s producer', async action => {
    expect((await handleWebhook(request('workflow_run', { action, repository: repositories[1], workflow_run: { id: 10 } }), env())).status).toBe(204);
    noGateWrites();
    expect(GitHubClient.prototype.getWorkflowRun).toHaveBeenCalled();
  });

  it('preserves unknown repositories, changed defaults, other branches and absent switch', async () => {
    const repository = repositories[1]!;
    for (const retained of [
      { ...repository, id: 987654321 }, { ...repository, full_name: 'splrad/renamed' }, { ...repository, default_branch: 'next' },
    ]) expect(legacyValidationRetired(env(), retained, retained.default_branch)).toBe(false);
    expect(legacyValidationRetired(env(), repository, 'release')).toBe(false);
    expect(legacyValidationRetired({}, repository, 'main')).toBe(false);
    expect(legacyValidationRetired({ LEGACY_VALIDATION_RETIRED: 'false' }, repository, 'main')).toBe(false);
    const coordinator = new ValidationCoordinator({} as DurableObjectState, env());
    const unknown = { ...repository, id: 987654321 };
    await coordinator.fetch(new Request('https://validation.internal/', { method: 'POST', body: JSON.stringify({ operation: 'pending', repository: unknown, pull: pull() }) }));
    expect(GitHubClient.prototype.createCheckRun).toHaveBeenCalledWith('splrad', 'steward', expect.objectContaining({ name: 'PR Validation Gate' }));
  });

  it('retains refresh for a changed default and preserves the release barrier', async () => {
    vi.mocked(GitHubClient.prototype.getRepositoryById).mockResolvedValue({ ...repositories[1]!, default_branch: 'next' });
    await refreshWorkflowContractChecks(env(), repositories[1]!.id);
    expect(GitHubClient.prototype.listOpenPullRequests).toHaveBeenCalledWith('splrad', 'steward', 'next');
    const response = await worker.fetch(new Request('https://runtime.test/internal/releases/1187527897/v1.2.3/permit'), env());
    expect(response.status).toBe(410);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['other-base', 'missing-base', 'missing-event-repository', 'conflicting-live-base', 'missing-live-repository'])('keeps historical pending behavior for %s', async kind => {
    const repository = repositories[1]!;
    const incoming: any = pull(kind === 'other-base' ? 'release' : 'main');
    if (kind === 'missing-base') delete incoming.base;
    if (kind === 'missing-event-repository') delete incoming.base.repo;
    const current: any = pull(kind === 'conflicting-live-base' ? 'release' : 'main');
    if (kind === 'missing-live-repository') delete current.base.repo;
    vi.mocked(GitHubClient.prototype.getPullRequest).mockResolvedValue(current);
    const coordinator = new ValidationCoordinator({} as DurableObjectState, env());
    await coordinator.fetch(new Request('https://validation.internal/', { method: 'POST', body: JSON.stringify({ operation: 'pending', repository, pull: incoming }) }));
    expect(GitHubClient.prototype.createCheckRun).toHaveBeenCalledWith('splrad', 'steward', expect.objectContaining({ name: 'PR Validation Gate' }));
  });

  it.each(['renamed', 'default-changed', 'metadata-missing', 'metadata-error'])('retains queued pending and run writers when current repository is %s', async kind => {
    const repository = repositories[1]!;
    const read = vi.mocked(GitHubClient.prototype.getRepositoryById);
    if (kind === 'metadata-error') read.mockRejectedValue(new Error('metadata unavailable'));
    else read.mockResolvedValue(kind === 'renamed' ? { ...repository, full_name: 'splrad/renamed' }
      : kind === 'default-changed' ? { ...repository, default_branch: 'next' } : { id: repository.id });
    // The queued payload and native PR still say main; only native repository
    // metadata reveals the scope drift. Both producers must retain old behavior.
    const coordinator = new ValidationCoordinator({} as DurableObjectState, { ...env(), WORKFLOW_EVALUATOR_SHA: undefined });
    for (const operation of ['pending', 'run']) {
      vi.mocked(GitHubClient.prototype.createCheckRun).mockClear();
      await coordinator.fetch(new Request('https://validation.internal/', { method: 'POST', body: JSON.stringify({
        operation, repository, pull: pull(), workflowRunId: 10,
      }) }));
      expect(GitHubClient.prototype.createCheckRun).toHaveBeenCalledWith('splrad', 'steward', expect.objectContaining({ name: 'PR Validation Gate' }));
    }
    expect(read).toHaveBeenCalledWith(repository.id);
  });

  it.each(['renamed', 'default-changed'])('retains event pending and workflow_run writers when native repository is %s', async kind => {
    const repository = repositories[1]!;
    vi.mocked(GitHubClient.prototype.getRepositoryById).mockResolvedValue({ ...repository,
      ...(kind === 'renamed' ? { full_name: 'splrad/renamed' } : { default_branch: 'next' }),
    });
    const environment = { ...env(), WORKFLOW_EVALUATOR_SHA: undefined };
    for (const [event, payload] of [
      ['pull_request', { action: 'opened', repository, pull_request: pull() }],
      ['workflow_run', { action: 'completed', repository, workflow_run: { id: 10 } }],
    ] as const) {
      vi.mocked(GitHubClient.prototype.createCheckRun).mockClear();
      expect((await handleWebhook(request(event, payload), environment)).status).toBe(202);
      expect(GitHubClient.prototype.createCheckRun).toHaveBeenCalledWith('splrad', 'steward', expect.objectContaining({ name: 'PR Validation Gate' }));
    }
  });

  it.each(['renamed', 'default-changed', 'target-changed', 'head-changed', 'pr-unavailable'])('rechecks each batch PR before skipping when %s after initial reads', async kind => {
    const repository = repositories[1]!;
    const readRepository = vi.mocked(GitHubClient.prototype.getRepositoryById);
    readRepository.mockResolvedValueOnce(repository).mockResolvedValue({ ...repository,
      ...(kind === 'renamed' ? { full_name: 'splrad/renamed' } : kind === 'default-changed' ? { default_branch: 'next' } : {}),
    });
    const current = { ...pull(kind === 'target-changed' ? 'release' : 'main'),
      ...(kind === 'head-changed' ? { head: { ...pull().head, sha: 'd'.repeat(40) } } : {}),
    };
    const readPull = vi.mocked(GitHubClient.prototype.getPullRequest).mockResolvedValue(current);
    if (kind === 'pr-unavailable') readPull.mockRejectedValueOnce(new Error('transient metadata error'));
    vi.spyOn(GitHubClient.prototype, 'paginate').mockImplementation(async (_path, select: any) => {
      select({ total_count: 0, workflow_runs: [] }); return [];
    });
    await refreshWorkflowContractChecks(env(), repository.id);
    // The original refresh path must run, rather than silently treating a stale
    // batch listing/default as sufficient evidence to suppress the writer.
    expect(GitHubClient.prototype.listAllCheckRuns).toHaveBeenCalled();
    expect(GitHubClient.prototype.paginate).toHaveBeenCalled();
    if (['renamed', 'default-changed', 'pr-unavailable'].includes(kind)) expect(GitHubClient.prototype.createCheckRun).toHaveBeenCalled();
    else noGateWrites(); // The original live-target check rejects these changed PRs.
  });

  it.each(['head-changed', 'head-missing', 'number-conflict'])('does not retire queued pending writes when original request has %s', async kind => {
    const incoming: any = pull();
    if (kind === 'head-changed') incoming.head.sha = 'd'.repeat(40);
    if (kind === 'head-missing') delete incoming.head;
    vi.mocked(GitHubClient.prototype.getPullRequest).mockResolvedValue({ ...pull(), number: kind === 'number-conflict' ? 8 : 7 });
    const coordinator = new ValidationCoordinator({} as DurableObjectState, env());
    await coordinator.fetch(new Request('https://validation.internal/', { method: 'POST', body: JSON.stringify({
      operation: 'pending', repository: repositories[1], pull: incoming,
    }) }));
    expect(GitHubClient.prototype.createCheckRun).toHaveBeenCalled();
  });

  it.each(['target-changed', 'head-changed', 'number-conflict', 'pr-unavailable'])('does not retire publish from a stale association snapshot: %s', async kind => {
    const current: any = pull(kind === 'target-changed' ? 'release' : 'main');
    if (kind === 'head-changed') current.head.sha = 'd'.repeat(40);
    if (kind === 'number-conflict') current.number = 8;
    const readPull = vi.mocked(GitHubClient.prototype.getPullRequest);
    if (kind === 'pr-unavailable') readPull.mockRejectedValue(new Error('PR unavailable'));
    else readPull.mockResolvedValue(current);
    const coordinator = new ValidationCoordinator({} as DurableObjectState, { ...env(), WORKFLOW_EVALUATOR_SHA: undefined });
    await coordinator.fetch(new Request('https://validation.internal/', { method: 'POST', body: JSON.stringify({
      operation: 'run', repository: repositories[1], workflowRunId: 10,
    }) }));
    expect(readPull).toHaveBeenCalledWith('splrad', 'steward', 7);
    expect(GitHubClient.prototype.createCheckRun).toHaveBeenCalled();
  });
});

it('coalesces repeated webhook refreshes and spaces live PR lookups across restarts',async()=>{
  const storage=new SqliteDurableStorage(),repository=repositories[1]!;
  vi.mocked(GitHubClient.prototype.getPullRequest).mockImplementation(async(_owner,_repo,number)=>({...pull(),number}));
  const coordinator=()=>new ValidationCoordinator({storage} as any,env());
  const enqueue=(pullNumber:number)=>coordinator().fetch(new Request('https://validation.internal/',{
    method:'POST',body:JSON.stringify({operation:'enqueue-refresh',repositoryId:repository.id,pullNumber})
  }));
  const clock=vi.spyOn(Date,'now').mockReturnValue(1000);
  try{
    for(const number of [7,7,8,7])await enqueue(number);
    expect((await storage.list({prefix:'refresh:',limit:9})).size).toBe(2);
    expect(await storage.getAlarm()).toBe(61000);
    clock.mockReturnValue(61000);await coordinator().alarm();
    expect((await storage.list({prefix:'refresh:',limit:9})).size).toBe(1);
    await coordinator().alarm();expect(await storage.getAlarm()).toBe(121000);
    clock.mockReturnValue(121000);await coordinator().alarm();expect(await storage.getAlarm()).toBeNull();
  }finally{clock.mockRestore();}
});

it.each(['repository','retirement'])('keeps the provider floor from %s lookup for the next PR after a restart',async source=>{
 const storage=new SqliteDurableStorage(),repository=repositories[1]!;
 const coordinator=()=>new ValidationCoordinator({storage} as any,env());
 const clock=vi.spyOn(Date,'now').mockReturnValue(1000);
 try{
   for(const pullNumber of [7,8])await coordinator().fetch(new Request('https://validation.internal/',{
     method:'POST',body:JSON.stringify({operation:'enqueue-refresh',repositoryId:repository.id,pullNumber})
   }));
   const api=vi.mocked(GitHubClient.prototype.getRepositoryById);
   clock.mockReturnValue(61000);
   const client=new GitHubClient('offline','https://api.github.com',async()=>new Response('',{status:429,headers:{'Retry-After':'600'}}));
   const limited=await client.paginate('/repositories/1').catch(error=>error);
   expect(limited).toBeInstanceOf(GitHubRequestError);
   if(source==='repository')api.mockRejectedValueOnce(limited);
   else vi.mocked(GitHubClient.prototype.getPullRequest).mockResolvedValueOnce(pull()).mockRejectedValueOnce(limited);
   await coordinator().alarm();
   expect(GitHubClient.prototype.listAllCheckRuns).not.toHaveBeenCalled();expect(await storage.getAlarm()).toBe(661000);const reads=api.mock.calls.length;
   clock.mockReturnValue(121000);await coordinator().alarm();expect(api.mock.calls).toHaveLength(reads);
   clock.mockReturnValue(661000);await coordinator().alarm();expect(api.mock.calls.length).toBeGreaterThan(reads);
 }finally{clock.mockRestore();}
});

describe('native handoff for a repository outside the migration inventory', () => {
  const repository = { id: 123, full_name: 'splrad/example', default_branch: 'trunk' };
  const workflow = { type: 'workflows', ruleset_id:18883080, ruleset_source_type: 'Organization', ruleset_source: 'splrad',
    parameters: { workflows: [{ repository_id: 1296724484, path: '.github/workflows/pr-validation-native.yml', sha: 'a'.repeat(40) }] } };
  const status = (context: string, integration_id = 15368) => ({ type: 'required_status_checks',
    parameters: { required_status_checks: [{ context, integration_id }] } });
  const native = status('SPLRAD Validation');
  const gh = new GitHubClient('test', 'https://api.github.com', fetch, 'a'.repeat(40));
  function protections(rules: readonly unknown[], classic: { requiresStatusChecks: boolean; requiredStatusCheckContexts: string[] } | null = null) {
    vi.spyOn(GitHubClient.prototype, 'paginate').mockResolvedValue(rules);
    vi.spyOn(GitHubClient.prototype, 'request').mockResolvedValue({name:'trunk', protected:true,
      protection:{enabled:classic !== null,required_status_checks:{
        contexts:classic?.requiredStatusCheckContexts ?? [], checks:[],
      }},
    });
  }
  it('skips the pending writer on a confirmed native default branch', async () => {
    protections([workflow, native]);
    const current = { ...repository, owner: { id: 302208797 }, private: true };
    const pr = pull('trunk', repository.id);
    vi.mocked(GitHubClient.prototype.getRepositoryById).mockResolvedValue(current);
    vi.mocked(GitHubClient.prototype.getPullRequest).mockResolvedValue(pr);
    await handleWebhook(request('pull_request', {action: 'opened', repository: current, pull_request: pr}), env());
    expect(GitHubClient.prototype.request).toHaveBeenCalledWith('GET', '/repos/splrad/example/branches/trunk');
    noGateWrites();
  });
  it.each([
    [workflow], [native], [workflow, status('SPLRAD Validation', 1)], [workflow, native, status('PR Validation Gate')],
    [workflow, native, {type: 'required_status_checks'}],
    [{...workflow, ruleset_source_type: 'Repository'}, native],
    [{...workflow, parameters:{workflows:[{...workflow.parameters.workflows[0], ref:'main'}]}}, native],
    [workflow, workflow, native],
  ])('retains the historical writer without an exclusive native contract', async (...rules) => {
    protections(rules);
    expect(await nativeValidationProtectsDefault(gh, repository)).toBe(false);
  });
  it.each([
    [{required_status_checks:{contexts:[]}}, true],
    [{enabled:false}, true],
    [{}, false],
    [{required_status_checks:{contexts:['PR Validation Gate']}}, false],
    [{required_status_checks:{contexts:[],checks:[{context:'PR Validation Gate'}]}}, false],
  ])('recognizes complete classic summaries and preserves unknown results', async (protection, expected) => {
    protections([workflow, native]);
    vi.mocked(GitHubClient.prototype.request).mockResolvedValue({name:'trunk',protected:true,protection});
    expect(await nativeValidationProtectsDefault(gh, repository)).toBe(expected);
  });
  it('honors a classic protection that still requires the historical check', async () => {
    protections([workflow, native], { requiresStatusChecks: true, requiredStatusCheckContexts: ['PR Validation Gate'] });
    expect(await nativeValidationProtectsDefault(gh, repository)).toBe(false);
  });
});
