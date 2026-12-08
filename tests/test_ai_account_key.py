#!/usr/bin/env python3
"""AI calls run on the account key and the model chosen for it.

A signed-in request opens the sealed row for its account journal and sends that
key and model to the provider. The account row wins over a key the tab sends,
a model header only applies when no saved model exists, an unreadable row falls
back to the deployment key, and a local provider ignores every header. These
tests pin the upstream ``authorization`` header and JSON ``model`` for each
case, plus the free-tries ledger and the two 400s.

Run them with:  python -m unittest tests.test_ai_account_key -v
"""

import base64
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

try:
    import httpx
    import mongomock  # noqa: F401 - ensures the API test dependencies exist
    from fastapi.testclient import TestClient  # noqa: F401

    from app.auth.firebase import AuthIdentity, InvalidAuthToken
    from app.journal import store, usage
    from app.services import keyvault
    from app.web import dependencies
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
DEPLOYMENT_KEY = "sk-or-v1-deployment"
DEPLOYMENT_MODEL = "deployment/model"
ACCOUNT_KEY = "sk-or-v1-account123456"
TAB_KEY = "sk-or-v1-tab123456"
TOKENS = {"user-1": "valid-token-1"}
JOURNAL_ID = "account:user-1"

CATALOGUE = {
    "data": [
        {
            "id": "openrouter/free",
            "name": "OpenRouter Free",
            "pricing": {"prompt": "0", "completion": "0"},
        }
    ]
}


class FakeVerifier:
    """A test-only verifier: a bearer token maps to one verified UID.

    The token deliberately differs from the UID so a passing test proves the
    journal id came from the verified identity, not from the request.
    """

    def verify(self, token):
        for uid, valid in TOKENS.items():
            if token == valid:
                return AuthIdentity(
                    uid=uid, email=f"{uid}@example.com", name=uid.title()
                )
        raise InvalidAuthToken("The token was not accepted.")


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class AccountKeyTestCase(ApiTestCase):
    """A fake verifier, a fixed sealing secret, and a recording provider."""

    def setUp(self):
        self.upstream = []
        self.http_transport = httpx.MockTransport(self.handle)
        self.retry_delays = (0.0, 0.0)
        super().setUp()
        self.app.state.auth_verifier = FakeVerifier()
        self.set_settings(
            user_key_secret=SECRET,
            openrouter_api_key=DEPLOYMENT_KEY,
            openrouter_base_url=BASE_URL,
            openrouter_model=DEPLOYMENT_MODEL,
        )

    def handle(self, request):
        self.upstream.append(request)
        if request.url.path.endswith("/models/user"):
            return httpx.Response(200, json=CATALOGUE)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": json.dumps({"items": [{
                "name": "Dal", "portion": "1 bowl", "calories": 150,
                "protein": 9, "carbs": 20, "fat": 4,
            }]})}}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 4},
        })

    def auth_headers(self, **extra):
        return {"Authorization": f"Bearer {TOKENS['user-1']}", **extra}

    def seed_row(self, key=ACCOUNT_KEY, model="account/model", secret=SECRET):
        store.save_user_key(
            self.mongo_db,
            JOURNAL_ID,
            key_enc=keyvault.seal(secret, JOURNAL_ID, key),
            hint=f"…{key[-4:]}",
            model=model,
        )

    def parse(self, headers=None):
        return self.client.post(
            "/api/parse", json={"text": "dal"}, headers=headers or {}
        )

    def upstream_authorization(self):
        return self.upstream[-1].headers["authorization"]

    def upstream_model(self):
        return json.loads(self.upstream[-1].content)["model"]

    def assert_chat_call(self, authorization, model):
        self.assertEqual(self.upstream[-1].url.path, "/api/v1/chat/completions")
        self.assertEqual(self.upstream_authorization(), f"Bearer {authorization}")
        self.assertEqual(self.upstream_model(), model)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAccountKeyAndModel(AccountKeyTestCase):
    def test_account_key_and_model_reach_the_provider(self):
        self.seed_row()

        response = self.parse(self.auth_headers())

        self.assertEqual(response.status_code, 200)
        self.assert_chat_call(ACCOUNT_KEY, "account/model")

    def test_the_account_key_wins_over_a_tab_key(self):
        self.seed_row()

        response = self.parse(self.auth_headers(**{
            "X-OpenRouter-Key": TAB_KEY,
            "X-OpenRouter-Model": "tab/model",
        }))

        self.assertEqual(response.status_code, 200)
        self.assert_chat_call(ACCOUNT_KEY, "account/model")

    def test_a_model_header_without_an_own_key_is_ignored(self):
        response = self.parse({
            "X-Journal-Id": store.DEFAULT_JOURNAL_ID,
            "X-OpenRouter-Model": "tab/model",
        })

        self.assertEqual(response.status_code, 200)
        self.assert_chat_call(DEPLOYMENT_KEY, DEPLOYMENT_MODEL)

    def test_a_model_header_applies_with_a_tab_key(self):
        response = self.parse({
            "X-OpenRouter-Key": TAB_KEY,
            "X-OpenRouter-Model": "tab/model",
        })

        self.assertEqual(response.status_code, 200)
        self.assert_chat_call(TAB_KEY, "tab/model")

    def test_an_empty_account_model_falls_back_to_the_model_header(self):
        self.seed_row(model="")

        response = self.parse(self.auth_headers(**{
            "X-OpenRouter-Model": "tab/model",
        }))

        self.assertEqual(response.status_code, 200)
        self.assert_chat_call(ACCOUNT_KEY, "tab/model")

    def test_an_unreadable_account_key_falls_back_to_deployment(self):
        self.seed_row()
        self.set_settings(
            user_key_secret=OTHER_SECRET,
            openrouter_api_key=DEPLOYMENT_KEY,
            openrouter_base_url=BASE_URL,
            openrouter_model=DEPLOYMENT_MODEL,
        )

        with mock.patch.object(dependencies.LOGGER, "warning") as warning:
            response = self.parse(self.auth_headers())

        self.assertEqual(response.status_code, 200)
        self.assert_chat_call(DEPLOYMENT_KEY, DEPLOYMENT_MODEL)
        self.assertEqual(warning.call_count, 1)
        self.assertEqual(
            warning.call_args.args,
            ("event=user_key_unreadable feature=ai_request",),
        )

    def test_a_damaged_account_row_falls_back_to_deployment(self):
        # A row without a sealed blob or hint must not turn into a 500.
        self.mongo_db[store.USER_KEYS_COLLECTION].insert_one(
            {"_id": JOURNAL_ID, "model": "account/model"}
        )

        response = self.parse(self.auth_headers())

        self.assertEqual(response.status_code, 200)
        self.assert_chat_call(DEPLOYMENT_KEY, DEPLOYMENT_MODEL)

    def test_an_account_key_skips_the_free_tries_ration(self):
        self.seed_row()
        self.set_settings(
            user_key_secret=SECRET,
            openrouter_api_key=DEPLOYMENT_KEY,
            openrouter_free_tries=3,
            openrouter_free_daily_cap=45,
            openrouter_base_url=BASE_URL,
            openrouter_model=DEPLOYMENT_MODEL,
        )

        response = self.parse(self.auth_headers())

        self.assertEqual(response.status_code, 200)
        # The response model always carries the field; only a reserved try sets
        # it to a number. No try was reserved, so it stays null.
        self.assertIsNone(response.json()["meta"]["free_tries_left"])
        self.assertIsNone(self.mongo_db[usage.COLLECTION].find_one())
        self.assert_chat_call(ACCOUNT_KEY, "account/model")

    def test_a_local_provider_ignores_every_header(self):
        self.seed_row()
        self.set_settings(
            llm_provider="local",
            llm_api_key="local-key",
            llm_base_url=BASE_URL,
            llm_model="local/model",
            user_key_secret=SECRET,
        )

        with mock.patch.object(dependencies.store, "load_user_key") as load:
            response = self.parse(self.auth_headers(**{
                "X-OpenRouter-Key": TAB_KEY,
                "X-OpenRouter-Model": "tab/model",
            }))

        self.assertEqual(response.status_code, 200)
        self.assert_chat_call("local-key", "local/model")
        load.assert_not_called()

    def test_a_bad_model_header_is_400(self):
        response = self.parse({
            "X-OpenRouter-Key": TAB_KEY,
            "X-OpenRouter-Model": "not a model!",
        })

        self.assert_error(response, 400, "That model name does not look valid.")
        self.assertEqual(self.upstream, [])

    def test_a_bad_key_header_is_still_400(self):
        response = self.parse({"X-OpenRouter-Key": "short"})

        self.assert_error(response, 400, "That OpenRouter key does not look valid")
        self.assertEqual(self.upstream, [])


if __name__ == "__main__":
    unittest.main()
