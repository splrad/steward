import hashlib
import importlib.util
import io
import json
import os
import sys
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.append(str(Path(__file__).resolve().parents[2] / "tools" / "template"))
from fixture_tempdir import FixtureTemporaryDirectory

SCRIPT = Path(__file__).resolve().parents[1] / "dependency-runner.py"
spec = importlib.util.spec_from_file_location("dependency_runner", SCRIPT)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
HEAD = "a" * 40


class DependencyRunnerTest(unittest.TestCase):
    def setUp(self):
        repo = {"id": runner.REPO_ID}
        self.pr = {
            "number": 570,
            "state": "open",
            "draft": False,
            "user": {"id": 49699333},
            "head": {
                "repo": repo,
                "sha": HEAD,
                "ref": "dependabot/npm_and_yarn/minimatch",
            },
            "base": {"repo": repo, "ref": "main"},
            "changed_files": 2,
        }
        self.files = [
            {"filename": f, "status": "modified"}
            for f in ["package.json", "package-lock.json"]
        ]

    def test_grouped_workspace_update_and_manifest_boundaries(self):
        files = self.files + [
            {"filename": name, "status": "modified"}
            for name in (
                "services/settings-events/package.json",
                "workers/steward/package.json",
                "workers/steward/package-lock.json",
            )
        ]
        self.assertTrue(runner.dependency_files(files))
        self.assertFalse(runner.dependency_files(files[2:]))
        for path in (
            "packages/runner/dist/package.json",
            "services/unknown/package.json",
            "services/settings-events/package-lock.json",
        ):
            with self.subTest(path=path):
                self.assertFalse(
                    runner.dependency_files(
                        files + [{"filename": path, "status": "modified"}]
                    )
                )

    def test_workspace_manifests_match_reviewed_list(self):
        root = SCRIPT.parents[1]
        patterns = json.loads((root / "package.json").read_text())["workspaces"]
        manifests = {
            path.relative_to(root).as_posix()
            for pattern in patterns
            for path in root.glob(pattern + "/package.json")
        }
        self.assertEqual(manifests, runner.WORKSPACE_MANIFESTS)

    def test_rejects_stale_head_fork_mixed_changes_and_partial_file_lists(self):
        self.assertTrue(runner.eligible(self.pr, 570, HEAD))
        self.assertFalse(runner.eligible(self.pr, 570, "b" * 40))
        self.pr["head"]["repo"] = {"id": 2}
        self.assertFalse(runner.eligible(self.pr, 570, HEAD))
        self.assertFalse(
            runner.dependency_files(
                self.files
                + [{"filename": "scripts/build-runner.mjs", "status": "modified"}]
            )
        )
        self.pr["head"]["repo"] = self.pr["base"]["repo"]
        with patch.object(runner, "github", side_effect=[self.pr, [self.files[:1]]]):
            self.assertIsNone(runner.current_pull(570, HEAD))

    def test_admission_rejects_drafts_non_bot_and_non_main(self):
        for field, value in [
            ("draft", True),
            ("user", {"id": 1}),
            ("base", {"repo": {"id": runner.REPO_ID}, "ref": "release"}),
        ]:
            self.assertFalse(runner.eligible({**self.pr, field: value}, 570, HEAD))

    def test_producer_requires_latest_bound_attempt_and_accepts_a_moved_base_with_native_link(
        self,
    ):
        self.pr["base"]["sha"] = "b" * 40
        run = {
            "id": 81,
            "run_attempt": 2,
            "workflow_id": 424176722,
            "path": ".github/workflows/steward-source.yml",
            "event": "pull_request",
            "status": "completed",
            "conclusion": "failure",
            "display_title": f"Product CI 570 {'c' * 40} {HEAD}",
            "repository": self.pr["base"]["repo"],
            "head_repository": self.pr["head"]["repo"],
            "head_sha": HEAD,
            "head_branch": self.pr["head"]["ref"],
            "pull_requests": [self.pr],
        }
        run["node_id"] = "WFR_81"
        file = {
            "path": runner.SOURCE_WORKFLOW,
            "repositoryFileUrl": f"https://github.com/{runner.REPO}/blob/{HEAD}/{runner.SOURCE_WORKFLOW}",
        }
        actual = {"data": {"node": {"id": "WFR_81", "file": file}}}

        def read(endpoint, **kwargs):
            if endpoint == "graphql":
                self.assertEqual(kwargs["payload"]["variables"], {"id": "WFR_81"})
                return actual
            return run

        with patch.object(runner, "github", side_effect=read):
            self.assertTrue(runner.source_run(self.pr, 81, 2))
            self.assertFalse(runner.source_run(self.pr, 81, 1))
            expected = file["repositoryFileUrl"]
            for wrong in [
                expected.replace(HEAD, "f" * 40),
                expected.replace("splrad/steward", "other/repo"),
            ]:
                file["repositoryFileUrl"] = wrong
                self.assertFalse(runner.source_run(self.pr, 81, 2))
            file["repositoryFileUrl"] = expected
            run["pull_requests"] = []
            self.assertFalse(runner.source_run(self.pr, 81, 2))

    def test_collects_only_the_verified_single_bundle(self):
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as z:
            z.writestr("index.js", b"generated")
        archive = output.getvalue()
        artifact = {
            "id": 7,
            "name": "runner-81-2",
            "expired": False,
            "digest": "sha256:" + hashlib.sha256(archive).hexdigest(),
            "workflow_run": {
                "id": 81,
                "repository_id": runner.REPO_ID,
                "head_repository_id": runner.REPO_ID,
                "head_sha": HEAD,
            },
        }
        with FixtureTemporaryDirectory() as tmp:
            target = Path(tmp) / "result"
            with patch.object(
                runner, "github", side_effect=[[{"artifacts": [artifact]}], archive]
            ):
                self.assertTrue(runner.collect(81, 2, HEAD, target))
            self.assertEqual(target.read_bytes(), b"generated")
            artifact["digest"] = "sha256:" + "0" * 64
            with (
                patch.object(
                    runner, "github", side_effect=[[{"artifacts": [artifact]}], archive]
                ),
                self.assertRaisesRegex(ValueError, "digest"),
            ):
                runner.collect(81, 2, HEAD, target)

    def test_writer_targets_one_bundle_on_the_expected_head_and_skips_an_advanced_branch(
        self,
    ):
        with FixtureTemporaryDirectory() as tmp:
            bundle = Path(tmp) / "index.js"
            bundle.write_bytes(b"generated")
            responses = [
                self.pr,
                [self.files],
                {"data": {"createCommitOnBranch": {"commit": {"oid": HEAD}}}},
            ]
            with (
                patch.dict(
                    os.environ,
                    {
                        "PULL": "570",
                        "HEAD_SHA": HEAD,
                        "SOURCE_RUN": "81",
                        "SOURCE_ATTEMPT": "1",
                    },
                ),
                patch.object(runner, "source_run", return_value=True),
                patch("sys.argv", ["runner", "publish", str(bundle)]),
            ):
                with patch.object(runner, "github", side_effect=responses) as api:
                    runner.main()
                    commit = api.call_args.kwargs["payload"]["variables"]["input"]
                    self.assertEqual(commit["expectedHeadOid"], HEAD)
                    self.assertEqual(
                        commit["branch"]["branchName"], self.pr["head"]["ref"]
                    )
                    self.assertEqual(
                        commit["fileChanges"]["additions"],
                        [{"path": runner.BUNDLE, "contents": "Z2VuZXJhdGVk"}],
                    )
                self.pr["head"]["sha"] = "b" * 40
                with patch.object(runner, "github", return_value=self.pr) as api:
                    runner.main()
                    api.assert_called_once()


if __name__ == "__main__":
    unittest.main()
