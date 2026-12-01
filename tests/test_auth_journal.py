#!/usr/bin/env python3
"""Account-aware journal CRUD and the consumed-device guard.

A verified Bearer token selects the server-derived ``account:<uid>`` journal;
the client can never name that id. Anonymous requests keep the validated
``X-Journal-Id`` path, except that a device journal already consumed by an
account is refused with 410. Demo mode ignores Bearer identity entirely.

Run them with:  python -m unittest discover -s tests -p "test_auth_journal.py" -v
"""

import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

try:
    import mongomock  # noqa: F401 - ensures the API test dependencies exist
    from fastapi.testclient import TestClient  # noqa: F401

    from app.auth.firebase import AuthIdentity, InvalidAuthToken
    from app.journal import store
    from tests.test_server_api import ApiTestCase
except Exception as error:  # pragma: no cover - only without the API dependencies
    TestClient = None
    ApiTestCase = unittest.TestCase
    SKIP_REASON = f"API dependencies are unavailable: {error}"
else:
    SKIP_REASON = ""

DEVICE_ID = "a" * 32
OTHER_DEVICE_ID = "b" * 32
TOKENS = {"user-1": "valid-token-1", "user-2": "valid-token-2"}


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
class AuthJournalTestCase(ApiTestCase):
    def setUp(self):
        super().setUp()
        # Journal routes only need a verifier on app state; the lifespan does
        # not build a real Firebase app for these tests.
        self.app.state.auth_verifier = FakeVerifier()

    def auth_headers(self, uid, *, token=None, **extra):
        bearer = token if token is not None else TOKENS.get(uid, uid)
        return {
            "Authorization": f"Bearer {bearer}",
            "X-Journal-Id": DEVICE_ID,
            **extra,
        }

    def device_headers(self, **extra):
        return {"X-Journal-Id": DEVICE_ID, **extra}

    def account_raw(self, uid):
        return self.mongo_db[store.COLLECTION].find_one({"_id": f"account:{uid}"})

    def device_raw(self):
        return self.mongo_db[store.COLLECTION].find_one({"_id": DEVICE_ID})

    def post_entry(self, name, headers):
        return self.client.post(
            "/api/journal/entries",
            json={"entries": [self.entry(name=name)]},
            headers=headers,
        )

    def claim_device(self, uid="user-1", name="Device meal"):
        self.mongo_db[store.COLLECTION].insert_one({
            "_id": DEVICE_ID,
            "calorie_goal": 2000,
            "rev": 1,
            "updated_at": datetime.now(timezone.utc),
            "entries": [{
                "id": "dev-entry", "name": name, "portion": "",
                "calories": 100, "protein": 0, "carbs": 0, "fat": 0,
                "meal": "lunch", "date": "2026-12-01",
            }],
            "claimed_by_uid": uid,
            "claimed_at": datetime.now(timezone.utc),
        })


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAccountJournalIsolation(AuthJournalTestCase):
    def test_bearer_identity_selects_server_derived_account_journal(self):
        response = self.client.post(
            "/api/journal/entries",
            headers=self.auth_headers("user-1"),
            json={"entries": [self.entry(name="Account meal")]},
        )
        self.assertEqual(response.status_code, 200)
        stored = self.mongo_db.journals.find_one({"_id": "account:user-1"})
        self.assertEqual(stored["entries"][0]["name"], "Account meal")
        self.assertIsNone(self.mongo_db.journals.find_one({"_id": "a" * 32}))

    def test_account_crud_round_trip_stays_in_the_account_journal(self):
        headers = self.auth_headers("user-1")
        empty = self.client.get("/api/journal", headers=headers)
        self.assertEqual(empty.status_code, 200)
        self.assertEqual(empty.json()["entries"], [])

        created = self.post_entry("Account meal", headers)
        self.assertEqual(created.status_code, 200)
        entry_id = created.json()["entries"][0]["id"]
        self.assertEqual(self.account_raw("user-1")["entries"][0]["name"], "Account meal")
        self.assertIsNone(self.device_raw())

        goal = self.client.post(
            "/api/journal/goal", json={"calorie_goal": 2150}, headers=headers
        )
        self.assertEqual(goal.json()["calorie_goal"], 2150)

        self.assertEqual(
            self.client.get("/api/journal", headers=headers).json()["entries"][0]["id"],
            entry_id,
        )
        updated = self.client.put(
            f"/api/journal/entries/{entry_id}",
            json={"entries": [self.entry(name="Edited meal")]},
            headers=headers,
        )
        self.assertEqual(updated.json()["entries"][0]["name"], "Edited meal")

        wiped = self.client.delete("/api/journal", headers=headers)
        self.assertEqual(wiped.status_code, 200)
        self.assertIsNone(self.account_raw("user-1"))
        self.assertIsNone(self.device_raw())

    def test_two_accounts_never_see_each_others_entries(self):
        self.post_entry("User one meal", self.auth_headers("user-1"))
        self.post_entry("User two meal", self.auth_headers("user-2"))

        one = self.client.get("/api/journal", headers=self.auth_headers("user-1")).json()
        two = self.client.get("/api/journal", headers=self.auth_headers("user-2")).json()
        self.assertEqual([row["name"] for row in one["entries"]], ["User one meal"])
        self.assertEqual([row["name"] for row in two["entries"]], ["User two meal"])
        self.assertEqual(self.account_raw("user-1")["entries"][0]["name"], "User one meal")
        self.assertEqual(self.account_raw("user-2")["entries"][0]["name"], "User two meal")

    def test_a_valid_device_header_is_ignored_when_identity_is_present(self):
        # Even a *different*, well-formed device id cannot redirect an
        # authenticated request away from its derived account journal.
        headers = self.auth_headers("user-1", **{"X-Journal-Id": OTHER_DEVICE_ID})
        self.post_entry("Only in account", headers)
        self.assertIsNotNone(self.account_raw("user-1"))
        self.assertIsNone(
            self.mongo_db.journals.find_one({"_id": OTHER_DEVICE_ID})
        )
        self.assertIsNone(self.device_raw())

    def test_authenticated_crud_needs_no_device_header(self):
        # Normal account CRUD resolves the journal purely from the verified
        # token; it never depends on a (possibly absent) device X-Journal-Id.
        response = self.client.post(
            "/api/journal/entries",
            json={"entries": [self.entry(name="No device id needed")]},
            headers={"Authorization": f"Bearer {TOKENS['user-1']}"},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            self.account_raw("user-1")["entries"][0]["name"],
            "No device id needed",
        )
        self.assertIsNone(self.device_raw())


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAccountIdIsServerDerivedOnly(AuthJournalTestCase):
    def seed_user_one(self):
        self.post_entry("User one private meal", self.auth_headers("user-1"))

    def test_user_2_cannot_reach_user_1_journal_via_body_query_or_header(self):
        self.seed_user_one()
        private_before = self.account_raw("user-1")

        attacker = self.auth_headers("user-2")
        attempts = [
            # query string
            self.client.get(
                "/api/journal",
                params={"journal_id": "account:user-1", "X-Journal-Id": "account:user-1"},
                headers=attacker,
            ),
            # JSON body extra field
            self.client.post(
                "/api/journal/entries",
                json={"entries": [self.entry(name="Injected")],
                      "journal_id": "account:user-1", "uid": "user-1"},
                headers=attacker,
            ),
            # header
            self.client.post(
                "/api/journal/goal",
                json={"calorie_goal": 9999},
                headers=self.auth_headers("user-2", **{"X-Journal-Id": "account:user-1"}),
            ),
        ]
        for response in attempts:
            self.assertEqual(response.status_code, 200, response.text)

        # user-1's journal is byte-for-byte untouched by any injection attempt.
        self.assertEqual(self.account_raw("user-1"), private_before)
        # Every attacker write landed in the attacker's own derived account.
        self.assertEqual(self.account_raw("user-2")["calorie_goal"], 9999)
        self.assertIn(
            "Injected",
            [row["name"] for row in self.account_raw("user-2")["entries"]],
        )
        # No anonymous device journal was created as a side effect.
        self.assertIsNone(self.device_raw())

    def test_anonymous_request_cannot_name_an_account_journal(self):
        seed = self.post_entry("User one private meal", self.auth_headers("user-1"))
        self.assertEqual(seed.status_code, 200)

        response = self.client.get(
            "/api/journal",
            headers={"X-Journal-Id": "account:user-1"},
        )
        self.assert_error(
            response, 400, "X-Journal-Id must be 32 lowercase hex characters."
        )
        self.assertEqual(self.account_raw("user-1")["entries"][0]["name"],
                         "User one private meal")

    def test_a_raw_uid_in_the_body_never_selects_an_account(self):
        # An anonymous request that stuffs a uid into the body still writes to
        # its own validated device journal, never to any account:<uid> doc.
        response = self.client.post(
            "/api/journal/entries",
            json={"entries": [self.entry(name="Device meal")], "uid": "user-1"},
            headers=self.device_headers(),
        )
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(self.account_raw("user-1"))
        self.assertEqual(self.device_raw()["entries"][0]["name"], "Device meal")


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestInvalidBearerNeverFallsBack(AuthJournalTestCase):
    def test_invalid_bearer_never_falls_back_to_the_anonymous_journal(self):
        self.post_entry("Existing device meal", self.device_headers())
        before = self.device_raw()

        response = self.post_entry(
            "Should not be written",
            self.auth_headers("user-2", token="expired-or-revoked-token"),
        )
        self.assertEqual(response.status_code, 401)
        self.assertIn("error", response.json())
        # No anonymous fallback write; the device journal is unchanged.
        self.assertEqual(self.device_raw(), before)
        self.assertIsNone(self.account_raw("user-2"))

    def test_malformed_bearer_is_401_even_with_a_valid_device_id(self):
        response = self.client.get(
            "/api/journal",
            headers={"Authorization": "Bearer", "X-Journal-Id": DEVICE_ID},
        )
        self.assertEqual(response.status_code, 401)
        self.assertIsNone(self.device_raw())

    def test_verifier_outage_is_503_not_anonymous(self):
        class Outage:
            def verify(self, token):
                from app.auth.firebase import AuthServiceUnavailable
                raise AuthServiceUnavailable("down")

        self.app.state.auth_verifier = Outage()
        response = self.client.get(
            "/api/journal", headers=self.auth_headers("user-1")
        )
        self.assertEqual(response.status_code, 503)
        self.assertIsNone(self.device_raw())


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestDemoIgnoresIdentity(AuthJournalTestCase):
    def test_demo_override_ignores_a_verified_bearer_identity(self):
        self.app.state.journal_id_override = store.DEFAULT_JOURNAL_ID
        response = self.post_entry("Demo meal", self.auth_headers("user-1"))
        self.assertEqual(response.status_code, 200)

        demo = self.mongo_db.journals.find_one({"_id": store.DEFAULT_JOURNAL_ID})
        self.assertEqual(demo["entries"][0]["name"], "Demo meal")
        self.assertIsNone(self.account_raw("user-1"))
        self.assertIsNone(self.device_raw())
        self.assertEqual(
            self.client.get(
                "/api/journal", headers=self.auth_headers("user-1")
            ).json()["entries"][0]["name"],
            "Demo meal",
        )

    def test_demo_override_ignores_an_invalid_bearer_identity(self):
        self.app.state.journal_id_override = store.DEFAULT_JOURNAL_ID
        response = self.post_entry(
            "Demo meal", self.auth_headers("user-1", token="garbage")
        )
        self.assertEqual(response.status_code, 200)
        self.assertIsNotNone(
            self.mongo_db.journals.find_one({"_id": store.DEFAULT_JOURNAL_ID})
        )


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestConsumedJournalApi(AuthJournalTestCase):
    def test_anonymous_read_of_a_consumed_journal_is_410(self):
        self.claim_device()
        response = self.client.get("/api/journal", headers=self.device_headers())
        self.assertEqual(response.status_code, 410)
        self.assertEqual(set(response.json()), {"error"})
        self.assertIsInstance(response.json()["error"], str)

    def test_anonymous_write_of_a_consumed_journal_is_410(self):
        self.claim_device()
        before = self.device_raw()
        response = self.post_entry("Should not be added", self.device_headers())
        self.assertEqual(response.status_code, 410)
        self.assertEqual(self.device_raw(), before)

    def test_anonymous_goal_write_of_a_consumed_journal_is_410(self):
        self.claim_device()
        response = self.client.post(
            "/api/journal/goal",
            json={"calorie_goal": 1800},
            headers=self.device_headers(),
        )
        self.assertEqual(response.status_code, 410)
        self.assertEqual(self.device_raw()["calorie_goal"], 2000)

    def test_anonymous_delete_of_a_consumed_journal_is_410(self):
        self.claim_device()
        response = self.client.delete("/api/journal", headers=self.device_headers())
        self.assertEqual(response.status_code, 410)
        self.assertIsNotNone(self.device_raw())

    def test_consumed_journal_410_uses_the_json_error_envelope(self):
        self.claim_device()
        for response in (
            self.client.get("/api/journal", headers=self.device_headers()),
            self.post_entry("Nope", self.device_headers()),
        ):
            with self.subTest(response=response.text):
                self.assertEqual(response.status_code, 410)
                self.assertTrue(
                    response.headers["content-type"].startswith("application/json")
                )
                self.assertIn("error", response.json())

    def test_an_authenticated_account_path_is_not_affected_by_a_consumed_device(self):
        self.claim_device()
        # The account journal id is different from the consumed device id, so
        # the guard must not leak into normal authenticated reads.
        response = self.client.get(
            "/api/journal", headers=self.auth_headers("user-1")
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["entries"], [])
        self.assertIsNotNone(self.device_raw())


if __name__ == "__main__":
    unittest.main()
