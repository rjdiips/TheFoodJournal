"""Account OpenRouter key routes: status, save, remove, and the model list.

Only a verified account may use these routes: device journal ids are never
accepted here. The sealed blob is the only key form the server keeps, and every
response is built from the public status fields, so neither the key text nor
``key_enc`` can reach the browser. The catalogue call is the only provider work
and it runs through the shared transport.
"""

from fastapi import APIRouter, Depends, HTTPException, Request

from ...auth.firebase import AuthIdentity
from ...config import Settings
from ...journal import store
from ...runtime import database
from ...services import keyvault
from ...services.openrouter import (
    OpenRouterError,
    choose_model,
    clean_key,
    clean_model,
    fetch_models,
)
from ...services.transport import ProviderTransport
from ..dependencies import (
    OPENROUTER_KEY_HEADER,
    current_settings,
    http_transport,
    json_body,
    request_auth_identity,
    require_auth_identity,
    require_same_origin,
)
from ..schemas import ApiError, KeySaveRequest, KeyStatusResponse, ModelsResponse

router = APIRouter(prefix="/api/keys", tags=["keys"])

KEY_CHECK_TIMEOUT = 10.0

_KEY_ERRORS = {
    400: {"model": ApiError},
    401: {"model": ApiError},
    409: {"model": ApiError},
    502: {"model": ApiError},
    503: {"model": ApiError},
}

_NOT_SET_UP = "Saving keys is not set up on this server."
_UNREADABLE = "Your saved key could not be read. Replace it."
_SAVE_FIRST = "Save your key first."
_KEY_DID_NOT_WORK = "That key didn't work — check it and try again."
_UNREACHABLE = "OpenRouter could not be reached. Try again."


def _read_row(db, journal_id):
    """Return the sealed row, a placeholder for a damaged row, or None.

    ``load_user_key`` reads ``key_enc`` and ``hint`` directly, so an old or
    damaged row would raise ``KeyError``. Treat that as a row that cannot be
    read instead of failing the request with a 500.
    """
    try:
        return store.load_user_key(db, journal_id)
    except KeyError:
        return {"key_enc": None, "hint": None, "model": None}
    except store.StoreBusy as error:
        raise HTTPException(503, str(error)) from error


def _write_row(db, journal_id, key_enc, hint, model):
    """Save one row, mapping a busy store to 503 and bad values to 400."""
    try:
        store.save_user_key(
            db, journal_id, key_enc=key_enc, hint=hint, model=model
        )
    except store.StoreBusy as error:
        raise HTTPException(503, str(error)) from error
    except store.StoreError as error:
        raise HTTPException(400, str(error)) from error


async def _catalogue(settings, key, transport):
    """Fetch one key's models, mapping provider failures to the route statuses."""
    try:
        return await fetch_models(
            settings.openrouter_base_url, key, transport, timeout=KEY_CHECK_TIMEOUT
        )
    except OpenRouterError as error:
        if error.status == 401:
            raise HTTPException(401, _KEY_DID_NOT_WORK) from error
        raise HTTPException(502, _UNREACHABLE) from error


def _status(row, *, unreadable, models=None):
    """Build the public status shape from a sealed row, never the key text."""
    return {
        "present": row is not None,
        "hint": row["hint"] if row else None,
        "model": row["model"] if row else None,
        "unreadable": unreadable,
        "models": models,
    }


async def _save_new_key(db, journal_id, key, model, settings, transport):
    """Check a pasted key, seal it, and save it with the chosen model."""
    try:
        cleaned = clean_key(key)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error

    models = await _catalogue(settings, cleaned, transport)
    row = _read_row(db, journal_id)
    try:
        chosen = choose_model(
            models,
            requested=clean_model(model) if model else None,
            saved=row["model"] if row else None,
            default=settings.openrouter_model,
        )
        sealed = keyvault.seal(settings.user_key_secret, journal_id, cleaned)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    except keyvault.KeyvaultUnavailable as error:
        raise HTTPException(503, _NOT_SET_UP) from error

    hint = f"…{cleaned[-4:]}"
    _write_row(db, journal_id, sealed, hint, chosen)
    return _status(
        {"hint": hint, "model": chosen}, unreadable=False, models=models
    )


def _save_model_only(db, journal_id, model):
    """Change the saved model without a key text or an upstream call."""
    try:
        cleaned = clean_model(model)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error

    row = _read_row(db, journal_id)
    if row is None:
        raise HTTPException(400, _SAVE_FIRST)
    _write_row(db, journal_id, row["key_enc"], row["hint"], cleaned)
    return _status(
        {"hint": row["hint"], "model": cleaned}, unreadable=False
    )


@router.get(
    "/openrouter",
    response_model=KeyStatusResponse,
    response_model_exclude_none=True,
    responses=_KEY_ERRORS,
)
def get_key(
    request: Request,
    identity: AuthIdentity = Depends(require_auth_identity),
    settings: Settings = Depends(current_settings),
):
    """Report presence, hint, and model; never the key or a models list."""
    row = _read_row(database(request.app), identity.journal_id)
    if row is None:
        return _status(None, unreadable=False)
    try:
        keyvault.unseal(
            settings.user_key_secret, identity.journal_id, row["key_enc"]
        )
    except keyvault.KeyvaultError:
        return _status(row, unreadable=True)
    return _status(row, unreadable=False)


@router.put(
    "/openrouter",
    response_model=KeyStatusResponse,
    response_model_exclude_none=True,
    dependencies=[Depends(json_body)],
    responses=_KEY_ERRORS,
)
async def save_key(
    request: Request,
    payload: KeySaveRequest,
    identity: AuthIdentity = Depends(require_auth_identity),
    settings: Settings = Depends(current_settings),
    transport: ProviderTransport = Depends(http_transport),
):
    """Save a checked key, or change the model of the key already saved."""
    require_same_origin(request)
    db = database(request.app)
    key = (payload.key or "").strip()
    if key:
        return await _save_new_key(
            db, identity.journal_id, key, payload.model, settings, transport
        )
    return _save_model_only(db, identity.journal_id, payload.model)


@router.delete(
    "/openrouter",
    response_model=KeyStatusResponse,
    response_model_exclude_none=True,
    responses=_KEY_ERRORS,
)
def remove_key(
    request: Request,
    identity: AuthIdentity = Depends(require_auth_identity),
):
    """Remove the saved row; a missing row is not an error."""
    require_same_origin(request)
    try:
        store.delete_user_key(database(request.app), identity.journal_id)
    except store.StoreBusy as error:
        raise HTTPException(503, str(error)) from error
    return _status(None, unreadable=False)


@router.get(
    "/openrouter/models",
    response_model=ModelsResponse,
    responses=_KEY_ERRORS,
)
async def list_models(
    request: Request,
    settings: Settings = Depends(current_settings),
    transport: ProviderTransport = Depends(http_transport),
):
    """List the models for the header key, else for the signed-in saved key."""
    identity = request_auth_identity(request)
    header_key = request.headers.get(OPENROUTER_KEY_HEADER, "").strip()
    if header_key:
        try:
            key = clean_key(header_key)
        except ValueError as error:
            raise HTTPException(400, str(error)) from error
        return {"models": await _catalogue(settings, key, transport)}
    if identity is None:
        raise HTTPException(400, _SAVE_FIRST)

    row = _read_row(database(request.app), identity.journal_id)
    if row is None:
        raise HTTPException(400, _SAVE_FIRST)
    try:
        key = keyvault.unseal(
            settings.user_key_secret, identity.journal_id, row["key_enc"]
        )
    except keyvault.KeyvaultUnavailable as error:
        raise HTTPException(503, _NOT_SET_UP) from error
    except keyvault.KeyvaultError as error:
        raise HTTPException(409, _UNREADABLE) from error
    return {"models": await _catalogue(settings, key, transport)}
