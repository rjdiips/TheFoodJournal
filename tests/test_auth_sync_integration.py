#!/usr/bin/env python3
"""Real-Mongo race: two UIDs cannot both consume one device journal.

This needs a replica set (transactions), so it only runs when ``TEST_MONGODB_URI``
points at one. It uses a unique test-only database and drops only that database on
cleanup — never the application's default database. Without the variable the test
is an explicit SKIP, to be run before production rollout.

Run it with:  python -m unittest discover -s tests -p "test_auth_sync_integration.py" -v
"""

import os
import sys
import threading
import unittest
import uuid
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from app.auth.firebase import AuthIdentity
from app.journal import store, sync
from app.journal.transactions import SyncTransactions

TEST_URI = os.environ.get("TEST_MONGODB_URI")
DEVICE_ID = "a" * 32


@unittest.skipUnless(
    TEST_URI, "TEST_MONGODB_URI is not set; skipping the real-Mongo sync race test"
)
class TestSyncRaceIntegration(unittest.TestCase):
    def setUp(self):
        from pymongo import MongoClient

        self.client = MongoClient(TEST_URI, serverSelectionTimeoutMS=5000)
        # A unique test-only database; cleanup drops only this one. Atlas limits
        # database names to 38 bytes, so keep the prefix short.
        self.db_name = "npsr_" + uuid.uuid4().hex
        self.db = self.client[self.db_name]
        self.addCleanup(self._cleanup)
        self.db[store.COLLECTION].insert_one({
            "_id": DEVICE_ID,
            "calorie_goal": 2200,
            "rev": 1,
            "updated_at": datetime.now(timezone.utc),
            "entries": [
                {"id": f"race-{i}", "name": "Roti", "calories": 100}
                for i in range(5)
            ],
        })

    def _cleanup(self):
        try:
            self.client.drop_database(self.db_name)
        finally:
            self.client.close()

    def test_two_uids_race_one_source(self):
        runner = SyncTransactions()
        barrier = threading.Barrier(2)
        results = {}

        def attempt(uid):
            identity = AuthIdentity(uid=uid)
            barrier.wait()
            try:
                results[uid] = (
                    "ok",
                    sync.resolve(
                        self.db, identity, DEVICE_ID, "claim_device",
                        transactions=runner,
                    ),
                )
            except Exception as error:  # noqa: BLE001 - classified below
                results[uid] = ("error", error)

        uids = ("race-user-1", "race-user-2")
        threads = [threading.Thread(target=attempt, args=(uid,)) for uid in uids]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

        winners = [uid for uid in uids if results[uid][0] == "ok"]
        losers = [uid for uid in uids if results[uid][0] == "error"]
        self.assertEqual(len(winners), 1, results)
        self.assertEqual(len(losers), 1, results)
        winner, loser = winners[0], losers[0]

        self.assertEqual(results[winner][1].resolution, "device_claimed")
        self.assertIsInstance(results[loser][1], store.ClaimedJournal)

        # The losing account copied nothing.
        losing_account = self.db[store.COLLECTION].find_one(
            {"_id": f"account:{loser}"}
        )
        self.assertTrue(
            losing_account is None or len(losing_account["entries"]) == 0
        )
        # The winner holds every source row, and the source is consumed by it.
        winning_account = self.db[store.COLLECTION].find_one(
            {"_id": f"account:{winner}"}
        )
        self.assertEqual(len(winning_account["entries"]), 5)
        source = self.db[store.COLLECTION].find_one({"_id": DEVICE_ID})
        self.assertEqual(source["claimed_by_uid"], winner)


if __name__ == "__main__":
    unittest.main()
