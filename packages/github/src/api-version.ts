import { createRequire } from "node:module";

// Source and the shipped runner are both three directories below the controller root.
const apiVersion: { version: string } = createRequire(import.meta.url)("../../../config/github-api.json");

export const GITHUB_API_VERSION = apiVersion.version;
export const GITHUB_ACCEPT = "application/vnd.github+json";

export function githubHeaders(token: string): HeadersInit {
  return {
    Accept: GITHUB_ACCEPT,
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": "splrad-steward",
  };
}
