"""Shared FastAPI dependencies and route-level guards."""

import asyncio
import json
import re
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request

from ..auth.firebase import (
    AuthIdentity,
    AuthServiceUnavailable,
    InvalidAuthToken,
)
from ..config import MAX_REQUEST_BYTES, ConfigurationError, Settings
from ..journal import store, usage
from ..logging_config import LOGGER
from ..runtime import auth_verifier, database, ensure_logging, transport
from ..services import keyvault
from ..services.llm import LLMRequestError
from ..services.openrouter import clean_key, clean_model
from ..services.transport import ProviderTransport


async def json_body(request: Request):
    """Validate the JSON envelope before FastAPI parses a typed model.

    Content type, length, size, and the "must be an object" rule all keep the
    messages the API has always returned; Pydantic owns field-level shapes.
    """
    content_type = request.headers.get("content-type", "")
    if content_type.split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(415, "Content-Type must be application/json")

    raw_length = request.headers.get("content-length")
    if raw_length is None:
        raise HTTPException(411, "Content-Length is required")
    try:
        length = int(raw_length)
    except ValueError:
        raise HTTPException(400, "Invalid Content-Length") from None
    if length < 0:
        raise HTTPException(411, "Content-Length is required")
    if length > MAX_REQUEST_BYTES:
        raise HTTPException(413, "Request body is too large")

    body = await request.body()
    if len(body) > MAX_REQUEST_BYTES:
        raise HTTPException(413, "Request body is too large")
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise HTTPException(400, "Invalid JSON body") from None
    if not isinstance(payload, dict):
        raise HTTPException(400, "JSON body must be an object")
    return payload


def require_same_origin(request):
    """Refuse a journal write that some other site asked the browser to make."""
    origin = request.headers.get("origin")
    if not origin:
        # Same-origin requests and non-browser clients may omit it.
        return
    # Compare against Host, which the proxy forwards unchanged. Deriving a port
    # from request.url.scheme would see http behind Render's TLS terminator and
    # never match the browser's https Origin.
    if urlsplit(origin).netloc.lower() != request.headers.get("host", "").lower():
        raise HTTPException(403, "Journal writes must come from the Food Journal")


_JOURNAL_ID = re.compile(r"[0-9a-f]{32}")


def request_journal_id(request: Request) -> str:
    """The calling browser's journal id, or "" when it did not send a valid one."""
    override = getattr(request.app.state, "journal_id_override", None)
    if override:
        return override
    value = request.headers.get("x-journal-id", "")
    return value if _JOURNAL_ID.fullmatch(value) else ""


def journal_id(request: Request) -> str:
    """Return the calling browser's journal id, refusing a missing or bad one.

    The id is a bearer secret held by the browser, so it is validated before it
    can reach a query as a different key. Demo mode overrides it with the fixed
    journal that ``scripts/seed_demo.py`` fills.
    """
    identifier = request_journal_id(request)
    if not identifier:
        raise HTTPException(400, "X-Journal-Id must be 32 lowercase hex characters.")
    return identifier


_INVALID_AUTH = "Your sign-in session is invalid or has expired. Sign in again."
_AUTH_UNAVAILABLE = "Sign-in could not be verified right now. Try again in a moment."


def _bearer_token(request: Request) -> str | None:
    """The token from an exactly-formed ``Bearer <token>`` header.

    A missing header is anonymous. Any other header is present-but-invalid and
    raises 401 here so a malformed value cannot quietly become anonymous.
    """
    header = request.headers.get("authorization")
    if header is None:
        return None
    parts = header.split(" ")
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1]:
        raise HTTPException(401, _INVALID_AUTH)
    return parts[1]


def request_auth_identity(request: Request) -> AuthIdentity | None:
    """Return the verified identity, or None when the request has no token.

    A present header is never allowed to fall back to the anonymous journal:
    an invalid token is 401, and an unavailable verifier is a retryable 503.
    Auth being disabled does not make a present header anonymous either.
    """
    token = _bearer_token(request)
    if token is None:
        return None
    verifier = auth_verifier(request.app)
    if verifier is None:
        raise HTTPException(401, "Sign in is not available on this server.")
    try:
        return verifier.verify(token)
    except InvalidAuthToken as error:
        raise HTTPException(401, _INVALID_AUTH) from error
    except AuthServiceUnavailable as error:
        raise HTTPException(503, _AUTH_UNAVAILABLE) from error


def require_auth_identity(request: Request) -> AuthIdentity:
    """Return the verified identity, refusing a request that carries none."""
    identity = request_auth_identity(request)
    if identity is None:
        raise HTTPException(401, "Sign in to use this feature.")
    return identity


@dataclass(frozen=True, slots=True)
class JournalAccess:
    """The journal a request resolved to and the identity, if any, behind it."""

    journal_id: str
    identity: AuthIdentity | None = None


def journal_access(request: Request) -> JournalAccess:
    """Resolve the active journal: demo, verified account, or anonymous device.

    Order matters. The demo override wins so a seeded demo ignores Bearer
    identity entirely and stays on its fixed journal. A verified identity then
    selects its server-derived ``account:<uid>`` journal; the client can never
    name that id through a header, query, or body. With no token, the existing
    validated ``X-Journal-Id`` path is unchanged.

    A present Authorization header is resolved by ``request_auth_identity``
    before any fallback, so an invalid token is 401 and an outage is 503: this
    request can never quietly fall back to the anonymous journal.
    """
    override = getattr(request.app.state, "journal_id_override", None)
    if override:
        return JournalAccess(journal_id=override)
    identity = request_auth_identity(request)
    if identity is not None:
        return JournalAccess(journal_id=identity.journal_id, identity=identity)
    return JournalAccess(journal_id=journal_id(request))


def current_settings(request: Request) -> Settings:
    """Return settings, reloading .env first when the file changed."""
    try:
        return request.app.state.settings_provider.current()
    except ConfigurationError as error:
        LOGGER.error(
            "event=settings_invalid error=%s",
            str(error).replace("\r", " ").replace("\n", " "),
        )
        raise HTTPException(
            500, "The .env file has invalid settings; check the server log"
        ) from error


def http_transport(request: Request) -> ProviderTransport:
    """Return the shared client, created on first use when no lifespan ran."""
    return transport(request.app)


# The only place a browser key enters the server. The two AI routes read it;
# the journal, image, and config routes never look at the header. The model
# header applies only beside a key this request may use.
OPENROUTER_KEY_HEADER = "x-openrouter-key"
OPENROUTER_MODEL_HEADER = "x-openrouter-model"


def ai_settings(
    request: Request, settings: Settings = Depends(current_settings)
) -> Settings:
    """Choose the key and model for this one AI request.

    A signed-in account's saved key wins, then a key the browser sent in the
    header, then the deployment key. The copied settings go to both the
    service call and ``run_ai_feature`` so the log line reports the model that
    actually served the request. A local provider ignores every header and
    never reads an account row.
    """
    identity = request_auth_identity(request)
    request.state.auth_identity = identity
    if settings.llm_provider != "openrouter":
        return settings

    account_key = ""
    account_model = ""
    if identity is not None:
        try:
            row = store.load_user_key(database(request.app), identity.journal_id)
        except store.StoreBusy as error:
            raise HTTPException(503, str(error)) from error
        except KeyError:
            row = None  # A damaged row cannot supply a key.
        if row is not None:
            try:
                account_key = keyvault.unseal(
                    settings.user_key_secret, identity.journal_id, row["key_enc"]
                )
                account_model = row.get("model") or ""
            except keyvault.KeyvaultError:
                # The saved key is unusable, but the request can still run on
                # the deployment key. Never log the key, the secret, or the row.
                LOGGER.warning("event=user_key_unreadable feature=ai_request")

    header_key = request.headers.get(OPENROUTER_KEY_HEADER, "").strip()
    header_model = request.headers.get(OPENROUTER_MODEL_HEADER, "").strip()
    try:
        if account_key:
            key = account_key
            model = account_model
        elif header_key:
            key = clean_key(header_key)
            model = ""
        else:
            return settings
        # A saved account model wins; otherwise the browser's pick applies.
        if not model and header_model:
            model = clean_model(header_model)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    # Remember that this request failed on the visitor's own key, not the
    # deployment's, so the error mapping below stays unchanged for the latter.
    request.state.own_key = True
    return settings.model_copy(
        update={
            "openrouter_api_key": key,
            "openrouter_model": model or settings.openrouter_model,
        }
    )


def image_cache_dir(request: Request) -> Path:
    """Return the content-addressed recipe-image cache directory."""
    return request.app.state.image_cache_dir


async def _watch_for_disconnect(request: Request):
    """Wait for the ASGI disconnect message that follows a closed request."""
    while True:
        message = await request.receive()
        if message.get("type") == "http.disconnect":
            return


async def cancel_on_disconnect(request: Request, operation: Callable[[], Awaitable]):
    """Await one upstream call and cancel it when the browser goes away.

    Cancelling the coroutine also closes the in-flight ``httpx`` request, so a
    closed tab stops the provider or image generator instead of letting it run
    to completion. The request body must already be read; the watcher then only
    drains disconnect messages. The response is never seen; 499 records why.
    """
    task = asyncio.create_task(operation())
    watcher = asyncio.create_task(_watch_for_disconnect(request))
    try:
        done, _ = await asyncio.wait(
            {task, watcher}, return_when=asyncio.FIRST_COMPLETED
        )
        if task in done:
            return task.result()
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        raise HTTPException(499, "Client closed request")
    finally:
        watcher.cancel()
        try:
            await watcher
        except asyncio.CancelledError:
            pass


def write_journal(request, operation, missing_is_404=False):
    try:
        document = operation()
    except store.ClaimedJournal as error:
        # A consumed device journal is gone for anonymous use (410), not a
        # generic bad request. Map it explicitly before StoreError below.
        raise HTTPException(410, str(error)) from error
    except store.StoreBusy as error:
        raise HTTPException(503, str(error)) from error
    except store.EntryNotFound as error:
        if not missing_is_404:
            raise HTTPException(400, str(error)) from error
        raise HTTPException(404, str(error)) from error
    except store.StoreError as error:
        raise HTTPException(400, str(error)) from error
    except OSError as error:
        LOGGER.warning("event=journal_write_failed error=%s", error)
        raise HTTPException(500, "The journal could not be written") from error
    return document


def _client_ai_error(error, llm, own_key):
    """Map an upstream key failure to the message and status the browser needs.

    A rejected deployment key keeps the old generic error; only a key the
    visitor supplied is theirs to check or top up.
    """
    if own_key and isinstance(error, LLMRequestError) and llm.provider == "openrouter":
        if error.status in (401, 403):
            return 401, "That key didn't work — check it and try again."
        if error.status == 402:
            return 402, (
                "This OpenRouter key is out of credits. Add credits on OpenRouter, "
                "or use a different key."
            )
    return 502, str(error)


NO_JOURNAL_ID = (
    "Reload the page and try again. The request carried no journal id, "
    "so the free tries could not be counted."
)
_FREE_TIER_WALLS = {
    "visitor": (
        "You've used your {} free tries for today. Save your own key in the "
        "Key tab to keep using Estimate and Cook."
    ),
    "day": (
        "Today's free tries are all used. Save your own key in the Key tab "
        "to keep using Estimate and Cook."
    ),
}


def _free_tier_active(settings: Settings, request: Request) -> bool:
    """Whether this request runs on the rationed deployment key.

    Either setting at 0 disables the ration and restores the pre-feature
    behaviour: the deployment key serves calls unbounded by our counters.
    """
    return (
        settings.llm_provider == "openrouter"
        and bool(settings.openrouter_api_key)
        and settings.openrouter_free_tries > 0
        and settings.openrouter_free_daily_cap > 0
        and not getattr(request.state, "own_key", False)
    )


async def run_ai_feature(feature, operation: Callable[[], Awaitable[dict]],
                         settings: Settings, request: Request):
    """Run one model-backed feature with the same structured logging as before."""
    ensure_logging(request.app)
    request_id = uuid.uuid4().hex[:12]
    started = time.monotonic()
    llm = settings.llm(30)
    # Keep user-provided ingredients, credentials, and provider payloads out of logs.
    LOGGER.info(
        "event=llm_call_started request_id=%s feature=%s provider=%s model=%s",
        request_id, feature, llm.provider, llm.model,
    )
    lease = None
    if _free_tier_active(settings, request):
        identity = getattr(request.state, "auth_identity", None)
        identifier = (
            identity.journal_id if identity else request_journal_id(request)
        )
        if not identifier:
            raise HTTPException(402, NO_JOURNAL_ID)
        try:
            lease = usage.reserve(
                database(request.app),
                identifier,
                settings.openrouter_free_tries,
                settings.openrouter_free_daily_cap,
            )
        except usage.Exhausted as error:
            LOGGER.info(
                "event=llm_call_refused request_id=%s feature=%s scope=%s",
                request_id, feature, error.scope,
            )
            message = _FREE_TIER_WALLS[error.scope].format(
                settings.openrouter_free_tries
            )
            raise HTTPException(402, message) from error
    try:
        result = await cancel_on_disconnect(request, operation)
    except HTTPException:
        # A disconnected client is not an AI failure; let its status through.
        # The answer never arrived, so the visitor keeps the try.
        if lease is not None:
            lease.release_visitor()
        raise
    except RuntimeError as error:
        LOGGER.warning(
            "event=llm_call_failed request_id=%s feature=%s duration_ms=%d error=%s%s",
            request_id, feature, round((time.monotonic() - started) * 1000), error,
            f" diagnostic={error.diagnostic}" if isinstance(error, LLMRequestError) else "",
        )
        if lease is not None:
            # No HTTP response at all means the request never reached OpenRouter,
            # so the day is refunded too; any response keeps the day charged.
            if isinstance(error, LLMRequestError) and error.status is None:
                lease.release_all()
            else:
                lease.release_visitor()
        status, message = _client_ai_error(
            error, llm, getattr(request.state, "own_key", False)
        )
        raise HTTPException(status, message) from error
    except Exception as error:
        LOGGER.exception(
            "event=llm_call_failed request_id=%s feature=%s duration_ms=%d error=unexpected_exception",
            request_id, feature, round((time.monotonic() - started) * 1000),
        )
        if lease is not None:
            lease.release_visitor()
        raise HTTPException(502, "AI request failed unexpectedly") from error
    LOGGER.info(
        "event=llm_call_succeeded request_id=%s feature=%s duration_ms=%d free_tries_left=%s",
        request_id, feature, round((time.monotonic() - started) * 1000),
        lease.left if lease else "-",
    )
    if lease is not None and isinstance(result, dict):
        result.setdefault("meta", {})["free_tries_left"] = lease.left
    return result
