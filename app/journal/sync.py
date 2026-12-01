#!/usr/bin/env python3
"""Sync preview: what a device's journal sign-in should offer.

The browser asks for a preview when a device signs in. This module reports the
device journal and the server-derived account journal side by side; it never
writes. The pure rules here also drive the later resolution: a merge keeps every
row and skips only an exact entry id, and the goal a resolution adopts depends on
the action, not on which side is bigger.
"""

from dataclasses import dataclass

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
