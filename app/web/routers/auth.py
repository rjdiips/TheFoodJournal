"""Public configuration for the optional account sign-in.

The browser initializes the Firebase Web SDK from these values, so they are
read from the lifespan snapshot rather than the live-reloading settings: auth
credentials change only on restart. The response never carries the server-only
admin credential.
"""

from fastapi import APIRouter, Depends, HTTPException, Request

from ...auth.firebase import AuthIdentity
from ...journal import store, sync
from ...runtime import auth_settings, database, sync_transactions
from ..dependencies import (
    journal_id,
    json_body,
    require_auth_identity,
    require_same_origin,
)
from ..http import json_response
from ..schemas import (
    ApiError,
    AuthConfigResponse,
    AuthSessionResponse,
    SyncPreviewResponse,
    SyncRequest,
    SyncResponse,
)


router = APIRouter(prefix="/api/auth", tags=["auth"])


@router.get(
    "/config",
    response_model=AuthConfigResponse,
    response_model_exclude_none=True,
)
def config(request: Request):
    settings = auth_settings(request.app)
    # Demo mode always uses its fixed journal, so it has no account identity
    # and must stay hidden even if auth is configured.
    if (
        settings is None
        or not settings.auth_enabled
        or getattr(request.app.state, "journal_id_override", None)
    ):
        return {"enabled": False}
    return {
        "enabled": True,
        "api_key": settings.firebase_api_key,
        "auth_domain": settings.firebase_auth_domain,
        "project_id": settings.firebase_project_id,
        "app_id": settings.firebase_app_id,
    }


@router.get(
    "/session",
    response_model=AuthSessionResponse,
    response_model_exclude_none=True,
)
def session(identity: AuthIdentity = Depends(require_auth_identity)):
    """The verified UID and presentable profile fields; never a token."""
    return {"uid": identity.uid, "email": identity.email, "name": identity.name}


_SYNC_PREVIEW_ERRORS = {
    400: {"model": ApiError},
    401: {"model": ApiError},
    409: {"model": ApiError},
    415: {"model": ApiError},
    500: {"model": ApiError},
    503: {"model": ApiError},
}


@router.post(
    "/sync-preview",
    response_model=SyncPreviewResponse,
    dependencies=[Depends(json_body)],
    responses=_SYNC_PREVIEW_ERRORS,
)
def sync_preview(
    request: Request, identity: AuthIdentity = Depends(require_auth_identity)
):
    """Report both journals so the browser can offer claim, combine, or account.

    Read-only: a missing account journal stays missing (lazy creation belongs
    to the first write). A device consumed by this account is already complete;
    one consumed by a different account is a conflict, never a silent switch.
    """
    device_id = journal_id(request)
    try:
        summary = sync.preview(database(request.app), identity, device_id)
    except sync.SyncConflict as error:
        raise HTTPException(409, str(error)) from error
    except store.StoreBusy as error:
        raise HTTPException(503, str(error)) from error
    except store.StoreError as error:
        raise HTTPException(500, str(error)) from error
    return summary.payload()


_SYNC_ERRORS = {
    400: {"model": ApiError},
    401: {"model": ApiError},
    403: {"model": ApiError},
    409: {"model": ApiError},
    415: {"model": ApiError},
    500: {"model": ApiError},
    503: {"model": ApiError},
}


@router.post(
    "/sync",
    response_model=SyncResponse,
    dependencies=[Depends(json_body)],
    responses=_SYNC_ERRORS,
)
def sync_resolve(
    request: Request,
    body: SyncRequest,
    identity: AuthIdentity = Depends(require_auth_identity),
):
    """Recompute the state and atomically apply the chosen resolution.

    Claim/combine run inside a real transaction (the injected runner); a stale
    action returns 409 with a fresh preview so the browser can choose again. A
    device consumed by another account is a 409 conflict, never a silent switch.
    """
    require_same_origin(request)
    device_id = journal_id(request)
    transactions = sync_transactions(request.app)
    try:
        result = sync.resolve(
            database(request.app),
            identity,
            device_id,
            body.action,
            transactions=transactions,
        )
    except sync.SyncStaleAction as error:
        # 409 keeps the error envelope and adds a fresh preview for the dialog.
        return json_response(
            {"error": str(error), "preview": error.preview.payload()}, 409
        )
    except store.ClaimedJournal as error:
        # Authenticated sync conflict (another UID consumed it), not anonymous 410.
        raise HTTPException(409, str(error)) from error
    except store.StoreBusy as error:
        raise HTTPException(503, str(error)) from error
    except store.StoreError as error:
        raise HTTPException(500, str(error)) from error
    return result.payload()
