#!/usr/bin/env python3
"""Account OpenRouter key routes: status, save, remove, and the model list.

A verified Bearer token selects the account journal, and the sealed blob is the
only key form the server keeps. These tests pin the route contract: the status
shapes, the exact messages, the old row surviving a refused key or an outage,
the model list, and that no response ever carries the key or its sealed blob.

Run them with:  python -m unittest tests.test_user_keys_api -v
"""

import base64
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

try:
    import httpx
    import mongomock  # noqa: F401 - ensures the API test dependencies exist
    from fastapi.testclient import TestClient  # noqa: F401

    from app.auth.firebase import AuthIdentity, InvalidAuthToken
    from app.journal import store
    from app.services import keyvault
    from tests.test_server_api import ApiTestCase
except Exception as error:  # pragma: no cover - only without the API dependencies
    TestClient = None
    ApiTestCase = unittest.TestCase
    SKIP_REASON = f"API dependencies are unavailable: {error}"
else:
    SKIP_REASON = ""

SECRET = base64.b64encode(b"k" * 32).decode("utf-8")
OTHER_SECRET = base64.b64encode(b"z" * 32).decode("utf-8")
BASE_URL = "http://openrouter.test/api/v1"
KEY = "sk-or-v1-abcdef123456"
NEW_KEY = "sk-or-v1-zzzzzzzz9999"
KEY_ROUTE = "/api/keys/openrouter"
MODELS_ROUTE = "/api/keys/openrouter/models"
TOKENS = {"user-1": "valid-token-1", "user-2": "valid-token-2"}
JOURNAL_ID = "account:user-1"

CATALOGUE = {
    "data": [
        {
            "id": "paid/model",
            "name": "Paid Model",
            "pricing": {"prompt": "0.000001", "completion": "0.000002"},
        },
        {
            "id": "openrouter/free",
            "name": "OpenRouter Free",
            "pricing": {"prompt": "0", "completion": "0"},
        },
        {
            "id": "free/model:free",
            "name": "Free Model",
            "pricing": {"prompt": "0", "completion": "0"},
        },
        {"id": "batch/model:batch", "name": "Batch Model"},
        {
            "id": "paid/model",
            "name": "Paid Duplicate",
            "pricing": {"prompt": "0.000001"},
        },
    ]
}

EXPECTED_MODELS = [
    {"id": "free/model:free", "name": "Free Model", "free": True},
    {"id": "openrouter/free", "name": "OpenRouter Free", "free": True},
    {"id": "paid/model", "name": "Paid Model", "free": False},
]


class FakeVerifier:
    """A test-only verifier: a bearer token maps to one verified UID.

    Tokens deliberately differ from UIDs so a passing test proves the journal
    id came from the verified identity, not from anything the request echoed.
    """

    def verify(self, token):
        for uid, valid in TOKENS.items():
            if token == valid:
                return AuthIdentity(
                    uid=uid, email=f"{uid}@example.com", name=uid.title()
                )
        raise InvalidAuthToken("The token was not accepted.")


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class UserKeysTestCase(ApiTestCase):
    """A fake verifier, a fixed sealing secret, and a recording provider."""

    def setUp(self):
        self.upstream = []
        self.fail_status = None
        self.http_transport = httpx.MockTransport(self.handle)
        self.retry_delays = (0.0, 0.0)
        super().setUp()
        self.app.state.auth_verifier = FakeVerifier()
        self.set_settings(
            user_key_secret=SECRET,
            openrouter_base_url=BASE_URL,
            openrouter_model="openrouter/free",
        )

    def handle(self, request):
        self.upstream.append(request)
        if self.fail_status is not None:
            return httpx.Response(self.fail_status)
        return httpx.Response(200, json=CATALOGUE)

    def auth_headers(self, uid="user-1", **extra):
        return {"Authorization": f"Bearer {TOKENS[uid]}", **extra}

    def seed_row(self, key=KEY, model="paid/model", journal_id=JOURNAL_ID):
        store.save_user_key(
            self.mongo_db,
            journal_id,
            key_enc=keyvault.seal(SECRET, journal_id, key),
            hint=f"…{key[-4:]}",
            model=model,
        )

    def row(self, journal_id=JOURNAL_ID):
        return store.load_user_key(self.mongo_db, journal_id)

    def upstream_authorization(self):
        return self.upstream[-1].headers["authorization"]


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestKeyRoutes(UserKeysTestCase):
    def test_every_route_requires_sign_in(self):
        attempts = (
            ("get", KEY_ROUTE, None),
            ("put", KEY_ROUTE, {"key": KEY}),
            ("delete", KEY_ROUTE, None),
        )
        for method, url, body in attempts:
            with self.subTest(method=method):
                call = getattr(self.client, method)
                response = call(url) if body is None else call(url, json=body)
                self.assert_error(response, 401, "Sign in to use this feature.")

    def test_put_saves_sealed_key_and_returns_models(self):
        response = self.client.put(
            KEY_ROUTE, json={"key": KEY}, headers=self.auth_headers()
        )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertTrue(payload["present"])
        self.assertEqual(payload["hint"], "…3456")
        self.assertEqual(payload["model"], "openrouter/free")
        self.assertFalse(payload["unreadable"])
        self.assertEqual(payload["models"], EXPECTED_MODELS)

        stored = self.row()
        self.assertEqual(stored["hint"], "…3456")
        self.assertEqual(stored["model"], "openrouter/free")
        self.assertEqual(keyvault.unseal(SECRET, JOURNAL_ID, stored["key_enc"]), KEY)
        self.assertEqual(self.upstream_authorization(), f"Bearer {KEY}")
        self.assertEqual(self.upstream[-1].url.path, "/api/v1/models/user")

    def test_put_never_returns_the_key_text(self):
        saved = self.client.put(
            KEY_ROUTE, json={"key": KEY}, headers=self.auth_headers()
        )
        status = self.client.get(KEY_ROUTE, headers=self.auth_headers())
        models = self.client.get(MODELS_ROUTE, headers=self.auth_headers())

        for response in (saved, status, models):
            self.assertEqual(response.status_code, 200)
            self.assertNotIn(KEY, response.text)
            self.assertNotIn("key_enc", response.text)

    def test_put_with_a_rejected_key_keeps_the_old_row(self):
        self.seed_row()
        before = self.row()
        self.fail_status = 401

        response = self.client.put(
            KEY_ROUTE, json={"key": NEW_KEY}, headers=self.auth_headers()
        )

        self.assert_error(
            response, 401, "That key didn't work — check it and try again."
        )
        self.assertEqual(self.row(), before)

    def test_put_with_a_provider_outage_is_502_and_keeps_the_old_row(self):
        self.seed_row()
        before = self.row()
        self.fail_status = 503

        response = self.client.put(
            KEY_ROUTE, json={"key": NEW_KEY}, headers=self.auth_headers()
        )

        self.assert_error(response, 502, "OpenRouter could not be reached. Try again.")
        self.assertEqual(self.row(), before)

    def test_put_refuses_a_model_outside_the_key_list(self):
        self.seed_row()
        before = self.row()

        response = self.client.put(
            KEY_ROUTE,
            json={"key": NEW_KEY, "model": "missing/model"},
            headers=self.auth_headers(),
        )

        self.assert_error(response, 400, "That model is not available on this key.")
        self.assertEqual(self.row(), before)

    def test_put_of_only_a_model_updates_the_row_without_an_upstream_call(self):
        self.seed_row()
        before = self.row()

        response = self.client.put(
            KEY_ROUTE,
            json={"model": "free/model:free"},
            headers=self.auth_headers(),
        )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertTrue(payload["present"])
        self.assertEqual(payload["hint"], "…3456")
        self.assertEqual(payload["model"], "free/model:free")
        self.assertFalse(payload["unreadable"])
        self.assertNotIn("models", payload)

        stored = self.row()
        self.assertEqual(stored["key_enc"], before["key_enc"])
        self.assertEqual(stored["hint"], before["hint"])
        self.assertEqual(stored["model"], "free/model:free")
        self.assertEqual(self.upstream, [])

    def test_put_of_only_a_model_with_no_row_is_400(self):
        response = self.client.put(
            KEY_ROUTE, json={"model": "paid/model"}, headers=self.auth_headers()
        )

        self.assert_error(response, 400, "Save your key first.")
        self.assertIsNone(self.row())
        self.assertEqual(self.upstream, [])

    def test_get_reports_present_hint_and_model_only(self):
        self.seed_row()

        response = self.client.get(KEY_ROUTE, headers=self.auth_headers())

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {
                "present": True,
                "hint": "…3456",
                "model": "paid/model",
                "unreadable": False,
            },
        )
        self.assertNotIn("models", response.json())
        self.assertNotIn("key_enc", response.json())

    def test_get_reports_unreadable_after_the_secret_changes(self):
        self.seed_row()
        self.set_settings(
            user_key_secret=OTHER_SECRET,
            openrouter_base_url=BASE_URL,
            openrouter_model="openrouter/free",
        )

        status = self.client.get(KEY_ROUTE, headers=self.auth_headers())
        models = self.client.get(MODELS_ROUTE, headers=self.auth_headers())

        self.assertEqual(status.status_code, 200)
        self.assertTrue(status.json()["present"])
        self.assertTrue(status.json()["unreadable"])
        self.assert_error(
            models, 409, "Your saved key could not be read. Replace it."
        )

    def test_get_reports_a_damaged_row_as_unreadable(self):
        # A row without a sealed blob must not turn into a 500.
        self.mongo_db[store.USER_KEYS_COLLECTION].insert_one(
            {"_id": JOURNAL_ID, "model": "paid/model"}
        )

        status = self.client.get(KEY_ROUTE, headers=self.auth_headers())
        models = self.client.get(MODELS_ROUTE, headers=self.auth_headers())

        self.assertEqual(status.status_code, 200)
        self.assertTrue(status.json()["present"])
        self.assertTrue(status.json()["unreadable"])
        self.assert_error(
            models, 409, "Your saved key could not be read. Replace it."
        )

    def test_delete_removes_the_row(self):
        self.seed_row()

        response = self.client.delete(KEY_ROUTE, headers=self.auth_headers())

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"present": False, "unreadable": False},
        )
        self.assertIsNone(self.row())
        after = self.client.get(KEY_ROUTE, headers=self.auth_headers())
        self.assertEqual(after.json()["present"], False)
        # Removing an absent row stays a harmless success.
        again = self.client.delete(KEY_ROUTE, headers=self.auth_headers())
        self.assertEqual(again.status_code, 200)

    def test_models_route_uses_the_saved_key(self):
        self.seed_row()

        response = self.client.get(MODELS_ROUTE, headers=self.auth_headers())

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"models": EXPECTED_MODELS})
        self.assertEqual(self.upstream_authorization(), f"Bearer {KEY}")

    def test_models_route_accepts_a_header_key_without_sign_in(self):
        response = self.client.get(
            MODELS_ROUTE, headers={"X-OpenRouter-Key": KEY}
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"models": EXPECTED_MODELS})
        self.assertEqual(self.upstream_authorization(), f"Bearer {KEY}")
        self.assertIsNone(self.row())

    def test_models_route_with_neither_key_is_400(self):
        response = self.client.get(MODELS_ROUTE)

        self.assert_error(response, 400, "Save your key first.")
        self.assertEqual(self.upstream, [])

        signed_in = self.client.get(MODELS_ROUTE, headers=self.auth_headers())
        self.assert_error(signed_in, 400, "Save your key first.")

    def test_models_route_prefers_the_header_key(self):
        self.seed_row()

        response = self.client.get(
            MODELS_ROUTE,
            headers=self.auth_headers(**{"X-OpenRouter-Key": NEW_KEY}),
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.upstream_authorization(), f"Bearer {NEW_KEY}")

    def test_put_without_a_secret_is_503(self):
        self.set_settings(
            openrouter_base_url=BASE_URL,
            openrouter_model="openrouter/free",
        )

        response = self.client.put(
            KEY_ROUTE, json={"key": KEY}, headers=self.auth_headers()
        )

        self.assert_error(
            response, 503, "Saving keys is not set up on this server."
        )
        self.assertIsNone(self.row())

        # A row that is already saved cannot be opened without the secret:
        # GET reports it and a models read refuses with the same 503.
        store.save_user_key(
            self.mongo_db,
            JOURNAL_ID,
            key_enc="v1.abc",
            hint="…ab12",
            model="paid/model",
        )
        status = self.client.get(KEY_ROUTE, headers=self.auth_headers())
        self.assertTrue(status.json()["unreadable"])
        models = self.client.get(MODELS_ROUTE, headers=self.auth_headers())
        self.assert_error(
            models, 503, "Saving keys is not set up on this server."
        )

    def test_the_model_list_is_trimmed_and_free_models_come_first(self):
        response = self.client.get(
            MODELS_ROUTE, headers={"X-OpenRouter-Key": KEY}
        )

        self.assertEqual(response.status_code, 200)
        models = response.json()["models"]
        self.assertEqual(models, EXPECTED_MODELS)
        self.assertNotIn("batch/model:batch", [model["id"] for model in models])
        self.assertEqual(
            [model["id"] for model in models],
            [model["id"] for model in EXPECTED_MODELS],
        )
        self.assertTrue(all(set(model) == {"id", "name", "free"} for model in models))


if __name__ == "__main__":
    unittest.main()
