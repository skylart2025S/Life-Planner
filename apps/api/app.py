"""Application factory. No database migrations or external identity discovery."""

from datetime import datetime, timedelta, timezone
import re
from typing import Annotated

from fastapi import Depends, FastAPI, Header, Path, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.security import HTTPBearer
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException

from apps.api.auth import InvalidToken, TokenVerifier
from apps.api.config import Settings
from apps.api.errors import APIError, error_response, storage_call
from apps.api.middleware import RequestBoundsMiddleware
from apps.api.models import (AddPlanItemProposalRequest, ApplyRequest, ApplyResponse,
                             ChatClarificationResponse,
                             AttachOutfitRequest, OutfitAttachmentResponse,
                             AttachMealRequest, MealAttachmentResponse,
                             ChatIntentRequest, ChatIntentResponse, ChatProposalResponse,
                             ChatUnsupportedResponse, CreatePlan, ErrorResponse, ID_PATTERN,
                             MoveRequest, PlanHistoryResponse, PlanListResponse, PlanResponse, PreferencesPutRequest,
                             PreferencesResponse, ProposalResponse,
                             UndoPreviewRequest,
                             OutfitRecommendationRequest, OutfitRecommendationResponse,
                             OutfitRecommendationClarificationResponse,
                             PantryPutRequest, PantryResponse, WardrobePutRequest,
                             WardrobeResponse, RecipesPutRequest, RecipesResponse,
                             RoutinesPutRequest, RoutinesResponse,
                             MealCandidateRequest, MealCandidatesResponse,
                             MealRankingRequest, MealRankingResponse,
                             MealCandidateClarificationResponse, parse_time)
from life_planner.intent import (ClarificationContinuation, IntentContext, IntentFailure,
                                 Unsupported, interpret)
from life_planner.intent_handoff import persist_validated_move
from life_planner.openai_intent import OpenAIIntentProvider
from life_planner.outfit_recommendation import (InvalidRecommendation, MissingOutfitContext,
                                                 build_outfit_candidates,
                                                 rank_selected_outfits_by_styles,
                                                 validate_outfit_selection)
from life_planner.meal_recommendation import (IngredientSnapshot, RecipeSnapshot,
                                               InvalidMealRecommendation, MissingMealContext,
                                               validate_meal_recommendations,
                                               validate_meal_candidate_order)
from life_planner.ports import Clarification
from life_planner.planning import PlanItem, utc
from life_planner.storage import (PostgresPlanner, StaleProposalError,
                                  StalePantryError, StalePreferencesError,
                                  StaleWardrobeError, StaleRecipesError,
                                  StaleRoutinesError, UndoConflictError,
                                  _validate_weekly_routines)


ResourceID = Annotated[str, Path(min_length=1, max_length=128, pattern=ID_PATTERN)]


def _item_response(item):
    if item is None:
        return None
    return {"id": item.id, "title": item.title, "kind": item.kind,
            "start": utc(item.start), "end": utc(item.end), "linked_to": item.linked_to,
            "fixed": item.fixed,
            "outfit_snapshot": _outfit_snapshot_response(item.outfit_snapshot),
            "meal_snapshot": _meal_snapshot_response(item.meal_snapshot)}


def _meal_candidate_question(question):
    """Reword core clarifications for unverified owner-entered recipe notes."""
    messages = {
        "No trusted recipe source was supplied, so there are no meal candidates to review.":
            "No saved account recipes are available to match against your pantry.",
        "The trusted recipe source has no candidates to review.":
            "No saved account recipes are available to match against your pantry.",
        "No recipe selection was supplied, so there are no meal candidates to review.":
            "No saved account recipes are available to match against your pantry.",
        "A selected recipe requires ingredients not present in the supplied pantry snapshot.":
            "A saved recipe lists ingredients missing from the current pantry snapshot.",
        "A saved avoided-ingredient note did not exactly match the trusted source catalog; "
        "please clarify the ingredient name.":
            "A saved avoided-ingredient note did not exactly match any saved recipe ingredient name; "
            "please clarify the ingredient name.",
        "No source recipe declared every saved dietary restriction by exact name; "
        "please review the restriction labels.":
            "No saved recipe lists every dietary restriction by exact tag. These tags are unverified; "
            "please review them.",
        "No selected source recipe matched the saved avoided-ingredient notes.":
            "No saved recipe matched the saved avoided-ingredient notes.",
    }
    return messages.get(question, question)


def _outfit_snapshot_response(snapshot):
    if snapshot is None:
        return None
    return {"wardrobe_revision": snapshot.wardrobe_revision,
            "occasion": snapshot.occasion, "outfit_id": snapshot.outfit_id,
            "name": snapshot.name,
            "items": [{"slot": piece.slot, "garment_id": piece.garment_id,
                       "name": piece.name, "category": piece.category,
                       "color": piece.color} for piece in snapshot.items]}


def _meal_snapshot_response(snapshot):
    if snapshot is None:
        return None
    return {"recipe_id": snapshot.recipe_id,
            "recipe_revision": snapshot.recipe_revision,
            "recipe_source_revision": snapshot.recipe_source_revision,
            "name": snapshot.name,
            "ingredients": [{"id": ingredient.id, "name": ingredient.name}
                            for ingredient in snapshot.ingredients],
            "cuisine": snapshot.cuisine,
            "dietary_tags": list(snapshot.dietary_tags)}


def _wardrobe_garment_response(garment):
    """Emit the strict current contract while upgrading legacy in-memory rows."""
    return {**garment, "style_tags": garment.get("style_tags", [])}


def create_app(settings: Settings, *, intent_provider=None, outfit_ranker=None,
               meal_ranker=None) -> FastAPI:
    verifier = TokenVerifier(settings)
    storage = PostgresPlanner(settings.service_dsn())
    if settings.ai_provider_enabled:
        # Instantiation is gated by trusted server configuration; request bodies
        # can never select a provider, key, model, or endpoint. Injection is only
        # available to trusted test/application factories after the same gate.
        if intent_provider is None:
            intent_provider = OpenAIIntentProvider(settings.openai_api_key, settings.openai_model)
    else:
        intent_provider = None
    if settings.ai_outfit_ranking_enabled:
        # Outfit ranking has its own default-off feature flag and consent field.
        # Both features share trusted server credentials and the per-account
        # request-count quota, never a browser-selected provider configuration.
        if outfit_ranker is None:
            from life_planner.openai_outfit_ranker import OpenAIOutfitRanker
            outfit_ranker = OpenAIOutfitRanker(settings.openai_api_key, settings.openai_model)
    else:
        outfit_ranker = None
    if settings.ai_meal_ranking_enabled:
        # Meal ranking shares the trusted server-side provider credentials and
        # account request-count limits, but has an independent default-off flag.
        if meal_ranker is None:
            from life_planner.openai_meal_ranker import OpenAIMealRanker
            meal_ranker = OpenAIMealRanker(settings.openai_api_key, settings.openai_model)
    else:
        meal_ranker = None
    app = FastAPI(title="AI Life Planner API", version="0.2.0",
                  responses={status: {"model": ErrorResponse} for status in
                             (400, 401, 404, 408, 409, 413, 415, 429, 500, 503)})
    app.state.planner = storage
    app.state.intent_provider = intent_provider
    app.state.outfit_ranker = outfit_ranker
    app.state.meal_ranker = meal_ranker
    app.add_middleware(RequestBoundsMiddleware)
    bearer = HTTPBearer(auto_error=False)

    @app.exception_handler(APIError)
    async def api_error(request, error):
        return error_response(error.status, error.code, error.message, request.state.request_id)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request, error):
        return error_response(400, "invalid_request", "Invalid request", request.state.request_id)

    @app.exception_handler(HTTPException)
    async def http_error(request, error):
        return error_response(error.status_code, "not_found" if error.status_code == 404 else "invalid_request",
                              "Resource not found" if error.status_code == 404 else "Invalid request",
                              request.state.request_id)

    def owner(request: Request, _=Depends(bearer)):
        values = request.headers.getlist("authorization")
        if len(values) != 1 or len(values[0]) > 8192:
            raise APIError(401, "invalid_token", "A valid bearer access token is required")
        parts = values[0].split(" ")
        if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1]:
            raise APIError(401, "invalid_token", "A valid bearer access token is required")
        try:
            return verifier.verify(parts[1])
        except InvalidToken:
            raise APIError(401, "invalid_token", "A valid bearer access token is required") from None

    def key(request: Request, documented_key: Annotated[str, Header(
            alias="Idempotency-Key", description="Stable request key: 1–128 visible ASCII characters",
            min_length=1, max_length=128)]):
        values = request.headers.getlist("idempotency-key")
        if len(values) != 1 or re.fullmatch(r"[\x21-\x7e]{1,128}", values[0]) is None:
            raise APIError(400, "invalid_request", "One valid Idempotency-Key header is required")
        return values[0]

    @app.get("/health")
    def health():
        return {"status": "ok"}

    @app.get("/v1/plans", response_model=PlanListResponse,
             description="List owned plan IDs and revisions in database plan-ID order. "
                         "Use next_after as the next exclusive cursor. This is not snapshot "
                         "pagination; concurrent inserts before the cursor require a restart.")
    def list_plans(request: Request,
                   limit: Annotated[str, Query(pattern=r"^(?:[1-9][0-9]?|100)$",
                                               description="Canonical decimal page size, 1–100")] = "20",
                   after: Annotated[str | None, Query(min_length=1, max_length=128,
                                                     pattern=ID_PATTERN)] = None,
                   user_id: str = Depends(owner)):
        if (set(request.query_params.keys()) - {"limit", "after"}
                or any(len(request.query_params.getlist(name)) != 1
                       for name in request.query_params.keys())):
            raise APIError(400, "invalid_request", "Provide at most one limit and one after cursor")
        page = storage_call("list", storage.list_plans, user_id, limit=int(limit), after=after)
        return {"plans": [{"plan_id": plan.plan_id, "revision": plan.revision} for plan in page.plans],
                "next_after": page.next_after}

    @app.post("/v1/plans/{plan_id}", status_code=201, response_model=PlanResponse)
    def create_plan(plan_id: ResourceID, body: CreatePlan, response: Response,
                    user_id: str = Depends(owner)):
        items = [PlanItem(user_id=user_id, **item.model_dump()) for item in body.items]
        storage_call("create", storage.create_plan, user_id, plan_id, items)
        response.headers["Location"] = f"/v1/plans/{plan_id}"
        return {"plan_id": plan_id, "revision": 0,
                "items": [_item_response(item) for item in sorted(items, key=lambda item: item.start)]}

    @app.get("/v1/plans/{plan_id}", response_model=PlanResponse)
    def read_plan(plan_id: ResourceID, request: Request,
                  start: Annotated[str, Query(alias="from")], end: Annotated[str, Query(alias="to")],
                  user_id: str = Depends(owner)):
        if (set(request.query_params.keys()) != {"from", "to"}
                or len(request.query_params.getlist("from")) != 1
                or len(request.query_params.getlist("to")) != 1):
            raise APIError(400, "invalid_request", "Provide one from and one to timestamp")
        try:
            beginning, ending = parse_time(start), parse_time(end)
            if not timedelta(0) < ending - beginning <= timedelta(days=31):
                raise ValueError("Invalid window")
        except ValueError:
            raise APIError(400, "invalid_request", "Provide an aware interval of at most 31 days") from None
        snapshot = storage_call("read", storage.read_plan, user_id, plan_id)
        return {"plan_id": plan_id, "revision": snapshot.revision,
                "items": [_item_response(item) for item in snapshot.items
                          if utc(item.start) < ending and utc(item.end) > beginning]}

    @app.get("/v1/plans/{plan_id}/history", response_model=PlanHistoryResponse,
             description="Read compact, bounded metadata for the authenticated owner's immutable "
                         "applied-change history. Full snapshots are returned only by an undo preview; "
                         "this response contains no owner identifiers.")
    def read_history(plan_id: ResourceID, request: Request,
                     limit: Annotated[str, Query(pattern=r"^(?:[1-9]|1[0-9]|20)$")] = "10",
                     before: Annotated[str | None, Query(min_length=1, max_length=19,
                         pattern=r"^[1-9][0-9]{0,18}$")] = None,
                     user_id: str = Depends(owner)):
        if (set(request.query_params.keys()) - {"limit", "before"}
                or any(len(request.query_params.getlist(name)) != 1
                       for name in request.query_params.keys())):
            raise APIError(400, "invalid_request", "Provide one limit and at most one before cursor")
        try:
            before_revision = int(before) if before is not None else None
            if before_revision is not None and before_revision > 2**63 - 1:
                raise ValueError("History cursor is outside the supported range")
        except ValueError:
            raise APIError(400, "invalid_request", "Invalid history cursor") from None
        page = storage_call("history", storage.read_history, user_id, plan_id,
                            limit=int(limit), before=before_revision)
        return {"plan_id": plan_id, "revision": page.revision,
                "entries": [{
                    "proposal_id": entry.proposal_id,
                    "applied_revision": entry.applied_revision,
                    "created_at": entry.created_at,
                    "proposal_type": entry.proposal_type,
                    "change_count": entry.change_count,
                    "undoable": entry.undoable,
                } for entry in page.entries],
                "next_before": page.next_before}

    @app.post("/v1/plans/{plan_id}/undo", status_code=201, response_model=ProposalResponse,
              description="Preview an undo of the latest confirmed change. The server derives the inverse "
                          "from immutable owner-scoped history and accepts only an empty JSON object.")
    def propose_undo(plan_id: ResourceID, request: Request, body: UndoPreviewRequest,
                           user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Undo preview accepts no query parameters")
        try:
            proposal = storage_call("undo_preview", storage.propose_undo, user_id, plan_id)
        except UndoConflictError:
            raise APIError(409, "plan_conflict",
                           "No current change can be safely undone") from None
        return {"plan_id": plan_id, "proposal_id": proposal.id,
                "base_revision": proposal.base_revision,
                "changes": [{"before": _item_response(change.before),
                             "after": _item_response(change.after)}
                            for change in proposal.changes],
                "explanation": proposal.explanation}

    @app.post("/v1/plans/{plan_id}/proposals", status_code=201, response_model=ProposalResponse)
    def propose_move(plan_id: ResourceID, body: MoveRequest, user_id: str = Depends(owner)):
        proposal = storage_call("propose", storage.propose_move, user_id, plan_id,
                                body.item_id, body.new_start)
        return {"plan_id": plan_id, "proposal_id": proposal.id, "base_revision": proposal.base_revision,
                "changes": [{"before": _item_response(change.before), "after": _item_response(change.after)}
                            for change in proposal.changes], "explanation": proposal.explanation}

    @app.post("/v1/plans/{plan_id}/proposals/items", status_code=201,
              response_model=ProposalResponse,
              description="Create an inert preview for adding one root calendar item. The item is "
                          "stored only after the user confirms through the normal apply endpoint.")
    def propose_add_item(plan_id: ResourceID, body: AddPlanItemProposalRequest,
                         request: Request, user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Item proposals do not accept query parameters")
        item = PlanItem(id=body.item.id, user_id=user_id, title=body.item.title,
                        kind=body.item.kind, start=body.item.start, end=body.item.end,
                        linked_to=body.item.linked_to, fixed=body.item.fixed)
        try:
            proposal = storage_call(
                "propose", storage.propose_add_item, user_id, plan_id, item,
                expected_revision=body.expected_revision)
        except StaleProposalError:
            raise APIError(409, "plan_conflict",
                           "The plan changed. Reload before adding an item") from None
        except ValueError as error:
            if str(error).startswith("Schedule conflict between "):
                raise APIError(409, "plan_conflict",
                               "The item conflicts with the current schedule") from None
            raise APIError(400, "invalid_request", "Invalid calendar item") from None
        return {"plan_id": plan_id, "proposal_id": proposal.id,
                "base_revision": proposal.base_revision,
                "changes": [{"before": _item_response(change.before),
                             "after": _item_response(change.after)}
                            for change in proposal.changes],
                "explanation": proposal.explanation}

    @app.post("/v1/plans/{plan_id}/proposals/{proposal_id}/apply", response_model=ApplyResponse)
    def apply(plan_id: ResourceID, proposal_id: ResourceID, body: ApplyRequest,
              user_id: str = Depends(owner), idempotency_key: str = Depends(key)):
        try:
            revision = storage_call("apply", storage.apply, user_id, plan_id, proposal_id,
                                    idempotency_key=idempotency_key, confirmed=body.confirmed)
        except UndoConflictError:
            raise APIError(409, "plan_conflict",
                           "This undo is stale or has already been applied") from None
        return {"plan_id": plan_id, "proposal_id": proposal_id, "applied_revision": revision}

    @app.put("/v1/plans/{plan_id}/items/{item_id}/outfit",
             response_model=OutfitAttachmentResponse,
             responses={409: {"model": ErrorResponse}},
             description="Attach a validated snapshot from the authenticated owner's current wardrobe. "
                         "Both plan and wardrobe revisions and explicit confirmation are required.")
    def attach_outfit(plan_id: ResourceID, item_id: ResourceID,
                      body: AttachOutfitRequest, request: Request,
                      user_id: str = Depends(owner), idempotency_key: str = Depends(key)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Outfit attachment does not accept query parameters")
        try:
            result = storage_call(
                "outfit_attach", storage.attach_outfit, user_id, plan_id, item_id,
                body.outfit_id, body.occasion,
                expected_plan_revision=body.expected_plan_revision,
                expected_wardrobe_revision=body.expected_wardrobe_revision,
                idempotency_key=idempotency_key, confirmed=body.confirmed)
        except StaleProposalError:
            raise APIError(409, "plan_conflict",
                           "The plan changed. Reload before attaching an outfit") from None
        except StaleWardrobeError:
            raise APIError(409, "wardrobe_conflict",
                           "The wardrobe changed. Reload before attaching an outfit") from None
        except ValueError as error:
            if str(error) == "Idempotency key is already bound to another operation":
                raise APIError(409, "plan_conflict",
                               "The request key was already used for another operation") from None
            raise APIError(400, "invalid_request", "Invalid outfit attachment") from None
        return {"plan_id": plan_id, "item_id": item_id,
                "applied_revision": result.applied_revision,
                "snapshot": _outfit_snapshot_response(result.snapshot)}

    @app.put("/v1/plans/{plan_id}/items/{item_id}/meal",
             response_model=MealAttachmentResponse,
             responses={409: {"model": ErrorResponse}},
             description="Attach an immutable copy of one exact recipe currently eligible from the "
                         "authenticated owner's saved pantry, preferences, and unverified recipe notes. "
                         "All four revisions, a required idempotency key, and explicit confirmation are "
                         "required. Recipe notes are not independently verified or allergy-safe.")
    def attach_meal(plan_id: ResourceID, item_id: ResourceID,
                    body: AttachMealRequest, request: Request,
                    user_id: str = Depends(owner), idempotency_key: str = Depends(key)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Meal attachment does not accept query parameters")
        try:
            result = storage_call(
                "meal_attach", storage.attach_meal, user_id, plan_id, item_id,
                body.recipe_id,
                expected_plan_revision=body.expected_plan_revision,
                pantry_revision=body.pantry_revision,
                preferences_revision=body.preferences_revision,
                recipe_revision=body.recipe_revision,
                idempotency_key=idempotency_key, confirmed=body.confirmed)
        except StaleProposalError:
            raise APIError(409, "plan_conflict",
                           "The plan changed. Reload before attaching a meal") from None
        except StalePantryError:
            raise APIError(409, "meal_context_changed",
                           "The pantry changed. Reload meal candidates before saving") from None
        except StalePreferencesError:
            raise APIError(409, "meal_context_changed",
                           "Meal preferences changed. Reload meal candidates before saving") from None
        except StaleRecipesError:
            raise APIError(409, "meal_context_changed",
                           "Saved recipes changed. Reload meal candidates before saving") from None
        except ValueError as error:
            if str(error) == "Idempotency key is already bound to another operation":
                raise APIError(409, "plan_conflict",
                               "The request key was already used for another operation") from None
            raise APIError(400, "invalid_request", "Invalid meal attachment") from None
        return {"plan_id": plan_id, "item_id": item_id,
                "applied_revision": result.applied_revision,
                "snapshot": _meal_snapshot_response(result.snapshot)}

    @app.get("/v1/wardrobe", response_model=WardrobeResponse,
             description="Read only the authenticated owner's saved wardrobe.")
    def read_wardrobe(request: Request, user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Wardrobe does not accept query parameters")
        snapshot = storage_call("wardrobe_read", storage.read_wardrobe, user_id)
        return {"version": 1, "revision": snapshot.revision,
                "garments": [_wardrobe_garment_response(item) for item in snapshot.garments],
                "outfits": list(snapshot.outfits)}

    @app.post("/v1/wardrobe/outfit-recommendations",
              response_model=OutfitRecommendationResponse | OutfitRecommendationClarificationResponse,
              responses={503: {"model": ErrorResponse}, 429: {"model": ErrorResponse}},
              description="Ranks complete, available outfits from the authenticated owner's saved wardrobe. "
                          "Only explicitly consented wardrobe names, categories, colors, occasion and saved "
                          "preferred colors are sent; the model can select IDs only from the eligible set.")
    async def recommend_outfits(body: OutfitRecommendationRequest, request: Request,
                                user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Outfit recommendations do not accept query parameters")
        ranker = app.state.outfit_ranker
        # Fail closed before any private wardrobe or preferences are read.
        if ranker is None:
            raise APIError(503, "ai_unavailable", "AI outfit recommendations are temporarily unavailable")
        daily_limit = settings.ai_daily_request_limit_per_account
        burst_limit = settings.ai_short_window_request_limit_per_account
        burst_window_seconds = settings.ai_short_window_seconds
        if daily_limit == 0 or burst_limit == 0:
            raise APIError(429, "ai_request_limit", "AI request limit reached")
        admitted = await run_in_threadpool(
            storage_call, "ai_admit", storage.admit_ai_request, user_id, daily_limit,
            burst_limit, burst_window_seconds)
        if not admitted:
            raise APIError(429, "ai_request_limit", "AI request limit reached")

        wardrobe, preferences = await run_in_threadpool(
            storage_call, "outfit_context_read", storage.read_outfit_context, user_id)
        try:
            candidate_set = build_outfit_candidates(wardrobe, body.occasion, preferences)
        except (InvalidRecommendation, TypeError, ValueError, OverflowError):
            raise APIError(503, "outfit_recommendations_unavailable",
                           "AI outfit recommendations are temporarily unavailable") from None
        if isinstance(candidate_set, MissingOutfitContext):
            latest_wardrobe, latest_preferences = await run_in_threadpool(
                storage_call, "outfit_context_read", storage.read_outfit_context, user_id)
            if (latest_wardrobe.revision != wardrobe.revision
                    or latest_preferences.revision != preferences.revision):
                raise APIError(409, "outfit_context_changed",
                               "The account wardrobe or saved preferences changed. Reload before trying again")
            return {"type": "clarification", "question": candidate_set.question,
                    "wardrobe_revision": wardrobe.revision,
                    "preference_revision": preferences.revision}

        try:
            candidate_ids = await ranker.rank(candidate_set)
            recommendation = validate_outfit_selection(candidate_set, {
                "wardrobe_revision": candidate_set.wardrobe_revision,
                "preference_revision": candidate_set.preference_revision,
                "candidate_ids": candidate_ids,
            })
            # Provider output is validated before any style-based local ordering.
            # The private style snapshot is not part of candidate_set or response.
            recommendation = rank_selected_outfits_by_styles(
                recommendation, wardrobe, preferences)
        except Exception:
            raise APIError(503, "ai_unavailable",
                           "AI outfit recommendations are temporarily unavailable") from None

        # A result is useful only while its owner-scoped source snapshots are
        # still current. Another account session may edit while the provider is
        # ranking; reject that stale result and require an explicit UI reload.
        latest_wardrobe, latest_preferences = await run_in_threadpool(
            storage_call, "outfit_context_read", storage.read_outfit_context, user_id)
        if (latest_wardrobe.revision != recommendation.wardrobe_revision
                or latest_preferences.revision != recommendation.preference_revision):
            raise APIError(409, "outfit_context_changed",
                           "The account wardrobe or saved preferences changed. Reload before trying again")

        candidates = [{"id": candidate.id, "name": candidate.name,
                       "items": [{"slot": piece.slot, "garment_id": piece.id,
                                  "name": piece.name, "color": piece.color}
                                 for piece in candidate.items]}
                      for candidate in recommendation.candidates]
        if preferences.wardrobe["preferred_styles"]:
            color_basis = ("using your saved preferred colors" if candidate_set.preferred_colors
                           else "from your saved account wardrobe")
            provenance = (
                f"OpenAI ranked eligible outfits {color_basis}; the service then prioritized "
                "exact saved style-tag matches locally. Style tags were not shared with OpenAI. "
                "Review and select an outfit; nothing was added to a plan."
            )
        elif candidate_set.preferred_colors:
            provenance = (
                "OpenAI ranked eligible outfits from your saved account wardrobe using your saved preferred colors. "
                "Review and select an outfit; nothing was added to a plan."
            )
        else:
            provenance = (
                "OpenAI ranked eligible outfits from your saved account wardrobe. No preferred colors are saved. "
                "Review and select an outfit; nothing was added to a plan."
            )
        return {"type": "recommendations",
                "wardrobe_revision": recommendation.wardrobe_revision,
                "preference_revision": recommendation.preference_revision,
                "candidates": candidates,
                "provenance": provenance}

    @app.put("/v1/wardrobe", response_model=WardrobeResponse,
             description="Atomically replace the authenticated owner's wardrobe if the supplied revision matches.",
             responses={409: {"model": ErrorResponse}})
    def write_wardrobe(body: WardrobePutRequest, request: Request,
                       user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Wardrobe does not accept query parameters")
        try:
            snapshot = storage_call("wardrobe_put", storage.put_wardrobe, user_id,
                                    body.expected_revision,
                                    [garment.model_dump(exclude_defaults=True)
                                     for garment in body.garments],
                                    [{**outfit.model_dump(), "items": dict(outfit.items)}
                                     for outfit in body.outfits])
        except StaleWardrobeError:
            raise APIError(409, "wardrobe_conflict",
                           "The wardrobe changed. Reload before saving again") from None
        return {"version": 1, "revision": snapshot.revision,
                "garments": [_wardrobe_garment_response(item) for item in snapshot.garments],
                "outfits": list(snapshot.outfits)}

    @app.get("/v1/preferences", response_model=PreferencesResponse,
             description="Read only explicitly saved preferences for the authenticated owner.")
    def read_preferences(request: Request, user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Preferences do not accept query parameters")
        snapshot = storage_call("preferences_read", storage.read_preferences, user_id)
        return {"revision": snapshot.revision, "meal": snapshot.meal,
                "wardrobe": snapshot.wardrobe}

    @app.put("/v1/preferences", response_model=PreferencesResponse,
             responses={409: {"model": ErrorResponse}},
             description="Atomically replace explicitly entered owner preferences at the expected revision.")
    def write_preferences(body: PreferencesPutRequest, request: Request,
                          user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Preferences do not accept query parameters")
        try:
            snapshot = storage_call("preferences_put", storage.put_preferences, user_id,
                                    body.expected_revision, body.meal.model_dump(),
                                    body.wardrobe.model_dump())
        except StalePreferencesError:
            raise APIError(409, "preferences_conflict",
                           "Preferences changed. Reload before saving again") from None
        return {"revision": snapshot.revision, "meal": snapshot.meal,
                "wardrobe": snapshot.wardrobe}

    @app.get("/v1/routines", response_model=RoutinesResponse,
             description="Read only the authenticated owner's saved weekly routine definitions. "
                         "This does not generate plan items, call an AI provider, or sync an external calendar.")
    def read_routines(request: Request, user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Routines do not accept query parameters")
        snapshot = storage_call("routines_read", storage.read_routines, user_id)
        return {"version": 1, "revision": snapshot.revision,
                "routines": list(snapshot.routines)}

    @app.put("/v1/routines", response_model=RoutinesResponse,
             responses={409: {"model": ErrorResponse}},
             description="Atomically replace the authenticated owner's complete weekly routine definitions "
                         "at an expected revision. DST choices must match the rule's current wall-time options. "
                         "No plan occurrences are generated and no external service is contacted.")
    def write_routines(body: RoutinesPutRequest, request: Request,
                       user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Routines do not accept query parameters")
        try:
            routines = _validate_weekly_routines(
                [routine.model_dump(mode="json") for routine in body.routines])
            snapshot = storage_call("routines_put", storage.put_routines, user_id,
                                    body.expected_revision, routines)
        except StaleRoutinesError:
            raise APIError(409, "routines_conflict",
                           "Weekly routines changed. Reload before saving again") from None
        except ValueError:
            raise APIError(400, "invalid_request", "Invalid weekly routine snapshot") from None
        return {"version": 1, "revision": snapshot.revision,
                "routines": list(snapshot.routines)}

    @app.get("/v1/pantry", response_model=PantryResponse,
             description="Read only explicit pantry facts saved for the authenticated owner.")
    def read_pantry(request: Request, user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Pantry does not accept query parameters")
        snapshot = storage_call("pantry_read", storage.read_pantry, user_id,
                                unavailable_message="Pantry is temporarily unavailable; retry the request")
        return {"revision": snapshot.revision,
                "ingredients": list(snapshot.ingredients)}

    @app.put("/v1/pantry", response_model=PantryResponse,
             responses={409: {"model": ErrorResponse}},
             description="Atomically replace the authenticated owner's explicit pantry facts "
                         "when the supplied revision matches. Names are user-entered facts only.")
    def write_pantry(body: PantryPutRequest, request: Request,
                     user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Pantry does not accept query parameters")
        try:
            snapshot = storage_call(
                "pantry_put", storage.put_pantry, user_id, body.expected_revision,
                [ingredient.model_dump() for ingredient in body.ingredients],
                unavailable_message="Pantry is temporarily unavailable; retry the request")
        except StalePantryError:
            raise APIError(409, "pantry_conflict",
                           "The pantry changed. Reload before saving again") from None
        except ValueError:
            raise APIError(400, "invalid_request", "Invalid pantry snapshot") from None
        return {"revision": snapshot.revision,
                "ingredients": list(snapshot.ingredients)}

    @app.get("/v1/recipes", response_model=RecipesResponse,
             description="Read only the authenticated owner's explicitly entered recipes. "
                         "Names, ingredient lists, cuisine, and dietary tags are unverified user text; "
                         "they are not an external recipe source or allergy-safety certification.")
    def read_recipes(request: Request, user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Recipes do not accept query parameters")
        snapshot = storage_call(
            "recipes_read", storage.read_recipes, user_id,
            unavailable_message="Saved recipes are temporarily unavailable; retry the request")
        return {"revision": snapshot.revision, "recipes": list(snapshot.recipes)}

    @app.put("/v1/recipes", response_model=RecipesResponse,
             responses={409: {"model": ErrorResponse}},
             description="Replace the authenticated owner's unverified, explicitly entered recipe notes "
                         "at an exact revision. This does not call AI or verify ingredients, tags, "
                         "nutrition, or allergy safety.")
    def write_recipes(body: RecipesPutRequest, request: Request,
                      user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Recipes do not accept query parameters")
        try:
            snapshot = storage_call(
                "recipes_put", storage.put_recipes, user_id, body.expected_revision,
                [recipe.model_dump() for recipe in body.recipes],
                unavailable_message="Saved recipes are temporarily unavailable; retry the request")
        except StaleRecipesError:
            raise APIError(409, "recipes_conflict",
                           "Saved recipes changed. Reload before saving again") from None
        except ValueError:
            raise APIError(400, "invalid_request", "Invalid saved recipes") from None
        return {"revision": snapshot.revision, "recipes": list(snapshot.recipes)}

    @app.post("/v1/recipes/meal-candidates",
              response_model=MealCandidatesResponse | MealCandidateClarificationResponse,
              responses={409: {"model": ErrorResponse}, 503: {"model": ErrorResponse}},
              description="Deterministically matches the authenticated owner's saved unverified recipe "
                          "notes against one read-only owner-scoped snapshot of their pantry and meal "
                          "preferences. No provider is called. Results are not medical advice or an "
                          "allergy-safety guarantee; recipes with any saved allergy notes yield clarification.")
    async def meal_candidates(body: MealCandidateRequest, request: Request,
                              user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Meal candidates do not accept query parameters")
        context = await run_in_threadpool(
            storage_call, "meal_context_read", storage.read_meal_candidate_context, user_id,
            unavailable_message="Meal context is temporarily unavailable; retry the request")
        pantry_revision = context.pantry.revision
        preferences_revision = context.preferences.revision
        recipe_revision = context.recipes.revision
        if (body.pantry_revision != pantry_revision
                or body.preferences_revision != preferences_revision
                or body.recipe_revision != recipe_revision):
            raise APIError(409, "meal_context_changed",
                           "Saved meal context changed. Reload pantry, preferences, and recipes before requesting candidates")

        ingredient_catalog = {}
        source_recipes = []
        selections = []
        for recipe in context.recipes.recipes:
            for ingredient in recipe["ingredients"]:
                ingredient_catalog[ingredient["id"]] = ingredient
            source_recipes.append({
                "id": recipe["id"],
                # Recipes are replaced as one collection, so the collection
                # revision also versions each candidate record.
                "revision": recipe_revision,
                "name": recipe["name"],
                "ingredient_ids": [item["id"] for item in recipe["ingredients"]],
                "cuisine": recipe["cuisine"],
                "dietary_tags": recipe["dietary_tags"],
            })
            selections.append({"recipe_id": recipe["id"],
                               "recipe_revision": recipe_revision,
                               "recipe_source_revision": recipe_revision})
        source = RecipeSnapshot(
            recipe_revision,
            tuple(ingredient_catalog.values()),
            tuple(source_recipes),
        )
        try:
            result = validate_meal_recommendations(
                IngredientSnapshot(pantry_revision, context.pantry.ingredients),
                context.preferences, source, selections)
        except (InvalidMealRecommendation, TypeError, ValueError, OverflowError):
            raise APIError(503, "meal_candidates_unavailable",
                           "Meal candidates are temporarily unavailable") from None

        revisions = {"pantry_revision": pantry_revision,
                     "preferences_revision": preferences_revision,
                     "recipe_revision": recipe_revision,
                     "recipe_source_revision": recipe_revision}
        if isinstance(result, MissingMealContext):
            return {"type": "clarification",
                    "question": _meal_candidate_question(result.question),
                    "candidates": [], **revisions}
        candidates = [{
            "id": candidate.id,
            "recipe_revision": candidate.recipe_revision,
            "name": candidate.name,
            "ingredients": [{"id": item.id, "name": item.name}
                            for item in candidate.ingredients],
            "cuisine": candidate.cuisine,
            "dietary_tags": list(candidate.dietary_tags),
        } for candidate in result.candidates]
        return {
            "type": "recommendations", **revisions, "candidates": candidates,
            "provenance": (
                "Matched owner-entered, unverified recipe names, ingredients, and dietary tags "
                "against the current account pantry and saved meal preferences by exact IDs and "
                "names. Recipe completeness is not independently verified; no allergy-safety "
                "claim is made. Candidates were selected deterministically without an AI/provider call."),
        }

    @app.post("/v1/recipes/meal-recommendations",
              response_model=MealRankingResponse | MealCandidateClarificationResponse,
              responses={409: {"model": ErrorResponse}, 429: {"model": ErrorResponse},
                         503: {"model": ErrorResponse}},
              description="Ranks only the exact deterministic meal candidates from the authenticated owner's "
                          "saved pantry, meal preferences, and user-entered recipe notes. The model may only "
                          "reorder eligible candidate IDs. Allergy notes or any deterministic clarification "
                          "return no candidates and do not call a provider; this is not allergy-safety advice.")
    async def meal_recommendations(body: MealRankingRequest, request: Request,
                                   user_id: str = Depends(owner)):
        if request.query_params:
            raise APIError(400, "invalid_request", "Meal recommendations do not accept query parameters")
        ranker = app.state.meal_ranker
        # Check the feature gate and request consent before private account reads.
        if ranker is None:
            raise APIError(503, "ai_unavailable", "AI meal recommendations are temporarily unavailable")
        daily_limit = settings.ai_daily_request_limit_per_account
        burst_limit = settings.ai_short_window_request_limit_per_account
        burst_window_seconds = settings.ai_short_window_seconds
        if daily_limit == 0 or burst_limit == 0:
            raise APIError(429, "ai_request_limit", "AI request limit reached")
        admitted = await run_in_threadpool(
            storage_call, "ai_admit", storage.admit_ai_request, user_id, daily_limit,
            burst_limit, burst_window_seconds)
        if not admitted:
            raise APIError(429, "ai_request_limit", "AI request limit reached")

        context = await run_in_threadpool(
            storage_call, "meal_context_read", storage.read_meal_candidate_context, user_id,
            unavailable_message="Meal context is temporarily unavailable; retry the request")
        pantry_revision = context.pantry.revision
        preferences_revision = context.preferences.revision
        recipe_revision = context.recipes.revision
        if (body.pantry_revision != pantry_revision
                or body.preferences_revision != preferences_revision
                or body.recipe_revision != recipe_revision):
            raise APIError(409, "meal_context_changed",
                           "Saved meal context changed. Reload pantry, preferences, and recipes before ranking")

        ingredient_catalog = {}
        source_recipes = []
        selections = []
        for recipe in context.recipes.recipes:
            for ingredient in recipe["ingredients"]:
                ingredient_catalog[ingredient["id"]] = ingredient
            source_recipes.append({
                "id": recipe["id"],
                "revision": recipe_revision,
                "name": recipe["name"],
                "ingredient_ids": [item["id"] for item in recipe["ingredients"]],
                "cuisine": recipe["cuisine"],
                "dietary_tags": recipe["dietary_tags"],
            })
            selections.append({"recipe_id": recipe["id"],
                               "recipe_revision": recipe_revision,
                               "recipe_source_revision": recipe_revision})
        source = RecipeSnapshot(recipe_revision, tuple(ingredient_catalog.values()),
                                tuple(source_recipes))
        try:
            eligible = validate_meal_recommendations(
                IngredientSnapshot(pantry_revision, context.pantry.ingredients),
                context.preferences, source, selections)
        except (InvalidMealRecommendation, TypeError, ValueError, OverflowError):
            raise APIError(503, "meal_recommendations_unavailable",
                           "AI meal recommendations are temporarily unavailable") from None

        revisions = {"pantry_revision": pantry_revision,
                     "preferences_revision": preferences_revision,
                     "recipe_revision": recipe_revision,
                     "recipe_source_revision": recipe_revision}
        if isinstance(eligible, MissingMealContext):
            # Clarifications are deterministic, contain no candidates, and do
            # not send allergies or any other private values to the provider.
            latest = await run_in_threadpool(
                storage_call, "meal_context_read", storage.read_meal_candidate_context, user_id,
                unavailable_message="Meal context is temporarily unavailable; retry the request")
            if (latest.pantry.revision != pantry_revision
                    or latest.preferences.revision != preferences_revision
                    or latest.recipes.revision != recipe_revision):
                raise APIError(409, "meal_context_changed",
                               "Saved meal context changed. Reload before trying again")
            return {"type": "clarification",
                    "question": _meal_candidate_question(eligible.question),
                    "candidates": [], **revisions}

        try:
            candidate_ids = await ranker.rank(tuple(eligible.candidates))
        except Exception:
            # Provider failures are intentionally not reflected to the client
            # in this route.
            raise APIError(503, "ai_unavailable",
                           "AI meal recommendations are temporarily unavailable") from None

        latest = await run_in_threadpool(
            storage_call, "meal_context_read", storage.read_meal_candidate_context, user_id,
            unavailable_message="Meal context is temporarily unavailable; retry the request")
        if (latest.pantry.revision != pantry_revision
                or latest.preferences.revision != preferences_revision
                or latest.recipes.revision != recipe_revision):
            raise APIError(409, "meal_context_changed",
                           "Saved meal context changed. Reload before trying again")

        try:
            ordered_candidates = validate_meal_candidate_order(eligible.candidates, candidate_ids)
        except (InvalidMealRecommendation, TypeError, ValueError, OverflowError):
            raise APIError(503, "ai_unavailable",
                           "AI meal recommendations are temporarily unavailable") from None

        candidates = [{
            "id": candidate.id,
            "recipe_revision": candidate.recipe_revision,
            "name": candidate.name,
            "ingredients": [{"id": item.id, "name": item.name}
                            for item in candidate.ingredients],
            "cuisine": candidate.cuisine,
            "dietary_tags": list(candidate.dietary_tags),
        } for candidate in ordered_candidates]
        return {"type": "ranking", **revisions, "candidates": candidates,
                "provenance": (
                    "AI reordered the current pantry-matched candidates from your saved account recipe notes. "
                    "Recipe names, ingredients, cuisine, and dietary tags are user-entered and unverified; "
                    "this ranking does not verify recipe completeness or establish allergy safety. "
                    "Nothing was saved or added to a plan.")}

    @app.post("/v1/plans/{plan_id}/chat-intents", response_model=ChatIntentResponse,
              responses={503: {"model": ErrorResponse}},
              description="Interprets a request only after explicit consent to share the selected "
                          "plan with the configured AI provider. It may create a preview proposal, "
                          "but never applies a change.")
    async def chat_intent(plan_id: ResourceID, body: ChatIntentRequest,
                          user_id: str = Depends(owner)):
        provider = app.state.intent_provider
        # Fail closed before reading any plan when AI is not configured. No private
        # calendar data is accessed or sent in this case.
        if provider is None:
            raise APIError(503, "ai_unavailable", "AI planning is temporarily unavailable")
        if body.continuation is not None and body.continuation.plan_id != plan_id:
            raise APIError(409, "plan_conflict",
                           "The plan changed. Reload it before answering the clarification")
        # A trusted daily request cap is enforced atomically before reading private
        # plan data. Zero is the default and denies all provider requests. This is
        # a request-count limit, not a dollar budget.
        daily_limit = settings.ai_daily_request_limit_per_account
        burst_limit = settings.ai_short_window_request_limit_per_account
        burst_window_seconds = settings.ai_short_window_seconds
        if daily_limit == 0 or burst_limit == 0:
            raise APIError(429, "ai_request_limit", "AI request limit reached")
        admitted = await run_in_threadpool(
            storage_call, "ai_admit", storage.admit_ai_request, user_id, daily_limit,
            burst_limit, burst_window_seconds)
        if not admitted:
            raise APIError(429, "ai_request_limit", "AI request limit reached")

        snapshot = await run_in_threadpool(storage_call, "read", storage.read_plan, user_id, plan_id)
        continuation = None
        if body.continuation is not None:
            if body.continuation.revision != snapshot.revision:
                raise APIError(409, "plan_conflict",
                               "The plan changed. Reload it before answering the clarification")
            continuation = ClarificationContinuation(**body.continuation.model_dump())
        try:
            context = IntentContext(
                owner_id=user_id,
                plan_id=plan_id,
                revision=snapshot.revision,
                timezone=body.timezone,
                now=datetime.now(timezone.utc),
                items=tuple(snapshot.items),
            )
        except (TypeError, ValueError, OverflowError):
            raise APIError(500, "intent_unavailable", "AI planning is temporarily unavailable") from None

        # Provider I/O is asynchronous and deliberately runs after the storage read
        # transaction has ended. The adapter cannot mutate persistence.
        try:
            result = await interpret(provider, body.message, context,
                                     continuation=continuation)
        except Exception:
            # Covers invalid stored context/request-size failures without exposing
            # persisted calendar text, message contents, or adapter errors.
            raise APIError(503, "ai_unavailable", "AI planning is temporarily unavailable") from None
        persisted = await run_in_threadpool(
            storage_call, "propose", persist_validated_move, storage,
            authenticated_owner=user_id, plan_id=plan_id, result=result,
        )

        if isinstance(persisted, Clarification):
            return {"type": "clarification", "question": persisted.question}
        if isinstance(persisted, Unsupported):
            return {"type": "unsupported", "reason": persisted.reason}
        if isinstance(persisted, IntentFailure):
            raise APIError(503, "ai_unavailable", "AI planning is temporarily unavailable")
        proposal = persisted
        return {"type": "proposal", "plan_id": plan_id, "proposal_id": proposal.id,
                "base_revision": proposal.base_revision,
                "changes": [{"before": _item_response(change.before),
                             "after": _item_response(change.after)} for change in proposal.changes],
                "explanation": proposal.explanation}

    # Validation is uniformly 400; remove FastAPI's auto-generated 422 promise.
    original_openapi = app.openapi

    def openapi():
        schema = original_openapi()
        for path in schema["paths"].values():
            for operation in path.values():
                if isinstance(operation, dict):
                    operation.get("responses", {}).pop("422", None)
        return schema

    app.openapi = openapi
    return app
