#!/usr/bin/env python3
"""FastAPI application factory and server entry point."""

import sys
import threading
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI

from .config import (
    IMAGE_CACHE_DIR,
    SettingsProvider,
)
from .journal import store
from .services.transport import RETRY_DELAYS, ProviderTransport
from .runtime import (
    auth_verifier,
    close_runtime,
    database,
    ensure_logging,
    sync_transactions,
    transport,
)
from .web.http import register_api_headers, register_error_handlers
from .web.routers import ai, auth, health, images, journal, keys, runtime
from .web.static import register_static_routes

# Distinguishes "no database injected" from "a caller injected None".
_UNSET = object()


@asynccontextmanager
async def lifespan(application):
    settings = application.state.settings_provider.current()
    # Auth is configured once per process. Unlike the live-reloaded settings,
    # a credential or Firebase change needs a restart.
    application.state.auth_settings = settings
    ensure_logging(application)
    transport(application)
    auth_verifier(application)
    sync_transactions(application)
    database(application)
    try:
        yield
    finally:
        await close_runtime(application)


def create_app(
    *,
    settings_provider: SettingsProvider | None = None,
    mongo_db=_UNSET,
    mongo_db_name: str | None = None,
    image_cache_dir: Path | None = None,
    http_transport: httpx.AsyncBaseTransport | None = None,
    retry_delays=None,
    auth_verifier=None,
    sync_transactions=None,
) -> FastAPI:
    application = FastAPI(
        title="NutriParse",
        description="Nutrition parsing, recipe ideas, and the shared journal.",
        version="1.0.0",
        lifespan=lifespan,
    )
    application.state.settings_provider = settings_provider or SettingsProvider()
    # Fail at startup with a clear message rather than mid-request.
    application.state.settings_provider.current()
    # Tests inject a database; production opens one client on first use.
    application.state.mongo_db_injected = mongo_db is not _UNSET
    application.state.mongo_db = None if mongo_db is _UNSET else mongo_db
    application.state.mongo_client = None
    application.state.created_mongo_db = None
    application.state.mongo_db_name = mongo_db_name
    application.state.journal_id_override = None
    # Filled by the lifespan; auth routes read this snapshot, not live settings.
    application.state.auth_settings = None
    # Tests inject a verifier; production builds the real one in the lifespan.
    application.state.auth_verifier = auth_verifier
    # Tests inject an in-memory runner; the lifespan registers the real one.
    application.state.sync_transactions = sync_transactions
    application.state.image_cache_dir = Path(image_cache_dir or IMAGE_CACHE_DIR)
    # Tests inject a stubbed transport; production uses a real one.
    application.state.http_transport = http_transport
    application.state.retry_delays = (
        RETRY_DELAYS if retry_delays is None else tuple(retry_delays)
    )
    # First-use accessors run in the request thread pool; one lock per app keeps
    # two cold-start requests from creating two clients.
    application.state.runtime_lock = threading.RLock()

    register_api_headers(application)
    register_error_handlers(application)
    application.include_router(health.router)
    application.include_router(runtime.router)
    application.include_router(auth.router)
    application.include_router(journal.router)
    application.include_router(ai.router)
    application.include_router(images.router)
    application.include_router(keys.router)
    register_static_routes(application)
    return application


app = create_app()


def main():
    import uvicorn

    demo = "--demo" in sys.argv[1:]
    if demo:
        # The demo keeps one fixed journal so the seeded week is what opens.
        app.state.journal_id_override = store.DEFAULT_JOURNAL_ID
        app.state.mongo_db_name = "nutriparse_demo"
    settings = app.state.settings_provider.current()
    if not settings.mongodb_uri:
        print("MONGODB_URI is not configured; set it in .env or the environment.")
        return
    llm = settings.llm(30)
    if llm.provider == "openrouter" and not llm.api_key:
        print("Warning: OPENROUTER_API_KEY is not configured; AI features will fail.")
    if settings.auth_enabled and not settings.user_key_secret:
        print("Warning: USER_KEY_SECRET is not set; account keys cannot be saved.")
    print(f"LLM provider: {llm.provider} ({llm.model})")
    if demo:
        print(
            "Demo journal: the nutriparse_demo database "
            "(run python scripts/seed_demo.py to refresh it)"
        )
    print(f"Serving NutriParse at http://{settings.host}:{settings.port}/")
    try:
        uvicorn.run(
            app,
            host=settings.host,
            port=settings.port,
            proxy_headers=True,
            forwarded_allow_ips="*",
        )
    except KeyboardInterrupt:
        print("\nShutting down.")


if __name__ == "__main__":
    main()
