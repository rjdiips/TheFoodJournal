import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def imported_by(module: str, name: str) -> bool:
    code = (
        f"import sys; import {module}; "
        f"print({name!r} in sys.modules)"
    )
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout.strip() == "True"


class TestLazyImports(unittest.TestCase):
    def test_auth_module_does_not_import_firebase_admin(self):
        self.assertFalse(imported_by("app.auth.firebase", "firebase_admin"))

    def test_app_main_does_not_import_uvicorn(self):
        self.assertFalse(imported_by("app.main", "uvicorn"))
