import { temporaryDirectoryCleanup } from '../../../scripts/test/temporary-directory.js';
import { pathToFileURL } from 'node:url';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('uses the version from the checked-out controller without rebuilding the shipped runner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'steward-api-'));
  try {
    const current = JSON.parse(await readFile('config/github-api.json', 'utf8')).version;
    for (const [index, version] of [current, '2099-06-01'].entries()) {
      const checkout = join(root, String(index));
      await mkdir(join(checkout, 'config'), {recursive: true});
      await cp('packages/runner/dist', join(checkout, 'packages/runner/dist'), {recursive: true});
      await writeFile(join(checkout, 'config/github-api.json'), JSON.stringify({version}));
      const url = pathToFileURL(join(checkout, 'packages/runner/dist/index.js'));
      const {nativeEvidenceTransport} = await import(url.href);
      let header: string | null = null;
      const transport: typeof fetch = async (_, init) => {
        header = new Headers(init?.headers).get('x-github-api-version');
        return new Response();
      };
      await nativeEvidenceTransport(undefined, transport).request('GET', '/repos/splrad/steward');
      expect(header).toBe(version);
    }
  } finally {
    await rm(root, temporaryDirectoryCleanup);
  }
});

it('sends the controller API version with each private model workflow dispatch', async () => {
  const { dispatchModelWorkflow } = await import(new URL('../../../scripts/subscription-model.mjs', import.meta.url).href);
  const { version } = JSON.parse(await readFile('config/github-api.json', 'utf8'));
  for (const purpose of ['quality', 'release', 'classify']) {
    const github = {request: (route: string, body: unknown) => ({route, body})};
    const { route, body } = await dispatchModelWorkflow(github, {key:'request', purpose, digest:'digest', chunks:[123], workerSha:'revision'});
    expect(route).toBe('POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches');
    expect(body).toMatchObject({workflow_id:'model.yml', inputs:{purpose, github_api_version:version, chunks:'[123]', worker_sha:'revision'}});
  }
});
