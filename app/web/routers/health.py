"""Liveness endpoint used by local checks and deployment probes."""

import logging

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pymongo.errors import PyMongoError

from ...config import ConfigurationError
from ...runtime import database
from ..schemas import HealthResponse

router = APIRouter(tags=["health"])
logger = logging.getLogger(__name__)


@router.get(
    "/health",
    response_model=HealthResponse,
    responses={503: {"model": HealthResponse}},
)
def health(request: Request):
    try:
        database_object = database(request.app)
    except ConfigurationError:
        return JSONResponse({"status": "unavailable"}, status_code=503)
    if database_object is None:
        return JSONResponse({"status": "unavailable"}, status_code=503)
    try:
        database_object.command("ping")
    except PyMongoError as error:
        # Class name only: the exception text can carry the connection URI.
        logger.warning("Health check failed: %s", type(error).__name__)
        return JSONResponse({"status": "unavailable"}, status_code=503)
    return {"status": "ok"}
