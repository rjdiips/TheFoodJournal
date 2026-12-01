#!/usr/bin/env python3
"""Optional-account configuration and the public auth config endpoint.

Auth is off unless an operator turns it on. These tests pin the two API
responses (disabled and enabled), prove the server-only admin credential never
reaches the browser, and pin the startup validation that refuses an enabled
deployment with a missing Firebase value.

Run them with:  python -m unittest discover -s tests -p "test_auth_config.py" -v
"""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

try:
    from app.config import (
        ConfigurationError,
        SettingsProvider,
    )
    from app.journal import store
    from tests.test_server_api import ApiTestCase, TestClient
except Exception as error:  # pragma: no cover - only without the API dependencies
    ApiTestCase = None
    TestClient = None
    SKIP_REASON = f"API dependencies are unavailable: {error}"
else:
    SKIP_REASON = ""

ADMIN_JSON = '{"project_id":"example","private_key":"fake-private-key"}'

VALID_AUTH = {
    "auth_enabled": True,
    "firebase_api_key": "browser-key",
    "firebase_auth_domain": "example.firebaseapp.com",
    "firebase_project_id": "example",
    "firebase_app_id": "app-id",
    "firebase_admin_credentials_json": ADMIN_JSON,
}

REQUIRED_FIREBASE_FIELDS = (
    "firebase_api_key",
    "firebase_auth_domain",
    "firebase_project_id",
    "firebase_app_id",
    "firebase_admin_credentials_json",
)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class AuthApiTestCase(ApiTestCase):
    def restart_client(self):
        """Re-enter the lifespan so the auth settings snapshot is refreshed.

        Auth settings are lifespan-scoped, so a test that changes them must
        recreate the client it makes requests with. These tests cover the
        public config snapshot, not token verification, so they inject a
        stand-in verifier and the lifespan does not try to build a real
        Firebase app from the placeholder credential above.
        """
        self.client.__exit__(None, None, None)
        self.app.state.auth_verifier = mock.Mock()
        self.client.__enter__()


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAuthConfigEndpoint(AuthApiTestCase):
    def test_disabled_auth_returns_only_disabled_flag(self):
        response = self.client.get("/api/auth/config")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"enabled": False})
        self.assertTrue(response.headers["content-type"].startswith("application/json"))

    def test_public_values_alone_do_not_enable_auth(self):
        # Disabled auth is not validated, so the missing admin credential is
        # fine: an operator may stage the public values before turning it on.
        self.set_settings(
            firebase_api_key="browser-key",
            firebase_auth_domain="example.firebaseapp.com",
            firebase_project_id="example",
            firebase_app_id="app-id",
        )
        self.restart_client()
        self.assertEqual(self.client.get("/api/auth/config").json(), {"enabled": False})

    def test_enabled_config_exposes_public_fields_but_never_admin_json(self):
        self.set_settings(**VALID_AUTH)
        self.restart_client()
        response = self.client.get("/api/auth/config")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {
                "enabled": True,
                "apiKey": "browser-key",
                "authDomain": "example.firebaseapp.com",
                "projectId": "example",
                "appId": "app-id",
            },
        )
        # The exact-dict assertion above also proves no extra fields leak, but
        # keep the secret-focused checks explicit for future readers.
        body = response.text
        self.assertNotIn("firebase_admin_credentials_json", body)
        self.assertNotIn("FIREBASE_ADMIN_CREDENTIALS_JSON", body)
        self.assertNotIn("private_key", body)
        self.assertNotIn("fake-private-key", body)

    def test_demo_override_reports_auth_disabled(self):
        self.set_settings(**VALID_AUTH)
        self.app.state.journal_id_override = store.DEFAULT_JOURNAL_ID
        self.restart_client()
        self.assertEqual(self.client.get("/api/auth/config").json(), {"enabled": False})


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAuthConfigurationValidation(AuthApiTestCase):
    def test_each_missing_firebase_field_fails_startup_and_names_itself(self):
        for missing in REQUIRED_FIREBASE_FIELDS:
            with self.subTest(missing=missing):
                values = {
                    key: value
                    for key, value in VALID_AUTH.items()
                    if key != missing
                }
                with self.assertRaises(ConfigurationError) as caught:
                    self.set_settings(**values)
                message = str(caught.exception)
                self.assertIn(missing.upper(), message)
                # Pydantic's ValidationError normally embeds the whole input,
                # which here includes the admin credential. Only field names
                # may reach a log line or terminal.
                self.assertNotIn("fake-private-key", message)

    def test_blank_required_firebase_field_counts_as_missing(self):
        with self.assertRaises(ConfigurationError) as caught:
            self.set_settings(**{**VALID_AUTH, "firebase_api_key": "   "})
        message = str(caught.exception)
        self.assertIn("FIREBASE_API_KEY", message)
        self.assertNotIn("fake-private-key", message)

    def test_all_required_fields_together_load_when_enabled(self):
        settings = self.set_settings(**VALID_AUTH)
        self.assertTrue(settings.auth_enabled)
        self.assertEqual(settings.firebase_api_key, "browser-key")
        self.assertEqual(settings.firebase_admin_credentials_json, ADMIN_JSON)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAuthSettingsDefaults(unittest.TestCase):
    def test_auth_defaults_to_disabled_with_empty_firebase_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings = SettingsProvider(Path(tmp) / ".env").current()
        self.assertFalse(settings.auth_enabled)
        self.assertEqual(settings.firebase_api_key, "")
        self.assertEqual(settings.firebase_auth_domain, "")
        self.assertEqual(settings.firebase_project_id, "")
        self.assertEqual(settings.firebase_app_id, "")
        self.assertEqual(settings.firebase_admin_credentials_json, "")


if __name__ == "__main__":
    unittest.main()
