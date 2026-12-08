#!/usr/bin/env python3
"""The pure OpenRouter model helpers, exercised with Node.

The frontend has no bundler or JavaScript test runner of its own, so
``tests/openrouter_models.test.cjs`` runs through Node's built-in test runner
and this Python test keeps it in the normal suite. It skips when Node is absent.
"""

import shutil
import subprocess
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
TEST_SCRIPT = REPO_ROOT / "tests" / "openrouter_models.test.cjs"


@unittest.skipUnless(NODE, "Node.js is not installed")
class TestOpenRouterModelScripts(unittest.TestCase):
    def test_openrouter_models_node_script_passes(self):
        result = subprocess.run(
            [NODE, "--test", str(TEST_SCRIPT)],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(result.returncode, 0, f"{result.stdout}\n{result.stderr}")


if __name__ == "__main__":
    unittest.main()
