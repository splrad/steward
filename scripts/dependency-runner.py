"""Bind a runner rebuild to the live dependency PR before checkout and again before publication."""

import base64
import json
import os
import re
import subprocess
import sys
from pathlib import Path

REPO = "splrad/steward"
REPO_ID = 1296724484
BUNDLE = "packages/runner/dist/index.js"
MANIFESTS = {
    directory + name
    for directory in ("", "workers/steward/", "tools/quality-language/")
    for name in ("package.json", "package-lock.json")
}


def github(*args, payload=None):
    version = json.loads(
        (Path(__file__).resolve().parents[1] / "config/github-api.json").read_text()
    )["version"]
    command = ["gh", "api", "-H", "X-GitHub-Api-Version: " + version, *args]
    if payload is not None:
        command += ["--input", "-"]
    return json.loads(
        subprocess.check_output(
            command, input=json.dumps(payload).encode() if payload else None
        )
    )


def eligible(pr, number, head):
    source = pr["head"]
    prefix = {49699333: "dependabot/npm_and_yarn/", 29139614: "renovate/"}.get(
        pr["user"]["id"]
    )
    return (
        prefix
        and pr["number"] == number
        and pr["state"] == "open"
        and not pr["draft"]
        and pr["base"]["repo"]["id"] == REPO_ID
        and pr["base"]["ref"] == "main"
        and source["repo"]
        and source["repo"]["id"] == REPO_ID
        and source["sha"] == head
        and source["ref"].startswith(prefix)
    )


def dependency_files(files):
    names = {f["filename"] for f in files}
    return (
        "package-lock.json" in names
        and names <= MANIFESTS | {BUNDLE}
        and all(f["status"] == "modified" for f in files)
    )


def current_pull(number, head):
    endpoint = f"repos/{REPO}/pulls/{number}"
    pr = github(endpoint)
    if not eligible(pr, number, head):
        return None
    pages = github("--paginate", "--slurp", endpoint + "/files?per_page=100")
    files = [f for page in pages for f in page]
    if len(files) != pr["changed_files"] or not dependency_files(files):
        return None
    return pr


def main():
    number, head = int(os.environ["PULL"]), os.environ["HEAD_SHA"]
    if number <= 0 or not re.fullmatch("[a-f0-9]{40}", head):
        raise ValueError("Invalid dependency PR identity")
    pr = current_pull(number, head)
    if sys.argv[1] == "admit":
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as out:
            print(f"eligible={'true' if pr else 'false'}", file=out)
        return
    if sys.argv[1] != "publish":
        raise ValueError("Unknown operation")
    if pr is None:
        print("Dependency PR changed before publication")
        return
    file = Path(sys.argv[2])
    if file.is_symlink() or not file.is_file():
        raise ValueError("Missing runner bundle")
    contents = file.read_bytes()
    if not contents:
        raise ValueError("Empty runner bundle")
    mutation = (
        "mutation($input:CreateCommitOnBranchInput!){"
        "createCommitOnBranch(input:$input){commit{oid}}}"
    )
    commit = {
        "branch": {"repositoryNameWithOwner": REPO, "branchName": pr["head"]["ref"]},
        "expectedHeadOid": head,
        "message": {"headline": "build(runner): refresh bundled dependencies"},
        "fileChanges": {
            "additions": [
                {"path": BUNDLE, "contents": base64.b64encode(contents).decode()}
            ]
        },
    }
    result = github(
        "graphql", payload={"query": mutation, "variables": {"input": commit}}
    )
    print(
        "Published runner commit",
        result["data"]["createCommitOnBranch"]["commit"]["oid"],
    )


if __name__ == "__main__":
    main()
