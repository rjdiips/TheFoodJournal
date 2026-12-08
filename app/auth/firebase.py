"""Verify Firebase ID tokens with Firebase Admin.

Only the verified token enters the server. The account journal id is derived
from its ``uid`` here, so a client never supplies a UID or an ``account:<uid>``
id. Tokens, headers, and the admin credential are never logged: the error
messages below describe the outcome without carrying the input.
"""

import importlib
import json
from dataclasses import dataclass

from ..config import ConfigurationError


class _LazyModule:
    """Import a module on first attribute access, not at import time."""

    def __init__(self, name):
        self._name = name
        self._module = None

    def __getattr__(self, attribute):
        if self._module is None:
            self._module = importlib.import_module(self._name)
        return getattr(self._module, attribute)


firebase_admin = _LazyModule("firebase_admin")
firebase_auth = _LazyModule("firebase_admin.auth")
credentials = _LazyModule("firebase_admin.credentials")
firebase_exceptions = _LazyModule("firebase_admin.exceptions")


@dataclass(frozen=True, slots=True)
class AuthIdentity:
    """The claims a request may rely on after Firebase verified its token."""

    uid: str
    email: str | None = None
    name: str | None = None

    @property
    def journal_id(self) -> str:
        """The account journal, named only from the verified UID."""
        return f"account:{self.uid}"


class InvalidAuthToken(Exception):
    """A presented token was invalid, expired, revoked, or disabled."""


class AuthServiceUnavailable(Exception):
    """The verifier could not reach its certificate or user service."""


class FirebaseVerifier:
    """One Firebase Admin app that verifies ID tokens for this process."""

    APP_NAME = "nutriparse-auth"

    def __init__(self, app):
        self.app = app

    @classmethod
    def from_settings(cls, settings) -> "FirebaseVerifier":
        """Build the verifier from the lifespan snapshot of ``Settings``.

        A malformed credential stops startup with a message that names the
        setting but never repeats its contents.
        """
        try:
            certificate = json.loads(settings.firebase_admin_credentials_json)
        except (TypeError, ValueError):
            raise ConfigurationError(
                "FIREBASE_ADMIN_CREDENTIALS_JSON is not valid JSON."
            ) from None
        try:
            credential = credentials.Certificate(certificate)
        except (TypeError, ValueError):
            raise ConfigurationError(
                "FIREBASE_ADMIN_CREDENTIALS_JSON is not a valid service account "
                "certificate."
            ) from None

        # Initialization is process-wide and happens once: a live-reloaded
        # setting must not create a second named app.
        try:
            app = firebase_admin.get_app(cls.APP_NAME)
        except ValueError:
            app = firebase_admin.initialize_app(credential, name=cls.APP_NAME)
        return cls(app=app)

    def verify(self, token: str) -> AuthIdentity:
        """Return the verified identity, or raise an outcome the route can map."""
        try:
            claims = firebase_auth.verify_id_token(
                token, app=self.app, check_revoked=True
            )
        except (
            firebase_auth.InvalidIdTokenError,
            firebase_auth.ExpiredIdTokenError,
            firebase_auth.RevokedIdTokenError,
            firebase_auth.UserDisabledError,
        ) as error:
            raise InvalidAuthToken("The token was not accepted.") from error
        except firebase_exceptions.FirebaseError as error:
            # Certificate fetch failures and unavailable/backend errors are
            # retryable; they must never be treated as a bad token or anonymous.
            raise AuthServiceUnavailable(
                "The token verifier is unavailable."
            ) from error

        uid = claims.get("uid")
        if not uid or not isinstance(uid, str):
            raise InvalidAuthToken("The token carried no verified user id.")
        email = claims.get("email")
        name = claims.get("name")
        return AuthIdentity(
            uid=uid,
            email=email if isinstance(email, str) else None,
            name=name if isinstance(name, str) else None,
        )
