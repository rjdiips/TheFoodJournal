#!/usr/bin/env python3
"""OpenRouter catalogue: key and model shape checks, trimming, and fetch.

The pure helpers decide what the browser may submit and what the picker shows.
``fetch_models`` is tested with ``httpx.MockTransport``; no provider is called.
"""

import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

import httpx  # noqa: E402 - repo root must be importable first

from app.services.openrouter import (  # noqa: E402
    OpenRouterError,
    choose_model,
    clean_key,
    clean_model,
    fetch_models,
    normalize_models,
)
from app.services.transport import ProviderTransport  # noqa: E402

BASE_URL = "https://openrouter.test/api/v1"
KEY = "sk-or-v1-test-key"

CATALOGUE = {
    "data": [
        {
            "id": "paid/model",
            "name": "Paid Model",
            "pricing": {"prompt": "0.000001"},
        },
        {
            "id": "free/model:free",
            "name": "Free Model",
            "pricing": {"prompt": "0", "completion": "0"},
        },
        {
            "id": "router/free",
            "name": "Router Free",
            "pricing": {"prompt": "0", "completion": "0"},
        },
        {"id": "batch/model:batch", "name": "Batch Model"},
        {"id": "bare/model"},
        {
            "id": "paid/model",
            "name": "Paid Duplicate",
            "pricing": {"prompt": "0.000001"},
        },
    ]
}

FREE_MODELS = [
    {"id": "openrouter/free", "name": "OpenRouter Free", "free": True},
    {"id": "paid/one", "name": "Paid One", "free": False},
]


class TestCleanKey(unittest.TestCase):
    def test_clean_key_trims_a_pasted_newline(self):
        self.assertEqual(
            clean_key("  sk-or-v1-abcdef123456\n"), "sk-or-v1-abcdef123456"
        )

    def test_clean_key_refuses_internal_space_and_a_short_value(self):
        for value in ("sk-or v1-abcdef123456", "1234567"):
            with self.subTest(value=value):
                with self.assertRaises(ValueError) as caught:
                    clean_key(value)
                self.assertEqual(
                    str(caught.exception),
                    "That OpenRouter key does not look valid",
                )


class TestCleanModel(unittest.TestCase):
    def test_clean_model_accepts_colons_and_slashes(self):
        self.assertEqual(clean_model("openai/gpt-4o:free"), "openai/gpt-4o:free")

    def test_clean_model_refuses_a_space(self):
        with self.assertRaises(ValueError) as caught:
            clean_model("openai gpt-4o")
        self.assertEqual(
            str(caught.exception), "That model name does not look valid."
        )


class TestNormalizeModels(unittest.TestCase):
    def test_normalize_models_drops_batch_and_keeps_free_flag(self):
        models = normalize_models(CATALOGUE)
        ids = [model["id"] for model in models]

        self.assertNotIn("batch/model:batch", ids)
        self.assertEqual(
            {model["id"]: model["free"] for model in models},
            {
                "free/model:free": True,
                "router/free": True,
                "bare/model": False,
                "paid/model": False,
            },
        )
        self.assertEqual(ids[:2], ["free/model:free", "router/free"])
        self.assertTrue(
            normalize_models({"data": [{"id": "paid/model:free"}]})[0]["free"]
        )

    def test_normalize_models_survives_a_record_without_pricing_or_name(self):
        self.assertEqual(
            normalize_models({"data": [{"id": "bare/model"}]}),
            [{"id": "bare/model", "name": "bare/model", "free": False}],
        )

    def test_normalize_models_dedupes_ids(self):
        models = normalize_models(CATALOGUE)
        self.assertEqual(
            [model for model in models if model["id"] == "paid/model"],
            [{"id": "paid/model", "name": "Paid Model", "free": False}],
        )


class TestChooseModel(unittest.TestCase):
    def test_choose_model_keeps_the_saved_model_when_listed(self):
        self.assertEqual(
            choose_model(FREE_MODELS, saved="paid/one", default="openrouter/free"),
            "paid/one",
        )

    def test_choose_model_falls_back_to_the_default_then_a_free_model(self):
        self.assertEqual(
            choose_model(
                FREE_MODELS, saved="gone/model", default="paid/one"
            ),
            "paid/one",
        )
        self.assertEqual(
            choose_model(FREE_MODELS, saved="gone/model", default="gone/default"),
            "openrouter/free",
        )

        without_router = [
            {"id": "paid/one", "name": "Paid One", "free": False},
            {"id": "free/two", "name": "Free Two", "free": True},
        ]
        self.assertEqual(
            choose_model(without_router, saved="gone/model", default="gone/model"),
            "free/two",
        )

        paid_only = [{"id": "paid/one", "name": "Paid One", "free": False}]
        self.assertEqual(choose_model(paid_only), "paid/one")
        self.assertEqual(choose_model([]), "")

    def test_choose_model_refuses_an_unlisted_requested_model(self):
        with self.assertRaises(ValueError) as caught:
            choose_model(FREE_MODELS, requested="missing/model", saved="paid/one")
        self.assertEqual(
            str(caught.exception), "That model is not available on this key."
        )


class TestFetchModels(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.clients = []
        self.requests = []

    async def asyncTearDown(self):
        for client in self.clients:
            await client.aclose()

    def make_transport(self, handler):
        def record(request):
            self.requests.append(request)
            return handler(request)

        client = httpx.AsyncClient(transport=httpx.MockTransport(record))
        self.clients.append(client)
        return ProviderTransport(client, retry_delays=())

    async def fetch(self, handler):
        return await fetch_models(BASE_URL, KEY, self.make_transport(handler))

    async def test_fetch_models_sends_the_bearer_and_returns_the_list(self):
        models = await self.fetch(lambda request: httpx.Response(200, json=CATALOGUE))

        self.assertEqual(
            models,
            [
                {"id": "free/model:free", "name": "Free Model", "free": True},
                {"id": "router/free", "name": "Router Free", "free": True},
                {"id": "bare/model", "name": "bare/model", "free": False},
                {"id": "paid/model", "name": "Paid Model", "free": False},
            ],
        )
        request = self.requests[0]
        self.assertEqual(request.url.path, "/api/v1/models/user")
        self.assertEqual(
            request.url.params.get("endpoints"), "/api/v1/chat/completions"
        )
        self.assertEqual(request.url.params.get("limit"), "1000")
        self.assertEqual(request.headers["authorization"], f"Bearer {KEY}")
        self.assertEqual(request.headers["accept"], "application/json")

    async def test_fetch_models_maps_401_to_status_401(self):
        for status in (401, 403):
            with self.subTest(status=status):
                with self.assertRaises(OpenRouterError) as caught:
                    await self.fetch(lambda request, code=status: httpx.Response(code))
                self.assertEqual(caught.exception.status, 401)
                self.assertEqual(str(caught.exception), "That key didn't work")

    async def test_fetch_models_maps_5xx_and_transport_errors_to_status_None(self):
        with self.assertRaises(OpenRouterError) as caught:
            await self.fetch(lambda request: httpx.Response(503))
        self.assertIsNone(caught.exception.status)
        self.assertEqual(str(caught.exception), "OpenRouter could not be reached")

        def unreachable(request):
            raise httpx.ConnectError("OpenRouter is down")

        with self.assertRaises(OpenRouterError) as caught:
            await self.fetch(unreachable)
        self.assertIsNone(caught.exception.status)

        with self.assertRaises(OpenRouterError) as caught:
            await self.fetch(
                lambda request: httpx.Response(200, content=b"not json")
            )
        self.assertIsNone(caught.exception.status)


if __name__ == "__main__":
    unittest.main()
