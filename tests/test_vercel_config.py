import json
import unittest
from pathlib import Path

from app.journal import store

ROOT = Path(__file__).resolve().parent.parent


class TestVercelConfig(unittest.TestCase):
    def test_function_duration_is_the_hobby_maximum(self):
        config = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))
        self.assertEqual(config["functions"]["app/main.py"]["maxDuration"], 300)

    def test_vercelignore_excludes_secrets_and_local_state(self):
        lines = {
            line.strip()
            for line in (ROOT / ".vercelignore").read_text(encoding="utf-8").splitlines()
            if line.strip()
        }
        for item in (
            ".env",
            ".venv",
            "node_modules",
            "logs",
            "image-cache",
            "tests",
            "evals",
            "screenshots",
            ".scratch",
        ):
            self.assertIn(item, lines)

    def test_python_version_is_312(self):
        self.assertEqual(
            (ROOT / ".python-version").read_text(encoding="utf-8").strip(),
            "3.12",
        )

    def test_mongo_pool_is_five(self):
        self.assertEqual(store.CLIENT_OPTIONS["maxPoolSize"], 5)
