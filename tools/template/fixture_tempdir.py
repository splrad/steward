"""Temporary directories for tests that run subprocesses on Windows."""

import tempfile
import time


class FixtureTemporaryDirectory(tempfile.TemporaryDirectory):
    def cleanup(self):
        # Windows sharing and lock violations can outlive the child process.
        for attempt in range(6):
            try:
                super().cleanup()
                break
            except PermissionError as error:
                if getattr(error, "winerror", None) not in (32, 33) or attempt == 5:
                    raise
                time.sleep(0.2 * (attempt + 1))
