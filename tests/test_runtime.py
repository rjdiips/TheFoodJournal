"""Tests for the lazy runtime accessors used by serverless hosts."""

import asyncio
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import httpx
from fastapi.testclient import TestClient

from app.config import ConfigurationError, SettingsProvider
from app.journal.transactions import SyncTransactions
from app.main import create_app
from app.runtime import (
    auth_verifier,
    close_runtime,
    database,
    ensure_logging,
    sync_transactions,
    transport,
)


def make_app(root: Path, **env):
    env_file = root / ".env"
    env_file.write_text(
        "\n".join(f"{key.upper()}={value}" for key, value in env.items()) + "\n",
        encoding="utf-8",
    )
    return create_app(
        settings_provider=SettingsProvider(env_file),
        image_cache_dir=root / "image-cache",
    )


class FakeClient:
    def __init__(self):
        self.names = []
        self.closed = False

    def __getitem__(self, name):
        self.names.append(name)
        return object()

    def close(self):
        self.closed = True


class RuntimeAccessorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.settings_provider = SettingsProvider(self.root / ".env")

    def test_database_returns_injected_database(self):
        fake = object()
        app = create_app(mongo_db=fake, settings_provider=self.settings_provider)
        self.assertIs(database(app), fake)

    def test_injected_none_database_is_not_replaced(self):
        app = create_app(
            mongo_db=None, settings_provider=self.settings_provider
        )
        self.assertIsNone(database(app))
        self.assertIsNone(app.state.mongo_client)

    def test_database_creates_one_client_and_reuses_it(self):
        fake = FakeClient()
        with mock.patch(
            "app.runtime.store.create_client", return_value=fake
        ) as create:
            app = make_app(self.root, MONGODB_URI="mongodb://test")
            first = database(app)
            second = database(app)
        self.assertIs(first, second)
        create.assert_called_once_with("mongodb://test")
        self.assertIs(app.state.mongo_client, fake)
        asyncio.run(close_runtime(app))
        self.assertTrue(fake.closed)

    def test_database_requires_uri(self):
        app = make_app(self.root)  # empty .env
        with self.assertRaises(ConfigurationError):
            database(app)

    def test_transport_creates_once_and_closes(self):
        app = create_app(
            settings_provider=self.settings_provider,
            http_transport=httpx.MockTransport(
                lambda request: httpx.Response(200, json={})
            ),
        )
        first = transport(app)
        self.assertIs(transport(app), first)
        asyncio.run(close_runtime(app))
        self.assertIsNone(app.state.transport)
        asyncio.run(close_runtime(app))  # idempotent

    def test_injected_transport_is_kept(self):
        fake = object()
        app = create_app(
            settings_provider=self.settings_provider,
            http_transport=httpx.MockTransport(
                lambda request: httpx.Response(200, json={})
            ),
        )
        app.state.transport = fake
        self.assertIs(transport(app), fake)

    def test_auth_verifier_returns_injected_verifier(self):
        fake = object()
        app = create_app(
            settings_provider=self.settings_provider, auth_verifier=fake
        )
        self.assertIs(auth_verifier(app), fake)

    def test_auth_verifier_builds_once_when_enabled(self):
        sentinel = object()
        env = dict(
            AUTH_ENABLED="true",
            FIREBASE_API_KEY="key",
            FIREBASE_AUTH_DOMAIN="domain",
            FIREBASE_PROJECT_ID="project",
            FIREBASE_APP_ID="app",
            FIREBASE_ADMIN_CREDENTIALS_JSON="{}",
        )
        app = make_app(self.root, **env)
        with mock.patch(
            "app.runtime.FirebaseVerifier.from_settings", return_value=sentinel
        ) as build:
            self.assertIs(auth_verifier(app), sentinel)
            self.assertIs(auth_verifier(app), sentinel)
        build.assert_called_once()

    def test_injected_sync_runner_is_kept(self):
        fake = object()
        app = create_app(
            settings_provider=self.settings_provider, sync_transactions=fake
        )
        self.assertIs(sync_transactions(app), fake)

    def test_sync_transactions_creates_once(self):
        app = make_app(self.root)
        first = sync_transactions(app)
        self.assertIs(sync_transactions(app), first)
        self.assertIsInstance(first, SyncTransactions)

    def test_close_runtime_keeps_injected_database(self):
        fake = object()
        app = create_app(mongo_db=fake, settings_provider=self.settings_provider)
        asyncio.run(close_runtime(app))
        self.assertIs(app.state.mongo_db, fake)
        self.assertIsNone(app.state.mongo_client)

    def test_close_runtime_does_not_clear_a_replaced_database(self):
        fake_client = FakeClient()
        with mock.patch(
            "app.runtime.store.create_client", return_value=fake_client
        ):
            app = make_app(self.root, MONGODB_URI="mongodb://test")
            database(app)
        replacement = object()
        app.state.mongo_db = replacement

        asyncio.run(close_runtime(app))

        self.assertIs(app.state.mongo_db, replacement)
        self.assertTrue(fake_client.closed)

    def test_ensure_logging_configures_once(self):
        app = make_app(self.root)
        with mock.patch("app.runtime.configure_logging") as configure:
            ensure_logging(app)
            ensure_logging(app)
        configure.assert_called_once()
        self.assertTrue(app.state.logging_configured)

    def test_lifespan_initializes_runtime_and_closes_only_what_it_created(self):
        fake_db = object()
        app = create_app(
            settings_provider=self.settings_provider,
            mongo_db=fake_db,
            http_transport=httpx.MockTransport(
                lambda request: httpx.Response(200, json={})
            ),
        )
        with TestClient(app):
            self.assertIsNotNone(app.state.transport)
            self.assertIsNotNone(app.state.sync_transactions)
            self.assertIs(app.state.mongo_db, fake_db)
        self.assertIsNone(app.state.transport)
        self.assertIs(app.state.mongo_db, fake_db)


class RuntimeConcurrencyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.settings_provider = SettingsProvider(self.root / ".env")

    def _run_together(self, call):
        results = []
        barrier = threading.Barrier(2)

        def worker():
            barrier.wait()
            results.append(call())

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        return results

    def test_database_creates_one_client_under_concurrent_first_calls(self):
        created = []

        def slow_create(uri):
            created.append(uri)
            time.sleep(0.05)
            return FakeClient()

        app = make_app(self.root, MONGODB_URI="mongodb://test")
        with mock.patch(
            "app.runtime.store.create_client", side_effect=slow_create
        ):
            results = self._run_together(lambda: database(app))
        self.assertEqual(created, ["mongodb://test"])
        self.assertIs(results[0], results[1])

    def test_transport_creates_one_client_under_concurrent_first_calls(self):
        created = []

        class SlowAsyncClient:
            def __init__(self, transport=None):
                created.append(self)
                time.sleep(0.05)

            async def aclose(self):
                pass

        app = create_app(
            settings_provider=self.settings_provider,
            http_transport=httpx.MockTransport(
                lambda request: httpx.Response(200, json={})
            ),
        )
        with mock.patch("app.runtime.httpx.AsyncClient", SlowAsyncClient):
            results = self._run_together(lambda: transport(app))
        self.assertEqual(len(created), 1)
        self.assertIs(results[0], results[1])


if __name__ == "__main__":
    unittest.main()
