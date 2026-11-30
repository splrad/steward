import type { GitHubClient } from '../support/github/index.js';

// Native protection was reconciled for these exact default-branch consumers.
// Other default branches must prove their handoff from current native protections.
const retiredDefaults: Readonly<Record<number, readonly [string, string]>> = {
  1187527897: ['splrad/LayerScape', 'main'],
  1296724484: ['splrad/steward', 'main'],
  1296725317: ['splrad/.github', 'main'],
  1440689456: ['splrad/steward-e08-controller', 'e08-channel-trunk'],
  1440689534: ['splrad/steward-e08-product', 'main'],
  1440689606: ['splrad/steward-e08-bootstrap', 'main'],
  1447987054: ['splrad/steward-settings', 'main'],
  1448797077: ['splrad/steward-e10-lifecycle-20261107', 'main'],
};

export function legacyValidationRetired(
  env: { LEGACY_VALIDATION_RETIRED?: string },
  repository: { id?: unknown; full_name?: unknown; default_branch?: unknown },
  targetBranch: unknown,
): boolean {
  if (env.LEGACY_VALIDATION_RETIRED !== 'true' || !Number.isSafeInteger(repository.id)) return false;
  const target = retiredDefaults[repository.id as number];
  return target !== undefined && repository.full_name === target[0]
    && repository.default_branch === target[1] && targetBranch === target[1];
}

export function checkDefaultBranchRetirement(
  env: { LEGACY_VALIDATION_RETIRED?: string },
  repository: { default_branch?: unknown },
  targetBranch: unknown,
): boolean {
  return env.LEGACY_VALIDATION_RETIRED === 'true' && typeof targetBranch === 'string'
    && targetBranch.length > 0 && targetBranch === repository.default_branch;
}

type BranchRule = {
  type: string;
  ruleset_id?: number;
  ruleset_source_type?: string;
  ruleset_source?: string;
  parameters?: {
    workflows?: { repository_id: number; path: string; sha?: string }[];
    required_status_checks?: { context: string; integration_id?: number }[];
  };
};

export async function nativeValidationProtectsDefault(
  gh: GitHubClient, repository: { id: number; full_name: string; default_branch: string },
): Promise<boolean> {
  const [owner, repo] = repository.full_name.split('/');
  if (!owner || !repo) return false;
  const branch = repository.default_branch;
  const rules = await gh.paginate<BranchRule>(
    `/repos/${owner}/${repo}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
  );
  const foundation = rules.filter(rule => rule.ruleset_id === 18883080);
  if (!foundation.length || foundation.some(rule => rule.ruleset_source_type !== 'Organization' || rule.ruleset_source !== owner)) return false;
  const workflowRules = foundation.filter(rule => rule.type === 'workflows');
  if (workflowRules.length !== 1) return false;
  const bindings = workflowRules[0]?.parameters?.workflows?.filter(workflow =>
    workflow.repository_id === 1296724484 && workflow.path === '.github/workflows/pr-validation-native.yml');
  if (bindings?.length !== 1 || !bindings[0] || !/^[a-f0-9]{40}$/.test(bindings[0].sha ?? '')
    || Object.hasOwn(bindings[0], 'ref')) return false;
  let nativeCheck = false;
  for (const rule of rules.filter(rule => rule.type === 'required_status_checks')) {
    const checks = rule.parameters?.required_status_checks;
    if (!Array.isArray(checks) || checks.some(check => typeof check?.context !== 'string' || check.context === 'PR Validation Gate')) return false;
    if (checks.some(check => check.context === 'SPLRAD Validation' && check.integration_id === 15368)) nativeCheck = true;
  }
  if (!nativeCheck) return false;
  // The branch summary includes classic protection. This endpoint uses the
  // evaluator's existing contents-read scope; rulesets are read separately.
  const summary = await gh.request<{
    name: string; protected: boolean; protection?: {
      enabled?: boolean; required_status_checks?: { contexts?: string[]; checks?: {context: string}[] };
    }
  }>('GET', `/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`);
  const classic = summary.protection?.required_status_checks;
  if (summary.name !== branch || summary.protected !== true || !summary.protection) return false;
  if (!classic) return summary.protection.enabled === false;
  return Array.isArray(classic.contexts)
    && classic.contexts.every(name => typeof name === 'string' && name !== 'PR Validation Gate')
    && (classic.checks === undefined || (Array.isArray(classic.checks)
      && classic.checks.every(check => typeof check?.context === 'string' && check.context !== 'PR Validation Gate')));
}
