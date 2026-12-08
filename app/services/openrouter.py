"""Read an account key's OpenRouter catalogue and choose its model.

The key text is only used to build one request header; it is never stored,
returned, or logged here. The pure helpers (``clean_key``, ``clean_model``,
``normalize_models``, ``choose_model``) make the browser input and the picker
list safe before any provider call happens.
"""

import re

import httpx

MAX_KEY_LENGTH = 200
MAX_MODEL_LENGTH = 120

_INVALID_KEY = "That OpenRouter key does not look valid"
_INVALID_MODEL = "That model name does not look valid."
_KEY_DID_NOT_WORK = "That key didn't work"
_UNREACHABLE = "OpenRouter could not be reached"

_MODEL_PATTERN = re.compile(rf"[A-Za-z0-9._:/~-]{{1,{MAX_MODEL_LENGTH}}}")


class OpenRouterError(Exception):
    """A catalogue call failed, with the HTTP status the route should use."""

    def __init__(self, message, *, status=None):
        super().__init__(message)
        self.status = status


def clean_key(value: str) -> str:
    """Return the pasted key without surrounding whitespace, or refuse it."""
    if not isinstance(value, str):
        raise ValueError(_INVALID_KEY)
    value = value.strip()
    if (
        not 8 <= len(value) <= MAX_KEY_LENGTH
        or not value.isprintable()
        or any(character.isspace() for character in value)
    ):
        raise ValueError(_INVALID_KEY)
    return value


def clean_model(value: str) -> str:
    """Return a model id the browser may submit, or refuse it."""
    if not isinstance(value, str):
        raise ValueError(_INVALID_MODEL)
    value = value.strip()
    if not _MODEL_PATTERN.fullmatch(value):
        raise ValueError(_INVALID_MODEL)
    return value


def normalize_models(payload: dict) -> list[dict]:
    """Trim a catalogue response to unique ``{id, name, free}`` rows.

    Batch variants are not chat models, so they are dropped. Free rows come
    first, then rows sort by name without case.
    """
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        return []

    models = []
    seen = set()
    for record in data:
        if not isinstance(record, dict):
            continue
        model_id = record.get("id")
        if (
            not isinstance(model_id, str)
            or not model_id
            or model_id.endswith(":batch")
            or model_id in seen
        ):
            continue
        seen.add(model_id)

        pricing = record.get("pricing")
        pricing = pricing if isinstance(pricing, dict) else {}
        free = model_id.endswith(":free") or (
            pricing.get("prompt") == "0" and pricing.get("completion") == "0"
        )

        name = record.get("name")
        name = name if isinstance(name, str) and name else model_id
        models.append({"id": model_id, "name": name, "free": free})

    models.sort(key=lambda model: (not model["free"], model["name"].casefold()))
    return models


def choose_model(models, *, requested=None, saved=None, default=None) -> str:
    """Pick the model id to save for a key from its catalogue."""
    ids = [model["id"] for model in models]
    if requested:
        if requested in ids:
            return requested
        raise ValueError("That model is not available on this key.")
    if saved and saved in ids:
        return saved
    if default and default in ids:
        return default
    if "openrouter/free" in ids:
        return "openrouter/free"
    for model in models:
        if model["free"]:
            return model["id"]
    return ids[0] if ids else ""


async def fetch_models(base_url, key, transport, *, timeout=10.0) -> list[dict]:
    """Check a key against OpenRouter and return its normalised catalogue."""
    try:
        response = await transport.get(
            f"{base_url}/models/user",
            params={"endpoints": "/api/v1/chat/completions", "limit": 1000},
            headers={
                "Authorization": f"Bearer {key}",
                "Accept": "application/json",
            },
            timeout=timeout,
        )
    except httpx.RequestError:
        raise OpenRouterError(_UNREACHABLE, status=None) from None

    if response.status_code in (401, 403):
        raise OpenRouterError(_KEY_DID_NOT_WORK, status=401)
    if not 200 <= response.status_code < 300:
        raise OpenRouterError(_UNREACHABLE, status=None)

    try:
        payload = response.json()
    except ValueError:
        raise OpenRouterError(_UNREACHABLE, status=None) from None
    return normalize_models(payload)
