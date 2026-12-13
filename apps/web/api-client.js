'use strict';

/**
 * Small, provider-independent transport for the authenticated planning API.
 * The caller owns sign-in and supplies a callback invoked on each request to
 * obtain the current access token. This module never stores the token.
 *
 * @typedef {{plans: Array<{plan_id: string, revision: number}>, next_after: string|null}} PlanPage
 * @typedef {{plan_id: string, revision: number, items: Array<object>}} Plan
 * @typedef {{plan_id: string, proposal_id: string, base_revision: number, changes: Array<object>, explanation: string}} Proposal
 * @typedef {{plan_id: string, proposal_id: string, applied_revision: number}} ApplyResult
 * @typedef {{type: 'clarification', question: string}|{type: 'unsupported', reason: string}|({type: 'proposal'} & Proposal)} ChatIntentResult
 * @typedef {{type: 'clarification', question: string, wardrobe_revision: number, preference_revision: number}|{type: 'recommendations', wardrobe_revision: number, preference_revision: number, candidates: Array<{id: string, name: string, items: Array<{slot: string, garment_id: string, name: string, color: string}>}>, provenance: string}} OutfitRecommendationResult
 */

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_CONFIGURED_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES = 65_536;
const SAFE_ERROR_CODES = new Set([
  'invalid_request', 'invalid_token', 'not_found', 'plan_exists', 'plan_conflict', 'wardrobe_conflict',
  'preferences_conflict', 'pantry_conflict', 'recipes_conflict', 'meal_context_changed',
  'outfit_recommendations_unavailable',
  'meal_candidates_unavailable',
  'meal_recommendations_unavailable',
  'outfit_context_changed',
  'temporarily_unavailable', 'ai_unavailable', 'intent_unavailable', 'ai_request_limit',
  'request_too_large', 'request_timeout', 'unsupported_media_type', 'internal_error',
]);
const SAFE_ERROR_MESSAGES = new Map([
  ['invalid_request', 'The request could not be completed. Check the supplied details.'],
  ['invalid_token', 'Your session is no longer valid. Sign in again.'],
  ['not_found', 'That saved plan or preview could not be found.'],
  ['plan_exists', 'A plan with that identifier already exists.'],
  ['plan_conflict', 'The plan changed or conflicts with this request. Reload it and try again.'],
  ['wardrobe_conflict', 'The account wardrobe changed. Reload it before importing again.'],
  ['preferences_conflict', 'Account preferences changed. Reload them before saving again.'],
  ['pantry_conflict', 'The pantry changed. Reload it before saving again.'],
  ['recipes_conflict', 'The recipe library changed. Reload it before saving again.'],
  ['meal_context_changed', 'The pantry, meal preferences, or recipe library changed. Reload before trying again.'],
  ['meal_candidates_unavailable', 'Meal candidates are temporarily unavailable.'],
  ['meal_recommendations_unavailable', 'AI meal ranking is temporarily unavailable.'],
  ['outfit_recommendations_unavailable', 'AI outfit recommendations are temporarily unavailable.'],
  ['outfit_context_changed', 'The account wardrobe or saved preferences changed. Reload before trying again.'],
  ['temporarily_unavailable', 'The service is temporarily unavailable.'],
  ['ai_unavailable', 'AI planning is temporarily unavailable.'],
  ['intent_unavailable', 'AI planning is temporarily unavailable.'],
  ['ai_request_limit', 'The AI request limit has been reached.'],
  ['request_too_large', 'The request is too large.'],
  ['request_timeout', 'The request took too long. Please try again.'],
  ['unsupported_media_type', 'The request format is not supported.'],
  ['internal_error', 'The service could not complete this request.'],
]);
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

class ApiClientError extends Error {
  constructor(message, { kind = 'response', status = null, code = null, requestId = null } = {}) {
    super(message);
    this.name = 'ApiClientError';
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

function safeIdentifier(value, name) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new ApiClientError(`A valid ${name} is required.`, { kind: 'request' });
  }
  return encodeURIComponent(value);
}

function isJsonContentType(value) {
  return /^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(value || '');
}

function serverError(response, payload) {
  const detail = payload && typeof payload === 'object' && payload.error && typeof payload.error === 'object'
    ? payload.error : null;
  const code = detail && typeof detail.code === 'string' && SAFE_ERROR_CODES.has(detail.code)
    ? detail.code : null;
  const requestId = detail && typeof detail.request_id === 'string'
      && /^[A-Za-z0-9_-]{1,128}$/.test(detail.request_id)
    ? detail.request_id : null;
  return new ApiClientError(
    (code && SAFE_ERROR_MESSAGES.get(code)) || 'The request could not be completed. Please try again.',
    { kind: 'http', status: response.status, code, requestId },
  );
}

function validateMaxBytes(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONFIGURED_RESPONSE_BYTES) {
    throw new TypeError(`maxResponseBytes must be an integer from 1 to ${MAX_CONFIGURED_RESPONSE_BYTES}`);
  }
  return value;
}

async function readBoundedText(response, maxBytes) {
  const length = response.headers && response.headers.get('content-length');
  if (length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    throw new ApiClientError('The service returned a response that is too large.', { kind: 'response', status: response.status });
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ApiClientError('The service returned a response that is too large.', { kind: 'response', status: response.status });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock?.();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new ApiClientError('The service returned invalid text.', { kind: 'response', status: response.status });
    }
  }

  // The API never returns an empty body. Do not call response.text() here:
  // it buffers an unbounded response before a caller can check its size.
  throw new ApiClientError('The service returned an unreadable response.', { kind: 'response', status: response.status });
}

function responseFailure() {
  throw new ApiClientError('The service returned an unexpected response.', { kind: 'response' });
}
function hasKeys(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) responseFailure();
  const allowed = new Set([...required, ...optional]);
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !allowed.has(key))) responseFailure();
}
function validId(value) { return typeof value === 'string' && ID_RE.test(value); }
function validTime(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth
    && hour <= 23 && minute <= 59 && second <= 59 && Number.isFinite(Date.parse(value));
}
function validateItem(value) {
  hasKeys(value, ['id', 'title', 'kind', 'start', 'end', 'linked_to', 'fixed'], ['outfit_snapshot', 'meal_snapshot']);
  if (!validId(value.id) || typeof value.title !== 'string' || value.title.length < 1 || value.title.length > 200
      || typeof value.kind !== 'string' || value.kind.length < 1 || value.kind.length > 32
      || !validTime(value.start) || !validTime(value.end) || Date.parse(value.end) <= Date.parse(value.start)
      || !(value.linked_to === null || validId(value.linked_to)) || typeof value.fixed !== 'boolean') responseFailure();
  if (value.outfit_snapshot !== undefined && value.outfit_snapshot !== null) validateOutfitSnapshot(value.outfit_snapshot);
  if (value.meal_snapshot !== undefined && value.meal_snapshot !== null) validateMealSnapshot(value.meal_snapshot);
}
function validatePlan(value) {
  hasKeys(value, ['plan_id', 'revision', 'items']);
  if (!validId(value.plan_id) || !Number.isSafeInteger(value.revision) || value.revision < 0
      || !Array.isArray(value.items) || value.items.length > 500) responseFailure();
  value.items.forEach(validateItem);
}
const WARDROBE_CATEGORIES = new Set(['top', 'bottom', 'one-piece', 'shoes', 'layer']);
const WARDROBE_OCCASIONS = new Set(['casual', 'work', 'workout', 'any']);
const OUTFIT_RECOMMENDATION_OCCASIONS = new Set(['casual', 'work', 'workout']);
const WARDROBE_SLOTS = new Set(['top', 'bottom', 'onePiece', 'shoes', 'layer']);
function wardrobeStyleTagKey(value) {
  return value.toLowerCase().replace(/\u00df/g, 'ss').replace(/\u03c2/g, '\u03c3').replace(/\u017f/g, 's')
    .replace(/\ufb00/g, 'ff').replace(/\ufb01/g, 'fi').replace(/\ufb02/g, 'fl')
    .replace(/\ufb03/g, 'ffi').replace(/\ufb04/g, 'ffl').replace(/\ufb05|\ufb06/g, 'st');
}
function validateWardrobeGarment(value) {
  hasKeys(value, ['id', 'name', 'category', 'color', 'occasion', 'available'], ['style_tags']);
  if (!/^[A-Za-z0-9-]{1,64}$/.test(value.id) || typeof value.name !== 'string' || !value.name.trim() ||
      value.name !== value.name.trim() || value.name.length > 80 || /[\u0000-\u001f\u007f]/.test(value.name) ||
      typeof value.color !== 'string' || !value.color.trim() || value.color !== value.color.trim() ||
      value.color.length > 40 || /[\u0000-\u001f\u007f]/.test(value.color) ||
      !WARDROBE_CATEGORIES.has(value.category) || !WARDROBE_OCCASIONS.has(value.occasion) ||
      typeof value.available !== 'boolean') responseFailure();
  if (value.style_tags !== undefined) {
    if (!Array.isArray(value.style_tags) || value.style_tags.length > 10) responseFailure();
    const seen = new Set();
    for (const tag of value.style_tags) {
      if (typeof tag !== 'string' || !tag.trim() || tag !== tag.trim() || tag.length > 40 ||
          /[\u0000-\u001f\u007f-\u009f]/.test(tag)) responseFailure();
      const key = wardrobeStyleTagKey(tag);
      if (seen.has(key)) responseFailure();
      seen.add(key);
    }
  }
}
function validateWardrobeOutfit(value, garments) {
  hasKeys(value, ['id', 'name', 'items']);
  if (!/^[A-Za-z0-9-]{1,64}$/.test(value.id) || typeof value.name !== 'string' || !value.name.trim() ||
      value.name !== value.name.trim() || value.name.length > 80 || /[\u0000-\u001f\u007f]/.test(value.name) ||
      !value.items || typeof value.items !== 'object' || Array.isArray(value.items) ||
      Object.keys(value.items).some(slot => !WARDROBE_SLOTS.has(slot)) ||
      new Set(Object.values(value.items)).size !== Object.keys(value.items).length) responseFailure();
  const items = value.items;
  if ((items.onePiece ? ('top' in items || 'bottom' in items) : (!items.top || !items.bottom)) || !items.shoes) responseFailure();
  const categories = { top: 'top', bottom: 'bottom', onePiece: 'one-piece', shoes: 'shoes', layer: 'layer' };
  for (const [slot, id] of Object.entries(items)) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(id)) responseFailure();
    const garment = garments.get(id);
    if (!garment || !garment.available || garment.category !== categories[slot]) responseFailure();
  }
}
function validateWardrobe(value) {
  hasKeys(value, ['version', 'revision', 'garments', 'outfits']);
  if (value.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
      !Array.isArray(value.garments) || value.garments.length > 200 ||
      !Array.isArray(value.outfits) || value.outfits.length > 100) responseFailure();
  const garments = new Map();
  for (const garment of value.garments) {
    validateWardrobeGarment(garment);
    if (garments.has(garment.id)) responseFailure();
    garments.set(garment.id, garment);
  }
  const outfits = new Set();
  for (const outfit of value.outfits) {
    validateWardrobeOutfit(outfit, garments);
    if (outfits.has(outfit.id)) responseFailure();
    outfits.add(outfit.id);
  }
  // Account rows written by this client always include tags. Accept an older
  // response shape during rolling upgrades and normalize it at the boundary.
  return { ...value, garments: value.garments.map(garment => ({ ...garment,
    style_tags: garment.style_tags === undefined ? [] : [...garment.style_tags] })) };
}
const MEAL_PREFERENCE_FIELDS = ['allergies', 'dietary_restrictions', 'avoided_ingredients', 'preferred_cuisines'];
const WARDROBE_PREFERENCE_FIELDS = ['preferred_colors', 'preferred_styles'];
function validatePreferenceGroup(value, fields) {
  hasKeys(value, fields);
  for (const field of fields) {
    const values = value[field];
    if (!Array.isArray(values) || values.length > 50 || values.some(text => typeof text !== 'string' ||
      text.length < 1 || text.length > 100 || !text.trim() || text.includes('\0'))) responseFailure();
  }
}
function validatePreferences(value) {
  hasKeys(value, ['revision', 'meal', 'wardrobe']);
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) responseFailure();
  validatePreferenceGroup(value.meal, MEAL_PREFERENCE_FIELDS);
  validatePreferenceGroup(value.wardrobe, WARDROBE_PREFERENCE_FIELDS);
  return value;
}
const PANTRY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PANTRY_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}
function validatePantryIngredient(value) {
  hasKeys(value, ['id', 'name']);
  if (typeof value.id !== 'string' || !PANTRY_ID_RE.test(value.id) ||
      typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 100 ||
      !value.name.trim() || value.name !== value.name.trim() ||
      PANTRY_CONTROL_RE.test(value.name) || hasUnpairedSurrogate(value.name)) responseFailure();
}
function validatePantry(value) {
  hasKeys(value, ['revision', 'ingredients']);
  if (!Number.isSafeInteger(value.revision) || value.revision < 0 ||
      !Array.isArray(value.ingredients) || value.ingredients.length > 50) responseFailure();
  const ids = new Set();
  for (const ingredient of value.ingredients) {
    validatePantryIngredient(ingredient);
    if (ids.has(ingredient.id)) responseFailure();
    ids.add(ingredient.id);
  }
  return value;
}
function validatePantryWrite(expectedRevision, ingredients) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      expectedRevision >= Number.MAX_SAFE_INTEGER || !Array.isArray(ingredients) || ingredients.length > 50) {
    throw new ApiClientError('A valid pantry snapshot and revision are required.', { kind: 'request' });
  }
  try {
    validatePantry({ revision: expectedRevision, ingredients });
  } catch {
    throw new ApiClientError('A valid pantry snapshot and revision are required.', { kind: 'request' });
  }
  // Copy only the reviewed schema fields into a fresh JSON request object.
  return ingredients.map(({ id, name }) => ({ id, name }));
}
function validatePantryWriteResult(value, expectedRevision, ingredients) {
  validatePantry(value);
  if (value.revision !== expectedRevision + 1 || value.ingredients.length !== ingredients.length ||
      value.ingredients.some((ingredient, index) => ingredient.id !== ingredients[index].id ||
        ingredient.name !== ingredients[index].name)) responseFailure();
  return value;
}
const MAX_RECIPES = 100;
const MAX_RECIPE_CATALOG_INGREDIENTS = 500;
const MAX_RECIPE_INGREDIENTS = 50;
const MAX_DIETARY_TAGS = 50;
function validateRecipeIngredient(value) {
  hasKeys(value, ['id', 'name']);
  if (typeof value.id !== 'string' || !PANTRY_ID_RE.test(value.id) ||
      typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 100 ||
      !value.name.trim() || value.name !== value.name.trim() ||
      PANTRY_CONTROL_RE.test(value.name) || hasUnpairedSurrogate(value.name)) responseFailure();
}
function validateRecipe(value) {
  hasKeys(value, ['id', 'name', 'ingredients', 'cuisine', 'dietary_tags']);
  if (typeof value.id !== 'string' || !PANTRY_ID_RE.test(value.id) ||
      typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 120 ||
      !value.name.trim() || value.name !== value.name.trim() ||
      PANTRY_CONTROL_RE.test(value.name) || hasUnpairedSurrogate(value.name) ||
      !(value.cuisine === null || (typeof value.cuisine === 'string' && value.cuisine.length > 0 &&
        value.cuisine.length <= 80 && value.cuisine === value.cuisine.trim() &&
        !PANTRY_CONTROL_RE.test(value.cuisine) && !hasUnpairedSurrogate(value.cuisine))) ||
      !Array.isArray(value.ingredients) || value.ingredients.length < 1 ||
      value.ingredients.length > MAX_RECIPE_INGREDIENTS ||
      !Array.isArray(value.dietary_tags) || value.dietary_tags.length > MAX_DIETARY_TAGS) responseFailure();
  const ingredientIds = new Set();
  for (const ingredient of value.ingredients) {
    validateRecipeIngredient(ingredient);
    if (ingredientIds.has(ingredient.id)) responseFailure();
    ingredientIds.add(ingredient.id);
  }
  for (const tag of value.dietary_tags) {
    if (typeof tag !== 'string' || !tag.trim() || tag !== tag.trim() || tag.length > 100 ||
        PANTRY_CONTROL_RE.test(tag) || hasUnpairedSurrogate(tag)) responseFailure();
  }
}
function validateRecipes(value) {
  hasKeys(value, ['revision', 'recipes']);
  if (!Number.isSafeInteger(value.revision) || value.revision < 0 ||
      !Array.isArray(value.recipes) || value.recipes.length > MAX_RECIPES) responseFailure();
  const ids = new Set();
  const catalog = new Map();
  for (const recipe of value.recipes) {
    validateRecipe(recipe);
    if (ids.has(recipe.id)) responseFailure();
    ids.add(recipe.id);
    for (const ingredient of recipe.ingredients) {
      const known = catalog.get(ingredient.id);
      if (known !== undefined && known !== ingredient.name) responseFailure();
      catalog.set(ingredient.id, ingredient.name);
    }
  }
  if (catalog.size > MAX_RECIPE_CATALOG_INGREDIENTS) responseFailure();
  return value;
}
function validateRecipesWrite(recipes, expectedRevision) {
  if (!Array.isArray(recipes) || recipes.length > MAX_RECIPES ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      expectedRevision >= Number.MAX_SAFE_INTEGER) {
    throw new ApiClientError('A valid recipe library and revision are required.', { kind: 'request' });
  }
  try { validateRecipes({ revision: expectedRevision, recipes }); }
  catch { throw new ApiClientError('A valid recipe library and revision are required.', { kind: 'request' }); }
  // Build a fresh strict object so caller-owned objects and extra keys are never
  // serialized to the account API.
  return recipes.map(recipe => ({
    id: recipe.id,
    name: recipe.name,
    ingredients: recipe.ingredients.map(({ id, name }) => ({ id, name })),
    cuisine: recipe.cuisine,
    dietary_tags: [...recipe.dietary_tags],
  }));
}
function validateRecipesWriteResult(value, expectedRevision, recipes) {
  validateRecipes(value);
  const sameRecipe = (actual, expected) => actual.id === expected.id && actual.name === expected.name &&
    actual.cuisine === expected.cuisine && actual.ingredients.length === expected.ingredients.length &&
    actual.ingredients.every((ingredient, index) => ingredient.id === expected.ingredients[index].id &&
      ingredient.name === expected.ingredients[index].name) &&
    actual.dietary_tags.length === expected.dietary_tags.length &&
    actual.dietary_tags.every((tag, index) => tag === expected.dietary_tags[index]);
  if (value.revision !== expectedRevision + 1 || value.recipes.length !== recipes.length ||
      value.recipes.some((recipe, index) => !sameRecipe(recipe, recipes[index]))) responseFailure();
  return value;
}
function validRevision(value) { return Number.isSafeInteger(value) && value >= 0; }
function validateMealCandidatesForRequest(value, revisions) {
  validateMealCandidates(value);
  if (value.pantry_revision !== revisions.pantryRevision ||
      value.preferences_revision !== revisions.preferencesRevision ||
      value.recipe_revision !== revisions.recipeRevision ||
      value.recipe_source_revision !== revisions.recipeRevision ||
      value.candidates.some(candidate => candidate.recipe_revision !== value.recipe_revision)) responseFailure();
  return value;
}
function validateMealRankingForRequest(value, revisions, sourceCandidates) {
  if (value && value.type === 'clarification') {
    validateMealCandidatesForRequest(value, revisions);
    return value;
  }
  hasKeys(value, ['type', 'pantry_revision', 'preferences_revision', 'recipe_revision', 'recipe_source_revision', 'candidates', 'provenance']);
  if (value.type !== 'ranking' || !validRevision(value.pantry_revision) ||
      !validRevision(value.preferences_revision) || !validRevision(value.recipe_revision) ||
      !validRevision(value.recipe_source_revision) ||
      value.pantry_revision !== revisions.pantryRevision ||
      value.preferences_revision !== revisions.preferencesRevision ||
      value.recipe_revision !== revisions.recipeRevision ||
      value.recipe_source_revision !== revisions.recipeRevision ||
      typeof value.provenance !== 'string' || !value.provenance.trim() || value.provenance.length > 800 ||
      PANTRY_CONTROL_RE.test(value.provenance) || hasUnpairedSurrogate(value.provenance) ||
      !Array.isArray(value.candidates) || value.candidates.length < 1 || value.candidates.length > 3 ||
      !Array.isArray(sourceCandidates) || sourceCandidates.length !== value.candidates.length) responseFailure();
  const trusted = validateMealCandidates({ type: 'recommendations', pantry_revision: value.pantry_revision,
    preferences_revision: value.preferences_revision, recipe_revision: value.recipe_revision,
    recipe_source_revision: value.recipe_source_revision, candidates: value.candidates, provenance: value.provenance });
  const byId = new Map(sourceCandidates.map(candidate => [candidate.id, candidate]));
  const sameCandidate = (left, right) => left.id === right.id && left.recipe_revision === right.recipe_revision &&
    left.name === right.name && left.cuisine === right.cuisine &&
    left.dietary_tags.length === right.dietary_tags.length &&
    left.dietary_tags.every((tag, index) => tag === right.dietary_tags[index]) &&
    left.ingredients.length === right.ingredients.length &&
    left.ingredients.every((ingredient, index) => ingredient.id === right.ingredients[index].id &&
      ingredient.name === right.ingredients[index].name);
  if (byId.size !== sourceCandidates.length || trusted.candidates.some(candidate => {
    const original = byId.get(candidate.id);
    return !original || !sameCandidate(candidate, original);
  }) || trusted.candidates.length !== byId.size) responseFailure();
  return { ...value, candidates: trusted.candidates };
}
function validateMealCandidates(value) {
  if (value && value.type === 'clarification') {
    hasKeys(value, ['type', 'question', 'candidates', 'pantry_revision', 'preferences_revision', 'recipe_revision', 'recipe_source_revision']);
    if (typeof value.question !== 'string' || !value.question.trim() || value.question.length > 500 ||
        PANTRY_CONTROL_RE.test(value.question) || hasUnpairedSurrogate(value.question) ||
        !Array.isArray(value.candidates) || value.candidates.length !== 0 ||
        !validRevision(value.pantry_revision) || !validRevision(value.preferences_revision) ||
        !validRevision(value.recipe_revision) ||
        !validRevision(value.recipe_source_revision)) responseFailure();
    return value;
  }
  hasKeys(value, ['type', 'pantry_revision', 'preferences_revision', 'recipe_revision', 'recipe_source_revision', 'candidates', 'provenance']);
  if (value.type !== 'recommendations' || !validRevision(value.pantry_revision) ||
      !validRevision(value.preferences_revision) || !validRevision(value.recipe_revision) ||
      !validRevision(value.recipe_source_revision) ||
      !Array.isArray(value.candidates) || value.candidates.length < 1 || value.candidates.length > 3 ||
      typeof value.provenance !== 'string' || !value.provenance.trim() || value.provenance.length > 800 ||
      PANTRY_CONTROL_RE.test(value.provenance) || hasUnpairedSurrogate(value.provenance)) responseFailure();
  const ids = new Set();
  for (const candidate of value.candidates) {
    hasKeys(candidate, ['id', 'recipe_revision', 'name', 'ingredients', 'cuisine', 'dietary_tags']);
    if (typeof candidate.id !== 'string' || !PANTRY_ID_RE.test(candidate.id) || ids.has(candidate.id) ||
        !validRevision(candidate.recipe_revision) || typeof candidate.name !== 'string' || !candidate.name.trim() ||
        candidate.name.length > 120 || candidate.name !== candidate.name.trim() ||
        PANTRY_CONTROL_RE.test(candidate.name) || hasUnpairedSurrogate(candidate.name) ||
        !(candidate.cuisine === null || (typeof candidate.cuisine === 'string' && candidate.cuisine.length > 0 &&
          candidate.cuisine.length <= 80 && candidate.cuisine === candidate.cuisine.trim() &&
          !PANTRY_CONTROL_RE.test(candidate.cuisine) && !hasUnpairedSurrogate(candidate.cuisine))) ||
        !Array.isArray(candidate.ingredients) || candidate.ingredients.length < 1 ||
        candidate.ingredients.length > MAX_RECIPE_INGREDIENTS || !Array.isArray(candidate.dietary_tags) ||
        candidate.dietary_tags.length > MAX_DIETARY_TAGS) responseFailure();
    ids.add(candidate.id);
    const ingredientIds = new Set();
    for (const ingredient of candidate.ingredients) {
      validateRecipeIngredient(ingredient);
      if (ingredientIds.has(ingredient.id)) responseFailure();
      ingredientIds.add(ingredient.id);
    }
    for (const tag of candidate.dietary_tags) {
      if (typeof tag !== 'string' || !tag.trim() || tag !== tag.trim() || tag.length > 100 ||
          PANTRY_CONTROL_RE.test(tag) || hasUnpairedSurrogate(tag)) responseFailure();
    }
  }
  return value;
}
function validateMealSnapshot(value, expectedRecipeRevision) {
  hasKeys(value, ['recipe_id', 'recipe_revision', 'recipe_source_revision', 'name', 'ingredients', 'cuisine', 'dietary_tags']);
  if (typeof value.recipe_id !== 'string' || !PANTRY_ID_RE.test(value.recipe_id) ||
      !validRevision(value.recipe_revision) || !validRevision(value.recipe_source_revision) ||
      (expectedRecipeRevision !== undefined && (value.recipe_revision !== expectedRecipeRevision ||
        value.recipe_source_revision !== expectedRecipeRevision)) ||
      typeof value.name !== 'string' || !value.name.trim() || value.name !== value.name.trim() || value.name.length > 120 ||
      PANTRY_CONTROL_RE.test(value.name) || hasUnpairedSurrogate(value.name) ||
      !(value.cuisine === null || (typeof value.cuisine === 'string' && value.cuisine.length > 0 &&
        value.cuisine.length <= 80 && value.cuisine === value.cuisine.trim() &&
        !PANTRY_CONTROL_RE.test(value.cuisine) && !hasUnpairedSurrogate(value.cuisine))) ||
      !Array.isArray(value.ingredients) || value.ingredients.length < 1 ||
      value.ingredients.length > MAX_RECIPE_INGREDIENTS || !Array.isArray(value.dietary_tags) ||
      value.dietary_tags.length > MAX_DIETARY_TAGS) responseFailure();
  const ids = new Set();
  for (const ingredient of value.ingredients) {
    validateRecipeIngredient(ingredient);
    if (ids.has(ingredient.id)) responseFailure();
    ids.add(ingredient.id);
  }
  for (const tag of value.dietary_tags) {
    if (typeof tag !== 'string' || !tag.trim() || tag !== tag.trim() || tag.length > 100 ||
        PANTRY_CONTROL_RE.test(tag) || hasUnpairedSurrogate(tag)) responseFailure();
  }
  return value;
}
function validateMealAttachment(value, expectedRecipeRevision) {
  hasKeys(value, ['plan_id', 'item_id', 'applied_revision', 'snapshot']);
  if (!validId(value.plan_id) || !validId(value.item_id) ||
      !Number.isSafeInteger(value.applied_revision) || value.applied_revision < 1) responseFailure();
  validateMealSnapshot(value.snapshot, expectedRecipeRevision);
}
function validateOutfitRecommendations(value) {
  if (value && value.type === 'clarification') {
    hasKeys(value, ['type', 'question', 'wardrobe_revision', 'preference_revision']);
    if (typeof value.question !== 'string' || !value.question.trim() || value.question.length > 500 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value.question) ||
        !Number.isSafeInteger(value.wardrobe_revision) || value.wardrobe_revision < 0 ||
        !Number.isSafeInteger(value.preference_revision) || value.preference_revision < 0) responseFailure();
    return value;
  }
  hasKeys(value, ['type', 'wardrobe_revision', 'preference_revision', 'candidates', 'provenance']);
  if (value.type !== 'recommendations' || !Number.isSafeInteger(value.wardrobe_revision) || value.wardrobe_revision < 0 ||
      !Number.isSafeInteger(value.preference_revision) || value.preference_revision < 0 ||
      !Array.isArray(value.candidates) || value.candidates.length < 1 || value.candidates.length > 3 ||
      typeof value.provenance !== 'string' || !value.provenance.trim() || value.provenance.length > 500 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value.provenance)) responseFailure();
  const candidateIds = new Set();
  for (const candidate of value.candidates) {
    hasKeys(candidate, ['id', 'name', 'items']);
    if (typeof candidate.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(candidate.id) || candidateIds.has(candidate.id) ||
        typeof candidate.name !== 'string' || !candidate.name.trim() || candidate.name !== candidate.name.trim() ||
        candidate.name.length > 80 || /[\u0000-\u001f\u007f]/.test(candidate.name) ||
        !Array.isArray(candidate.items) || candidate.items.length < 1 || candidate.items.length > 5) responseFailure();
    candidateIds.add(candidate.id);
    const slots = new Set(), garmentIds = new Set();
    for (const item of candidate.items) {
      hasKeys(item, ['slot', 'garment_id', 'name', 'color']);
      if (!WARDROBE_SLOTS.has(item.slot) || slots.has(item.slot) ||
          typeof item.garment_id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(item.garment_id) || garmentIds.has(item.garment_id) ||
          typeof item.name !== 'string' || !item.name.trim() || item.name !== item.name.trim() || item.name.length > 80 ||
          /[\u0000-\u001f\u007f]/.test(item.name) || typeof item.color !== 'string' || !item.color.trim() ||
          item.color !== item.color.trim() || item.color.length > 40 || /[\u0000-\u001f\u007f]/.test(item.color)) responseFailure();
      slots.add(item.slot); garmentIds.add(item.garment_id);
    }
    const complete = slots.has('shoes') && (slots.has('onePiece')
      ? !slots.has('top') && !slots.has('bottom')
      : slots.has('top') && slots.has('bottom'));
    if (!complete) responseFailure();
  }
  return value;
}
function validatePreferenceWrite(value, expectedRevision) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join('|') !== 'meal|wardrobe') {
    throw new ApiClientError('Valid account preferences are required.', { kind: 'request' });
  }
  try { validatePreferenceGroup(value.meal, MEAL_PREFERENCE_FIELDS); validatePreferenceGroup(value.wardrobe, WARDROBE_PREFERENCE_FIELDS); }
  catch { throw new ApiClientError('Valid account preferences are required.', { kind: 'request' }); }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) {
    throw new ApiClientError('A valid account preferences revision is required.', { kind: 'request' });
  }
}
function validateOutfitSnapshot(value) {
  hasKeys(value, ['wardrobe_revision', 'occasion', 'outfit_id', 'name', 'items']);
  if (!Number.isSafeInteger(value.wardrobe_revision) || value.wardrobe_revision < 0 ||
      !['casual', 'work', 'workout'].includes(value.occasion) ||
      !/^[A-Za-z0-9-]{1,64}$/.test(value.outfit_id) || typeof value.name !== 'string' ||
      !value.name.trim() || value.name !== value.name.trim() || value.name.length > 80 ||
      /[\u0000-\u001f\u007f]/.test(value.name) || !Array.isArray(value.items) ||
      value.items.length < 1 || value.items.length > 5) responseFailure();
  const slots = new Set();
  const ids = new Set();
  for (const piece of value.items) {
    hasKeys(piece, ['slot', 'garment_id', 'name', 'category', 'color']);
    if (!WARDROBE_SLOTS.has(piece.slot) || slots.has(piece.slot) ||
        !/^[A-Za-z0-9-]{1,64}$/.test(piece.garment_id) || ids.has(piece.garment_id) ||
        typeof piece.name !== 'string' || !piece.name.trim() || piece.name !== piece.name.trim() ||
        piece.name.length > 80 || /[\u0000-\u001f\u007f]/.test(piece.name) ||
        !WARDROBE_CATEGORIES.has(piece.category) || typeof piece.color !== 'string' ||
        !piece.color.trim() || piece.color !== piece.color.trim() || piece.color.length > 40 ||
        /[\u0000-\u001f\u007f]/.test(piece.color)) responseFailure();
    slots.add(piece.slot); ids.add(piece.garment_id);
  }
  const categories = { top: 'top', bottom: 'bottom', onePiece: 'one-piece', shoes: 'shoes', layer: 'layer' };
  for (const piece of value.items) if (piece.category !== categories[piece.slot]) responseFailure();
  const complete = slots.has('shoes') && (slots.has('onePiece')
    ? !slots.has('top') && !slots.has('bottom')
    : slots.has('top') && slots.has('bottom'));
  if (!complete) responseFailure();
}
function validateProposal(value) {
  hasKeys(value, ['plan_id', 'proposal_id', 'base_revision', 'changes', 'explanation']);
  if (!validId(value.plan_id) || !validId(value.proposal_id)
      || !Number.isSafeInteger(value.base_revision) || value.base_revision < 0
      || !Array.isArray(value.changes) || value.changes.length > 500
      || typeof value.explanation !== 'string' || value.explanation.length > 1000) responseFailure();
  for (const change of value.changes) {
    hasKeys(change, ['before', 'after']);
    validateItem(change.before); validateItem(change.after);
  }
}
function validateAddItemProposal(value) {
  hasKeys(value, ['plan_id', 'proposal_id', 'base_revision', 'changes', 'explanation']);
  if (!validId(value.plan_id) || !validId(value.proposal_id) || !validRevision(value.base_revision) ||
      !Array.isArray(value.changes) || value.changes.length !== 1 || typeof value.explanation !== 'string' ||
      !value.explanation.trim() || value.explanation.length > 1000) responseFailure();
  const change = value.changes[0];
  hasKeys(change, ['before', 'after']);
  if (change.before !== null || !change.after || typeof change.after !== 'object' || Array.isArray(change.after)) responseFailure();
  hasKeys(change.after, ['id', 'title', 'kind', 'start', 'end', 'linked_to', 'fixed', 'outfit_snapshot', 'meal_snapshot']);
  validateItem(change.after);
  if (change.after.linked_to !== null || change.after.outfit_snapshot != null || change.after.meal_snapshot != null) responseFailure();
  return value;
}
function validateAddItemRequest(expectedRevision, item) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER ||
      !item || typeof item !== 'object' || Array.isArray(item)) {
    throw new ApiClientError('A valid plan revision and event are required.', { kind: 'request' });
  }
  try {
    hasKeys(item, ['id', 'title', 'kind', 'start', 'end', 'linked_to', 'fixed']);
    validateItem(item);
    if (item.linked_to !== null || Object.keys(item).length !== 7 || item.title !== item.title.trim() || item.kind !== item.kind.trim() ||
        !Number.isFinite(Date.parse(item.end)) || Date.parse(item.end) <= Date.parse(item.start) ||
        Date.parse(item.end) - Date.parse(item.start) > 31 * 24 * 60 * 60 * 1000) throw new Error('Invalid event');
  } catch {
    throw new ApiClientError('Provide one bounded standalone event to add to this account plan.', { kind: 'request' });
  }
  return { id: item.id, title: item.title, kind: item.kind, start: item.start, end: item.end,
    linked_to: null, fixed: item.fixed };
}
function validateUndoProposal(value) {
  validateProposal(value);
  if (value.changes.length < 1 || !value.explanation.trim()) responseFailure();
}
function validateHistory(value) {
  hasKeys(value, ['plan_id', 'revision', 'entries', 'next_before']);
  if (!validId(value.plan_id) || !validRevision(value.revision) || !Array.isArray(value.entries) ||
      value.entries.length > 20 || !(value.next_before === null ||
        (Number.isSafeInteger(value.next_before) && value.next_before > 0 && value.next_before <= 2 ** 63 - 1))) responseFailure();
  const ids = new Set();
  let previousRevision = Number.MAX_SAFE_INTEGER;
  for (const entry of value.entries) {
    hasKeys(entry, ['proposal_id', 'applied_revision', 'created_at', 'proposal_type', 'change_count', 'undoable']);
    if (!validId(entry.proposal_id) || ids.has(entry.proposal_id) ||
        !Number.isSafeInteger(entry.applied_revision) || entry.applied_revision < 1 ||
        entry.applied_revision >= previousRevision || entry.applied_revision > value.revision ||
        !validTime(entry.created_at) || !['move', 'item_add', 'outfit_attachment', 'meal_attachment', 'undo'].includes(entry.proposal_type) ||
        !Number.isSafeInteger(entry.change_count) || entry.change_count < 1 || entry.change_count > 500 ||
        typeof entry.undoable !== 'boolean' ||
        (entry.undoable && (entry.proposal_type === 'undo' || entry.applied_revision !== value.revision))) responseFailure();
    previousRevision = entry.applied_revision;
    ids.add(entry.proposal_id);
  }
  if (value.next_before !== null && (!value.entries.length || value.next_before !== value.entries.at(-1).applied_revision)) responseFailure();
}
function validateResult(kind, value) {
  switch (kind) {
    case 'page':
      hasKeys(value, ['plans', 'next_after']);
      if (!Array.isArray(value.plans) || value.plans.length > 100
          || !(value.next_after === null || validId(value.next_after))) responseFailure();
      for (const plan of value.plans) {
        hasKeys(plan, ['plan_id', 'revision']);
        if (!validId(plan.plan_id) || !Number.isSafeInteger(plan.revision) || plan.revision < 0) responseFailure();
      }
      break;
    case 'plan': validatePlan(value); break;
    case 'proposal': validateProposal(value); break;
    case 'add-item-proposal': validateAddItemProposal(value); break;
    case 'undo-proposal': validateUndoProposal(value); break;
    case 'apply':
      hasKeys(value, ['plan_id', 'proposal_id', 'applied_revision']);
      if (!validId(value.plan_id) || !validId(value.proposal_id)
          || !Number.isSafeInteger(value.applied_revision) || value.applied_revision < 0) responseFailure();
      break;
    case 'history': validateHistory(value); break;
    case 'wardrobe': validateWardrobe(value); break;
    case 'preferences': validatePreferences(value); break;
    case 'pantry': validatePantry(value); break;
    case 'recipes': validateRecipes(value); break;
    case 'meal-candidates': validateMealCandidates(value); break;
    case 'meal-ranking':
      if (value && value.type === 'clarification') validateMealCandidates(value);
      else {
        if (!value || value.type !== 'ranking') responseFailure();
        validateMealCandidates({ ...value, type: 'recommendations' });
      }
      break;
    case 'outfit-attachment':
      hasKeys(value, ['plan_id', 'item_id', 'applied_revision', 'snapshot']);
      if (!validId(value.plan_id) || !validId(value.item_id) || !Number.isSafeInteger(value.applied_revision) || value.applied_revision < 1) responseFailure();
      validateOutfitSnapshot(value.snapshot);
      break;
    case 'meal-attachment': validateMealAttachment(value); break;
    case 'outfit-recommendations': validateOutfitRecommendations(value); break;
    case 'chat':
      if (value && value.type === 'clarification') {
        hasKeys(value, ['type', 'question']);
        if (typeof value.question !== 'string' || value.question.length < 1 || value.question.length > 500) responseFailure();
      } else if (value && value.type === 'unsupported') {
        hasKeys(value, ['type', 'reason']);
        if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) responseFailure();
      } else if (value && value.type === 'proposal') {
        hasKeys(value, ['type', 'plan_id', 'proposal_id', 'base_revision', 'changes', 'explanation']);
        const { type: _type, ...proposal } = value;
        validateProposal(proposal);
        if (proposal.explanation.length < 1) responseFailure();
      } else responseFailure();
      break;
    default: responseFailure();
  }
  return value;
}

/**
 * @param {{getAccessToken: () => (string|null|undefined)|Promise<string|null|undefined>, fetchImpl?: typeof fetch, baseUrl?: string, maxResponseBytes?: number}} options
 */
function createApiClient({ getAccessToken, fetchImpl = globalThis.fetch, baseUrl = '/', maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES } = {}) {
  if (typeof getAccessToken !== 'function') throw new TypeError('getAccessToken callback is required');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');
  if (typeof baseUrl !== 'string' || (baseUrl !== '' && (!baseUrl.startsWith('/') || baseUrl.startsWith('//')
      || /[\\\u0000-\u001f\u007f?#]/.test(baseUrl)))) {
    throw new TypeError('baseUrl must be a same-origin path such as / or /api');
  }
  // WHATWG URL parsing normalizes backslashes in special URLs. Guard origin
  // after parsing as defense in depth in addition to rejecting them above.
  try {
    const origin = globalThis.location?.origin || 'https://life-planner.invalid';
    if (new URL(baseUrl || '/', origin).origin !== origin) {
      throw new TypeError('baseUrl must be a same-origin path such as / or /api');
    }
  } catch {
    throw new TypeError('baseUrl must be a same-origin path such as / or /api');
  }
  const maxBytes = validateMaxBytes(maxResponseBytes);
  const base = baseUrl.replace(/\/+$/, '');

  async function request(path, { method = 'GET', query, body, signal, idempotencyKey, expected } = {}) {
    if (signal?.aborted) {
      throw new ApiClientError('The request was cancelled.', { kind: 'aborted' });
    }
    let token;
    try { token = await getAccessToken(); }
    catch { throw new ApiClientError('Could not obtain a valid sign-in session.', { kind: 'auth' }); }
    if (signal?.aborted) {
      throw new ApiClientError('The request was cancelled.', { kind: 'aborted' });
    }
    if (typeof token !== 'string' || !/^[A-Za-z0-9\-._~+/]+=*$/.test(token) || token.length > 8192) {
      throw new ApiClientError('Sign in is required to use saved plans.', { kind: 'auth' });
    }

    let url = `${base === '/' ? '' : base}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) params.set(key, String(value));
      }
      const encoded = params.toString();
      if (encoded) url += `?${encoded}`;
    }
    const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
    const init = { method, headers, signal, credentials: 'omit', redirect: 'error', cache: 'no-store' };
    if (body !== undefined) {
      let serialized;
      try { serialized = JSON.stringify(body); }
      catch { throw new ApiClientError('The request details could not be encoded.', { kind: 'request' }); }
      if (typeof serialized !== 'string' || new TextEncoder().encode(serialized).byteLength > MAX_REQUEST_BYTES) {
        throw new ApiClientError('The request is too large.', { kind: 'request' });
      }
      headers['Content-Type'] = 'application/json';
      init.body = serialized;
    }
    if (idempotencyKey !== undefined) {
      if (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
        throw new ApiClientError('A valid confirmation key is required.', { kind: 'request' });
      }
      headers['Idempotency-Key'] = idempotencyKey;
    }

    let response;
    try { response = await fetchImpl(url, init); }
    catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') {
        throw new ApiClientError('The request was cancelled.', { kind: 'aborted' });
      }
      throw new ApiClientError('Could not reach the planning service.', { kind: 'network' });
    }

    if (!isJsonContentType(response.headers?.get?.('content-type'))) {
      throw new ApiClientError('The service returned an unexpected response format.', { kind: 'response', status: response.status });
    }
    let text;
    try { text = await readBoundedText(response, maxBytes); }
    catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') {
        throw new ApiClientError('The request was cancelled.', { kind: 'aborted' });
      }
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError('The service response could not be read.', { kind: 'response', status: response.status });
    }
    let payload;
    try { payload = JSON.parse(text); }
    catch {
      throw new ApiClientError('The service returned invalid JSON.', { kind: 'response', status: response.status });
    }
    if (!response.ok) throw serverError(response, payload);
    return validateResult(expected, payload);
  }

  return Object.freeze({
    /** @returns {Promise<PlanPage>} */
    listPlans({ limit = 20, after, signal } = {}) {
      return request('/v1/plans', { query: { limit, after }, signal, expected: 'page' });
    },
    /** @returns {Promise<Plan>} */
    readPlan(planId, { from, to, signal } = {}) {
      const id = safeIdentifier(planId, 'plan identifier');
      return request(`/v1/plans/${id}`, { query: { from, to }, signal, expected: 'plan' });
    },
    /** @returns {Promise<{plan_id: string, revision: number, entries: object[], next_before: number|null}>} */
    readHistory(planId, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => !['limit', 'before', 'signal'].includes(key))) {
        throw new ApiClientError('A valid bounded history page is required.', { kind: 'request' });
      }
      const { limit = 10, before, signal } = options;
      const id = safeIdentifier(planId, 'plan identifier');
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20 ||
          !(before === undefined || (Number.isSafeInteger(before) && before > 0 && before <= 2 ** 63 - 1))) {
        throw new ApiClientError('A valid bounded history page is required.', { kind: 'request' });
      }
      return request(`/v1/plans/${id}/history`, { query: { limit, before }, signal, expected: 'history' });
    },
    /** The service derives the inverse from immutable account history. This sends no mutation data. */
    previewUndo(planId, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => key !== 'signal')) {
        throw new ApiClientError('A valid undo preview request is required.', { kind: 'request' });
      }
      const { signal } = options;
      const id = safeIdentifier(planId, 'plan identifier');
      return request(`/v1/plans/${id}/undo`, { method: 'POST', body: {}, signal, expected: 'undo-proposal' });
    },
    /** @returns {Promise<Plan>} */
    createPlan(planId, plan, { signal } = {}) {
      const id = safeIdentifier(planId, 'plan identifier');
      return request(`/v1/plans/${id}`, { method: 'POST', body: plan, signal, expected: 'plan' });
    },
    /** @returns {Promise<Proposal>} */
    previewMove(planId, change, { signal } = {}) {
      const id = safeIdentifier(planId, 'plan identifier');
      return request(`/v1/plans/${id}/proposals`, { method: 'POST', body: change, signal, expected: 'proposal' });
    },
    /** Request a server-validated preview for appending one standalone event to an existing plan. */
    previewAddItem(planId, expectedRevision, item, { signal } = {}) {
      const id = safeIdentifier(planId, 'plan identifier');
      const event = validateAddItemRequest(expectedRevision, item);
      return request(`/v1/plans/${id}/proposals/items`, {
        method: 'POST', body: { type: 'add_item', expected_revision: expectedRevision, item: event },
        signal, expected: 'add-item-proposal',
      }).then(proposal => {
        const returned = proposal.changes[0].after;
        if (proposal.plan_id !== planId || proposal.base_revision !== expectedRevision ||
            Object.keys(event).some(key => returned[key] !== event[key]) ||
            returned.linked_to !== null || returned.outfit_snapshot != null || returned.meal_snapshot != null) responseFailure();
        return proposal;
      });
    },
    /** @returns {Promise<ApplyResult>} */
    applyProposal(planId, proposalId, { confirmed, idempotencyKey, signal } = {}) {
      if (confirmed !== true) {
        throw new ApiClientError('Explicit confirmation is required to apply a preview.', { kind: 'consent' });
      }
      if (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
        throw new ApiClientError('A valid confirmation key is required.', { kind: 'request' });
      }
      const plan = safeIdentifier(planId, 'plan identifier');
      const proposal = safeIdentifier(proposalId, 'preview identifier');
      return request(`/v1/plans/${plan}/proposals/${proposal}/apply`, {
        method: 'POST', body: { confirmed: true }, idempotencyKey, signal, expected: 'apply',
      });
    },
    /** @returns {Promise<ChatIntentResult>} */
    chatIntent(planId, { message, timezone, sharePlanWithAI, continuation, signal } = {}) {
      if (sharePlanWithAI !== true) {
        throw new ApiClientError('Choose to share this plan with AI before sending.', { kind: 'consent' });
      }
      const id = safeIdentifier(planId, 'plan identifier');
      let clarification;
      if (continuation !== undefined && continuation !== null) {
        const fields = ['plan_id', 'revision', 'original_request', 'question', 'answer'];
        if (!continuation || typeof continuation !== 'object' || Array.isArray(continuation) ||
            Object.keys(continuation).length !== fields.length ||
            fields.some((field) => !Object.hasOwn(continuation, field)) ||
            continuation.plan_id !== id || !Number.isSafeInteger(continuation.revision) ||
            continuation.revision < 0 || typeof continuation.original_request !== 'string' ||
            !continuation.original_request.trim() || continuation.original_request.length > 4000 ||
            typeof continuation.question !== 'string' || !continuation.question.trim() ||
            continuation.question.length > 500 || typeof continuation.answer !== 'string' ||
            !continuation.answer.trim() || continuation.answer.length > 4000 ||
            continuation.answer !== message) {
          throw new ApiClientError('Clarification no longer matches this plan and answer.', { kind: 'request' });
        }
        clarification = Object.freeze({ ...continuation });
      }
      return request(`/v1/plans/${id}/chat-intents`, {
        method: 'POST', body: { message, timezone, share_plan_with_ai: true,
          ...(clarification ? { continuation: clarification } : {}) }, signal, expected: 'chat',
      });
    },
    /** @returns {Promise<{version: 1, revision: number, garments: object[], outfits: object[]}>} */
    getWardrobe(options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => key !== 'signal')) {
        throw new ApiClientError('The account wardrobe request is invalid.', { kind: 'request' });
      }
      const { signal } = options;
      return request('/v1/wardrobe', { signal, expected: 'wardrobe' });
    },
    /** Replace the authenticated account wardrobe only after an exact revision match. */
    putWardrobe(wardrobe, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => !['expectedRevision', 'signal'].includes(key))) {
        throw new ApiClientError('A valid account wardrobe revision is required.', { kind: 'request' });
      }
      const { expectedRevision, signal } = options;
      if (!wardrobe || typeof wardrobe !== 'object' || Array.isArray(wardrobe) ||
          Object.keys(wardrobe).sort().join('|') !== 'garments|outfits') {
        throw new ApiClientError('A valid wardrobe is required.', { kind: 'request' });
      }
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision > Number.MAX_SAFE_INTEGER - 1) {
        throw new ApiClientError('A valid account wardrobe revision is required.', { kind: 'request' });
      }
      const candidate = validateWardrobe({ version: 1, revision: expectedRevision,
        garments: wardrobe?.garments, outfits: wardrobe?.outfits });
      return request('/v1/wardrobe', { method: 'PUT', body: {
        expected_revision: expectedRevision, garments: candidate.garments, outfits: candidate.outfits,
      }, signal, expected: 'wardrobe' });
    },
    /** @returns {Promise<OutfitRecommendationResult>} Ask to rank eligible saved outfits after per-request consent. */
    recommendOutfits({ occasion, shareWardrobeWithAI, signal } = {}) {
      if (shareWardrobeWithAI !== true) {
        throw new ApiClientError('Choose to share the saved wardrobe for this request before continuing.', { kind: 'consent' });
      }
      if (!OUTFIT_RECOMMENDATION_OCCASIONS.has(occasion)) {
        throw new ApiClientError('Choose a valid occasion for outfit recommendations.', { kind: 'request' });
      }
      return request('/v1/wardrobe/outfit-recommendations', {
        method: 'POST', body: { occasion, share_wardrobe_with_ai: true }, signal, expected: 'outfit-recommendations',
      });
    },
    /** Read explicitly entered account preferences. This does not share them with AI. */
    getPreferences(options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => key !== 'signal')) {
        throw new ApiClientError('The account preferences request is invalid.', { kind: 'request' });
      }
      return request('/v1/preferences', { signal: options.signal, expected: 'preferences' });
    },
    /** Replace explicit account preferences after an exact revision match. */
    putPreferences(preferences, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => !['expectedRevision', 'signal'].includes(key))) {
        throw new ApiClientError('A valid account preferences revision is required.', { kind: 'request' });
      }
      const { expectedRevision, signal } = options;
      validatePreferenceWrite(preferences, expectedRevision);
      return request('/v1/preferences', { method: 'PUT', body: {
        expected_revision: expectedRevision, meal: preferences.meal, wardrobe: preferences.wardrobe,
      }, signal, expected: 'preferences' });
    },
    /** Read the authenticated owner's explicit pantry snapshot. */
    getPantry(options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => key !== 'signal')) {
        throw new ApiClientError('The pantry request is invalid.', { kind: 'request' });
      }
      return request('/v1/pantry', { signal: options.signal, expected: 'pantry' });
    },
    /** Replace the authenticated owner's explicit pantry snapshot at its expected revision. */
    putPantry(expectedRevision, ingredients, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => key !== 'signal')) {
        throw new ApiClientError('A valid pantry request is required.', { kind: 'request' });
      }
      const input = validatePantryWrite(expectedRevision, ingredients);
      return request('/v1/pantry', { method: 'PUT', body: {
        expected_revision: expectedRevision, ingredients: input,
      }, signal: options.signal, expected: 'pantry' }).then(value =>
        validatePantryWriteResult(value, expectedRevision, input));
    },
    /** Read the authenticated owner's explicitly managed recipe library. */
    getRecipes(options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => key !== 'signal')) {
        throw new ApiClientError('The recipe library request is invalid.', { kind: 'request' });
      }
      return request('/v1/recipes', { signal: options.signal, expected: 'recipes' });
    },
    /** Replace the explicit recipe library using its current snapshot revision. */
    putRecipes(expectedRevision, recipes, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => key !== 'signal')) {
        throw new ApiClientError('A valid recipe library revision is required.', { kind: 'request' });
      }
      const { signal } = options;
      const bodyRecipes = validateRecipesWrite(recipes, expectedRevision);
      return request('/v1/recipes', { method: 'PUT', body: {
        expected_revision: expectedRevision, recipes: bodyRecipes,
      }, signal, expected: 'recipes' }).then(value =>
        validateRecipesWriteResult(value, expectedRevision, bodyRecipes));
    },
    /** Return deterministic meal candidates for exact, previously loaded revisions.
     * This submits revision references only: pantry and recipe facts are not sent.
     */
    getMealCandidates(options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => !['pantryRevision', 'preferencesRevision', 'recipeRevision', 'signal'].includes(key))) {
        throw new ApiClientError('A valid meal-candidate request is required.', { kind: 'request' });
      }
      const { pantryRevision, preferencesRevision, recipeRevision, signal } = options;
      if (!validRevision(pantryRevision) || !validRevision(preferencesRevision) || !validRevision(recipeRevision)) {
        throw new ApiClientError('Reload your pantry, preferences, and recipe library before requesting meal candidates.', { kind: 'request' });
      }
      return request('/v1/recipes/meal-candidates', { method: 'POST', body: {
        pantry_revision: pantryRevision,
        preferences_revision: preferencesRevision,
        recipe_revision: recipeRevision,
      }, signal, expected: 'meal-candidates' }).then(value => validateMealCandidatesForRequest(value, {
        pantryRevision, preferencesRevision, recipeRevision,
      }));
    },
    /** Ask the server to reorder the current deterministic candidates.
     * Only revision references and an explicit per-request consent bit are sent;
     * candidate facts are kept locally and are used to validate the permutation.
     */
    rankMealCandidates(options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => !['pantryRevision', 'preferencesRevision', 'recipeRevision', 'sourceCandidates', 'shareMealContextWithAI', 'signal'].includes(key))) {
        throw new ApiClientError('A valid AI meal-ranking request is required.', { kind: 'request' });
      }
      const { pantryRevision, preferencesRevision, recipeRevision, sourceCandidates, shareMealContextWithAI, signal } = options;
      if (shareMealContextWithAI !== true) {
        throw new ApiClientError('Choose to share the current eligible recipe details before asking AI to rank them.', { kind: 'consent' });
      }
      if (!validRevision(pantryRevision) || !validRevision(preferencesRevision) || !validRevision(recipeRevision) ||
          !Array.isArray(sourceCandidates) || sourceCandidates.length < 1 || sourceCandidates.length > 3) {
        throw new ApiClientError('Reload meal context and deterministic candidates before requesting AI ranking.', { kind: 'request' });
      }
      validateMealCandidates({ type: 'recommendations', pantry_revision: pantryRevision,
        preferences_revision: preferencesRevision, recipe_revision: recipeRevision,
        recipe_source_revision: recipeRevision, candidates: sourceCandidates,
        provenance: 'Locally validated deterministic candidates.' });
      return request('/v1/recipes/meal-recommendations', { method: 'POST', body: {
        pantry_revision: pantryRevision,
        preferences_revision: preferencesRevision,
        recipe_revision: recipeRevision,
        share_meal_context_with_ai: true,
      }, signal, expected: 'meal-ranking' }).then(value => validateMealRankingForRequest(value, {
        pantryRevision, preferencesRevision, recipeRevision,
      }, sourceCandidates));
    },
    /** Attach an explicitly selected owner-wardrobe outfit to an account plan event. */
    attachOutfit(planId, itemId, selection, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => !['expectedPlanRevision', 'expectedWardrobeRevision', 'confirmed', 'idempotencyKey', 'signal'].includes(key))) {
        throw new ApiClientError('A valid outfit confirmation is required.', { kind: 'request' });
      }
      const { expectedPlanRevision, expectedWardrobeRevision, confirmed, idempotencyKey, signal } = options;
      if (confirmed !== true) throw new ApiClientError('Explicit confirmation is required to attach an outfit.', { kind: 'consent' });
      if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
          Object.keys(selection).sort().join('|') !== 'occasion|outfit_id' ||
          !/^[A-Za-z0-9-]{1,64}$/.test(selection.outfit_id) ||
          !['casual', 'work', 'workout'].includes(selection.occasion)) {
        throw new ApiClientError('Choose a valid saved outfit and occasion.', { kind: 'request' });
      }
      if (!Number.isSafeInteger(expectedPlanRevision) || expectedPlanRevision < 0 || expectedPlanRevision > Number.MAX_SAFE_INTEGER - 1 ||
          !Number.isSafeInteger(expectedWardrobeRevision) || expectedWardrobeRevision < 0 || expectedWardrobeRevision > Number.MAX_SAFE_INTEGER - 1) {
        throw new ApiClientError('Reload the account plan and wardrobe before attaching an outfit.', { kind: 'request' });
      }
      const plan = safeIdentifier(planId, 'plan identifier');
      const item = safeIdentifier(itemId, 'plan item identifier');
      return request(`/v1/plans/${plan}/items/${item}/outfit`, {
        method: 'PUT', body: { outfit_id: selection.outfit_id, occasion: selection.occasion,
          expected_plan_revision: expectedPlanRevision, expected_wardrobe_revision: expectedWardrobeRevision, confirmed: true },
        idempotencyKey, signal, expected: 'outfit-attachment',
      });
    },
    /** Attach an explicitly selected deterministic recipe to an account meal item.
     * Only the recipe ID and reviewed account revisions are sent; the server builds
     * the immutable snapshot from its current owner-scoped recipe catalog.
     */
    attachMeal(planId, itemId, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => !['recipeId', 'expectedPlanRevision', 'pantryRevision',
            'preferencesRevision', 'recipeRevision', 'confirmed', 'idempotencyKey', 'signal'].includes(key))) {
        throw new ApiClientError('A valid meal confirmation is required.', { kind: 'request' });
      }
      const { recipeId, expectedPlanRevision, pantryRevision, preferencesRevision, recipeRevision,
        confirmed, idempotencyKey, signal } = options;
      if (confirmed !== true) throw new ApiClientError('Explicit confirmation is required to attach a meal.', { kind: 'consent' });
      if (typeof recipeId !== 'string' || !PANTRY_ID_RE.test(recipeId) ||
          !Number.isSafeInteger(expectedPlanRevision) || expectedPlanRevision < 0 || expectedPlanRevision >= Number.MAX_SAFE_INTEGER ||
          !validRevision(pantryRevision) || !validRevision(preferencesRevision) || !validRevision(recipeRevision) ||
          typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
        throw new ApiClientError('Reload the account plan and meal context before attaching a recipe.', { kind: 'request' });
      }
      const plan = safeIdentifier(planId, 'plan identifier');
      const item = safeIdentifier(itemId, 'plan item identifier');
      return request(`/v1/plans/${plan}/items/${item}/meal`, {
        method: 'PUT', body: { recipe_id: recipeId, expected_plan_revision: expectedPlanRevision,
          pantry_revision: pantryRevision, preferences_revision: preferencesRevision,
          recipe_revision: recipeRevision, confirmed: true },
        idempotencyKey, signal, expected: 'meal-attachment',
      }).then(value => {
        validateMealAttachment(value, recipeRevision);
        if (value.plan_id !== planId || value.item_id !== itemId) responseFailure();
        return value;
      });
    },
  });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { ApiClientError, createApiClient };
if (typeof globalThis !== 'undefined') globalThis.LifePlannerApiClient = Object.freeze({ ApiClientError, createApiClient });
