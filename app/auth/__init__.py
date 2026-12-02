"""Server-side identity for optional accounts.

Firebase owns sign-in; this package owns the one thing the server trusts: a
verified ID token. ``AuthIdentity`` carries only claims Firebase verified, and
its journal id is derived here so no client can name an account journal.
"""

from .firebase import (
    AuthIdentity,
    AuthServiceUnavailable,
    FirebaseVerifier,
    InvalidAuthToken,
)

__all__ = [
    "AuthIdentity",
    "AuthServiceUnavailable",
    "FirebaseVerifier",
    "InvalidAuthToken",
]
