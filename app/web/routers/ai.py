"""Model-backed routes: meal parsing and recipes."""

from fastapi import APIRouter, Depends, HTTPException, Request

from ...config import MAX_TEXT_LENGTH, Settings
from ...services.nutrition import parse_meal
from ...services.recipes import suggest_recipes
from ...services.transport import ProviderTransport
from ..dependencies import ai_settings, http_transport, json_body, run_ai_feature
from ..schemas import ApiError, ParseRequest, ParseResponse, RecipeRequest, RecipeResponse

router = APIRouter(prefix="/api", tags=["ai"])

_MEALS = ("breakfast", "lunch", "dinner", "snack")

_AI_ERRORS = {
    400: {"model": ApiError},
    401: {"model": ApiError},
    402: {"model": ApiError},
    413: {"model": ApiError},
    415: {"model": ApiError},
    502: {"model": ApiError},
    503: {"model": ApiError},
}


@router.post(
    "/parse",
    response_model=ParseResponse,
    responses=_AI_ERRORS,
    dependencies=[Depends(json_body)],
)
async def parse(
    request: Request,
    payload: ParseRequest,
    settings: Settings = Depends(ai_settings),
    transport: ProviderTransport = Depends(http_transport),
):
    text = payload.text.strip()
    if not text:
        raise HTTPException(400, "Describe at least one food")
    if len(text) > MAX_TEXT_LENGTH:
        raise HTTPException(400, "Meal description must be 500 characters or fewer")

    return await run_ai_feature(
        "meal_parse",
        lambda: parse_meal(text, settings, transport),
        settings,
        request,
    )


@router.post(
    "/leftover-alchemist",
    response_model=RecipeResponse,
    responses=_AI_ERRORS,
    dependencies=[Depends(json_body)],
)
async def leftover_alchemist(
    request: Request,
    payload: RecipeRequest,
    settings: Settings = Depends(ai_settings),
    transport: ProviderTransport = Depends(http_transport),
):
    ingredients = payload.ingredients.strip()
    meal = payload.meal.strip().lower()
    cuisine = payload.cuisine.strip()
    if not ingredients:
        raise HTTPException(400, "List at least one ingredient")
    if meal and meal not in _MEALS:
        raise HTTPException(400, "Meal must be one of: breakfast, lunch, dinner, snack")
    if len(ingredients) > MAX_TEXT_LENGTH:
        raise HTTPException(400, "Ingredients must be 500 characters or fewer")
    if len(cuisine) > 40:
        raise HTTPException(400, "Cuisine must be 40 characters or fewer")

    return await run_ai_feature(
        "leftover_alchemist",
        lambda: suggest_recipes(ingredients, meal, cuisine, settings, transport),
        settings,
        request,
    )
