import tempfile
import unittest
from unittest.mock import Mock, patch

from fixture_tempdir import FixtureTemporaryDirectory


class FixtureCleanupTests(unittest.TestCase):
    def setUp(self):
        self.directory = FixtureTemporaryDirectory()
        self.addCleanup(self.directory.cleanup)

    def test_sharing_violation_then_release(self):
        locked = PermissionError("file is still open")
        locked.winerror = 32
        with patch.object(tempfile.TemporaryDirectory, "cleanup", side_effect=[locked, None]) as cleanup:
            with patch("fixture_tempdir.time.sleep") as sleep:
                self.directory.cleanup()
        self.assertEqual(cleanup.call_count, 2)
        sleep.assert_called_once_with(0.2)

    def test_persistent_lock_and_unrelated_errors_surface(self):
        for winerror, retries in [(33, 5), (5, 0)]:
            with self.subTest(winerror=winerror):
                error = PermissionError("cannot remove fixture")
                error.winerror = winerror
                cleanup = Mock(side_effect=error)
                with patch.object(tempfile.TemporaryDirectory, "cleanup", cleanup), patch("fixture_tempdir.time.sleep") as sleep:
                    with self.assertRaises(PermissionError) as raised:
                        self.directory.cleanup()
                self.assertIs(raised.exception, error)
                self.assertEqual(cleanup.call_count, retries + 1)
                self.assertEqual(sleep.call_count, retries)
