"""Public configuration for the optional account sign-in.

The browser initializes the Firebase Web SDK from these values, so they are
read from the lifespan snapshot rather than the live-reloading settings: auth
credentials change only on restart. The response never carries the server-only
admin credential.
"""

from fastapi import APIRouter, Depends, Request

from ...auth.firebase import AuthIdentity
from ..dependencies import require_auth_identity
from ..schemas import AuthConfigResponse, AuthSessionResponse


router = APIRouter(prefix="/api/auth", tags=["auth"])


@router.get(
    "/config",
    response_model=AuthConfigResponse,
    response_model_exclude_none=True,
)
def config(request: Request):
    settings = getattr(request.app.state, "auth_settings", None)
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
