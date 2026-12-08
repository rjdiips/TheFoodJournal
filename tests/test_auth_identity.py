#!/usr/bin/env python3
"""Firebase Admin verification and the signed-in identity a request carries.

The verifier is the only place an ID token is accepted, and the only place a
UID can enter the server. These tests patch Firebase Admin itself, so no live
project or credential is needed: they pin revocation checking, the error
mapping (invalid token = 401, verifier outage = 503), the malformed-header
rule, and the profile-only session response.

Run them with:  python -m unittest discover -s tests -p "test_auth_identity.py" -v
"""

import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from fastapi import HTTPException
from starlette.requests import Request

from app.auth.firebase import (
    AuthIdentity,
    AuthServiceUnavailable,
    FirebaseVerifier,
    InvalidAuthToken,
)
from app.config import ConfigurationError, SettingsProvider
from app.main import create_app
from app.web.dependencies import request_auth_identity, require_auth_identity

from firebase_admin import auth as firebase_auth
from firebase_admin import exceptions as firebase_exceptions

try:
    import mongomock
    from fastapi.testclient import TestClient

    from tests.test_server_api import ApiTestCase
except Exception as error:  # pragma: no cover - only without the API dependencies
    TestClient = None
    ApiTestCase = unittest.TestCase
    SKIP_REASON = f"API dependencies are unavailable: {error}"
else:
    SKIP_REASON = ""

JOURNAL_ID = "a" * 32
ADMIN_JSON = json.dumps(
    {
        "type": "service_account",
        "project_id": "example",
        "private_key": "super-secret-private-key",
        "client_email": "verifier@example.iam.gserviceaccount.com",
        "token_uri": "https://oauth2.googleapis.com/token",
    }
)
CLAIMS = {"uid": "user-1", "email": "a@example.com", "name": "Alex"}


def make_request(verifier, headers=None):
    """Build a Starlette request carrying just the app state and headers."""
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/auth/session",
        "headers": [
            (key.lower().encode("latin-1"), value.encode("latin-1"))
            for key, value in (headers or {}).items()
        ],
        "app": types.SimpleNamespace(
            state=types.SimpleNamespace(
                auth_verifier=verifier,
                auth_settings=None,
                settings_provider=types.SimpleNamespace(
                    current=lambda: types.SimpleNamespace(auth_enabled=False)
                ),
            )
        ),
    }
    return Request(scope)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestFirebaseVerifier(unittest.TestCase):
    def verify(self, side_effect=None, return_value=None):
        """Run one verification against a stubbed Firebase Admin client."""
        with mock.patch(
            "app.auth.firebase.firebase_auth.verify_id_token",
            side_effect=side_effect,
            return_value=return_value,
        ) as verify:
            identity = FirebaseVerifier(app=mock.Mock()).verify("token")
        return identity, verify

    def test_verifier_checks_revocation_and_maps_verified_claims(self):
        identity, verify = self.verify(return_value=dict(CLAIMS))
        self.assertEqual(identity.uid, "user-1")
        self.assertEqual(identity.email, "a@example.com")
        self.assertEqual(identity.name, "Alex")
        self.assertEqual(identity.journal_id, "account:user-1")
        verify.assert_called_once_with("token", app=mock.ANY, check_revoked=True)

    def test_journal_id_is_derived_only_from_the_verified_uid(self):
        # A journal-id claim in the token cannot redirect the derived account.
        identity, _ = self.verify(
            return_value={
                "uid": "user-1",
                "journal_id": "account:someone-else",
            }
        )
        self.assertEqual(identity.journal_id, "account:user-1")

    def test_absent_optional_claims_stay_none(self):
        identity, _ = self.verify(return_value={"uid": "user-2"})
        self.assertEqual(identity, AuthIdentity(uid="user-2", email=None, name=None))

    def test_invalid_expired_revoked_and_disabled_tokens_are_rejected(self):
        errors = (
            firebase_auth.InvalidIdTokenError("invalid"),
            firebase_auth.ExpiredIdTokenError("expired", cause=None),
            firebase_auth.RevokedIdTokenError("revoked"),
            firebase_auth.UserDisabledError("disabled"),
        )
        for error in errors:
            with self.subTest(error=type(error).__name__):
                with mock.patch(
                    "app.auth.firebase.firebase_auth.verify_id_token",
                    side_effect=error,
                ):
                    with self.assertRaises(InvalidAuthToken):
                        FirebaseVerifier(app=mock.Mock()).verify("token")

    def test_certificate_and_service_failures_are_unavailable(self):
        errors = (
            firebase_auth.CertificateFetchError("certificates", cause=OSError("x")),
            firebase_exceptions.UnavailableError("auth service down"),
            firebase_exceptions.DeadlineExceededError("timed out"),
        )
        for error in errors:
            with self.subTest(error=type(error).__name__):
                with mock.patch(
                    "app.auth.firebase.firebase_auth.verify_id_token",
                    side_effect=error,
                ):
                    with self.assertRaises(AuthServiceUnavailable):
                        FirebaseVerifier(app=mock.Mock()).verify("token")

    def test_from_settings_initializes_one_named_app(self):
        settings = types.SimpleNamespace(firebase_admin_credentials_json=ADMIN_JSON)
        with mock.patch("app.auth.firebase.credentials.Certificate") as certificate, \
             mock.patch(
                 "app.auth.firebase.firebase_admin.get_app",
                 side_effect=ValueError("not initialized"),
             ), mock.patch(
                 "app.auth.firebase.firebase_admin.initialize_app",
                 return_value=mock.Mock(),
             ) as initialize:
            verifier = FirebaseVerifier.from_settings(settings)

        certificate.assert_called_once_with(json.loads(ADMIN_JSON))
        initialize.assert_called_once_with(
            certificate.return_value, name=FirebaseVerifier.APP_NAME
        )
        self.assertIsNotNone(verifier)

    def test_from_settings_reuses_an_existing_named_app(self):
        settings = types.SimpleNamespace(firebase_admin_credentials_json=ADMIN_JSON)
        existing = mock.Mock()
        with mock.patch("app.auth.firebase.credentials.Certificate"), \
             mock.patch(
                 "app.auth.firebase.firebase_admin.get_app", return_value=existing
             ) as get_app, mock.patch(
                 "app.auth.firebase.firebase_admin.initialize_app"
             ) as initialize:
            FirebaseVerifier.from_settings(settings)

        get_app.assert_called_once_with(FirebaseVerifier.APP_NAME)
        initialize.assert_not_called()

    def test_broken_admin_json_fails_without_repeating_its_contents(self):
        for raw in (
            "not json super-secret-private-key",
            json.dumps({"private_key": "super-secret-private-key"}),
        ):
            with self.subTest(raw=raw[:12]):
                settings = types.SimpleNamespace(
                    firebase_admin_credentials_json=raw
                )
                with self.assertRaises(ConfigurationError) as caught:
                    FirebaseVerifier.from_settings(settings)
                self.assertNotIn("super-secret-private-key", str(caught.exception))

    def test_verify_never_logs_the_token(self):
        # A malformed token must not reach a log line through the error text.
        token = "secret-id-token"
        with self.assertNoLogs("nutriparse", level="DEBUG"):
            with mock.patch(
                "app.auth.firebase.firebase_auth.verify_id_token",
                side_effect=firebase_auth.InvalidIdTokenError(f"bad token {token}"),
            ):
                with self.assertRaises(InvalidAuthToken):
                    FirebaseVerifier(app=mock.Mock()).verify(token)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestRequestIdentityDependency(unittest.TestCase):
    def test_missing_header_is_anonymous(self):
        request = make_request(verifier=mock.Mock())
        self.assertIsNone(request_auth_identity(request))

    def test_valid_bearer_returns_the_verified_identity(self):
        identity = AuthIdentity(uid="user-1", email="a@example.com", name="Alex")
        verifier = mock.Mock()
        verifier.verify.return_value = identity
        request = make_request(
            verifier, headers={"Authorization": "Bearer id-token"}
        )

        self.assertEqual(request_auth_identity(request), identity)
        verifier.verify.assert_called_once_with("id-token")

    def test_scheme_is_case_insensitive(self):
        verifier = mock.Mock()
        verifier.verify.return_value = AuthIdentity(uid="user-1")
        request = make_request(
            verifier, headers={"Authorization": "bearer id-token"}
        )
        self.assertEqual(request_auth_identity(request).uid, "user-1")

    def test_malformed_headers_are_rejected_not_ignored(self):
        for header in (
            "Token id-token",
            "Bearer",
            "Bearer ",
            "Bearer two words",
            "Bearer\tid-token",
            "",
        ):
            with self.subTest(header=header):
                request = make_request(
                    mock.Mock(), headers={"Authorization": header}
                )
                with self.assertRaises(HTTPException) as caught:
                    request_auth_identity(request)
                self.assertEqual(caught.exception.status_code, 401)
                self.assertNotIn("id-token", str(caught.exception.detail))

    def test_invalid_token_is_401(self):
        verifier = mock.Mock()
        verifier.verify.side_effect = InvalidAuthToken("bad")
        request = make_request(
            verifier, headers={"Authorization": "Bearer id-token"}
        )
        with self.assertRaises(HTTPException) as caught:
            request_auth_identity(request)
        self.assertEqual(caught.exception.status_code, 401)

    def test_verifier_outage_is_503(self):
        verifier = mock.Mock()
        verifier.verify.side_effect = AuthServiceUnavailable("down")
        request = make_request(
            verifier, headers={"Authorization": "Bearer id-token"}
        )
        with self.assertRaises(HTTPException) as caught:
            request_auth_identity(request)
        self.assertEqual(caught.exception.status_code, 503)

    def test_disabled_auth_still_rejects_a_present_header(self):
        request = make_request(
            verifier=None, headers={"Authorization": "Bearer id-token"}
        )
        with self.assertRaises(HTTPException) as caught:
            request_auth_identity(request)
        self.assertEqual(caught.exception.status_code, 401)

    def test_require_without_a_header_is_401(self):
        with self.assertRaises(HTTPException) as caught:
            require_auth_identity(make_request(verifier=None))
        self.assertEqual(caught.exception.status_code, 401)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class AuthIdentityApiTestCase(ApiTestCase):
    def setUp(self):
        super().setUp()
        self.verifier = FirebaseVerifier(app=mock.Mock())
        self.app.state.auth_verifier = self.verifier
        self.claims = dict(CLAIMS)

    def auth_headers(self, token="id-token"):
        return {"Authorization": f"Bearer {token}", "X-Journal-Id": JOURNAL_ID}

    def verify_patch(self, **kwargs):
        return mock.patch(
            "app.auth.firebase.firebase_auth.verify_id_token", **kwargs
        )


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAuthSessionRoute(AuthIdentityApiTestCase):
    def test_valid_session_returns_only_verified_profile_fields(self):
        with self.verify_patch(return_value=self.claims) as verify:
            response = self.client.get(
                "/api/auth/session", headers=self.auth_headers()
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"uid": "user-1", "email": "a@example.com", "name": "Alex"},
        )
        verify.assert_called_once_with("id-token", app=mock.ANY, check_revoked=True)
        # The response never echoes the bearer token or any admin data.
        self.assertNotIn("id-token", response.text)
        self.assertNotIn("super-secret", response.text)

    def test_session_omits_absent_profile_fields(self):
        with self.verify_patch(return_value={"uid": "user-2"}):
            response = self.client.get(
                "/api/auth/session", headers=self.auth_headers()
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"uid": "user-2"})

    def test_missing_bearer_is_401(self):
        response = self.client.get("/api/auth/session")
        self.assert_error(
            response, 401, "Sign in to use this feature."
        )

    def test_invalid_bearer_never_becomes_anonymous(self):
        with self.verify_patch(
            side_effect=firebase_auth.InvalidIdTokenError("invalid")
        ):
            response = self.client.get(
                "/api/auth/session",
                headers={
                    "Authorization": "Bearer bad",
                    "X-Journal-Id": JOURNAL_ID,
                },
            )
        self.assertEqual(response.status_code, 401)
        self.assertEqual(
            response.json(),
            {"error": "Your sign-in session is invalid or has expired. Sign in again."},
        )

    def test_expired_revoked_and_disabled_tokens_are_401(self):
        errors = (
            firebase_auth.ExpiredIdTokenError("expired", cause=None),
            firebase_auth.RevokedIdTokenError("revoked"),
            firebase_auth.UserDisabledError("disabled"),
        )
        for error in errors:
            with self.subTest(error=type(error).__name__):
                with self.verify_patch(side_effect=error):
                    response = self.client.get(
                        "/api/auth/session", headers=self.auth_headers()
                    )
                self.assertEqual(response.status_code, 401)

    def test_verifier_outage_is_503(self):
        with self.verify_patch(
            side_effect=firebase_exceptions.UnavailableError("down")
        ):
            response = self.client.get(
                "/api/auth/session", headers=self.auth_headers()
            )
        self.assert_error(
            response,
            503,
            "Sign-in could not be verified right now. Try again in a moment.",
        )

    def test_malformed_authorization_is_401(self):
        for header in ("Token abc", "Bearer", "Bearer a b"):
            with self.subTest(header=header):
                response = self.client.get(
                    "/api/auth/session",
                    headers={"Authorization": header, "X-Journal-Id": JOURNAL_ID},
                )
                self.assertEqual(response.status_code, 401)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAuthDisabledIdentity(ApiTestCase):
    def test_a_present_header_with_auth_disabled_is_not_anonymous(self):
        self.assertIsNone(self.app.state.auth_verifier)
        response = self.client.get(
            "/api/auth/session",
            headers={"Authorization": "Bearer id-token", "X-Journal-Id": JOURNAL_ID},
        )
        self.assert_error(response, 401, "Sign in is not available on this server.")

    def test_no_header_with_auth_disabled_is_anonymous(self):
        request = make_request(verifier=None)
        self.assertIsNone(request_auth_identity(request))


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestVerifierInjection(unittest.TestCase):
    def test_create_app_uses_the_injected_verifier_without_firebase(self):
        class FakeVerifier:
            def verify(self, token):
                return AuthIdentity(uid="injected", email=None, name=None)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env_file = root / ".env"
            env_file.write_text("", encoding="utf-8")
            app = create_app(
                settings_provider=SettingsProvider(env_file),
                mongo_db=mongomock.MongoClient().nutriparse,
                image_cache_dir=root / "image-cache",
                auth_verifier=FakeVerifier(),
            )
            with TestClient(app) as client:
                response = client.get(
                    "/api/auth/session",
                    headers={"Authorization": "Bearer id-token"},
                )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"uid": "injected"})
        self.assertIsInstance(app.state.auth_verifier, FakeVerifier)


if __name__ == "__main__":
    unittest.main()
