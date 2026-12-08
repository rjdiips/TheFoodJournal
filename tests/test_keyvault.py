#!/usr/bin/env python3
"""AES-GCM sealing for account OpenRouter keys.

The blob is the only thing the store keeps. These tests pin the round trip,
the journal binding, tamper rejection, and the "no usable secret" outcome.
"""

import base64
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from app.services.keyvault import (  # noqa: E402 - repo root must be importable first
    KeyvaultError,
    KeyvaultUnavailable,
    seal,
    unseal,
)

SECRET = base64.b64encode(b"k" * 32).decode("utf-8")
JOURNAL_ID = "account:a"
KEY = "sk-or-v1-1234567890abcdef"


class TestRoundTrip(unittest.TestCase):
    def test_roundtrip_returns_the_original_key(self):
        blob = seal(SECRET, JOURNAL_ID, KEY)
        self.assertEqual(unseal(SECRET, JOURNAL_ID, blob), KEY)

    def test_blob_has_version_prefix_and_no_plaintext(self):
        blob = seal(SECRET, JOURNAL_ID, KEY)
        self.assertTrue(blob.startswith("v1."))
        self.assertNotIn(KEY, blob)


class TestRejection(unittest.TestCase):
    def test_wrong_journal_id_is_rejected(self):
        blob = seal(SECRET, JOURNAL_ID, KEY)
        with self.assertRaises(KeyvaultError) as caught:
            unseal(SECRET, "account:b", blob)
        self.assertNotIn(KEY, str(caught.exception))

    def test_modified_blob_is_rejected(self):
        blob = seal(SECRET, JOURNAL_ID, KEY)
        payload = blob[len("v1.") :]
        index = len(payload) // 2
        replacement = "A" if payload[index] != "A" else "B"
        tampered = "v1." + payload[:index] + replacement + payload[index + 1 :]
        with self.assertRaises(KeyvaultError) as caught:
            unseal(SECRET, JOURNAL_ID, tampered)
        self.assertNotIn(KEY, str(caught.exception))


class TestUnavailableSecret(unittest.TestCase):
    def test_missing_secret_is_unavailable(self):
        with self.assertRaises(KeyvaultUnavailable):
            seal("", JOURNAL_ID, KEY)
        with self.assertRaises(KeyvaultUnavailable):
            unseal("", JOURNAL_ID, seal(SECRET, JOURNAL_ID, KEY))

    def test_short_secret_is_unavailable(self):
        short = base64.b64encode(b"k" * 16).decode("utf-8")
        with self.assertRaises(KeyvaultUnavailable):
            seal(short, JOURNAL_ID, KEY)


if __name__ == "__main__":
    unittest.main()
