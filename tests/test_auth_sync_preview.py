#!/usr/bin/env python3
"""Sync preview: the five states and the pure merge/goal rules.

Preview never writes. It reports entry counts and calorie goals for the device
journal and the derived account journal so the browser can offer claim, combine,
or use-account. The merge rules keep every row and skip only an exact entry id;
similar-looking rows are never compared.

Run them with:  python -m unittest discover -s tests -p "test_auth_sync_preview.py" -v
"""

import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from app.auth.firebase import AuthIdentity, InvalidAuthToken
from app.journal import store, sync

try:
    import mongomock  # noqa: F401 - ensures the API test dependencies exist
    from fastapi.testclient import TestClient  # noqa: F401

    from tests.test_server_api import ApiTestCase
except Exception as error:  # pragma: no cover - only without the API dependencies
    TestClient = None
    ApiTestCase = unittest.TestCase
    SKIP_REASON = f"API dependencies are unavailable: {error}"
else:
    SKIP_REASON = ""

DEVICE_ID = "a" * 32
TOKENS = {"user-1": "valid-token-1", "user-2": "valid-token-2"}


def row(entry_id, name="Roti"):
    return {"id": entry_id, "name": name, "calories": 100}


class FakeVerifier:
    """Map a bearer token to a verified UID; tokens deliberately differ."""

    def verify(self, token):
        for uid, valid in TOKENS.items():
            if token == valid:
                return AuthIdentity(
                    uid=uid, email=f"{uid}@example.com", name=uid.title()
                )
        raise InvalidAuthToken("The token was not accepted.")


class TestPureSyncRules(unittest.TestCase):
    def test_merge_preserves_ids_and_keeps_similar_named_rows(self):
        target = [{"id": "same", "name": "Roti"}, {"id": "target", "name": "Dal"}]
        source = [{"id": "same", "name": "Roti"}, {"id": "source", "name": "Roti"}]
        self.assertEqual(
            [entry["id"] for entry in sync.merge_entries(target, source)],
            ["same", "target", "source"],
        )

    def test_merge_keeps_target_order_then_unseen_source_rows(self):
        target = [{"id": "t1"}, {"id": "t2"}]
        source = [{"id": "s1"}, {"id": "t2"}, {"id": "s2"}]
        self.assertEqual(
            [entry["id"] for entry in sync.merge_entries(target, source)],
            ["t1", "t2", "s1", "s2"],
        )

    def test_merge_never_compares_names_or_mutates_its_inputs(self):
        target = [{"id": "t1", "name": "Roti"}]
        source = [{"id": "s1", "name": "Roti"}]
        merged = sync.merge_entries(target, source)
        self.assertEqual([entry["id"] for entry in merged], ["t1", "s1"])
        self.assertEqual(target, [{"id": "t1", "name": "Roti"}])
        self.assertEqual(source, [{"id": "s1", "name": "Roti"}])

    def test_claim_device_uses_the_source_goal_even_with_an_empty_target(self):
        target = {"calorie_goal": 2500, "entries": []}
        source = {"calorie_goal": 2200, "entries": [row("d1")]}
        self.assertEqual(sync.goal_for("claim_device", target, source), 2200)

    def test_combine_retains_the_target_goal(self):
        target = {"calorie_goal": 2000, "entries": [row("a1")]}
        source = {"calorie_goal": 2200, "entries": [row("d1")]}
        self.assertEqual(sync.goal_for("combine", target, source), 2000)

    def test_use_account_keeps_the_target_goal_or_the_store_default(self):
        self.assertEqual(
            sync.goal_for(
                "use_account",
                {"calorie_goal": 1800, "entries": []},
                {"calorie_goal": 2200, "entries": []},
            ),
            1800,
        )
        self.assertEqual(
            sync.goal_for("use_account", None, {"calorie_goal": 2200}),
            store.DEFAULT_GOAL,
        )

    def test_state_calculation_covers_every_non_claim_status(self):
        cases = (
            (0, 0, "empty", True),
            (0, 3, "use_account", True),
            (4, 0, "claim_device", False),
            (4, 3, "combine_required", None),
        )
        for device_count, account_count, status, flag in cases:
            with self.subTest(status=status):
                self.assertEqual(
                    sync.state_for(device_count, account_count), (status, flag)
                )


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class SyncPreviewApiTestCase(ApiTestCase):
    def setUp(self):
        super().setUp()
        # Journal routes only need a verifier on app state; no live Firebase.
        self.app.state.auth_verifier = FakeVerifier()

    def auth_headers(self, uid="user-1", *, token=None, journal_id=DEVICE_ID):
        bearer = token if token is not None else TOKENS[uid]
        return {
            "Authorization": f"Bearer {bearer}",
            "X-Journal-Id": journal_id,
        }

    def seed(self, journal_id, *, count=0, goal=store.DEFAULT_GOAL,
             claimed_by=None):
        document = {
            "_id": journal_id,
            "calorie_goal": goal,
            "rev": 1,
            "updated_at": datetime.now(timezone.utc),
            "entries": [row(f"{journal_id}-{index}") for index in range(count)],
        }
        if claimed_by is not None:
            document["claimed_by_uid"] = claimed_by
            document["claimed_at"] = datetime.now(timezone.utc)
        self.mongo_db[store.COLLECTION].insert_one(document)

    def seed_device(self, *, count=0, **kwargs):
        self.seed(DEVICE_ID, count=count, **kwargs)

    def seed_account(self, uid="user-1", *, count=0, **kwargs):
        self.seed(f"account:{uid}", count=count, **kwargs)

    def raw(self, journal_id):
        return self.mongo_db[store.COLLECTION].find_one({"_id": journal_id})

    def post_preview(self, **kwargs):
        return self.client.post(
            "/api/auth/sync-preview", json={}, headers=self.auth_headers(**kwargs)
        )


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestSyncPreviewStates(SyncPreviewApiTestCase):
    def test_both_empty_uses_an_empty_account_and_returns_to_the_device(self):
        response = self.post_preview()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            response.json(),
            {
                "status": "empty",
                "device": {"entries": 0, "calorie_goal": store.DEFAULT_GOAL},
                "account": {"entries": 0, "calorie_goal": store.DEFAULT_GOAL},
                "return_to_device_on_signout": True,
            },
        )

    def test_device_only_offers_claim_with_the_device_goal(self):
        self.seed_device(count=6, goal=2200)
        preview = self.post_preview().json()
        self.assertEqual(preview["status"], "claim_device")
        self.assertEqual(preview["device"], {"entries": 6, "calorie_goal": 2200})
        self.assertEqual(
            preview["account"],
            {"entries": 0, "calorie_goal": store.DEFAULT_GOAL},
        )
        self.assertIs(preview["return_to_device_on_signout"], False)

    def test_claim_is_offered_even_when_an_empty_account_document_exists(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=0, goal=2500)
        preview = self.post_preview().json()
        self.assertEqual(preview["status"], "claim_device")
        self.assertEqual(preview["account"], {"entries": 0, "calorie_goal": 2500})
        self.assertEqual(preview["device"]["calorie_goal"], 2200)
        self.assertIs(preview["return_to_device_on_signout"], False)

    def test_empty_device_uses_the_account_journal(self):
        self.seed_account(count=24, goal=2100)
        preview = self.post_preview().json()
        self.assertEqual(preview["status"], "use_account")
        self.assertEqual(preview["device"], {"entries": 0, "calorie_goal": 2000})
        self.assertEqual(preview["account"], {"entries": 24, "calorie_goal": 2100})
        self.assertIs(preview["return_to_device_on_signout"], True)

    def test_collision_requires_choice_and_exposes_both_goals(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)
        preview = self.post_preview().json()
        self.assertEqual(preview["status"], "combine_required")
        self.assertEqual(preview["device"], {"entries": 6, "calorie_goal": 2200})
        self.assertEqual(preview["account"], {"entries": 24, "calorie_goal": 2000})
        # Nullable exactly while the choice is still open.
        self.assertIsNone(preview["return_to_device_on_signout"])

    def test_same_uid_consumed_source_is_already_completed(self):
        self.seed_device(count=6, goal=2200, claimed_by="user-1")
        self.seed_account(count=3, goal=1800)
        preview = self.post_preview().json()
        self.assertEqual(preview["status"], "already_completed")
        self.assertEqual(preview["device"], {"entries": 6, "calorie_goal": 2200})
        self.assertEqual(preview["account"], {"entries": 3, "calorie_goal": 1800})
        self.assertIs(preview["return_to_device_on_signout"], False)

    def test_counts_are_integers_not_entry_lists(self):
        self.seed_device(count=2)
        self.seed_account(count=3)
        preview = self.post_preview().json()
        for side in ("device", "account"):
            self.assertIsInstance(preview[side]["entries"], int)
            self.assertIsInstance(preview[side]["calorie_goal"], int)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestSyncPreviewIsReadOnly(SyncPreviewApiTestCase):
    def test_preview_never_creates_a_missing_journal(self):
        response = self.post_preview()
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(self.raw(DEVICE_ID))
        self.assertIsNone(self.raw("account:user-1"))

    def test_preview_function_reads_both_journals_without_writing(self):
        self.seed_device(count=2)
        self.seed_account(count=3)
        before_device = self.raw(DEVICE_ID)
        before_account = self.raw("account:user-1")

        summary = sync.preview(
            self.mongo_db, AuthIdentity(uid="user-1"), DEVICE_ID
        )

        self.assertEqual(summary.status, "combine_required")
        self.assertEqual(
            summary.payload()["device"], {"entries": 2, "calorie_goal": 2000}
        )
        self.assertEqual(
            summary.payload()["account"], {"entries": 3, "calorie_goal": 2000}
        )
        self.assertEqual(self.raw(DEVICE_ID), before_device)
        self.assertEqual(self.raw("account:user-1"), before_account)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestSyncPreviewRejections(SyncPreviewApiTestCase):
    def test_another_uids_consumed_source_is_409_with_the_error_envelope(self):
        self.seed_device(count=6, claimed_by="user-2")
        before_device = self.raw(DEVICE_ID)
        before_account = self.raw("account:user-1")

        response = self.post_preview()

        self.assertEqual(response.status_code, 409)
        self.assertTrue(
            response.headers["content-type"].startswith("application/json")
        )
        self.assertEqual(set(response.json()), {"error"})
        self.assertIsInstance(response.json()["error"], str)
        # A refusal never touches either journal.
        self.assertEqual(self.raw(DEVICE_ID), before_device)
        self.assertEqual(self.raw("account:user-1"), before_account)

    def test_missing_bearer_is_401(self):
        response = self.client.post(
            "/api/auth/sync-preview",
            json={},
            headers={"X-Journal-Id": DEVICE_ID},
        )
        self.assertEqual(response.status_code, 401)
        self.assertIn("error", response.json())

    def test_invalid_bearer_never_becomes_anonymous(self):
        self.seed_device(count=1)
        response = self.post_preview(token="expired-or-revoked")
        self.assertEqual(response.status_code, 401)
        self.assertEqual(set(response.json()), {"error"})

    def test_valid_bearer_without_a_journal_id_is_400(self):
        response = self.client.post(
            "/api/auth/sync-preview",
            json={},
            headers={"Authorization": f"Bearer {TOKENS['user-1']}"},
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("X-Journal-Id", response.json()["error"])

    def test_malformed_journal_id_is_400(self):
        response = self.post_preview(journal_id="account:user-1")
        self.assertEqual(response.status_code, 400)
        self.assertIn("X-Journal-Id", response.json()["error"])

    def test_preview_requires_a_json_object_body(self):
        headers = self.auth_headers()
        no_content_type = self.client.post(
            "/api/auth/sync-preview", headers=headers
        )
        self.assertEqual(no_content_type.status_code, 415)
        self.assertEqual(no_content_type.json(), {
            "error": "Content-Type must be application/json"
        })


if __name__ == "__main__":
    unittest.main()
