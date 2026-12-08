"""Pydantic request and response models for the HTTP API.

These models are the contract behind ``/docs`` and ``/openapi.json``. Request
models are deliberately permissive: the store and the service layer still own
the domain rules and their user-facing messages ("Meal must be one of…"), so a
Pydantic validation failure only means the JSON shape itself was wrong.
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class ApiError(BaseModel):
    """The single error envelope every route returns."""

    error: str


class HealthResponse(BaseModel):
    status: str


class RuntimeConfigResponse(BaseModel):
    """Effective provider and per-feature timeouts the browser should wait for."""

    provider: str
    model: str
    parse_timeout_ms: int
    cook_timeout_ms: int
    image_timeout_ms: int
    # True when the deployment holds no OpenRouter key, so the browser must
    # supply one. The key itself is never reported.
    key_required: bool
    # The deployment key's per-browser daily allowance, or 0 when the free
    # tier is off. No personal count: /api/config carries no journal id.
    free_tries: int


class AuthConfigResponse(BaseModel):
    """Public Firebase browser config, or just the disabled flag.

    Only the four public identifiers the browser SDK needs are exposed. The
    server-only admin credential is never part of this response.
    """

    model_config = ConfigDict(populate_by_name=True)

    enabled: bool
    api_key: str | None = Field(default=None, alias="apiKey")
    auth_domain: str | None = Field(default=None, alias="authDomain")
    project_id: str | None = Field(default=None, alias="projectId")
    app_id: str | None = Field(default=None, alias="appId")


class AuthSessionResponse(BaseModel):
    """The verified account identity, with no tokens or admin data."""

    uid: str
    email: str | None = None
    name: str | None = None


class SyncJournalSummary(BaseModel):
    """One side of the preview: a count and a goal, never the entry rows."""

    entries: int
    calorie_goal: int


class SyncPreviewResponse(BaseModel):
    """What the browser must offer when this device signs in.

    ``return_to_device_on_signout`` is null while a collision still needs a
    choice; confining it to a nullable field keeps that explicit rather than
    letting the key disappear.
    """

    status: Literal[
        "claim_device",
        "use_account",
        "combine_required",
        "empty",
        "already_completed",
    ]
    device: SyncJournalSummary
    account: SyncJournalSummary
    return_to_device_on_signout: bool | None = None


class SyncRequest(BaseModel):
    """The resolution the browser chose. The server re-validates it."""

    action: Literal["claim_device", "combine", "use_account"]


# --------------------------------------------------------------- requests


class EntryIn(BaseModel):
    """One journal row as a client sends it. The store assigns the id."""

    name: str = ""
    portion: str = ""
    calories: float = 0
    protein: float = 0
    carbs: float = 0
    fat: float = 0
    meal: str = "snack"
    date: str | None = None


class EntriesRequest(BaseModel):
    entries: list[EntryIn] = Field(default_factory=list)


class GoalRequest(BaseModel):
    calorie_goal: float | None = None


class ParseRequest(BaseModel):
    text: str = ""


class RecipeRequest(BaseModel):
    ingredients: str = ""
    meal: str = ""
    cuisine: str = ""


class ImageRequest(BaseModel):
    title: str = ""
    description: str = ""


class KeySaveRequest(BaseModel):
    """A pasted key, a chosen model, or both. Each route branch validates it."""

    key: str | None = None
    model: str | None = None


# -------------------------------------------------------------- responses


class EntryOut(BaseModel):
    """A stored row. Legacy rows may carry numeric ids or extra fields."""

    model_config = ConfigDict(extra="allow", coerce_numbers_to_str=True)

    id: str = ""
    name: str = ""
    portion: str = ""
    calories: float = 0
    protein: float = 0
    carbs: float = 0
    fat: float = 0
    meal: str = "snack"
    date: str = ""


class JournalDocument(BaseModel):
    calorie_goal: int
    entries: list[EntryOut] = Field(default_factory=list)
    updated_at: str | None = None


class SyncResponse(BaseModel):
    """The active public journal plus the resolution that occurred.

    ``return_to_device_on_signout`` is true only for account selection (including
    the harmless empty-device case); claim and combine consume the device, so it
    is false for them.
    """

    document: JournalDocument
    resolution: Literal[
        "device_claimed",
        "combined",
        "account_selected",
        "already_completed",
    ]
    return_to_device_on_signout: bool


class ParsedItem(BaseModel):
    name: str
    portion: str = ""
    calories: float
    protein: float
    carbs: float
    fat: float


class MacroTotals(BaseModel):
    calories: float = 0
    protein: float = 0
    carbs: float = 0
    fat: float = 0


class CallMeta(BaseModel):
    provider: str = ""
    model: str = ""
    elapsed_ms: int = 0
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    free_tries_left: int | None = None


class ParseResponse(BaseModel):
    items: list[ParsedItem]
    totals: MacroTotals
    meta: CallMeta


class RecipeNutrition(BaseModel):
    calories: float
    protein: float
    carbs: float
    fat: float


class RecipeOut(BaseModel):
    title: str
    description: str
    ingredients_used: list[str] = Field(default_factory=list)
    pantry_extras: list[str] = Field(default_factory=list)
    steps: list[str] = Field(default_factory=list)
    servings: int
    nutrition: RecipeNutrition
    image: str | None = None
    image_pending: bool = False
    image_unavailable: bool = False


class RecipeResponse(BaseModel):
    recipes: list[RecipeOut]
    meta: CallMeta


class ImageResponse(BaseModel):
    image: str
    cached: bool = False


class ModelChoice(BaseModel):
    """One model the saved key can use, trimmed to what the picker shows."""

    id: str
    name: str
    free: bool


class KeyStatusResponse(BaseModel):
    """The account key's state; ``models`` only when the key was checked now."""

    present: bool
    hint: str | None = None
    model: str | None = None
    unreadable: bool = False
    models: list[ModelChoice] | None = None


class ModelsResponse(BaseModel):
    """The catalogue for one key, with no key material in it."""

    models: list[ModelChoice]
