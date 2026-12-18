import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import semver from 'semver';

test('the root workspace lock does not reintroduce GHSA-37g9-w4hg-h9qr via a nested ws', async () => {
  const lock = JSON.parse(await readFile(new URL('../../../package-lock.json', import.meta.url), 'utf8'));
  const affected = '<5.2.8 || >=6.0.0 <6.2.7 || >=7.0.0 <7.5.14 || >=8.0.0 <8.23.0';
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (!path.endsWith('/node_modules/ws') && path !== 'node_modules/ws') continue;
    assert.ok(semver.valid(pkg.version), path);
    assert.equal(semver.satisfies(pkg.version, affected), false, path + '@' + pkg.version);
  }
});
