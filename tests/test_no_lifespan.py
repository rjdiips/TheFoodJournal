"""Routes must work when the ASGI lifespan never runs (serverless hosts)."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx
import mongomock
from pymongo.errors import InvalidURI

from app.config import SettingsProvider
from app.journal import store
from app.main import create_app
from app.runtime import close_runtime


class NoLifespanTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.env_file = self.root / ".env"
        self.env_file.write_text("MONGODB_URI=mongodb://stub\n", encoding="utf-8")
        self.mongo_db = mongomock.MongoClient().nutriparse
        # No injected database: requests must create the client lazily, as the
        # deployed function does after a cold start.
        create_client = mock.patch(
            "app.runtime.store.create_client",
            side_effect=lambda uri: mongomock.MongoClient(),
        )
        create_client.start()
        self.addCleanup(create_client.stop)
        self.app = create_app(
            settings_provider=SettingsProvider(self.env_file),
            image_cache_dir=self.root / "image-cache",
        )
        self.transport = httpx.ASGITransport(app=self.app)
        self.client = httpx.AsyncClient(
            transport=self.transport, base_url="http://test"
        )

    async def asyncTearDown(self):
        await self.client.aclose()
        await close_runtime(self.app)

    async def test_config_works_without_lifespan(self):
        response = await self.client.get("/api/config")
        self.assertEqual(response.status_code, 200)
        self.assertIn("provider", response.json())

    async def test_health_works_without_lifespan(self):
        response = await self.client.get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})
        self.assertIsNotNone(self.app.state.mongo_client)

    async def test_health_returns_503_for_invalid_uri(self):
        app = create_app(
            settings_provider=SettingsProvider(self.env_file),
            image_cache_dir=self.root / "invalid-uri-image-cache",
        )
        with mock.patch(
            "app.runtime.store.create_client",
            side_effect=InvalidURI("bad uri"),
        ):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://test"
            ) as client:
                response = await client.get("/health")
        await close_runtime(app)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json(), {"status": "unavailable"})

    async def test_journal_reads_and_writes_without_lifespan(self):
        headers = {"X-Journal-Id": store.DEFAULT_JOURNAL_ID}
        read = await self.client.get("/api/journal", headers=headers)
        self.assertEqual(read.status_code, 200)
        write = await self.client.post(
            "/api/journal/entries",
            headers=headers,
            json={"entries": [{"name": "Roti", "calories": 120}]},
        )
        self.assertEqual(write.status_code, 200)
        self.assertEqual(write.json()["entries"][0]["name"], "Roti")
        self.assertIsNotNone(self.app.state.mongo_client)

    async def test_parse_works_without_lifespan(self):
        env = dict(
            LLM_PROVIDER="openrouter",
            OPENROUTER_API_KEY="test",
            OPENROUTER_MODEL="test",
            OPENROUTER_FREE_TRIES=0,
        )
        env_file = self.root / "parse.env"
        env_file.write_text(
            "\n".join(f"{key}={value}" for key, value in env.items()) + "\n",
            encoding="utf-8",
        )

        def handler(request):
            content = json.dumps({
                "items": [{
                    "name": "rice",
                    "portion": "1 cup",
                    "calories": 200,
                    "protein": 4,
                    "carbs": 45,
                    "fat": 1,
                }]
            })
            return httpx.Response(200, json={
                "choices": [{"message": {"content": content}}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 2},
            })

        app = create_app(
            settings_provider=SettingsProvider(env_file),
            mongo_db=self.mongo_db,
            image_cache_dir=self.root / "parse-image-cache",
            http_transport=httpx.MockTransport(handler),
        )
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            response = await client.post("/api/parse", json={"text": "rice"})
        await close_runtime(app)
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["items"][0]["name"], "rice")
        self.assertEqual(payload["totals"]["calories"], 200)

    async def test_auth_config_works_without_lifespan(self):
        env = dict(
            AUTH_ENABLED="true",
            FIREBASE_API_KEY="key",
            FIREBASE_AUTH_DOMAIN="domain",
            FIREBASE_PROJECT_ID="project",
            FIREBASE_APP_ID="app",
            FIREBASE_ADMIN_CREDENTIALS_JSON="{}",
        )
        env_file = self.root / "auth.env"
        env_file.write_text(
            "\n".join(f"{key}={value}" for key, value in env.items()) + "\n",
            encoding="utf-8",
        )
        app = create_app(
            settings_provider=SettingsProvider(env_file),
            mongo_db=self.mongo_db,
            image_cache_dir=self.root / "auth-image-cache",
        )
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            response = await client.get("/api/auth/config")
        await close_runtime(app)
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertIs(payload["enabled"], True)
        self.assertEqual(payload["apiKey"], "key")


if __name__ == "__main__":
    unittest.main()
