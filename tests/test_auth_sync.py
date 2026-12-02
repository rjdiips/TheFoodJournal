#!/usr/bin/env python3
"""Transactional sync resolution: claim, combine, use-account, and idempotence.

The server recomputes the true state inside a transaction and applies the chosen
action. Claim/combine copy device rows into the account journal (preserving entry
ids), keep the right goal, advance both revisions, and mark the source consumed —
all atomically. A retry after an unknown commit checks the source marker first, so
an already-committed merge is never copied twice. ``use_account`` writes nothing.

Run them with:  python -m unittest discover -s tests -p "test_auth_sync.py" -v
"""

import copy
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from app.auth.firebase import AuthIdentity, InvalidAuthToken
from app.journal import store, sync
from app.journal.transactions import SyncTransactions
from pymongo.errors import ConnectionFailure, PyMongoError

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


# --------------------------------------------------------------- test runners
# Production uses SyncTransactions (a real session + with_transaction). These
# in-memory runners let mongomock exercise commit, abort, retry, and unknown
# commit results without a replica set. They never weaken production behaviour.


class InMemoryTransactions:
    """Commit immediately; supply a fixed session (None by default)."""

    def __init__(self, session=None):
        self.session = session

    def run(self, db, operation):
        return operation(self.session)


def _snapshot(db):
    return [copy.deepcopy(doc) for doc in db[store.COLLECTION].find()]


def _restore(db, snapshot):
    collection = db[store.COLLECTION]
    collection.delete_many({})
    for doc in snapshot:
        collection.insert_one(doc)


class AbortingTransactions:
    """Run the operation, then roll it back and report a transient failure."""

    def run(self, db, operation):
        snapshot = _snapshot(db)
        try:
            operation(None)
        finally:
            _restore(db, snapshot)
        raise store.StoreBusy("The journal is busy; try again.")


class UnknownResultTransactions:
    """The first attempt committed but its result was unknown; retry it."""

    def run(self, db, operation):
        operation(None)  # actually committed
        return operation(None)  # client retry must be idempotent


class ConflictRetryTransactions:
    """Abort the first attempt, land a concurrent write, then retry fresh."""

    def __init__(self, between):
        self.between = between
        self.attempts = 0

    def run(self, db, operation):
        snapshot = _snapshot(db)
        self.attempts += 1
        try:
            operation(None)  # first attempt, about to be rolled back
        except Exception:  # noqa: BLE001 - the abort is the point
            pass
        _restore(db, snapshot)
        self.between(db)  # a competing anonymous write lands here
        self.attempts += 1
        return operation(None)  # retry sees a fresh snapshot


class _RecordingCollection:
    """Capture the ``session`` keyword each store call receives."""

    def __init__(self, inner):
        self._inner = inner
        self.calls = []

    def _run(self, name, *args, **kwargs):
        self.calls.append((name, kwargs.get("session", "MISSING")))
        kwargs.pop("session", None)  # mongomock need not interpret a sentinel
        return getattr(self._inner, name)(*args, **kwargs)

    def find_one(self, *args, **kwargs):
        return self._run("find_one", *args, **kwargs)

    def insert_one(self, *args, **kwargs):
        return self._run("insert_one", *args, **kwargs)

    def replace_one(self, *args, **kwargs):
        return self._run("replace_one", *args, **kwargs)

    def delete_one(self, *args, **kwargs):
        return self._run("delete_one", *args, **kwargs)


class _RecordingDB:
    def __init__(self, inner):
        self.collection = _RecordingCollection(inner[store.COLLECTION])

    def __getitem__(self, name):
        return self.collection

    @property
    def calls(self):
        return self.collection.calls


# ------------------------------------------------------------------ API base


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class SyncResolveTestCase(ApiTestCase):
    def setUp(self):
        super().setUp()
        self.app.state.auth_verifier = FakeVerifier()
        self.app.state.sync_transactions = InMemoryTransactions()

    def auth_headers(self, uid="user-1", *, token=None, journal_id=DEVICE_ID):
        bearer = token if token is not None else TOKENS[uid]
        return {
            "Authorization": f"Bearer {bearer}",
            "X-Journal-Id": journal_id,
        }

    def seed(self, journal_id, *, count=0, goal=store.DEFAULT_GOAL,
             claimed_by=None, rev=1):
        document = {
            "_id": journal_id,
            "calorie_goal": goal,
            "rev": rev,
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

    def device_raw(self):
        return self.raw(DEVICE_ID)

    def account_raw(self, uid="user-1"):
        return self.raw(f"account:{uid}")

    def post_sync(self, uid="user-1", action="combine", *, token=None,
                  journal_id=DEVICE_ID, extra_body=None, headers_extra=None):
        body = {"action": action}
        if extra_body:
            body.update(extra_body)
        headers = self.auth_headers(uid, token=token, journal_id=journal_id)
        if headers_extra:
            headers.update(headers_extra)
        return self.client.post("/api/auth/sync", json=body, headers=headers)

    def resolve(self, uid, action):
        response = self.post_sync(uid, action)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestSyncResolutions(SyncResolveTestCase):
    def test_combine_is_atomic_and_repeat_returns_same_document(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)
        first = self.resolve("user-1", "combine")
        second = self.resolve("user-1", "combine")
        self.assertEqual(first["resolution"], "combined")
        self.assertEqual(second["resolution"], "already_completed")
        self.assertEqual(len(second["document"]["entries"]), 30)
        self.assertEqual(second["document"]["calorie_goal"], 2000)

    def test_first_claim_adopts_source_goal_and_rows(self):
        self.seed_device(count=6, goal=2200)
        result = self.resolve("user-1", "claim_device")
        self.assertEqual(result["resolution"], "device_claimed")
        self.assertIs(result["return_to_device_on_signout"], False)
        self.assertEqual(len(result["document"]["entries"]), 6)
        self.assertEqual(result["document"]["calorie_goal"], 2200)
        account = self.account_raw()
        self.assertEqual(len(account["entries"]), 6)
        self.assertEqual(account["calorie_goal"], 2200)
        self.assertEqual(self.device_raw()["claimed_by_uid"], "user-1")

    def test_claim_takes_source_goal_even_with_an_empty_account_document(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=0, goal=2500)
        result = self.resolve("user-1", "claim_device")
        self.assertEqual(result["document"]["calorie_goal"], 2200)
        self.assertEqual(len(result["document"]["entries"]), 6)

    def test_combine_preserves_entry_ids_and_keeps_similar_rows(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)
        device_ids = [e["id"] for e in self.device_raw()["entries"]]
        result = self.resolve("user-1", "combine")
        merged_ids = [e["id"] for e in result["document"]["entries"]]
        for identifier in device_ids:
            self.assertIn(identifier, merged_ids)
        self.assertEqual(len(merged_ids), 30)
        self.assertEqual(len(set(merged_ids)), 30)

    def test_use_account_changes_nothing_and_returns_to_device(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)
        before_device = self.device_raw()
        before_account = self.account_raw()
        result = self.resolve("user-1", "use_account")
        self.assertEqual(result["resolution"], "account_selected")
        self.assertIs(result["return_to_device_on_signout"], True)
        self.assertEqual(len(result["document"]["entries"]), 24)
        self.assertEqual(result["document"]["calorie_goal"], 2000)
        self.assertEqual(self.device_raw(), before_device)
        self.assertEqual(self.account_raw(), before_account)
        self.assertNotIn("claimed_by_uid", self.device_raw())

    def test_use_account_resolves_the_empty_state_without_writing(self):
        result = self.resolve("user-1", "use_account")
        self.assertEqual(result["resolution"], "account_selected")
        self.assertIs(result["return_to_device_on_signout"], True)
        self.assertEqual(result["document"]["entries"], [])
        self.assertIsNone(self.device_raw())
        self.assertIsNone(self.account_raw())

    def test_already_completed_returns_account_without_copying(self):
        self.seed_device(count=6, goal=2200, claimed_by="user-1")
        self.seed_account(count=3, goal=1800)
        before_account = self.account_raw()
        before_device = self.device_raw()
        result = self.resolve("user-1", "combine")
        self.assertEqual(result["resolution"], "already_completed")
        self.assertIs(result["return_to_device_on_signout"], False)
        self.assertEqual(len(result["document"]["entries"]), 3)
        self.assertEqual(result["document"]["calorie_goal"], 1800)
        self.assertEqual(self.account_raw(), before_account)
        self.assertEqual(self.device_raw(), before_device)

    def test_both_revisions_advance(self):
        self.seed_device(count=6, goal=2200, rev=1)
        self.seed_account(count=24, goal=2000, rev=1)
        self.resolve("user-1", "combine")
        self.assertEqual(self.device_raw()["rev"], 2)
        self.assertEqual(self.account_raw()["rev"], 2)

    def test_claim_then_anonymous_device_read_is_410(self):
        self.seed_device(count=6, goal=2200)
        self.resolve("user-1", "claim_device")
        response = self.client.get(
            "/api/journal", headers={"X-Journal-Id": DEVICE_ID}
        )
        self.assertEqual(response.status_code, 410)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestSyncStaleActions(SyncResolveTestCase):
    def test_stale_claim_when_account_now_has_entries_is_409_with_preview(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)
        before_device = self.device_raw()
        before_account = self.account_raw()
        response = self.post_sync("user-1", "claim_device")
        self.assertEqual(response.status_code, 409)
        body = response.json()
        self.assertIn("error", body)
        self.assertEqual(body["preview"]["status"], "combine_required")
        self.assertEqual(self.device_raw(), before_device)
        self.assertEqual(self.account_raw(), before_account)

    def test_stale_combine_when_only_device_has_entries_is_409(self):
        self.seed_device(count=6, goal=2200)
        response = self.post_sync("user-1", "combine")
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["preview"]["status"], "claim_device")
        self.assertIsNone(self.account_raw())

    def test_use_account_when_claim_is_required_is_409_with_preview(self):
        self.seed_device(count=6, goal=2200)
        before_device = self.device_raw()
        response = self.post_sync("user-1", "use_account")
        self.assertEqual(response.status_code, 409, response.text)
        body = response.json()
        self.assertEqual(body["preview"]["status"], "claim_device")
        self.assertEqual(body["preview"]["device"]["entries"], 6)
        self.assertEqual(body["preview"]["account"]["entries"], 0)
        self.assertEqual(self.device_raw(), before_device)
        self.assertIsNone(self.account_raw())

    def test_cross_uid_consumed_source_is_409_error_envelope(self):
        self.seed_device(count=6, claimed_by="user-2")
        before_device = self.device_raw()
        response = self.post_sync("user-1", "combine")
        self.assertEqual(response.status_code, 409)
        self.assertEqual(set(response.json()), {"error"})
        self.assertEqual(self.device_raw(), before_device)
        self.assertIsNone(self.account_raw())

    def test_unknown_action_value_is_400(self):
        response = self.post_sync("user-1", "not_an_action")
        self.assertEqual(response.status_code, 400)
        self.assertIn("error", response.json())


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestSyncGuards(SyncResolveTestCase):
    def test_missing_bearer_is_401(self):
        response = self.client.post(
            "/api/auth/sync", json={"action": "combine"},
            headers={"X-Journal-Id": DEVICE_ID},
        )
        self.assertEqual(response.status_code, 401)

    def test_valid_bearer_without_journal_id_is_400(self):
        response = self.client.post(
            "/api/auth/sync", json={"action": "combine"},
            headers={"Authorization": f"Bearer {TOKENS['user-1']}"},
        )
        self.assertEqual(response.status_code, 400)

    def test_requires_a_json_object_body(self):
        response = self.client.post(
            "/api/auth/sync", headers=self.auth_headers()
        )
        self.assertEqual(response.status_code, 415)

    def test_cross_origin_write_is_403(self):
        self.seed_device(count=6, goal=2200)
        response = self.post_sync(
            "user-1", "claim_device",
            headers_extra={"Origin": "http://evil.example"},
        )
        self.assertEqual(response.status_code, 403)
        self.assertIsNone(self.account_raw())

    def test_client_supplied_uid_in_body_is_ignored(self):
        self.seed_device(count=6, goal=2200)
        response = self.post_sync(
            "user-1", "claim_device",
            extra_body={"uid": "user-2", "journal_id": "account:user-2"},
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertIsNotNone(self.account_raw("user-1"))
        self.assertIsNone(self.account_raw("user-2"))


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestSessionThreading(SyncResolveTestCase):
    def test_every_store_call_receives_the_same_session(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)
        sentinel = object()
        recording = _RecordingDB(self.mongo_db)
        sync.resolve(
            recording, AuthIdentity(uid="user-1"), DEVICE_ID, "combine",
            transactions=InMemoryTransactions(session=sentinel),
        )
        self.assertTrue(recording.calls)
        for name, passed in recording.calls:
            self.assertIs(passed, sentinel, f"{name} did not receive the session")


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestAbortRetryUnknown(SyncResolveTestCase):
    def identity(self):
        return AuthIdentity(uid="user-1")

    def test_abort_changes_neither_document(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)
        before_device = self.device_raw()
        before_account = self.account_raw()
        with self.assertRaises(store.StoreBusy):
            sync.resolve(
                self.mongo_db, self.identity(), DEVICE_ID, "combine",
                transactions=AbortingTransactions(),
            )
        self.assertEqual(self.device_raw(), before_device)
        self.assertEqual(self.account_raw(), before_account)

    def test_retry_after_unknown_commit_does_not_duplicate(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)
        result = sync.resolve(
            self.mongo_db, self.identity(), DEVICE_ID, "combine",
            transactions=UnknownResultTransactions(),
        )
        self.assertEqual(result.resolution, "already_completed")
        self.assertEqual(len(self.account_raw()["entries"]), 30)

    def test_retry_includes_a_concurrent_anonymous_write(self):
        self.seed_device(count=6, goal=2200)
        self.seed_account(count=24, goal=2000)

        def anonymous_write(db):
            store.add_entries(
                db, DEVICE_ID, [{"name": "Concurrent roti", "calories": 50}]
            )

        runner = ConflictRetryTransactions(between=anonymous_write)
        result = sync.resolve(
            self.mongo_db, self.identity(), DEVICE_ID, "combine",
            transactions=runner,
        )
        self.assertEqual(result.resolution, "combined")
        names = [e["name"] for e in self.account_raw()["entries"]]
        self.assertIn("Concurrent roti", names)
        self.assertEqual(len(names), 31)
        self.assertEqual(runner.attempts, 2)


@unittest.skipUnless(TestClient is not None, SKIP_REASON)
class TestRunnerInjection(SyncResolveTestCase):
    def test_create_app_injection_survives_the_lifespan(self):
        from app.main import create_app

        runner = InMemoryTransactions()
        app = create_app(
            settings_provider=self.settings_provider,
            mongo_db=self.mongo_db,
            sync_transactions=runner,
        )
        with TestClient(app, base_url="http://localhost:8100"):
            # The lifespan must not replace an injected runner with production.
            self.assertIs(app.state.sync_transactions, runner)

    def test_lifespan_registers_production_when_none_injected(self):
        from app.main import create_app

        app = create_app(
            settings_provider=self.settings_provider,
            mongo_db=self.mongo_db,
        )
        with TestClient(app, base_url="http://localhost:8100"):
            self.assertIsInstance(app.state.sync_transactions, SyncTransactions)


class TestProductionRunner(unittest.TestCase):
    """The production runner must use a real session and with_transaction."""

    def _db(self, session):
        client = mock.MagicMock()
        client.start_session.return_value.__enter__.return_value = session
        return SimpleNamespace(client=client), client

    def test_uses_with_transaction_snapshot_and_majority(self):
        session = mock.MagicMock()
        session.with_transaction.return_value = "ok"
        db, client = self._db(session)
        operation = lambda sess: "ok"  # noqa: E731
        result = SyncTransactions().run(db, operation)
        self.assertEqual(result, "ok")
        client.start_session.assert_called_once()
        session.with_transaction.assert_called_once()
        args, kwargs = session.with_transaction.call_args
        self.assertIs(args[0], operation)
        self.assertEqual(kwargs["read_concern"].document, {"level": "snapshot"})
        self.assertEqual(kwargs["write_concern"].document, {"w": "majority"})

    def test_transient_exhaustion_maps_to_store_busy(self):
        error = PyMongoError("exhausted")
        error._add_error_label("TransientTransactionError")
        session = mock.MagicMock()
        session.with_transaction.side_effect = error
        db, _ = self._db(session)
        with self.assertRaises(store.StoreBusy):
            SyncTransactions().run(db, lambda sess: None)

    def test_unknown_commit_exhaustion_maps_to_store_busy(self):
        error = PyMongoError("unknown")
        error._add_error_label("UnknownTransactionCommitResult")
        session = mock.MagicMock()
        session.with_transaction.side_effect = error
        db, _ = self._db(session)
        with self.assertRaises(store.StoreBusy):
            SyncTransactions().run(db, lambda sess: None)

    def test_session_acquisition_failure_maps_to_store_busy(self):
        session = mock.MagicMock()
        db, client = self._db(session)
        client.start_session.side_effect = ConnectionFailure("cannot reach the server")
        with self.assertRaises(store.StoreBusy):
            SyncTransactions().run(db, lambda sess: None)

    def test_non_transient_error_propagates(self):
        error = PyMongoError("logic bug")
        session = mock.MagicMock()
        session.with_transaction.side_effect = error
        db, _ = self._db(session)
        with self.assertRaises(PyMongoError):
            SyncTransactions().run(db, lambda sess: None)


if __name__ == "__main__":
    unittest.main()
