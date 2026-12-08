#!/usr/bin/env python3
"""Tests for the FastAPI surface.

The web app's contract is mostly status codes and one response shape, because
both front ends read `payload.error` and otherwise expect a whole journal
document. These tests pin that contract down: the route allowlist, the journal
round trip, the body rules, and the same-origin check on writes.

Run them with:  python -m unittest discover -s tests
"""

import base64
import asyncio
import json
import logging
import os
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

PNG_BYTES = b"\x89PNG\r\n\x1a\ncached recipe image"
IMAGE_URL_REGEX = r"^/api/recipe-image/[0-9a-f]{64}\.png$"

try:
    import httpx
    import mongomock
    from fastapi.testclient import TestClient
    from pymongo.errors import ConnectionFailure

    from app.config import (
        DEFAULT_COOK_TIMEOUT,
        DEFAULT_LOCAL_TIMEOUT,
        DEFAULT_OPENROUTER_MODEL,
        DEFAULT_PARSE_TIMEOUT,
        IMAGE_TIMEOUT,
        MAX_MEAL_ITEMS,
        MAX_REQUEST_BYTES,
        RECIPE_COUNT,
        ConfigurationError,
        Settings,
        SettingsProvider,
    )
    from app import logging_config
    from app.journal import store, usage
    import app.main as main_module
    from app.main import create_app
    from app.services import nutrition, recipes
    from app.services.llm import LLMRequestError
    from app.web.routers import ai, images
except Exception as error:  # pragma: no cover - only without the API dependencies
    TestClient = None
    SKIP_REASON = f"API dependencies are unavailable: {error}"


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class ApiTestCase(unittest.TestCase):
    # Subclasses may inject a stubbed provider transport and zero delays.
    http_transport = None
    retry_delays = None

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)

        self.root = Path(self._tmp.name)
        self.env_file = self.root / ".env"
        self.env_file.write_text("", encoding="utf-8")
        self.image_cache_dir = self.root / "image-cache"
        self.mongo_db = mongomock.MongoClient().nutriparse
        self.journal_headers = {"X-Journal-Id": store.DEFAULT_JOURNAL_ID}
        self.settings_provider = SettingsProvider(self.env_file)
        self.app = create_app(
            settings_provider=self.settings_provider,
            mongo_db=self.mongo_db,
            image_cache_dir=self.image_cache_dir,
            http_transport=self.http_transport,
            retry_delays=self.retry_delays,
        )
        # Enter the context manager so the lifespan creates the shared client.
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.client = stack.enter_context(
            TestClient(self.app, base_url="http://localhost:8100")
        )

    def set_settings(self, **values):
        """Write a temporary .env and reload it, as an operator edit would."""
        lines = []
        for key, value in values.items():
            if isinstance(value, bool):
                value = "true" if value else "false"
            lines.append(f"{key.upper()}={value}")
        self.env_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
        self.settings_provider.reload()
        return self.settings_provider.current()

    def write_headers(self, **extra):
        return {**self.journal_headers, **extra}

    def entry(self, **overrides):
        row = {
            "name": "Roti (whole wheat)",
            "calories": 110,
            "protein": 3,
            "carbs": 22,
            "fat": 0.5,
            "meal": "lunch",
            "date": "2026-10-21",
        }
        row.update(overrides)
        return row

    def assert_error(self, response, status, message):
        self.assertEqual(response.status_code, status)
        self.assertEqual(response.json(), {"error": message})
        self.assertTrue(response.headers["content-type"].startswith("application/json"))


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class TestServerBinding(unittest.TestCase):
    def test_main_passes_the_configured_address_to_uvicorn(self):
        settings = Settings(
            _env_file=None,
            mongodb_uri="mongodb://test",
            host="0.0.0.0",
            port=10000,
        )
        with mock.patch.object(
            main_module.app.state, "settings_provider"
        ) as provider:
            provider.current.return_value = settings
            with mock.patch("uvicorn.run") as run:
                main_module.main()
        run.assert_called_once()
        self.assertEqual(run.call_args.kwargs["host"], "0.0.0.0")
        self.assertEqual(run.call_args.kwargs["port"], 10000)


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class TestLoggingWiring(unittest.TestCase):
    def clear_handlers(self):
        for logger in (logging_config.LOGGER, logging_config.IMAGE_LOGGER):
            for handler in list(logger.handlers):
                logger.removeHandler(handler)
                handler.close()

    def test_lifespan_sends_both_ai_loggers_to_stdout_when_configured(self):
        self.addCleanup(self.clear_handlers)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env_file = root / ".env"
            env_file.write_text("LOG_TO_STDOUT=true\n", encoding="utf-8")
            log_dir = root / "logs"
            app = create_app(
                settings_provider=SettingsProvider(env_file),
                mongo_db=mongomock.MongoClient().nutriparse,
                image_cache_dir=root / "image-cache",
            )
            with mock.patch.object(logging_config, "LOG_DIR", log_dir), \
                 mock.patch.object(
                     logging_config, "LOG_FILE", log_dir / "llm.log"
                 ), mock.patch.object(
                     logging_config, "IMAGE_LOG_FILE", log_dir / "image.log"
                 ):
                try:
                    with TestClient(app):
                        for logger in (
                            logging_config.LOGGER,
                            logging_config.IMAGE_LOGGER,
                        ):
                            self.assertEqual(len(logger.handlers), 1)
                            self.assertIsInstance(
                                logger.handlers[0], logging.StreamHandler
                            )
                            self.assertNotIsInstance(
                                logger.handlers[0], logging.FileHandler
                            )
                            self.assertIs(logger.handlers[0].stream, sys.stdout)
                        self.assertFalse(log_dir.exists())
                finally:
                    # Close file handlers before TemporaryDirectory cleanup,
                    # which cannot delete an open log file on Windows.
                    self.clear_handlers()


class TestStaticAllowlist(ApiTestCase):
    def test_health_reports_ok(self):
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})

    def test_health_reports_unavailable_without_a_database(self):
        self.app.state.mongo_db = None
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json(), {"status": "unavailable"})

    def test_health_reports_unavailable_when_the_ping_fails(self):
        class FailingDatabase:
            def command(self, *args, **kwargs):
                raise ConnectionFailure("no primary")

        self.app.state.mongo_db = FailingDatabase()
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json(), {"status": "unavailable"})

    def test_openapi_documents_every_json_body(self):
        schema = self.app.openapi()
        operations = (
            ("/api/parse", "post"),
            ("/api/leftover-alchemist", "post"),
            ("/api/recipe-image", "post"),
            ("/api/journal/entries", "post"),
            ("/api/journal/goal", "post"),
            ("/api/journal/entries/{entry_id}", "put"),
        )
        for path, method in operations:
            with self.subTest(path=path):
                request_body = schema["paths"][path][method]["requestBody"]
                self.assertIn("application/json", request_body["content"])

    def test_openapi_documents_response_models(self):
        schema = self.app.openapi()
        for path, method in (
            ("/api/parse", "post"),
            ("/api/leftover-alchemist", "post"),
            ("/api/config", "get"),
            ("/api/journal", "get"),
            ("/health", "get"),
        ):
            with self.subTest(path=path):
                content = schema["paths"][path][method]["responses"]["200"]["content"]
                self.assertIn("application/json", content)

    def test_public_files_are_served(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.headers["content-type"].startswith("text/html"))

        asset = self.client.get("/assets/js/nutriparse.js")
        self.assertEqual(asset.status_code, 200)
        self.assertTrue(asset.headers["content-type"].startswith("text/javascript"))

    def test_journal_surface_is_served(self):
        page = self.client.get("/food-journal.html")
        self.assertEqual(page.status_code, 200)
        self.assertTrue(page.headers["content-type"].startswith("text/html"))

        style = self.client.get("/food-journal.css")
        self.assertEqual(style.status_code, 200)
        self.assertTrue(style.headers["content-type"].startswith("text/css"))

        client = self.client.get("/journal-client.js")
        self.assertEqual(client.status_code, 200)
        self.assertTrue(client.headers["content-type"].startswith("text/javascript"))

        page_asset = self.client.get("/assets/js/food-journal.js")
        self.assertEqual(page_asset.status_code, 200)
        self.assertTrue(page_asset.headers["content-type"].startswith("text/javascript"))

    def test_retired_legacy_scripts_are_not_served(self):
        for path in ("/nutriparse.js", "/food-journal.js"):
            with self.subTest(path=path):
                self.assert_error(self.client.get(path), 404, "Not Found")

    def test_private_files_are_not_reachable(self):
        for path in ("/requirements.txt", "/.env", "/store.py", "/data.json", "/app/main.py"):
            with self.subTest(path=path):
                self.assert_error(self.client.get(path), 404, "Not Found")


def milliseconds(seconds):
    return int(round(seconds * 1000))


class TestRuntimeConfig(ApiTestCase):
    def test_openrouter_defaults_are_reported_in_milliseconds(self):
        response = self.client.get("/api/config")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {
            "provider": "openrouter",
            "model": DEFAULT_OPENROUTER_MODEL,
            "parse_timeout_ms": milliseconds(DEFAULT_PARSE_TIMEOUT),
            "cook_timeout_ms": milliseconds(DEFAULT_COOK_TIMEOUT),
            "image_timeout_ms": milliseconds(IMAGE_TIMEOUT),
            "key_required": True,
            "free_tries": 0,
        })

    def test_the_response_is_not_cached(self):
        response = self.client.get("/api/config")
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")

    def test_local_provider_reports_the_local_default(self):
        self.set_settings(llm_provider="local", llm_model="local-test")
        body = self.client.get("/api/config").json()
        self.assertEqual(body["provider"], "local")
        self.assertEqual(body["model"], "local-test")
        self.assertEqual(body["parse_timeout_ms"], milliseconds(DEFAULT_LOCAL_TIMEOUT))
        self.assertEqual(body["cook_timeout_ms"], milliseconds(DEFAULT_LOCAL_TIMEOUT))

    def test_a_server_key_means_the_browser_need_not_supply_one(self):
        self.set_settings(openrouter_api_key="server-key")
        self.assertFalse(self.client.get("/api/config").json()["key_required"])

    def test_a_local_provider_never_asks_for_a_browser_key(self):
        self.set_settings(llm_provider="local")
        self.assertFalse(self.client.get("/api/config").json()["key_required"])

    def test_llm_timeout_overrides_both_llm_timeouts(self):
        self.set_settings(llm_provider="openrouter", llm_timeout=12.5)
        body = self.client.get("/api/config").json()
        self.assertEqual(body["parse_timeout_ms"], 12500)
        self.assertEqual(body["cook_timeout_ms"], 12500)
        # An LLM override leaves the local image service alone.
        self.assertEqual(body["image_timeout_ms"], milliseconds(IMAGE_TIMEOUT))

    def test_image_timeout_comes_from_the_typed_settings(self):
        self.set_settings(local_image_timeout=90)
        body = self.client.get("/api/config").json()
        self.assertEqual(body["image_timeout_ms"], 90000)

    def test_editing_the_timeout_changes_the_next_response(self):
        self.set_settings(llm_provider="openrouter", llm_timeout=10)
        first = self.client.get("/api/config").json()
        self.set_settings(llm_provider="openrouter", llm_timeout=90)
        second = self.client.get("/api/config").json()
        self.assertEqual(first["parse_timeout_ms"], 10000)
        self.assertEqual(first["cook_timeout_ms"], 10000)
        self.assertEqual(second["parse_timeout_ms"], 90000)
        self.assertEqual(second["cook_timeout_ms"], 90000)

    def test_editing_the_provider_changes_the_next_response(self):
        self.set_settings(llm_provider="local", llm_model="first-model")
        first = self.client.get("/api/config").json()
        self.set_settings(llm_provider="openrouter", openrouter_model="second-model")
        second = self.client.get("/api/config").json()
        self.assertEqual((first["provider"], first["model"]), ("local", "first-model"))
        self.assertEqual((second["provider"], second["model"]), ("openrouter", "second-model"))


class TestJournal(ApiTestCase):
    def post_entries(self, *entries, headers=None):
        return self.client.post(
            "/api/journal/entries",
            json={"entries": list(entries)},
            headers=self.write_headers(**(headers or {})),
        )

    def test_round_trip_returns_the_whole_document(self):
        created = self.post_entries(self.entry())
        self.assertEqual(created.status_code, 200)
        document = created.json()
        self.assertEqual(document["calorie_goal"], 2000)
        self.assertEqual(len(document["entries"]), 1)
        entry_id = document["entries"][0]["id"]

        read = self.client.get("/api/journal", headers=self.journal_headers)
        self.assertEqual(read.json()["entries"][0]["id"], entry_id)

        goal = self.client.post(
            "/api/journal/goal",
            json={"calorie_goal": 2200},
            headers=self.write_headers(),
        )
        self.assertEqual(goal.status_code, 200)
        self.assertEqual(goal.json()["calorie_goal"], 2200)

        deleted = self.client.delete(
            f"/api/journal/entries/{entry_id}", headers=self.journal_headers
        )
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(deleted.json()["entries"], [])

    def test_portion_survives_the_round_trip(self):
        created = self.post_entries(self.entry(portion="2 rotis"))
        self.assertEqual(created.status_code, 200)
        self.assertEqual(created.json()["entries"][0]["portion"], "2 rotis")

        read = self.client.get("/api/journal", headers=self.journal_headers)
        self.assertEqual(read.json()["entries"][0]["portion"], "2 rotis")

    def test_update_replaces_an_entry(self):
        created = self.post_entries(self.entry())
        entry_id = created.json()["entries"][0]["id"]

        updated = self.client.put(
            f"/api/journal/entries/{entry_id}",
            json={"entries": [self.entry(name="Dal", calories=150, portion="1 bowl")]},
            headers=self.write_headers(),
        )
        self.assertEqual(updated.status_code, 200)
        rows = updated.json()["entries"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], entry_id)
        self.assertEqual((rows[0]["name"], rows[0]["portion"]), ("Dal", "1 bowl"))

    def test_update_of_unknown_entry_is_404(self):
        response = self.client.put(
            "/api/journal/entries/not-there",
            json={"entries": [self.entry()]},
            headers=self.write_headers(),
        )
        self.assert_error(response, 404, "That entry is no longer in the journal.")

    def test_update_needs_entries(self):
        created = self.post_entries(self.entry())
        entry_id = created.json()["entries"][0]["id"]
        response = self.client.put(
            f"/api/journal/entries/{entry_id}",
            json={"entries": []},
            headers=self.write_headers(),
        )
        self.assert_error(response, 400, "Send at least one entry.")

    def test_cross_origin_updates_are_refused(self):
        created = self.post_entries(self.entry())
        entry_id = created.json()["entries"][0]["id"]
        response = self.client.put(
            f"/api/journal/entries/{entry_id}",
            json={"entries": [self.entry()]},
            headers=self.write_headers(Origin="https://evil.example"),
        )
        self.assert_error(response, 403, "Journal writes must come from the Food Journal")

    def test_cross_origin_writes_are_refused(self):
        response = self.client.post(
            "/api/journal/goal",
            json={"calorie_goal": 2200},
            headers=self.write_headers(Origin="https://evil.example"),
        )
        self.assert_error(response, 403, "Journal writes must come from the Food Journal")
        self.assertEqual(self.mongo_db[store.COLLECTION].count_documents({}), 0)

    def test_a_write_from_the_public_origin_is_allowed(self):
        response = self.client.post(
            "/api/journal/goal",
            json={"calorie_goal": 2200},
            headers=self.write_headers(
                Host="nutriparse.onrender.com",
                Origin="https://nutriparse.onrender.com",
                **{"X-Forwarded-Proto": "https"},
            ),
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["calorie_goal"], 2200)

    def test_an_origin_with_the_request_port_still_matches_host(self):
        response = self.client.post(
            "/api/journal/goal",
            json={"calorie_goal": 2200},
            headers=self.write_headers(Origin="http://localhost:8100"),
        )
        self.assertEqual(response.status_code, 200)

    def test_a_write_without_an_origin_is_allowed(self):
        response = self.client.post(
            "/api/journal/goal",
            json={"calorie_goal": 2200},
            headers=self.journal_headers,
        )
        self.assertEqual(response.status_code, 200)

    def test_invalid_entries_are_rejected_by_the_store(self):
        response = self.post_entries(self.entry(meal="brunch"))
        self.assert_error(response, 400, "Meal must be one of: breakfast, lunch, dinner, snack.")

    def test_unknown_entry_is_404(self):
        response = self.client.delete(
            "/api/journal/entries/not-there", headers=self.journal_headers
        )
        self.assert_error(response, 404, "That entry is no longer in the journal.")

    def test_a_malformed_document_is_500(self):
        self.mongo_db[store.COLLECTION].insert_one(
            {"_id": store.DEFAULT_JOURNAL_ID, "entries": "nope"}
        )
        response = self.client.get("/api/journal", headers=self.journal_headers)
        self.assertEqual(response.status_code, 500)
        self.assertIn("list of entries", response.json()["error"])

    def test_two_journals_never_see_each_other(self):
        other = "b" * 32
        self.post_entries(self.entry(name="Roti"))
        created = self.client.post(
            "/api/journal/entries",
            json={"entries": [self.entry(name="Dal")]},
            headers={"X-Journal-Id": other},
        )
        self.assertEqual(created.status_code, 200)

        mine = self.client.get("/api/journal", headers=self.journal_headers).json()
        theirs = self.client.get("/api/journal", headers={"X-Journal-Id": other}).json()
        self.assertEqual([row["name"] for row in mine["entries"]], ["Roti"])
        self.assertEqual([row["name"] for row in theirs["entries"]], ["Dal"])

    def test_a_goal_in_one_journal_does_not_change_another(self):
        other = "b" * 32
        self.client.post(
            "/api/journal/goal",
            json={"calorie_goal": 2200},
            headers=self.write_headers(),
        )
        theirs = self.client.get("/api/journal", headers={"X-Journal-Id": other}).json()
        self.assertEqual(theirs["calorie_goal"], 2000)

    def test_a_missing_or_malformed_id_is_refused(self):
        for headers in ({}, {"X-Journal-Id": "short"}, {"X-Journal-Id": "A" * 32}):
            with self.subTest(headers=headers):
                response = self.client.get("/api/journal", headers=headers)
                self.assert_error(response, 400, "X-Journal-Id must be 32 lowercase hex characters.")

    def test_an_unknown_well_formed_id_reads_a_fresh_journal(self):
        journal_id = "c" * 32
        response = self.client.get(
            "/api/journal", headers={"X-Journal-Id": journal_id}
        )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual((body["calorie_goal"], body["entries"]), (2000, []))
        self.assertNotIn("updated_at", body)
        self.assertIsNone(
            self.mongo_db[store.COLLECTION].find_one({"_id": journal_id})
        )

    def test_delete_wipes_only_the_calling_journal(self):
        other = "b" * 32
        self.post_entries(self.entry(name="Roti"))
        self.client.post(
            "/api/journal/entries",
            json={"entries": [self.entry(name="Dal")]},
            headers={"X-Journal-Id": other},
        )
        response = self.client.delete("/api/journal", headers=self.write_headers())
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["entries"], [])
        self.assertEqual(
            self.client.get("/api/journal", headers=self.journal_headers).json()["entries"],
            [],
        )
        self.assertEqual(
            len(self.client.get("/api/journal", headers={"X-Journal-Id": other})
                .json()["entries"]),
            1,
        )

    def test_a_database_outage_is_503_on_read(self):
        from pymongo.errors import ServerSelectionTimeoutError

        class Unreachable:
            def __getitem__(self, name):
                return self

            def find_one(self, *args, **kwargs):
                raise ServerSelectionTimeoutError("no server")

        self.app.state.mongo_db = Unreachable()
        response = self.client.get("/api/journal", headers=self.journal_headers)
        self.assert_error(response, 503, "The journal is busy; try again.")

    def test_the_journal_outlives_the_application_instance(self):
        self.post_entries(self.entry(name="Roti"))
        second = create_app(
            settings_provider=self.settings_provider,
            mongo_db=self.mongo_db,
            image_cache_dir=self.image_cache_dir,
        )
        with TestClient(second, base_url="http://localhost:8100") as client:
            document = client.get("/api/journal", headers=self.journal_headers).json()
        self.assertEqual([row["name"] for row in document["entries"]], ["Roti"])


class TestStartup(ApiTestCase):
    def test_a_missing_mongodb_uri_fails_at_startup(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text("", encoding="utf-8")
            app = create_app(
                settings_provider=SettingsProvider(env_file),
                image_cache_dir=Path(tmp) / "image-cache",
            )
            with mock.patch.dict(os.environ, {"MONGODB_URI": ""}):
                with self.assertRaises(ConfigurationError) as caught:
                    with TestClient(app):
                        pass
        self.assertIn("MONGODB_URI", str(caught.exception))


class TestRequestBodies(ApiTestCase):
    def test_content_type_must_be_json(self):
        response = self.client.post(
            "/api/parse", content=b"{}", headers={"Content-Type": "text/plain"}
        )
        self.assert_error(response, 415, "Content-Type must be application/json")

    def test_invalid_json_is_400(self):
        response = self.client.post(
            "/api/parse", content=b"{ nope", headers={"Content-Type": "application/json"}
        )
        self.assert_error(response, 400, "Invalid JSON body")

    def test_body_must_be_an_object(self):
        response = self.client.post(
            "/api/parse", content=b"[1, 2]", headers={"Content-Type": "application/json"}
        )
        self.assert_error(response, 400, "JSON body must be an object")

    def test_oversized_body_is_413(self):
        body = b'{"text":"' + b"a" * MAX_REQUEST_BYTES + b'"}'
        response = self.client.post(
            "/api/parse", content=body, headers={"Content-Type": "application/json"}
        )
        self.assert_error(response, 413, "Request body is too large")

    def test_blank_meal_is_400(self):
        response = self.client.post("/api/parse", json={"text": "   "})
        self.assert_error(response, 400, "Describe at least one food")

    def test_an_unknown_meal_is_rejected(self):
        response = self.client.post(
            "/api/leftover-alchemist", json={"ingredients": "dal", "meal": "brunch"}
        )
        self.assert_error(
            response, 400, "Meal must be one of: breakfast, lunch, dinner, snack"
        )

    def test_an_overlong_cuisine_is_rejected(self):
        response = self.client.post(
            "/api/leftover-alchemist",
            json={"ingredients": "dal", "meal": "lunch", "cuisine": "x" * 41},
        )
        self.assert_error(response, 400, "Cuisine must be 40 characters or fewer")

    def test_unknown_route_is_404(self):
        self.assert_error(self.client.get("/api/nope"), 404, "Not Found")


class TestResponseModels(ApiTestCase):
    """Typed responses must accept the real shapes the services produce."""

    def test_success_responses_keep_the_api_headers(self):
        response = self.client.get("/api/journal", headers=self.journal_headers)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")

    def test_legacy_numeric_ids_survive_the_response_model(self):
        self.mongo_db[store.COLLECTION].insert_one({
            "_id": store.DEFAULT_JOURNAL_ID,
            "calorie_goal": 1800,
            "entries": [{
                "id": 1750000000.5, "name": "Dal", "calories": 150,
                "meal": "lunch", "date": "2026-10-20",
                "protein": 9, "carbs": 20, "fat": 4,
            }],
        })
        response = self.client.get("/api/journal", headers=self.journal_headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["entries"][0]["id"], "1750000000.5")

    def test_parse_success_matches_the_response_model(self):
        original = ai.parse_meal
        self.addCleanup(setattr, ai, "parse_meal", original)

        async def parse_stub(text, env, transport):
            return {
                "items": [{
                    "name": "Dal", "portion": "1 bowl", "calories": 150,
                    "protein": 9, "carbs": 20, "fat": 4,
                }],
                "totals": {"calories": 150, "protein": 9, "carbs": 20, "fat": 4},
                "meta": {
                    "provider": "local", "model": "test", "elapsed_ms": 5,
                    "prompt_tokens": 10, "completion_tokens": 20,
                },
            }

        ai.parse_meal = parse_stub
        response = self.client.post("/api/parse", json={"text": "dal"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["items"][0]["name"], "Dal")
        self.assertEqual(response.json()["totals"]["calories"], 150)

    def test_recipe_success_matches_the_response_model(self):
        original = ai.suggest_recipes
        self.addCleanup(setattr, ai, "suggest_recipes", original)
        recipe = {
            "title": "Dal",
            "description": "A bowl",
            "ingredients_used": ["dal"],
            "pantry_extras": [],
            "steps": ["Boil", "Simmer", "Season", "Serve"],
            "servings": 2,
            "nutrition": {"calories": 300, "protein": 12, "carbs": 40, "fat": 8},
            "image": None,
            "image_pending": False,
            "image_unavailable": True,
        }
        seen = {}
        async def recipes_stub(ingredients, meal, cuisine, env, transport):
            seen.update(ingredients=ingredients, meal=meal, cuisine=cuisine)
            return {
                "recipes": [recipe, recipe, recipe],
                "meta": {
                    "provider": "local", "model": "test", "elapsed_ms": 5,
                    "prompt_tokens": 10, "completion_tokens": 20,
                },
            }

        ai.suggest_recipes = recipes_stub
        response = self.client.post(
            "/api/leftover-alchemist",
            json={"ingredients": "dal", "meal": "lunch", "cuisine": "Indian"},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(seen, {"ingredients": "dal", "meal": "lunch", "cuisine": "Indian"})
        self.assertEqual(len(response.json()["recipes"]), RECIPE_COUNT)

    def test_image_success_matches_the_response_model(self):
        original = images.generate_local_recipe_image
        self.addCleanup(setattr, images, "generate_local_recipe_image", original)

        async def image_stub(recipe, endpoint, settings, transport):
            return PNG_BYTES

        images.generate_local_recipe_image = image_stub
        self.set_settings(
            local_image_generation_enabled=True,
            local_image_api_url="http://127.0.0.1:7860/sdapi/v1/txt2img",
        )
        response = self.client.post(
            "/api/recipe-image", json={"title": "Dal", "description": "A bowl"}
        )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertRegex(body["image"], IMAGE_URL_REGEX)
        self.assertFalse(body["cached"])
        self.assertNotIn("base64", response.text)


class TestRecipeImageCache(ApiTestCase):
    """Generated images live once under a content hash and are served by URL."""

    def setUp(self):
        super().setUp()
        self.generated = 0
        original = images.generate_local_recipe_image
        self.addCleanup(setattr, images, "generate_local_recipe_image", original)

        async def image_stub(recipe, endpoint, settings, transport):
            self.generated += 1
            return PNG_BYTES

        images.generate_local_recipe_image = image_stub
        self.enable_images()

    def post_image(self, title="Dal", description="A bowl"):
        return self.client.post(
            "/api/recipe-image", json={"title": title, "description": description}
        )

    def enable_images(self, **overrides):
        self.set_settings(
            local_image_generation_enabled=True,
            local_image_api_url="http://127.0.0.1:7860/sdapi/v1/txt2img",
            **overrides,
        )

    def stored_path(self, url):
        return self.image_cache_dir / url.rsplit("/", 1)[-1]

    def test_first_request_stores_the_png_and_returns_a_url(self):
        response = self.post_image()
        self.assertEqual(response.status_code, 200)
        body = response.json()

        self.assertEqual(set(body), {"image", "cached"})
        self.assertFalse(body["cached"])
        self.assertRegex(body["image"], IMAGE_URL_REGEX)
        self.assertNotIn("base64", response.text)
        self.assertEqual(self.stored_path(body["image"]).read_bytes(), PNG_BYTES)

    def test_the_url_serves_the_png_with_an_immutable_cache_header(self):
        url = self.post_image().json()["image"]

        response = self.client.get(url)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, PNG_BYTES)
        self.assertEqual(response.headers["content-type"], "image/png")
        self.assertEqual(
            response.headers["cache-control"],
            "public, max-age=31536000, immutable",
        )

    def test_a_repeat_request_reuses_the_stored_image(self):
        first = self.post_image().json()
        second = self.post_image().json()

        self.assertFalse(first["cached"])
        self.assertTrue(second["cached"])
        self.assertEqual(second["image"], first["image"])
        self.assertEqual(self.generated, 1)

    def test_whitespace_around_the_recipe_does_not_change_the_hash(self):
        first = self.post_image(title="Dal", description="A bowl").json()
        second = self.post_image(title="  Dal  ", description=" A   bowl ").json()

        self.assertEqual(second["image"], first["image"])
        self.assertTrue(second["cached"])
        self.assertEqual(self.generated, 1)

    def test_dimensions_and_steps_are_part_of_the_hash(self):
        first = self.post_image().json()["image"]
        self.enable_images(local_image_width=320)
        second = self.post_image().json()
        self.enable_images(local_image_height=240)
        third = self.post_image().json()
        self.enable_images(local_image_steps=9)
        fourth = self.post_image().json()

        self.assertEqual(
            len({first, second["image"], third["image"], fourth["image"]}), 4
        )
        self.assertFalse(second["cached"])
        self.assertFalse(third["cached"])
        self.assertFalse(fourth["cached"])
        self.assertEqual(self.generated, 4)

    def test_an_unknown_hash_is_404(self):
        response = self.client.get(f"/api/recipe-image/{'0' * 64}.png")

        self.assert_error(response, 404, "Recipe image was not found")

    def test_disabled_generation_is_503_even_when_an_image_is_cached(self):
        self.post_image()
        self.set_settings(local_image_generation_enabled=False)

        response = self.post_image()

        self.assert_error(response, 503, "Local image generation is disabled")
        self.assertEqual(self.generated, 1)

    def test_storing_the_same_hash_again_keeps_the_first_bytes(self):
        images.store_recipe_image(self.image_cache_dir, "a" * 64, b"first image")
        images.store_recipe_image(self.image_cache_dir, "a" * 64, b"second image")

        stored = images.recipe_image_path(self.image_cache_dir, "a" * 64)
        self.assertEqual(stored.read_bytes(), b"first image")


class TestAiAndImages(ApiTestCase):
    def test_missing_provider_key_is_502(self):
        response = self.client.post("/api/parse", json={"text": "2 rotis and dal"})
        self.assert_error(
            response,
            502,
            "No OpenRouter key is configured. Add your key in the app to use "
            "Estimate and Cook.",
        )

    def test_disabled_image_generation_is_503(self):
        self.set_settings(local_image_generation_enabled=False)
        response = self.client.post(
            "/api/recipe-image", json={"title": "Dal", "description": "A bowl of dal"}
        )
        self.assert_error(response, 503, "Local image generation is disabled")

    def test_an_invalid_env_edit_is_a_clear_500(self):
        before = self.env_file.stat().st_mtime_ns
        self.env_file.write_text("LLM_PROVIDER=cloud\n", encoding="utf-8")
        newer = before + 1_000_000
        os.utime(self.env_file, ns=(newer, newer))

        response = self.client.post("/api/parse", json={"text": "dal"})
        self.assert_error(
            response, 500, "The .env file has invalid settings; check the server log"
        )

    def test_editing_the_env_file_applies_to_the_next_request(self):
        before = self.env_file.stat().st_mtime_ns
        self.env_file.write_text(
            "LOCAL_IMAGE_GENERATION_ENABLED=false\n", encoding="utf-8"
        )
        newer = before + 1_000_000
        os.utime(self.env_file, ns=(newer, newer))

        response = self.client.post(
            "/api/recipe-image", json={"title": "Dal", "description": "A bowl of dal"}
        )
        self.assert_error(response, 503, "Local image generation is disabled")


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class TestProviderTransport(ApiTestCase):
    """The routes use the shared async client with a stubbed provider."""

    def setUp(self):
        self.calls = 0
        self.statuses = []
        self.http_transport = httpx.MockTransport(self.handle)
        self.retry_delays = (0.0, 0.0)
        super().setUp()
        self.set_settings(
            llm_provider="local",
            llm_base_url="http://model.test/v1",
            llm_model="stub",
            local_image_generation_enabled=True,
            local_image_api_url="http://images.test/txt2img",
        )

    def handle(self, request):
        self.calls += 1
        status = self.statuses.pop(0) if self.statuses else 200
        if status != 200:
            return httpx.Response(status)
        if request.url.path.endswith("/chat/completions"):
            return httpx.Response(200, json={
                "choices": [{"message": {"content": json.dumps({"items": [{
                    "name": "Dal", "portion": "1 bowl", "calories": 150,
                    "protein": 9, "carbs": 20, "fat": 4,
                }]})}}],
                "usage": {"prompt_tokens": 3, "completion_tokens": 4},
            })
        encoded = base64.b64encode(b"fake png").decode()
        return httpx.Response(200, json={"images": [encoded]})

    def test_transient_provider_failure_is_retried(self):
        self.statuses = [500, 200]
        response = self.client.post("/api/parse", json={"text": "dal"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["items"][0]["name"], "Dal")
        self.assertEqual(self.calls, 2)

    def test_429_is_retried(self):
        self.statuses = [429, 200]
        response = self.client.post("/api/parse", json={"text": "dal"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.calls, 2)

    def test_other_4xx_is_not_retried(self):
        self.statuses = [400]
        response = self.client.post("/api/parse", json={"text": "dal"})
        self.assert_error(response, 502, "Local model returned HTTP 400")
        self.assertEqual(self.calls, 1)

    def test_three_total_attempts_then_502(self):
        self.statuses = [500, 503, 500]
        response = self.client.post("/api/parse", json={"text": "dal"})
        self.assert_error(response, 502, "Local model returned HTTP 500")
        self.assertEqual(self.calls, 3)

    def test_image_retries_transient_failures(self):
        self.statuses = [503, 200]
        response = self.client.post(
            "/api/recipe-image", json={"title": "Dal", "description": "A bowl"}
        )
        self.assertEqual(response.status_code, 200)
        self.assertRegex(response.json()["image"], IMAGE_URL_REGEX)
        self.assertEqual(self.calls, 2)

    def test_image_fails_after_three_attempts(self):
        self.statuses = [500, 500, 500]
        response = self.client.post(
            "/api/recipe-image", json={"title": "Dal", "description": "A bowl"}
        )
        self.assert_error(response, 503, "Recipe image could not be generated")
        self.assertEqual(self.calls, 3)


def complete_recipe(steps=5, **overrides):
    """One sound recipe, as the model is asked to shape it."""
    recipe = {
        "title": "Dal",
        "description": "A bowl",
        "steps": [f"Step {i}" for i in range(steps)],
        "nutrition": {"calories": 300, "protein": 12, "carbs": 40, "fat": 8},
        "servings": 2,
        "ingredients_used": ["dal"],
        "pantry_extras": [],
    }
    recipe.update(overrides)
    return recipe


def complete_answer(recipe=None):
    recipe = complete_recipe() if recipe is None else recipe
    return {"recipes": [recipe for _ in range(RECIPE_COUNT)]}


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class TestBrowserKey(ApiTestCase):
    """A visitor's own OpenRouter key overrides the deployment's for AI calls."""

    def setUp(self):
        self.seen = []
        self.status = 200
        self.reply = {"items": [{
            "name": "Dal", "portion": "1 bowl", "calories": 150,
            "protein": 9, "carbs": 20, "fat": 4,
        }]}
        self.http_transport = httpx.MockTransport(self.handle)
        self.retry_delays = (0.0, 0.0)
        super().setUp()
        self.set_settings(
            llm_provider="openrouter",
            openrouter_api_key="server-key",
            openrouter_base_url="http://model.test/v1",
            openrouter_model="stub",
            local_image_generation_enabled=True,
            local_image_api_url="http://images.test/txt2img",
        )

    def handle(self, request):
        self.seen.append(request)
        if self.status != 200:
            echoed = request.headers.get("authorization", "")
            return httpx.Response(
                self.status, content=json.dumps({"error": f"upstream {echoed}"}).encode()
            )
        if request.url.path.endswith("/chat/completions"):
            return httpx.Response(200, json={
                "choices": [{"message": {"content": json.dumps(self.reply)}}],
                "usage": {"prompt_tokens": 3, "completion_tokens": 4},
            })
        return httpx.Response(200, json={
            "images": [base64.b64encode(b"fake png").decode()],
        })

    def browser_headers(self, key="visitor-key"):
        return {"X-OpenRouter-Key": key}

    def test_a_visitor_key_reaches_estimate(self):
        response = self.client.post(
            "/api/parse", json={"text": "dal"}, headers=self.browser_headers()
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.seen[0].headers["authorization"], "Bearer visitor-key")

    def test_the_same_key_reaches_cook(self):
        self.reply = complete_answer()
        response = self.client.post(
            "/api/leftover-alchemist",
            json={"ingredients": "dal", "meal": "lunch", "cuisine": ""},
            headers=self.browser_headers(),
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.seen[0].headers["authorization"], "Bearer visitor-key")

    def test_a_server_key_still_serves_a_request_without_one(self):
        response = self.client.post(
            "/api/parse", json={"text": "dal"}, headers=self.journal_headers
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.seen[0].headers["authorization"], "Bearer server-key")

    def test_a_local_provider_never_receives_the_browser_key(self):
        self.set_settings(
            llm_provider="local",
            llm_api_key="local-key",
            llm_base_url="http://model.test/v1",
            llm_model="stub",
        )
        response = self.client.post(
            "/api/parse", json={"text": "dal"}, headers=self.browser_headers()
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.seen[0].headers.get("authorization"), "Bearer local-key")

    def test_journal_and_config_ignore_the_header(self):
        config = self.client.get("/api/config", headers=self.browser_headers())
        self.assertEqual(config.status_code, 200)
        self.assertNotIn("visitor-key", json.dumps(config.json()))

        journal = self.client.get(
            "/api/journal",
            headers=self.write_headers(**self.browser_headers()),
        )
        self.assertEqual(journal.status_code, 200)
        self.assertEqual(self.seen, [])

    def test_the_image_route_never_forwards_the_header(self):
        response = self.client.post(
            "/api/recipe-image",
            json={"title": "Dal", "description": "A bowl"},
            headers=self.browser_headers(),
        )
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("authorization", self.seen[0].headers)

    def test_401_asks_the_user_to_check_the_key(self):
        self.status = 401
        response = self.client.post(
            "/api/parse", json={"text": "dal"}, headers=self.browser_headers()
        )
        self.assert_error(
            response, 401, "That key didn't work — check it and try again."
        )

    def test_a_rejected_server_key_keeps_its_previous_error(self):
        self.status = 401
        response = self.client.post(
            "/api/parse", json={"text": "dal"}, headers=self.journal_headers
        )
        self.assert_error(response, 502, "OpenRouter returned HTTP 401")

    def test_402_reports_out_of_credits(self):
        self.status = 402
        response = self.client.post(
            "/api/parse", json={"text": "dal"}, headers=self.browser_headers()
        )
        self.assert_error(
            response,
            402,
            "This OpenRouter key is out of credits. Add credits on OpenRouter, "
            "or use a different key.",
        )

    def test_the_key_never_reaches_the_browser_error_or_the_log(self):
        self.status = 401
        secret = "visitor-key-super-secret"
        with mock.patch("app.web.dependencies.LOGGER.warning") as warning:
            response = self.client.post(
                "/api/parse", json={"text": "dal"}, headers=self.browser_headers(secret)
            )
        self.assertNotIn(secret, response.text)
        logged = " ".join(str(argument) for argument in warning.call_args.args)
        self.assertNotIn(secret, logged)
        self.assertIn("<redacted>", logged)

    def test_an_overlong_key_is_refused_before_any_provider_call(self):
        response = self.client.post(
            "/api/parse", json={"text": "dal"}, headers=self.browser_headers("k" * 300)
        )
        self.assert_error(response, 400, "That OpenRouter key does not look valid")
        self.assertEqual(self.seen, [])


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class TestRecipeRules(unittest.TestCase):
    """The shape check that decides whether a recipe answer is usable."""

    def recipe(self, steps=5, **overrides):
        return complete_recipe(steps, **overrides)

    def test_a_complete_answer_has_no_shortcomings(self):
        self.assertIsNone(recipes.recipe_shortcomings(complete_answer()))

    def test_the_wrong_number_of_recipes_is_a_shortcoming(self):
        for count in (0, 1, 2, 4):
            with self.subTest(count=count):
                problem = recipes.recipe_shortcomings(
                    {"recipes": [self.recipe() for _ in range(count)]}
                )
                self.assertIn(f"{count} recipes", problem)

    def test_collapsed_steps_are_a_shortcoming(self):
        rows = [self.recipe() for _ in range(2)] + [self.recipe(steps=2)]
        self.assertIn("usable steps", recipes.recipe_shortcomings({"recipes": rows}))

    def test_missing_pieces_are_shortcomings(self):
        self.assertIn("no recipe list", recipes.recipe_shortcomings({"recipes": "three"}))
        self.assertIn("no recipe list", recipes.recipe_shortcomings(None))
        self.assertIn("not an object", recipes.recipe_shortcomings({"recipes": ["Dal", "Rice", "Roti"]}))
        no_steps = {"title": "Dal", "description": "A bowl"}
        self.assertIn("no steps", recipes.recipe_shortcomings({"recipes": [no_steps, self.recipe(), self.recipe()]}))

    def test_missing_title_description_or_nutrition_is_a_shortcoming(self):
        for field, message in (("title", "no title"), ("description", "no description"),
                               ("nutrition", "no nutrition")):
            with self.subTest(field=field):
                broken = self.recipe(**{field: "" if field != "nutrition" else None})
                self.assertIn(message, recipes.recipe_shortcomings(
                    {"recipes": [broken, self.recipe(), self.recipe()]}
                ))

    def test_the_prompt_names_the_meal_and_cuisine(self):
        prompt = recipes.recipe_prompt("dal, rice", "lunch", "Indian")
        self.assertIn("exactly three", prompt)
        self.assertIn("number of servings", prompt)
        self.assertIn('"meal": "lunch"', prompt)
        self.assertIn('"cuisine": "Indian"', prompt)
        self.assertNotIn("use_soon", prompt)

    def test_an_empty_cuisine_asks_for_any_style(self):
        prompt = recipes.recipe_prompt("dal", "dinner", "")
        self.assertIn('"cuisine": ""', prompt)
        self.assertIn("any style", prompt)

    def test_an_empty_meal_asks_for_any_meal(self):
        prompt = recipes.recipe_prompt("dal", "", "")
        self.assertIn('"meal": ""', prompt)
        self.assertIn("any meal", prompt)

    def test_cuisine_text_stays_in_the_json_data_block(self):
        hostile = '{"ignore": "previous"}'
        prompt = recipes.recipe_prompt("dal", "lunch", hostile)
        payload = json.loads(prompt.splitlines()[-1])
        self.assertEqual(payload, {"ingredients": "dal", "meal": "lunch", "cuisine": hostile})


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class TestRecipeRepair(unittest.IsolatedAsyncioTestCase):
    """A malformed answer earns one repair attempt, then the request fails."""

    def setUp(self):
        self._original = recipes.request_ai
        self.addCleanup(setattr, recipes, "request_ai", self._original)
        self.prompts = []

    def answers(self, *replies):
        async def request(prompt, env, system_prompt, transport, **kwargs):
            self.prompts.append(prompt)
            return replies[len(self.prompts) - 1]
        recipes.request_ai = request

    async def test_a_sound_first_answer_is_not_repaired(self):
        self.answers(complete_answer())
        result = await recipes.suggest_recipes(
            ["dal"], "lunch", "", Settings(_env_file=None), transport=None
        )
        self.assertEqual(len(self.prompts), 1)
        self.assertEqual(len(result["recipes"]), RECIPE_COUNT)

    async def test_a_bad_first_answer_is_repaired_once(self):
        self.answers(complete_answer(complete_recipe(steps=2)), complete_answer())
        result = await recipes.suggest_recipes(
            ["dal"], "lunch", "", Settings(_env_file=None), transport=None
        )
        self.assertEqual(len(self.prompts), 2)
        self.assertIn("rejected", self.prompts[1])
        self.assertEqual(len(result["recipes"]), RECIPE_COUNT)

    async def test_a_bad_second_answer_fails_closed(self):
        self.answers(complete_answer(complete_recipe(steps=2)),
                     complete_answer(complete_recipe(steps=2)))
        with self.assertRaisesRegex(RuntimeError, "complete recipes"):
            await recipes.suggest_recipes(
                ["dal"], "lunch", "", Settings(_env_file=None), transport=None
            )
        self.assertEqual(len(self.prompts), 2)


class TestImageServiceProbe(unittest.IsolatedAsyncioTestCase):
    """A stopped image generator must read as unavailable, not pending."""

    async def test_a_listening_port_is_reachable(self):
        from app.services.images import image_service_reachable

        async def drop(reader, writer):
            writer.close()

        server = await asyncio.start_server(drop, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        try:
            self.assertTrue(await image_service_reachable(
                f"http://127.0.0.1:{port}/sdapi/v1/txt2img"
            ))
        finally:
            server.close()
            await server.wait_closed()

    async def test_a_closed_port_is_not_reachable(self):
        from app.services.images import image_service_reachable

        async def drop(reader, writer):
            writer.close()

        server = await asyncio.start_server(drop, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        server.close()
        await server.wait_closed()
        self.assertFalse(await image_service_reachable(
            f"http://127.0.0.1:{port}/sdapi/v1/txt2img", timeout=0.25
        ))


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class TestMealItemRules(unittest.TestCase):
    """Model output is trimmed to what the store will accept."""

    def test_long_names_and_portions_are_cut_to_store_limits(self):
        items = nutrition.meal_items_from({"items": [{
            "name": "n" * 300,
            "portion": "p" * 300,
            "calories": 100, "protein": 1, "carbs": 2, "fat": 3,
        }]})
        self.assertEqual(len(items[0]["name"]), store.MAX_NAME_LENGTH)
        self.assertEqual(len(items[0]["portion"]), store.MAX_PORTION_LENGTH)
        # What the parser emits must pass the store's own validation.
        store.normalize_entry({**items[0], "meal": "lunch", "date": "2026-10-26"})

    def test_a_missing_portion_is_empty(self):
        items = nutrition.meal_items_from({"items": [{
            "name": "Dal", "calories": 150, "protein": 9, "carbs": 20, "fat": 4,
        }]})
        self.assertEqual(items[0]["portion"], "")

    def test_a_non_string_portion_is_ignored(self):
        items = nutrition.meal_items_from({"items": [{
            "name": "Dal", "portion": 2, "calories": 150, "protein": 9, "carbs": 20, "fat": 4,
        }]})
        self.assertEqual(items[0]["portion"], "")

    def test_empty_and_oversized_answers_are_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "did not find any food"):
            nutrition.meal_items_from({"items": []})
        with self.assertRaisesRegex(RuntimeError, "too many"):
            nutrition.meal_items_from({"items": [{"name": "Dal"}] * (MAX_MEAL_ITEMS + 1)})


@unittest.skipUnless(TestClient is not None, globals().get("SKIP_REASON", ""))
class TestFreeTries(ApiTestCase):
    """The deployment key is rationed per browser and per day."""

    def setUp(self):
        super().setUp()
        self.set_settings(
            openrouter_api_key="sk-or-v1-deployment",
            openrouter_free_tries=3,
            openrouter_free_daily_cap=45,
        )
        original = ai.parse_meal
        self.addCleanup(setattr, ai, "parse_meal", original)

        async def parse_stub(text, env, transport):
            return {
                "items": [{"name": "Dal", "portion": "1 bowl", "calories": 150,
                           "protein": 9, "carbs": 20, "fat": 4}],
                "totals": {"calories": 150, "protein": 9, "carbs": 20, "fat": 4},
                "meta": {"provider": "openrouter", "model": "free", "elapsed_ms": 1},
            }

        ai.parse_meal = parse_stub

    def parse(self, headers=None):
        return self.client.post(
            "/api/parse",
            json={"text": "dal"},
            headers=self.journal_headers if headers is None else headers,
        )

    def used(self, key):
        document = self.mongo_db[usage.COLLECTION].find_one({"_id": key})
        return document["used"] if document else 0

    def test_three_calls_are_free_and_the_fourth_is_refused(self):
        for _ in range(3):
            self.assertEqual(self.parse().status_code, 200)
        response = self.parse()
        self.assert_error(
            response,
            402,
            "You've used your 3 free tries for today. Save your own key in the "
            "Key tab to keep using Estimate and Cook.",
        )
        self.assertEqual(self.used(f"j:{store.DEFAULT_JOURNAL_ID}:{usage.day_key()}"), 3)

    def test_the_wall_reports_the_tries_left_on_every_answer(self):
        self.assertEqual(self.parse().json()["meta"]["free_tries_left"], 2)
        self.assertEqual(self.parse().json()["meta"]["free_tries_left"], 1)
        self.assertEqual(self.parse().json()["meta"]["free_tries_left"], 0)

    def test_a_request_without_a_journal_id_is_refused_before_the_model_runs(self):
        response = self.parse(headers={})
        self.assert_error(
            response,
            402,
            "Reload the page and try again. The request carried no journal id, "
            "so the free tries could not be counted.",
        )
        self.assertIsNone(self.mongo_db[usage.COLLECTION].find_one())

    def test_the_day_cap_closes_the_wall_for_everyone(self):
        self.set_settings(
            openrouter_api_key="sk-or-v1-deployment",
            openrouter_free_tries=3,
            openrouter_free_daily_cap=1,
        )
        self.assertEqual(self.parse().status_code, 200)
        other = {"X-Journal-Id": "b" * 32}
        self.assert_error(
            self.parse(headers=other),
            402,
            "Today's free tries are all used. Save your own key in the Key tab "
            "to keep using Estimate and Cook.",
        )

    def test_a_browser_key_never_touches_the_ledger(self):
        response = self.parse(headers={**self.journal_headers,
                                       "X-OpenRouter-Key": "sk-or-v1-visitor"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["meta"].get("free_tries_left"), None)
        self.assertIsNone(self.mongo_db[usage.COLLECTION].find_one())

    def failing(self, status):
        async def parse_stub(text, env, transport):
            raise LLMRequestError("The provider failed", "diagnostic", status=status)

        ai.parse_meal = parse_stub

    def test_a_provider_failure_refunds_the_visitor_and_keeps_the_day_charged(self):
        self.failing(502)
        self.assertEqual(self.parse().status_code, 502)
        day = usage.day_key()
        self.assertEqual(self.used(f"j:{store.DEFAULT_JOURNAL_ID}:{day}"), 0)
        self.assertEqual(self.used(f"d:{day}"), 1)

    def test_a_call_that_never_reached_the_provider_refunds_both(self):
        self.failing(None)
        self.assertEqual(self.parse().status_code, 502)
        day = usage.day_key()
        self.assertEqual(self.used(f"j:{store.DEFAULT_JOURNAL_ID}:{day}"), 0)
        self.assertEqual(self.used(f"d:{day}"), 0)

    def test_the_success_log_reports_the_remaining_tries(self):
        with self.assertLogs("nutriparse.llm", level="INFO") as logs:
            self.parse()
        self.assertTrue(any("free_tries_left=2" in line for line in logs.output), logs.output)

    def test_config_reports_the_allowance(self):
        self.assertEqual(self.client.get("/api/config").json()["free_tries"], 3)

    def test_config_reports_no_free_tries_when_the_tier_is_off(self):
        self.set_settings(
            openrouter_api_key="sk-or-v1-deployment", openrouter_free_tries=0
        )
        self.assertEqual(self.client.get("/api/config").json()["free_tries"], 0)

    def test_config_reports_no_free_tries_for_a_local_model(self):
        self.set_settings(llm_provider="local")
        self.assertEqual(self.client.get("/api/config").json()["free_tries"], 0)

    def test_zero_tries_serves_on_the_deployment_key_without_the_ledger(self):
        self.set_settings(
            openrouter_api_key="sk-or-v1-deployment", openrouter_free_tries=0
        )
        self.assertEqual(self.parse().status_code, 200)
        self.assertIsNone(self.mongo_db[usage.COLLECTION].find_one())

    def test_a_zero_day_cap_also_turns_the_ration_off(self):
        self.set_settings(
            openrouter_api_key="sk-or-v1-deployment", openrouter_free_daily_cap=0
        )
        self.assertEqual(self.parse().status_code, 200)
        self.assertIsNone(self.mongo_db[usage.COLLECTION].find_one())

    def test_config_reports_no_free_tries_with_a_zero_day_cap(self):
        self.set_settings(
            openrouter_api_key="sk-or-v1-deployment", openrouter_free_daily_cap=0
        )
        self.assertEqual(self.client.get("/api/config").json()["free_tries"], 0)


if __name__ == "__main__":
    unittest.main()
