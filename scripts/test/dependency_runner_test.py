import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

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

    def test_writer_targets_one_bundle_on_the_expected_head_and_skips_an_advanced_branch(
        self,
    ):
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "index.js"
            bundle.write_bytes(b"generated")
            responses = [
                self.pr,
                [self.files],
                {"data": {"createCommitOnBranch": {"commit": {"oid": HEAD}}}},
            ]
            with (
                patch.dict(os.environ, {"PULL": "570", "HEAD_SHA": HEAD}),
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
