#!/usr/bin/env python3
"""Tests for the free-AI-tries ledger."""

import sys
import unittest
from datetime import date
from pathlib import Path

import mongomock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.journal import usage  # noqa: E402 - repo root must be importable first

DAY = date(2026, 11, 29)


class LedgerTestCase(unittest.TestCase):
    def setUp(self):
        self.db = mongomock.MongoClient().nutriparse
        self.journal_id = "a" * 32

    def reserve(self, per_visitor=3, daily_cap=45, journal_id=None, today=DAY):
        return usage.reserve(
            self.db, journal_id or self.journal_id, per_visitor, daily_cap, today=today
        )

    def used(self, key):
        return self.db[usage.COLLECTION].find_one({"_id": key})["used"]


class TestReserve(LedgerTestCase):
    def test_the_last_granted_try_reports_zero_left(self):
        for expected in (2, 1, 0):
            self.assertEqual(self.reserve().left, expected)
        self.assertEqual(self.used(f"j:{self.journal_id}:2026-11-29"), 3)

    def test_the_next_call_is_refused_and_nothing_is_charged(self):
        for _ in range(3):
            self.reserve()
        with self.assertRaises(usage.Exhausted) as caught:
            self.reserve()
        self.assertEqual(caught.exception.scope, "visitor")
        self.assertEqual(self.used(f"j:{self.journal_id}:2026-11-29"), 3)
        self.assertEqual(self.used("d:2026-11-29"), 3)

    def test_the_day_cap_refuses_everyone_after_the_last_call(self):
        self.reserve(per_visitor=50, daily_cap=2)
        self.reserve(per_visitor=50, daily_cap=2)
        with self.assertRaises(usage.Exhausted) as caught:
            self.reserve(per_visitor=50, daily_cap=2, journal_id="b" * 32)
        self.assertEqual(caught.exception.scope, "day")
        self.assertEqual(self.used("d:2026-11-29"), 2)

    def test_two_visitors_have_separate_counts(self):
        self.reserve()
        self.reserve(journal_id="b" * 32)
        self.assertEqual(self.used(f"j:{self.journal_id}:2026-11-29"), 1)
        self.assertEqual(self.used(f"j:{'b' * 32}:2026-11-29"), 1)

    def test_a_new_utc_day_starts_from_zero(self):
        for _ in range(3):
            self.reserve()
        lease = self.reserve(today=date(2026, 11, 30))
        self.assertEqual(lease.left, 2)
        self.assertEqual(usage.day_key(DAY), "2026-11-29")


class TestRelease(LedgerTestCase):
    def test_releasing_the_visitor_keeps_the_day_charged(self):
        lease = self.reserve()
        lease.release_visitor()
        self.assertEqual(self.used(f"j:{self.journal_id}:2026-11-29"), 0)
        self.assertEqual(self.used("d:2026-11-29"), 1)

    def test_releasing_everything_refunds_both(self):
        self.reserve().release_all()
        self.assertEqual(self.used(f"j:{self.journal_id}:2026-11-29"), 0)
        self.assertEqual(self.used("d:2026-11-29"), 0)

    def test_release_is_idempotent(self):
        lease = self.reserve()
        lease.release_all()
        lease.release_all()
        lease.release_visitor()
        self.assertEqual(self.used(f"j:{self.journal_id}:2026-11-29"), 0)
        self.assertEqual(self.used("d:2026-11-29"), 0)


class TestPrune(LedgerTestCase):
    def seed(self, key, used=1):
        self.db[usage.COLLECTION].insert_one({"_id": key, "used": used})

    def ids(self):
        return sorted(d["_id"] for d in self.db[usage.COLLECTION].find())

    def test_prune_keeps_todays_keys_and_deletes_older_days(self):
        self.seed("d:2026-11-30", 3)
        self.seed(f"j:{self.journal_id}:2026-11-30", 3)
        self.seed("d:2026-12-01", 4)
        self.seed(f"j:{'b' * 32}:2026-12-01", 2)

        self.assertEqual(usage.prune(self.db, "2026-12-01"), 2)
        self.assertEqual(
            self.ids(),
            sorted(["d:2026-12-01", f"j:{'b' * 32}:2026-12-01"]),
        )

    def test_prune_on_a_clean_day_deletes_nothing(self):
        self.seed("d:2026-12-01", 4)
        self.assertEqual(usage.prune(self.db, "2026-12-01"), 0)
        self.assertEqual(self.ids(), ["d:2026-12-01"])


class TestPruneOnRollover(LedgerTestCase):
    def seed(self, key, used=1):
        self.db[usage.COLLECTION].insert_one({"_id": key, "used": used})

    def ids(self):
        return sorted(d["_id"] for d in self.db[usage.COLLECTION].find())

    def test_the_first_reserve_of_a_new_day_prunes_older_days(self):
        self.seed("d:2026-11-30", 3)
        self.seed(f"j:{self.journal_id}:2026-11-30", 3)

        self.reserve(today=date(2026, 12, 1))

        self.assertEqual(
            self.ids(),
            sorted(["d:2026-12-01", f"j:{self.journal_id}:2026-12-01"]),
        )

    def test_later_reserves_the_same_day_do_not_prune(self):
        self.reserve(today=date(2026, 12, 1))
        self.seed("d:2026-11-30", 3)

        self.reserve(today=date(2026, 12, 1))

        self.assertIsNotNone(
            self.db[usage.COLLECTION].find_one({"_id": "d:2026-11-30"})
        )

    def test_a_failing_prune_still_grants_the_try(self):
        class FailingDelete:
            def __init__(self, inner):
                self._inner = inner

            def __getattr__(self, name):
                return getattr(self._inner, name)

            def delete_many(self, *args, **kwargs):
                raise RuntimeError("atlas is down")

        class FailingDb:
            def __init__(self, db):
                self._db = db

            def __getitem__(self, name):
                return FailingDelete(self._db[name])

        lease = usage.reserve(
            FailingDb(self.db), self.journal_id, 3, 45, today=date(2026, 12, 1)
        )

        self.assertEqual(lease.left, 2)
        self.assertEqual(self.used("d:2026-12-01"), 1)
