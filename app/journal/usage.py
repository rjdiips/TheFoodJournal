#!/usr/bin/env python3
"""The free-AI-tries ledger: two counters per UTC day, in MongoDB.

The deployment's OpenRouter key is rationed. One document counts a journal
id's calls for a day (``j:<journal_id>:<YYYY-MM-DD>``), another counts every
visitor's calls for the same day (``d:<YYYY-MM-DD>``). Both are incremented
with a single atomic ``find_one_and_update`` before the provider call, so two
concurrent clicks cannot both slip past the last try.

Reserve first, then check: that is why the counters are compared *after* the
increment. A refused try is decremented back, which keeps a burst from
inflating the count while never letting it go over the cap.

The two counters are refunded differently (see ``Lease``). The day counter is
charged for every attempt that reaches OpenRouter — a failed attempt still
uses up OpenRouter's own free quota. The visitor's counter is charged only for
answers, so a bad minute at the provider never costs a visitor a try.
"""

from datetime import date, datetime, timezone

from pymongo import ReturnDocument

from ..logging_config import LOGGER

COLLECTION = "ai_usage"


class Exhausted(Exception):
    """A reserve was refused; ``scope`` says whether the day or visitor ran out."""

    def __init__(self, scope: str):
        super().__init__(scope)
        self.scope = scope


class Lease:
    """One granted try, and the two ways to give it back.

    ``release_visitor`` refunds only the visitor's count, leaving the day
    charged: the attempt did reach the provider. ``release_all`` refunds both:
    the attempt never reached the provider at all. Both are idempotent so an
    error path that runs twice cannot drive a counter negative.
    """

    def __init__(self, db, journal_key: str, day_key: str, left: int):
        self._db = db
        self._journal_key = journal_key
        self._day_key = day_key
        self._left = left
        self._released = False

    @property
    def left(self) -> int:
        """Tries this visitor still has after this reservation, never negative."""
        return self._left

    def release_visitor(self) -> None:
        if self._released:
            return
        self._released = True
        _bump(self._db, self._journal_key, -1)

    def release_all(self) -> None:
        if self._released:
            return
        self._released = True
        _bump(self._db, self._journal_key, -1)
        _bump(self._db, self._day_key, -1)


def _bump(db, key: str, delta: int) -> int:
    """Add ``delta`` to one counter atomically and return the new value."""
    document = db[COLLECTION].find_one_and_update(
        {"_id": key},
        {"$inc": {"used": delta}},
        upsert=True,
        return_document=ReturnDocument.AFTER,
    )
    return document["used"]


def prune(db, keep_day: str) -> int:
    """Delete every counter belonging to a day other than ``keep_day``.

    Both key shapes end in ``:<YYYY-MM-DD>``, so the suffix keeps today's
    documents out of reach without a second date field to trust.
    """
    return db[COLLECTION].delete_many(
        {"_id": {"$not": {"$regex": f":{keep_day}$"}}}
    ).deleted_count


def _prune_quietly(db, keep_day: str) -> None:
    """Delete other days' counters; a failure is logged, never raised.

    The day counter is already charged when this runs, so letting an Atlas
    hiccup escape would charge a visitor for an answer they never received.
    """
    try:
        deleted = prune(db, keep_day)
    except Exception as error:  # cleanup must not fail a granted try
        LOGGER.warning(
            "event=ai_usage_prune_failed day=%s error=%s",
            keep_day,
            type(error).__name__,
        )
        return
    LOGGER.info("event=ai_usage_pruned day=%s deleted=%d", keep_day, deleted)


def day_key(today: date | None = None) -> str:
    """The UTC day the counters belong to, as YYYY-MM-DD."""
    if today is None:
        today = datetime.now(timezone.utc).date()
    return today.isoformat()


def reserve(
    db,
    journal_id: str,
    per_visitor: int,
    daily_cap: int,
    *,
    today: date | None = None,
) -> Lease:
    """Grant one try, or raise ``Exhausted`` with the scope that refused it."""
    day = day_key(today)
    day_document = f"d:{day}"
    journal_document = f"j:{journal_id}:{day}"

    # The day cap comes first: it bounds the whole deployment, and refunding it
    # here keeps a refused visitor from consuming someone else's share.
    # A returned 1 means the day document was just created: this is the first
    # call of the UTC day, so every earlier day can go.
    used_today = _bump(db, day_document, 1)
    if used_today == 1:
        _prune_quietly(db, day)
    if used_today > daily_cap:
        _bump(db, day_document, -1)
        raise Exhausted("day")

    used = _bump(db, journal_document, 1)
    if used > per_visitor:
        _bump(db, journal_document, -1)
        _bump(db, day_document, -1)
        raise Exhausted("visitor")

    return Lease(db, journal_document, day_document, per_visitor - used)
