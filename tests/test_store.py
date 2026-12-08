#!/usr/bin/env python3
"""Tests for the journal store.

The store is the single source of truth for the journal, so its rules are worth
pinning down: what counts as a valid entry, what an old or malformed document
does, and whether two callers writing at once can lose a row. The document
paths run against mongomock; the validation paths need no database at all.

Run them with:  python -m unittest discover -s tests
"""

import sys
import threading
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import mongomock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.journal import store  # noqa: E402 - the repo root has to be importable first


class StoreTestCase(unittest.TestCase):
    def setUp(self):
        self.db = mongomock.MongoClient().nutriparse
        self.journal_id = "a" * 32

    @property
    def collection(self):
        return self.db[store.COLLECTION]

    def entry(self, **overrides):
        row = {
            "name": "Roti (whole wheat)",
            "calories": 110,
            "protein": 3,
            "carbs": 22,
            "fat": 0.5,
            "meal": "lunch",
            "date": "2026-10-21",
        }
        row.update(overrides)
        return row

    def insert(self, **document):
        payload = {"_id": self.journal_id, "calorie_goal": 2000, "rev": 0,
                   "updated_at": datetime.now(timezone.utc), "entries": []}
        payload.update(document)
        self.collection.insert_one(payload)
        return payload

    def add(self, *entries):
        return store.add_entries(self.db, self.journal_id, list(entries))


class TestLoad(StoreTestCase):
    def test_an_unknown_journal_reads_as_defaults_without_writing(self):
        document = store.load(self.db, self.journal_id)
        self.assertEqual(document["calorie_goal"], store.DEFAULT_GOAL)
        self.assertEqual(document["entries"], [])
        self.assertIsNone(document["updated_at"])
        self.assertIsNone(self.collection.find_one({"_id": self.journal_id}))

    def test_repeated_reads_never_create_a_journal(self):
        for _ in range(3):
            store.load(self.db, self.journal_id)
        self.assertEqual(self.collection.count_documents({}), 0)

    def test_a_sparse_document_gets_defaults(self):
        self.insert(calorie_goal=None)
        self.assertEqual(store.load(self.db, self.journal_id)["calorie_goal"],
                         store.DEFAULT_GOAL)

    def test_legacy_entries_are_kept_verbatim(self):
        legacy = {"id": 1750000000.5, "name": "Dal", "calories": 150, "meal": "lunch",
                  "date": "2026-10-20", "protein": 9, "carbs": 20, "fat": 4}
        self.insert(entries=[legacy], calorie_goal=1800)
        document = store.load(self.db, self.journal_id)
        self.assertEqual(document["calorie_goal"], 1800)
        self.assertEqual(document["entries"], [legacy])

    def test_entries_of_the_wrong_type_raises(self):
        self.insert(entries="nope")
        with self.assertRaises(store.StoreError):
            store.load(self.db, self.journal_id)

    def test_nonsense_goal_falls_back_to_the_default(self):
        self.insert(calorie_goal="lots")
        self.assertEqual(store.load(self.db, self.journal_id)["calorie_goal"],
                         store.DEFAULT_GOAL)

    def test_a_missing_revision_defaults_to_zero(self):
        self.collection.insert_one({"_id": self.journal_id, "entries": []})
        document = self.add(self.entry())
        self.assertEqual(len(document["entries"]), 1)


class TestAddEntries(StoreTestCase):
    def test_add_returns_the_whole_document(self):
        document = self.add(self.entry())
        self.assertEqual(len(document["entries"]), 1)
        self.assertEqual(document["entries"][0]["name"], "Roti (whole wheat)")
        self.assertEqual(document["calorie_goal"], store.DEFAULT_GOAL)

    def test_the_store_owns_the_id(self):
        document = self.add(self.entry(id="client-supplied"))
        self.assertNotEqual(document["entries"][0]["id"], "client-supplied")
        self.assertEqual(len(document["entries"][0]["id"]), 12)

    def test_ids_are_unique(self):
        document = self.add(*[self.entry() for _ in range(20)])
        ids = {row["id"] for row in document["entries"]}
        self.assertEqual(len(ids), 20)

    def test_entries_persist_across_calls(self):
        self.add(self.entry())
        self.add(self.entry(name="Dal"))
        document = store.load(self.db, self.journal_id)
        self.assertEqual([row["name"] for row in document["entries"]],
                         ["Roti (whole wheat)", "Dal"])

    def test_names_are_trimmed(self):
        document = self.add(self.entry(name="  Paneer  "))
        self.assertEqual(document["entries"][0]["name"], "Paneer")

    def test_macros_are_optional(self):
        document = self.add({
            "name": "Black coffee", "calories": 5, "meal": "snack", "date": "2026-10-21",
        })
        row = document["entries"][0]
        self.assertEqual((row["protein"], row["carbs"], row["fat"]), (0.0, 0.0, 0.0))

    def test_portion_is_stored(self):
        document = self.add(self.entry(portion="2 rotis"))
        self.assertEqual(document["entries"][0]["portion"], "2 rotis")

    def test_portion_is_optional(self):
        document = self.add(self.entry())
        self.assertEqual(document["entries"][0]["portion"], "")

    def test_portion_is_trimmed(self):
        document = self.add(self.entry(portion="  1 cup  "))
        self.assertEqual(document["entries"][0]["portion"], "1 cup")

    def test_macros_are_rounded(self):
        document = self.add(self.entry(protein=3.14159))
        self.assertEqual(document["entries"][0]["protein"], 3.1)

    def test_a_write_stamps_the_document(self):
        document = self.add(self.entry())
        stored = self.collection.find_one({"_id": self.journal_id})
        self.assertIsInstance(stored["updated_at"], datetime)
        self.assertIsInstance(document["updated_at"], str)
        self.assertEqual(stored["rev"], 1)

    def test_a_second_journal_is_separate(self):
        other = "b" * 32
        self.add(self.entry(name="Roti"))
        store.add_entries(self.db, other, [self.entry(name="Dal")])
        self.assertEqual([row["name"] for row in store.load(self.db, self.journal_id)["entries"]],
                         ["Roti"])
        self.assertEqual([row["name"] for row in store.load(self.db, other)["entries"]],
                         ["Dal"])


class TestValidation(StoreTestCase):
    def assert_rejected(self, entry, message_fragment):
        with self.assertRaises(store.StoreError) as caught:
            self.add(entry)
        self.assertIn(message_fragment, str(caught.exception))
        self.assertEqual(self.collection.count_documents({}), 0,
                         "a rejected write must not touch the store")

    def test_empty_write_is_rejected(self):
        with self.assertRaises(store.StoreError):
            self.add()

    def test_named_errors(self):
        self.assert_rejected(self.entry(name="   "), "food name")
        self.assert_rejected(self.entry(name="x" * 200), "120 characters")
        self.assert_rejected(self.entry(meal="brunch"), "Meal must be one of")
        self.assert_rejected(self.entry(date="21-10-2026"), "YYYY-MM-DD")
        self.assert_rejected(self.entry(date=20261021), "text in YYYY-MM-DD")
        self.assert_rejected(self.entry(calories=-5), "0 or more")
        self.assert_rejected(self.entry(calories=None), "must be a number")
        self.assert_rejected(self.entry(calories="lots"), "must be a number")
        self.assert_rejected(self.entry(calories=True), "must be a number")
        self.assert_rejected("Roti", "must be an object")

    def test_portion_rules(self):
        self.assert_rejected(self.entry(portion="x" * 121), "120 characters")
        self.assert_rejected(self.entry(portion=2), "Portion must be text")

    def test_nan_is_rejected(self):
        with self.assertRaises(store.StoreError):
            self.add(self.entry(calories=float("nan")))

    def test_a_batch_can_be_capped(self):
        rows = [self.entry() for _ in range(store.MAX_ENTRIES_PER_WRITE + 1)]
        with self.assertRaises(store.StoreError):
            self.add(*rows)

    def test_a_batch_validates_before_writing(self):
        with self.assertRaises(store.StoreError):
            self.add(self.entry(), self.entry(meal="brunch"))
        self.assertEqual(self.collection.count_documents({}), 0)


class TestGoal(StoreTestCase):
    def test_goal_rounds_to_a_whole_number(self):
        document = store.set_goal(self.db, self.journal_id, 2150.6)
        self.assertEqual(document["calorie_goal"], 2151)

    def test_goal_bounds(self):
        for value in (0, -10, store.MAX_GOAL + 1, "2000", None):
            with self.assertRaises(store.StoreError):
                store.set_goal(self.db, self.journal_id, value)

    def test_setting_a_goal_keeps_entries(self):
        self.add(self.entry())
        document = store.set_goal(self.db, self.journal_id, 1800)
        self.assertEqual(document["calorie_goal"], 1800)
        self.assertEqual(len(document["entries"]), 1)


class TestDelete(StoreTestCase):
    def test_delete_removes_only_the_named_entry(self):
        document = self.add(self.entry(name="Roti"), self.entry(name="Dal"))
        target = document["entries"][0]["id"]
        document = store.delete_entry(self.db, self.journal_id, target)
        self.assertEqual([row["name"] for row in document["entries"]], ["Dal"])
        self.assertEqual(store.load(self.db, self.journal_id)["entries"],
                         document["entries"])

    def test_delete_accepts_a_legacy_numeric_id(self):
        self.insert(entries=[{"id": 1750000000.5, "name": "Dal", "calories": 150,
                              "protein": 9, "carbs": 20, "fat": 4, "meal": "lunch",
                              "date": "2026-10-20"}])
        document = store.delete_entry(self.db, self.journal_id, 1750000000.5)
        self.assertEqual(document["entries"], [])

    def test_deleting_a_missing_entry_is_an_error(self):
        self.add(self.entry())
        with self.assertRaises(store.EntryNotFound):
            store.delete_entry(self.db, self.journal_id, "not-a-real-id")


class TestUpdate(StoreTestCase):
    def test_update_changes_fields_and_keeps_the_id(self):
        document = self.add(self.entry())
        target = document["entries"][0]["id"]
        updated = store.update_entry(self.db, self.journal_id, target, [
            self.entry(name="Dal", calories=150, portion="1 bowl"),
        ])
        self.assertEqual(len(updated["entries"]), 1)
        row = updated["entries"][0]
        self.assertEqual(row["id"], target)
        self.assertEqual((row["name"], row["calories"], row["portion"]),
                         ("Dal", 150.0, "1 bowl"))

    def test_update_accepts_a_legacy_numeric_id(self):
        self.insert(entries=[{"id": 1750000000.5, "name": "Dal", "calories": 150,
                              "protein": 9, "carbs": 20, "fat": 4, "meal": "lunch",
                              "date": "2026-10-20"}])
        updated = store.update_entry(self.db, self.journal_id, 1750000000.5, [
            self.entry(name="Dal, extra", calories=200, portion="1 bowl"),
        ])
        self.assertEqual(len(updated["entries"]), 1)
        self.assertEqual(updated["entries"][0]["id"], 1750000000.5)
        self.assertEqual(updated["entries"][0]["name"], "Dal, extra")

    def test_update_can_turn_one_row_into_several(self):
        document = self.add(self.entry(name="Roti"), self.entry(name="Dal"))
        target = document["entries"][0]["id"]
        updated = store.update_entry(self.db, self.journal_id, target, [
            self.entry(name="Roti"), self.entry(name="Ghee"),
        ])
        self.assertEqual([row["name"] for row in updated["entries"]],
                         ["Roti", "Ghee", "Dal"])
        self.assertEqual(updated["entries"][0]["id"], target)
        self.assertEqual(len({row["id"] for row in updated["entries"]}), 3)

    def test_update_of_a_missing_entry_is_an_error(self):
        self.add(self.entry())
        with self.assertRaises(store.EntryNotFound):
            store.update_entry(self.db, self.journal_id, "not-a-real-id", [self.entry()])

    def test_update_rejects_an_empty_list(self):
        document = self.add(self.entry())
        target = document["entries"][0]["id"]
        with self.assertRaises(store.StoreError):
            store.update_entry(self.db, self.journal_id, target, [])

    def test_update_validates_before_writing(self):
        document = self.add(self.entry())
        target = document["entries"][0]["id"]
        before = self.collection.find_one({"_id": self.journal_id})
        with self.assertRaises(store.StoreError):
            store.update_entry(self.db, self.journal_id, target,
                               [self.entry(meal="brunch")])
        self.assertEqual(self.collection.find_one({"_id": self.journal_id}), before)

    def test_update_does_not_duplicate_the_row(self):
        document = self.add(self.entry())
        target = document["entries"][0]["id"]
        store.update_entry(self.db, self.journal_id, target, [self.entry(name="Dal")])
        self.assertEqual(len(store.load(self.db, self.journal_id)["entries"]), 1)


class TestConcurrentWrites(StoreTestCase):
    def test_parallel_adds_keep_every_entry(self):
        errors = []

        def writer(index):
            try:
                self.add(self.entry(name=f"Row {index}"))
            except Exception as error:  # noqa: BLE001 - reported through the assertion below
                errors.append(error)

        threads = [threading.Thread(target=writer, args=(index,)) for index in range(12)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

        self.assertEqual(errors, [])
        document = store.load(self.db, self.journal_id)
        self.assertEqual(len(document["entries"]), 12)
        self.assertEqual(len({row["id"] for row in document["entries"]}), 12)

    def test_a_losing_writer_retries_then_reports_busy(self):
        self.add(self.entry())
        collection = self.collection

        class Losing:
            def __init__(self):
                self.calls = 0

            def __getattr__(self, name):
                return getattr(collection, name)

            def replace_one(self, *args, **kwargs):
                self.calls += 1
                return SimpleNamespace(matched_count=0)

        loser = Losing()

        class Wrapper:
            def __getitem__(self, name):
                return loser

        with self.assertRaises(store.StoreBusy):
            store.add_entries(Wrapper(), self.journal_id, [self.entry()])
        self.assertEqual(loser.calls, store.WRITE_ATTEMPTS)

    def test_a_lost_race_is_retried(self):
        self.add(self.entry())
        collection = self.collection

        class Flaky:
            def __init__(self):
                self.calls = 0

            def __getattr__(self, name):
                return getattr(collection, name)

            def replace_one(self, *args, **kwargs):
                self.calls += 1
                if self.calls == 1:
                    return SimpleNamespace(matched_count=0)
                return collection.replace_one(*args, **kwargs)

        flaky = Flaky()

        class Wrapper:
            def __getitem__(self, name):
                return flaky

        document = store.add_entries(Wrapper(), self.journal_id, [self.entry(name="Dal")])
        self.assertEqual(flaky.calls, 2)
        self.assertEqual(len(document["entries"]), 2)

    def test_an_unreachable_database_is_busy_not_a_crash(self):
        from pymongo.errors import ServerSelectionTimeoutError

        class Unreachable:
            def __getitem__(self, name):
                return self

            def find_one(self, *args, **kwargs):
                raise ServerSelectionTimeoutError("no server")

        with self.assertRaises(store.StoreBusy):
            store.load(Unreachable(), self.journal_id)


class TestWipe(StoreTestCase):
    def test_wipe_only_removes_the_named_journal(self):
        other = "b" * 32
        self.add(self.entry())
        store.add_entries(self.db, other, [self.entry(name="Dal")])
        document = store.wipe(self.db, self.journal_id)
        self.assertEqual(document["entries"], [])
        self.assertEqual(store.load(self.db, self.journal_id)["entries"], [])
        self.assertEqual(len(store.load(self.db, other)["entries"]), 1)


class _ClaimDuringDeleteCollection:
    """A delete whose guard races with a claim landing on the document."""

    def __init__(self, inner):
        self._inner = inner

    def find_one(self, *args, **kwargs):
        kwargs.pop("session", None)
        return self._inner.find_one(*args, **kwargs)

    def delete_one(self, flt, *args, **kwargs):
        kwargs.pop("session", None)
        # A concurrent claim adds the marker just before the guarded delete.
        self._inner.update_one(
            {"_id": flt["_id"]}, {"$set": {"claimed_by_uid": "user-1"}}
        )
        return self._inner.delete_one(flt, *args, **kwargs)


class _ClaimDuringDeleteDB:
    def __init__(self, inner):
        self.collection = _ClaimDuringDeleteCollection(inner[store.COLLECTION])

    def __getitem__(self, name):
        return self.collection


class TestWipeClaimRace(StoreTestCase):
    def test_a_claim_landing_before_the_delete_raises_and_keeps_the_journal(self):
        self.insert()  # an unclaimed journal
        racing = _ClaimDuringDeleteDB(self.db)
        with self.assertRaises(store.ClaimedJournal):
            store.wipe(racing, self.journal_id)
        # The wipe did not happen: the now-claimed journal is still present.
        raw = self.collection.find_one({"_id": self.journal_id})
        self.assertEqual(raw["claimed_by_uid"], "user-1")
        self.assertEqual(raw["calorie_goal"], 2000)


class _RecordingCollection:
    """Capture the ``session`` keyword each PyMongo call receives."""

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


class TestSessionPlumbing(StoreTestCase):
    def test_every_operation_forwards_the_session_keyword(self):
        session = object()
        recording = _RecordingDB(self.db)
        jid = self.journal_id

        store.load(recording, jid, session=session)
        store.add_entries(recording, jid, [self.entry()], session=session)
        store.set_goal(recording, jid, 2100, session=session)
        entry_id = store.find_stored(recording, jid, session=session)["entries"][0]["id"]
        store.update_entry(recording, jid, entry_id, [self.entry(name="Dal")],
                           session=session)
        store.delete_entry(recording, jid, entry_id, session=session)
        store.wipe(recording, jid, session=session)

        self.assertTrue(recording.calls)
        self.assertTrue({"find_one", "insert_one", "replace_one", "delete_one"}
                        <= {name for name, _ in recording.calls})
        for name, passed in recording.calls:
            self.assertIs(passed, session, f"{name} did not receive the session")

    def test_operations_remain_valid_without_a_session(self):
        self.assertEqual(store.load(self.db, self.journal_id)["entries"], [])
        self.assertEqual(len(self.add(self.entry())["entries"]), 1)


class TestStoredAccess(StoreTestCase):
    def claimed_document(self):
        return {
            "_id": self.journal_id,
            "calorie_goal": 2000,
            "rev": 3,
            "updated_at": datetime.now(timezone.utc),
            "entries": [],
            "claimed_by_uid": "user-1",
            "claimed_at": datetime(2026, 12, 1, tzinfo=timezone.utc),
        }

    def test_find_stored_returns_none_for_a_missing_journal(self):
        self.assertIsNone(store.find_stored(self.db, self.journal_id))

    def test_find_stored_returns_the_normalised_internal_document(self):
        self.insert()
        document = store.find_stored(self.db, self.journal_id)
        self.assertEqual(document["_id"], self.journal_id)
        self.assertEqual(document["calorie_goal"], 2000)
        self.assertEqual(document["rev"], 0)
        self.assertIn("entries", document)
        self.assertIn("updated_at", document)

    def test_public_excludes_claim_metadata(self):
        public = store.public(self.claimed_document())
        self.assertNotIn("claimed_by_uid", public)
        self.assertNotIn("claimed_at", public)
        self.assertEqual(set(public), {"calorie_goal", "entries", "updated_at"})

    def test_stored_preserves_claim_metadata(self):
        self.collection.insert_one(self.claimed_document())
        stored = store.find_stored(self.db, self.journal_id, allow_claimed=True)
        self.assertEqual(stored["claimed_by_uid"], "user-1")
        self.assertIsNotNone(stored["claimed_at"])

    def test_a_revision_guarded_write_preserves_claim_metadata(self):
        self.collection.insert_one(self.claimed_document())
        store.set_goal(self.db, self.journal_id, 1800, allow_claimed=True)
        raw = self.collection.find_one({"_id": self.journal_id})
        self.assertEqual(raw["claimed_by_uid"], "user-1")
        self.assertEqual(raw["calorie_goal"], 1800)
        self.assertEqual(raw["rev"], 4)
        self.assertNotIn(
            "claimed_by_uid",
            store.load(self.db, self.journal_id, allow_claimed=True),
        )


class TestClaimedGuard(StoreTestCase):
    def insert_claimed(self):
        self.insert(claimed_by_uid="user-1",
                    claimed_at=datetime(2026, 12, 1, tzinfo=timezone.utc))

    def test_claimed_journal_is_a_store_error(self):
        self.assertTrue(issubclass(store.ClaimedJournal, store.StoreError))

    def test_find_stored_refuses_a_claimed_journal_by_default(self):
        self.insert_claimed()
        with self.assertRaises(store.ClaimedJournal):
            store.find_stored(self.db, self.journal_id)

    def test_find_stored_allows_a_claimed_journal_when_opted_in(self):
        self.insert_claimed()
        document = store.find_stored(self.db, self.journal_id, allow_claimed=True)
        self.assertEqual(document["claimed_by_uid"], "user-1")

    def test_load_refuses_a_claimed_journal(self):
        self.insert_claimed()
        with self.assertRaises(store.ClaimedJournal):
            store.load(self.db, self.journal_id)

    def test_every_mutation_refuses_a_claimed_journal(self):
        self.insert_claimed()
        operations = (
            ("add_entries", lambda: store.add_entries(
                self.db, self.journal_id, [self.entry()])),
            ("set_goal", lambda: store.set_goal(self.db, self.journal_id, 1800)),
            ("delete_entry", lambda: store.delete_entry(
                self.db, self.journal_id, "dev")),
            ("update_entry", lambda: store.update_entry(
                self.db, self.journal_id, "dev", [self.entry()])),
            ("wipe", lambda: store.wipe(self.db, self.journal_id)),
        )
        for name, operation in operations:
            with self.subTest(operation=name):
                with self.assertRaises(store.ClaimedJournal):
                    operation()
        self.assertEqual(
            self.collection.find_one({"_id": self.journal_id})["calorie_goal"], 2000
        )

    def test_wipe_can_delete_a_claimed_journal_when_opted_in(self):
        self.insert_claimed()
        store.wipe(self.db, self.journal_id, allow_claimed=True)
        self.assertIsNone(self.collection.find_one({"_id": self.journal_id}))


class TestUserKeys(StoreTestCase):
    """The user_keys collection: one sealed key row per account journal."""

    @property
    def user_keys(self):
        return self.db[store.USER_KEYS_COLLECTION]

    def test_save_then_load_returns_the_three_fields(self):
        store.save_user_key(
            self.db, "account:1", key_enc="v1.abc_-123", hint="…ab12",
            model="openai/gpt-4o-mini",
        )
        self.assertEqual(
            store.load_user_key(self.db, "account:1"),
            {"key_enc": "v1.abc_-123", "hint": "…ab12",
             "model": "openai/gpt-4o-mini"},
        )
        self.assertIsNone(store.load_user_key(self.db, "account:2"))

    def test_save_replaces_an_existing_row(self):
        store.save_user_key(
            self.db, "account:1", key_enc="v1.first", hint="…1111", model="",
        )
        store.save_user_key(
            self.db, "account:1", key_enc="v1.second", hint="…2222",
            model="openai/gpt-4o-mini",
        )
        row = store.load_user_key(self.db, "account:1")
        self.assertEqual(row["key_enc"], "v1.second")
        self.assertEqual(row["hint"], "…2222")
        self.assertEqual(self.user_keys.count_documents({}), 1)

    def test_delete_removes_the_row_and_ignores_a_missing_one(self):
        store.save_user_key(
            self.db, "account:1", key_enc="v1.abc", hint="…ab12", model=None,
        )
        store.delete_user_key(self.db, "account:1")
        self.assertIsNone(store.load_user_key(self.db, "account:1"))
        store.delete_user_key(self.db, "account:1")
        self.assertEqual(self.user_keys.count_documents({}), 0)

    def test_a_bad_model_id_is_refused(self):
        with self.assertRaises(store.StoreError):
            store.save_user_key(
                self.db, "account:1", key_enc="v1.abc", hint="…ab12",
                model="bad model!",
            )
        self.assertEqual(self.user_keys.count_documents({}), 0)

        store.save_user_key(
            self.db, "account:1", key_enc="v1.abc", hint="…ab12", model="",
        )
        self.assertIsNone(store.load_user_key(self.db, "account:1")["model"])

    def test_a_bad_blob_is_refused(self):
        with self.assertRaises(store.StoreError):
            store.save_user_key(
                self.db, "account:1", key_enc="secret", hint="…ab12", model=None,
            )
        self.assertEqual(self.user_keys.count_documents({}), 0)

    def test_a_bad_hint_is_refused(self):
        for hint in (None, "ab12", "…ab1", "…abcde", "…a\tb2"):
            with self.subTest(hint=hint):
                with self.assertRaises(store.StoreError):
                    store.save_user_key(
                        self.db, "account:1", key_enc="v1.abc", hint=hint,
                        model=None,
                    )
        self.assertEqual(self.user_keys.count_documents({}), 0)

    def test_the_journal_document_never_holds_the_key(self):
        self.insert()
        store.save_user_key(
            self.db, self.journal_id, key_enc="v1.abc", hint="…ab12",
            model="openai/gpt-4o-mini",
        )
        raw = self.collection.find_one({"_id": self.journal_id})
        self.assertNotIn("key_enc", raw)
        self.assertNotIn("hint", raw)


if __name__ == "__main__":
    unittest.main()
