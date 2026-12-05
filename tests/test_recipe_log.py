#!/usr/bin/env python3
"""The recipe cards' serving math, exercised with Node."""

import shutil
import subprocess
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
TEST_SCRIPT = REPO_ROOT / "tests" / "recipe_log.test.cjs"


@unittest.skipUnless(NODE, "Node.js is not installed")
class TestRecipeLog(unittest.TestCase):
    def test_serving_math(self):
        result = subprocess.run(
            [NODE, "--test", str(TEST_SCRIPT)],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(result.returncode, 0, f"{result.stdout}\n{result.stderr}")


if __name__ == "__main__":
    unittest.main()
