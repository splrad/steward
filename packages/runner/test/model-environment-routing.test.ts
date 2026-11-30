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
