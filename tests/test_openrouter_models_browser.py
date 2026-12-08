#!/usr/bin/env python3
"""The OpenRouter browser modules, exercised with Node.

The frontend has no bundler or JavaScript test runner of its own, so
``tests/openrouter_models.test.cjs`` and ``tests/key_settings.test.cjs`` run
through Node's built-in test runner and this Python test keeps them in the
normal suite. It skips when Node is absent.
"""

import shutil
import subprocess
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
MODELS_SCRIPT = REPO_ROOT / "tests" / "openrouter_models.test.cjs"
KEY_SETTINGS_SCRIPT = REPO_ROOT / "tests" / "key_settings.test.cjs"


@unittest.skipUnless(NODE, "Node.js is not installed")
class TestOpenRouterModelScripts(unittest.TestCase):
    def _run_node_script(self, script):
        result = subprocess.run(
            [NODE, "--test", str(script)],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=180,
        )
        self.assertEqual(result.returncode, 0, f"{result.stdout}\n{result.stderr}")

    def test_openrouter_models_node_script_passes(self):
        self._run_node_script(MODELS_SCRIPT)

    def test_key_settings_node_script_passes(self):
        self._run_node_script(KEY_SETTINGS_SCRIPT)


if __name__ == "__main__":
    unittest.main()
