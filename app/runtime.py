"""Lazy, idempotent runtime resources for serverless and long-lived hosts."""

import threading

import httpx

from .auth.firebase import FirebaseVerifier
from .config import ConfigurationError, Settings
from .journal import store
from .journal.transactions import SyncTransactions
from .logging_config import configure_logging
from .services.transport import ProviderTransport


def _lock(app) -> threading.RLock:
    """One re-entrant lock per app, so a first-use race cannot create twice."""
    lock = getattr(app.state, "runtime_lock", None)
    if lock is None:
        lock = threading.RLock()
        app.state.runtime_lock = lock
    return lock


def settings_for(app) -> Settings:
    return app.state.settings_provider.current()


def auth_settings(app) -> Settings:
    current = app.state.auth_settings
    if current is not None:
        return current
    with _lock(app):
        if app.state.auth_settings is None:
            app.state.auth_settings = settings_for(app)
        return app.state.auth_settings


def database(app):
    current = getattr(app.state, "mongo_db", None)
    if current is not None:
        return current
    if getattr(app.state, "mongo_db_injected", False):
        return None

    with _lock(app):
        current = getattr(app.state, "mongo_db", None)
        if current is not None:
            return current
        if getattr(app.state, "mongo_db_injected", False):
            return None

        settings = settings_for(app)
        if not settings.mongodb_uri:
            raise ConfigurationError(
                "MONGODB_URI is not configured; set it to a MongoDB "
                "connection string."
            )

        client = getattr(app.state, "mongo_client", None)
        if client is None:
            client = store.create_client(settings.mongodb_uri)
            app.state.mongo_client = client

        name = getattr(app.state, "mongo_db_name", None) or settings.mongodb_db
        current = client[name]
        app.state.mongo_db = current
        app.state.created_mongo_db = current
        return current


def transport(app) -> ProviderTransport:
    current = getattr(app.state, "transport", None)
    if current is not None:
        return current

    with _lock(app):
        current = getattr(app.state, "transport", None)
        if current is not None:
            return current
        client = httpx.AsyncClient(transport=app.state.http_transport)
        current = ProviderTransport(client, retry_delays=app.state.retry_delays)
        app.state.transport = current
        return current


def auth_verifier(app):
    current = getattr(app.state, "auth_verifier", None)
    if current is not None:
        return current

    with _lock(app):
        current = getattr(app.state, "auth_verifier", None)
        if current is not None:
            return current

        settings = auth_settings(app)
        if not settings.auth_enabled:
            return None

        current = FirebaseVerifier.from_settings(settings)
        app.state.auth_verifier = current
        return current


def sync_transactions(app) -> SyncTransactions:
    current = getattr(app.state, "sync_transactions", None)
    if current is not None:
        return current

    with _lock(app):
        current = getattr(app.state, "sync_transactions", None)
        if current is not None:
            return current
        current = SyncTransactions()
        app.state.sync_transactions = current
        return current


def ensure_logging(app) -> None:
    if getattr(app.state, "logging_configured", False):
        return
    with _lock(app):
        if getattr(app.state, "logging_configured", False):
            return
        configure_logging(settings_for(app).log_to_stdout)
        app.state.logging_configured = True


async def close_runtime(app) -> None:
    current = getattr(app.state, "transport", None)
    if current is not None:
        await current.close()
        app.state.transport = None

    client = getattr(app.state, "mongo_client", None)
    if client is not None:
        client.close()
        app.state.mongo_client = None
        created = getattr(app.state, "created_mongo_db", None)
        if created is not None and getattr(app.state, "mongo_db", None) is created:
            app.state.mongo_db = None
        app.state.created_mongo_db = None
