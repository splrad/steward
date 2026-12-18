import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import semver from 'semver';
import { assert } from './private-dependency-policy.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function releaseRecord(entry) {
  if (!entry) return null;
  const { version, resolved, integrity, ...metadata } = entry;
  if (!semver.valid(version) || semver.prerelease(version) || !resolved?.startsWith('https://registry.npmjs.org/') ||
      !/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity)) return null;
  return { version, metadata, tarball: resolved.endsWith('-' + version + '.tgz') ? resolved.slice(0, -version.length - 4) : null };
}

// Replay only the changes made by the approved exception. Preserve the new release elsewhere.
export function rebaseLock(originalBytes, approvedBytes, nextBytes) {
  const [original, approved, next] = [originalBytes, approvedBytes, nextBytes].map(bytes => JSON.parse(bytes));
  const { packages: before, ...header } = original;
  const { packages: reviewed, ...approvedHeader } = approved;
  assert([original, approved, next].every(lock => lock.lockfileVersion === 3 && lock.packages?.['']) &&
    equal(header, approvedHeader), 'PROPOSAL_LOCK_FORMAT');
  const result = new Map(Object.entries(next.packages));
  for (const path of new Set([...Object.keys(before), ...Object.keys(reviewed)])) {
    const a = before[path], b = reviewed[path], c = next.packages[path];
    if (equal(a, b) || equal(b, c)) continue;
    if (!equal(a, c)) {
      // Resolve an overlap only for a plain registry version advance with identical package metadata.
      const [old, prior, upstream] = [a, b, c].map(releaseRecord);
      assert(old && prior && upstream && old.tarball && old.tarball === prior.tarball && old.tarball === upstream.tarball &&
        equal(old.metadata, prior.metadata) && equal(old.metadata, upstream.metadata) &&
        semver.gt(prior.version, old.version) && semver.gt(upstream.version, old.version) &&
        semver.major(old.version) === semver.major(prior.version) &&
        semver.major(prior.version) === semver.major(upstream.version) &&
        !semver.eq(prior.version, upstream.version), 'PROPOSAL_OVERLAP');
      if (semver.gt(upstream.version, prior.version)) continue;
    }
    if (b === undefined) result.delete(path);
    else result.set(path, b);
  }
  const packages = Object.fromEntries([...result.keys()].sort().map(key => [key, result.get(key)]));
  if (equal(next.packages, packages)) return nextBytes;
  return json({ ...next, packages });
}

// Produce review evidence only. The validator still checks both snapshots against the published approvals.
export async function writeLockProposal({ original, approved, next, packageJson, upstream, oldManifest, oldPatch, run, output }) {
  const effective = rebaseLock(original, approved, next);
  await mkdir(output, { recursive: true });
  if (effective.equals(next)) {
    await writeFile(join(output, 'review.json'), json({ status: 'review-removal', originalLockSha256: digest(next) }));
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'steward-lock-proposal-'));
  try {
    const git = args => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', ...args],
      { cwd: dir, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    git(['init', '--quiet']);
    await writeFile(join(dir, 'package-lock.json'), next);
    git(['-c', 'core.safecrlf=false', 'add', '--', 'package-lock.json']);
    await writeFile(join(dir, 'package-lock.json'), effective);
    const patch = git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '--', 'package-lock.json']);
    const stat = async (name, bytes) => {
      await writeFile(join(dir, name), bytes);
      const summary = git(['apply', '--numstat', name]).toString().trimEnd();
      assert(/^\d+\t\d+\tpackage-lock\.json$/.test(summary), 'PROPOSAL_PATCH_TARGET');
      return summary.replaceAll('\t', '\\t');
    };
    const oldStat = await stat('old.patch', oldPatch);
    const newStat = await stat('next.patch', patch);
    const manifest = json({ schemaVersion: 2, upstream, packageJsonSha256: digest(packageJson),
      originalLockSha256: digest(next), patchSha256: digest(patch), effectiveLockSha256: digest(effective) });
    const previousHash = digest(oldManifest), manifestSha256 = digest(manifest);
    assert(run.split(previousHash).length === 2 && run.split(oldStat).length === 2, 'PROPOSAL_RUNTIME_FORMAT');
    const proposedRun = run.replace(previousHash, manifestSha256).replace(oldStat, newStat);
    await writeFile(join(output, 'upstream-package-lock.patch'), patch);
    await writeFile(join(output, 'upstream-lock-exception.json'), manifest);
    await writeFile(join(output, 'review.json'), json({ status: 'review-required', previousHash, oldStat, newStat,
      preparation: { purpose: 'Apply the reviewed content-bound upstream package lock exception',
        directory: '.safe-settings-code', phase: 'after-install', sha256: digest(proposedRun.trimEnd()), manifestSha256 } }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
