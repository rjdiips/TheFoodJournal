#!/usr/bin/env python3
"""The browser Firebase adapter and its safe error copy, exercised with Node.

The frontend has no bundler or JavaScript test runner of its own, so every
``tests/auth_*.test.cjs`` script runs through Node's built-in test runner and
this Python test keeps it in the normal suite. It skips when Node is absent.
"""

import shutil
import subprocess
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")


@unittest.skipUnless(NODE, "Node.js is not installed")
class TestBrowserAuthScripts(unittest.TestCase):
    def test_auth_node_scripts_pass(self):
        scripts = sorted((REPO_ROOT / "tests").glob("auth_*.test.cjs"))
        self.assertTrue(scripts, "no auth_*.test.cjs scripts found")
        for script in scripts:
            with self.subTest(script=script.name):
                result = subprocess.run(
                    [NODE, "--test", str(script)],
                    cwd=REPO_ROOT,
                    capture_output=True,
                    text=True,
                    timeout=180,
                )
                self.assertEqual(result.returncode, 0, f"{result.stdout}\n{result.stderr}")


if __name__ == "__main__":
    unittest.main()
