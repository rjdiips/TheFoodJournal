#!/usr/bin/env python3
"""Sync preview and resolution for a device signing into an account.

``preview`` reports the device journal and the server-derived account journal
side by side and never writes. ``resolve`` recomputes the true state and applies
the chosen action: claim/combine copy device rows into the account journal inside
a transaction (preserving entry ids, keeping the right goal, advancing both
revisions, and consuming the source atomically), while use-account is read-only.
The pure merge/goal rules are shared by both; a merge keeps every row and skips
only an exact entry id, and the goal a resolution adopts depends on the action.
"""

from dataclasses import dataclass
from datetime import datetime, timezone

from ..auth.firebase import AuthIdentity
from . import store

CLAIM_DEVICE = "claim_device"
COMBINE = "combine"
USE_ACCOUNT = "use_account"
COMBINE_REQUIRED = "combine_required"
EMPTY = "empty"
ALREADY_COMPLETED = "already_completed"

_OTHER_ACCOUNT_MESSAGE = "This device journal belongs to another account."


class SyncConflict(Exception):
    """The device journal cannot be used by the verified account."""


@dataclass(frozen=True, slots=True)
class SyncPreview:
    """The two journal summaries and the choice the browser must make."""

    status: str
    device_entries: int
    device_goal: int
    account_entries: int
    account_goal: int
    return_to_device_on_signout: bool | None

    def payload(self) -> dict:
        """The API shape: counts and goals, never the entry rows themselves."""
        return {
            "status": self.status,
            "device": {
                "entries": self.device_entries,
                "calorie_goal": self.device_goal,
            },
            "account": {
                "entries": self.account_entries,
                "calorie_goal": self.account_goal,
            },
            "return_to_device_on_signout": self.return_to_device_on_signout,
        }


def merge_entries(target_entries: list, source_entries: list) -> list:
    """Keep the target order, then append source rows with an unseen exact id.

    Similar-looking food names and dates are never compared: two rows are the
    same only when they carry the same entry id.
    """
    merged = list(target_entries)
    seen = {
        entry.get("id")
        for entry in target_entries
        if entry.get("id") is not None
    }
    for entry in source_entries:
        identifier = entry.get("id")
        if identifier is not None:
            if identifier in seen:
                continue
            seen.add(identifier)
        merged.append(entry)
    return merged


def _goal(document) -> int:
    if not document:
        return store.DEFAULT_GOAL
    return document.get("calorie_goal", store.DEFAULT_GOAL)


def goal_for(action: str, target: dict | None, source: dict) -> int:
    """The daily goal the given resolution keeps.

    ``claim_device`` takes the device (source) goal even when an empty account
    document already exists; ``combine`` and ``use_account`` keep the account
    (target) goal.
    """
    if action == CLAIM_DEVICE:
        return _goal(source)
    if action in (COMBINE, USE_ACCOUNT):
        return _goal(target)
    raise ValueError(f"Unknown sync action: {action}")


def state_for(
    device_entries: int, account_entries: int
) -> tuple[str, bool | None]:
    """The status and sign-out behaviour for an unconsumed device journal."""
    if not device_entries and not account_entries:
        return EMPTY, True
    if not device_entries:
        return USE_ACCOUNT, True
    if not account_entries:
        return CLAIM_DEVICE, False
    return COMBINE_REQUIRED, None


def preview(
    db, identity: AuthIdentity, device_id: str, *, session=None
) -> SyncPreview:
    """Inspect both journals; a missing document is an empty journal.

    ``allow_claimed=True`` is the internal inspection path: a device journal
    consumed by this same account is reported as completed, while one consumed
    by another account is refused. Nothing is created or modified here.
    """
    device = store.find_stored(
        db, device_id, session=session, allow_claimed=True
    )
    claimed_by = device.get("claimed_by_uid") if device is not None else None
    if claimed_by and claimed_by != identity.uid:
        raise SyncConflict(_OTHER_ACCOUNT_MESSAGE)

    account = store.find_stored(
        db, identity.journal_id, session=session, allow_claimed=True
    )

    device_entries = len(device["entries"]) if device is not None else 0
    account_entries = len(account["entries"]) if account is not None else 0

    if claimed_by:
        status, return_to_device = ALREADY_COMPLETED, False
    else:
        status, return_to_device = state_for(device_entries, account_entries)

    return SyncPreview(
        status=status,
        device_entries=device_entries,
        device_goal=_goal(device),
        account_entries=account_entries,
        account_goal=_goal(account),
        return_to_device_on_signout=return_to_device,
    )


# --------------------------------------------------------------- resolution

DEVICE_CLAIMED = "device_claimed"
COMBINED = "combined"
ACCOUNT_SELECTED = "account_selected"


@dataclass(frozen=True, slots=True)
class SyncResult:
    """The active public journal and the resolution that produced it."""

    document: dict
    resolution: str
    return_to_device_on_signout: bool

    def payload(self) -> dict:
        return {
            "document": self.document,
            "resolution": self.resolution,
            "return_to_device_on_signout": self.return_to_device_on_signout,
        }


class SyncStaleAction(Exception):
    """The requested action no longer matches the recomputed state.

    Carries a fresh preview so the route can return 409 and let the browser
    choose again. A preview is never authorization to perform a stale action.
    """

    def __init__(self, preview: SyncPreview):
        self.preview = preview
        super().__init__("The journals changed; choose again.")


def _account_document(account) -> dict:
    if account is None:
        return {"calorie_goal": store.DEFAULT_GOAL, "entries": [], "updated_at": None}
    return store.public(account)


def _fresh_preview(device, account) -> SyncPreview:
    device_entries = len(device["entries"]) if device is not None else 0
    account_entries = len(account["entries"]) if account is not None else 0
    status, return_to_device = state_for(device_entries, account_entries)
    return SyncPreview(
        status=status,
        device_entries=device_entries,
        device_goal=_goal(device),
        account_entries=account_entries,
        account_goal=_goal(account),
        return_to_device_on_signout=return_to_device,
    )


def _use_account(db, identity: AuthIdentity, device_id: str) -> SyncResult:
    """Select the account journal without copying or consuming anything.

    Read-only: no transaction and no write. The device journal stays available
    anonymously after sign-out. A source already consumed by this account is
    already complete; one consumed by another account is refused.
    """
    device = store.find_stored(db, device_id, allow_claimed=True)
    claimed_by = device.get("claimed_by_uid") if device is not None else None
    account = store.find_stored(db, identity.journal_id, allow_claimed=True)
    if claimed_by:
        if claimed_by != identity.uid:
            raise store.ClaimedJournal(_OTHER_ACCOUNT_MESSAGE)
        return SyncResult(_account_document(account), ALREADY_COMPLETED, False)
    device_entries = len(device["entries"]) if device is not None else 0
    account_entries = len(account["entries"]) if account is not None else 0
    status, _ = state_for(device_entries, account_entries)
    if status not in (USE_ACCOUNT, EMPTY, COMBINE_REQUIRED):
        raise SyncStaleAction(_fresh_preview(device, account))
    return SyncResult(_account_document(account), ACCOUNT_SELECTED, True)


def _claim_or_combine(db, identity, device_id, action, session) -> SyncResult:
    """The transactional body: re-read, validate, copy, and consume atomically.

    Runs on every retry with a fresh snapshot. The same-UID consumption marker is
    checked before any copy, so a retry after an unknown commit result returns the
    already-completed account journal instead of duplicating entries.
    """
    device = store.find_stored(
        db, device_id, session=session, allow_claimed=True
    )
    claimed_by = device.get("claimed_by_uid") if device is not None else None
    account = store.find_stored(
        db, identity.journal_id, session=session, allow_claimed=True
    )
    if claimed_by:
        if claimed_by != identity.uid:
            raise store.ClaimedJournal(_OTHER_ACCOUNT_MESSAGE)
        return SyncResult(_account_document(account), ALREADY_COMPLETED, False)

    device_entries = len(device["entries"]) if device is not None else 0
    account_entries = len(account["entries"]) if account is not None else 0
    status, _ = state_for(device_entries, account_entries)
    valid = (action == CLAIM_DEVICE and status == CLAIM_DEVICE) or (
        action == COMBINE and status == COMBINE_REQUIRED
    )
    if not valid:
        raise SyncStaleAction(_fresh_preview(device, account))

    resolution = DEVICE_CLAIMED if action == CLAIM_DEVICE else COMBINED

    def copy_into_target(document):
        # Merge from the freshly-read target so a retry never loses a concurrent
        # write; preserve every source entry id and skip only an exact duplicate.
        document["entries"] = merge_entries(document["entries"], device["entries"])
        document["calorie_goal"] = goal_for(action, document, device)

    target_public = store.mutate(
        db, identity.journal_id, copy_into_target, session=session
    )

    def consume_source(document):
        document["claimed_by_uid"] = identity.uid
        document["claimed_at"] = datetime.now(timezone.utc)

    # allow_claimed stays False: if a retry ever re-reads an already-consumed
    # source, the store refuses it rather than letting a second UID overwrite it.
    store.mutate(db, device_id, consume_source, session=session)
    return SyncResult(target_public, resolution, False)


def resolve(
    db, identity: AuthIdentity, device_id: str, action: str, *, transactions
) -> SyncResult:
    """Recompute the true state and apply the chosen action.

    ``claim_device`` and ``combine`` run inside the injected transaction runner
    (a real session in production); ``use_account`` is read-only and needs none.
    """
    if action not in (CLAIM_DEVICE, COMBINE, USE_ACCOUNT):
        raise ValueError(f"Unknown sync action: {action}")
    if action == USE_ACCOUNT:
        return _use_account(db, identity, device_id)

    def operation(session):
        return _claim_or_combine(db, identity, device_id, action, session)

    return transactions.run(db, operation)
