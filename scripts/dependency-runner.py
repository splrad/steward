"""Bind a runner rebuild to the live dependency PR and verify its producer before publication."""

import base64
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path

REPO = "splrad/steward"
REPO_ID = 1296724484
BUNDLE = "packages/runner/dist/index.js"
SOURCE_WORKFLOW = ".github/workflows/steward-source.yml"
# Only explicitly reviewed workspace manifests may accompany the root lock.
WORKSPACE_MANIFESTS = {
    "packages/core/package.json",
    "packages/github/package.json",
    "packages/runner/package.json",
    "packages/runtime/package.json",
    "services/settings-events/package.json",
}
MANIFESTS = WORKSPACE_MANIFESTS | {
    directory + name
    for directory in ("", "workers/steward/", "tools/quality-language/")
    for name in ("package.json", "package-lock.json")
}


def github(*args, payload=None, binary=False):
    version = json.loads(
        (Path(__file__).resolve().parents[1] / "config/github-api.json").read_text()
    )["version"]
    command = ["gh", "api", "-H", "X-GitHub-Api-Version: " + version, *args]
    if payload is not None:
        command += ["--input", "-"]
    raw = subprocess.check_output(
        command, input=json.dumps(payload).encode() if payload else None
    )
    return raw if binary else json.loads(raw)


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


def source_run(pr, run_id, attempt):
    run = github(f"repos/{REPO}/actions/runs/{run_id}")
    title = re.fullmatch(
        r"Product CI ([1-9]\d*) ([a-f0-9]{40}) ([a-f0-9]{40})", run["display_title"]
    )
    if not title or int(title[1]) != pr["number"] or title[3] != pr["head"]["sha"]:
        return False
    # A live PR base can advance after the build. Prefer its native association.
    links = run["pull_requests"]
    bound = any(
        row["number"] == pr["number"]
        and row["base"]["ref"] == pr["base"]["ref"]
        and row["base"]["repo"]["id"] == REPO_ID
        and row["head"]["repo"]["id"] == REPO_ID
        and row["head"]["sha"] == pr["head"]["sha"]
        for row in links
    )
    if not (bound if links else title[2] == pr["base"]["sha"]):
        return False
    if not (
        run["id"] == run_id
        and run["run_attempt"] == attempt
        and run["workflow_id"] == 424176722
        and run["path"] == SOURCE_WORKFLOW
        and run["event"] == "pull_request"
        and run["status"] == "completed"
        and run["conclusion"] == "failure"
        and run["repository"]["id"] == REPO_ID
        and run["head_repository"]["id"] == REPO_ID
        and run["head_branch"] == pr["head"]["ref"]
        and run["head_sha"] == pr["head"]["sha"]
    ):
        return False
    query = "query($id:ID!){node(id:$id){... on WorkflowRun{id file{path repositoryFileUrl}}}}"
    node = github(
        "graphql", payload={"query": query, "variables": {"id": run["node_id"]}}
    )["data"]["node"]
    expected = f"https://github.com/{REPO}/blob/{pr['head']['sha']}/{SOURCE_WORKFLOW}"
    return (
        node is not None
        and node.get("id") == run["node_id"]
        and node.get("file") == {"path": SOURCE_WORKFLOW, "repositoryFileUrl": expected}
    )


def collect(run_id, attempt, head, output):
    name = f"runner-{run_id}-{attempt}"
    pages = github(
        "--paginate",
        "--slurp",
        f"repos/{REPO}/actions/runs/{run_id}/artifacts?name={name}&per_page=100",
    )
    matches = [
        a
        for page in pages
        for a in page["artifacts"]
        if a["name"] == name and not a["expired"]
    ]
    if not matches:
        return False
    (artifact,) = matches
    origin = artifact["workflow_run"]
    if (
        origin["id"],
        origin["repository_id"],
        origin["head_repository_id"],
        origin["head_sha"],
    ) != (run_id, REPO_ID, REPO_ID, head):
        raise ValueError("Artifact source mismatch")
    data = github(
        f"repos/{REPO}/actions/artifacts/{int(artifact['id'])}/zip", binary=True
    )
    if "sha256:" + hashlib.sha256(data).hexdigest() != artifact["digest"]:
        raise ValueError("Artifact digest mismatch")
    # Read one fixed member as data. Archive paths are never extracted into the writer.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        (member,) = archive.infolist()
        if (
            member.filename != "index.js"
            or not 0 < member.file_size <= 100 * 1024 * 1024
        ):
            raise ValueError("Invalid runner bundle artifact")
        output.write_bytes(archive.read(member))
    return True


def main():
    number, head = int(os.environ["PULL"]), os.environ["HEAD_SHA"]
    if number <= 0 or not re.fullmatch("[a-f0-9]{40}", head):
        raise ValueError("Invalid dependency PR identity")
    pr = current_pull(number, head)
    run_id, attempt = int(os.environ["SOURCE_RUN"]), int(os.environ["SOURCE_ATTEMPT"])
    if run_id <= 0 or attempt <= 0:
        raise ValueError("Invalid workflow attempt")
    if pr is not None and not source_run(pr, run_id, attempt):
        pr = None
    if sys.argv[1] == "collect":
        changed = pr is not None and collect(run_id, attempt, head, Path(sys.argv[2]))
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as out:
            print(f"changed={'true' if changed else 'false'}", file=out)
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
