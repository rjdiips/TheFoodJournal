"""Seal and unseal account OpenRouter keys with AES-GCM.

The store keeps only the sealed blob; the key text never leaves this module in
readable form. The journal id is authenticated as associated data, so a blob
copied from one account journal cannot be opened under another. The secret is
``USER_KEY_SECRET``: base64 text that decodes to exactly 32 bytes.
"""

import base64
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

VERSION = "v1."
NONCE_BYTES = 12
SECRET_BYTES = 32

_READ_ERROR = "The saved key could not be read."


class KeyvaultError(Exception):
    """A sealed key could not be read."""


class KeyvaultUnavailable(KeyvaultError):
    """No usable sealing secret is configured."""


def seal(secret: str, journal_id: str, plaintext: str) -> str:
    """Return a versioned blob that only this secret and journal can open."""
    key = _key(secret)
    nonce = os.urandom(NONCE_BYTES)
    ciphertext = AESGCM(key).encrypt(nonce, plaintext.encode(), journal_id.encode())
    return VERSION + base64.urlsafe_b64encode(nonce + ciphertext).decode()


def unseal(secret: str, journal_id: str, blob: str) -> str:
    """Return the key text, or raise :class:`KeyvaultError` without echoing it."""
    key = _key(secret)
    if not isinstance(blob, str) or not blob.startswith(VERSION):
        raise KeyvaultError(_READ_ERROR)
    try:
        payload = base64.b64decode(blob[len(VERSION) :], altchars=b"-_", validate=True)
        if len(payload) <= NONCE_BYTES:
            raise ValueError("The blob is too short.")
        nonce = payload[:NONCE_BYTES]
        ciphertext = payload[NONCE_BYTES:]
        return AESGCM(key).decrypt(nonce, ciphertext, journal_id.encode()).decode()
    except (InvalidTag, ValueError):
        raise KeyvaultError(_READ_ERROR) from None


def _key(secret: str) -> bytes:
    """Decode the secret, or report that sealing is unavailable."""
    try:
        key = base64.b64decode(secret, validate=True)
    except (TypeError, ValueError):
        raise KeyvaultUnavailable("USER_KEY_SECRET is not valid base64.") from None
    if len(key) != SECRET_BYTES:
        raise KeyvaultUnavailable("USER_KEY_SECRET must decode to 32 bytes.")
    return key
