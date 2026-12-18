import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { GitHubClient } from '../support/github/client.js';

it('uses the controller API version for Worker REST requests', async () => {
  const {version} = JSON.parse(await readFile(new URL('../../../config/github-api.json', import.meta.url), 'utf8'));
  const transport: typeof fetch = async (_, init) => {
    expect(new Headers(init?.headers).get('x-github-api-version')).toBe(version);
    return Response.json({id: 1});
  };
  const github = new GitHubClient('fixture', 'https://api.github.com', transport);
  expect(await github.request('GET', '/repos/splrad/steward')).toEqual({id: 1});
});
