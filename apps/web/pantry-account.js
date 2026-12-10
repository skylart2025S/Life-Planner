(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LifePlannerPantry = api;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => api.initialize(), { once: true });
    else api.initialize();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_INGREDIENTS = 50;
  const MAX_NAME_LENGTH = 100;
  const MAX_RECIPES = 100;
  const MAX_RECIPE_INGREDIENTS = 50;
  const MAX_DIETARY_TAGS = 50;
  const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

  function copyIngredients(value) {
    if (!Array.isArray(value) || value.length > MAX_INGREDIENTS) {
      throw new Error('The account pantry response is not valid. Reload it before continuing.');
    }
    const ids = new Set();
    return value.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          Object.keys(item).sort().join('|') !== 'id|name' ||
          typeof item.id !== 'string' || !ID_PATTERN.test(item.id) || ids.has(item.id) ||
          typeof item.name !== 'string' || !validName(item.name)) {
        throw new Error('The account pantry response is not valid. Reload it before continuing.');
      }
      ids.add(item.id);
      return { id: item.id, name: item.name };
    });
  }

  function pantryDraftMatchesSnapshot(state) {
    if (!state?.snapshot) return false;
    try { return JSON.stringify(copyIngredients(state.draft)) === JSON.stringify(state.snapshot.ingredients); }
    catch { return false; }
  }

  function validName(value) {
    if (typeof value !== 'string' || value.length < 1 || value.length > MAX_NAME_LENGTH || value !== value.trim() ||
        /[\u0000-\u001f\u007f-\u009f]/.test(value) || !value.trim()) return false;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
        index++;
      } else if (code >= 0xdc00 && code <= 0xdfff) return false;
    }
    return true;
  }

  function validateSnapshot(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join('|') !== 'ingredients|revision' ||
        !Number.isSafeInteger(value.revision) || value.revision < 0 || value.revision >= Number.MAX_SAFE_INTEGER) {
      throw new Error('The account pantry response is not valid. Reload it before continuing.');
    }
    return { revision: value.revision, ingredients: copyIngredients(value.ingredients) };
  }

  function validText(value, maximum) {
    if (typeof value !== 'string' || value.length < 1 || value.length > maximum || value !== value.trim() ||
        /[\u0000-\u001f\u007f-\u009f]/.test(value) || !value.trim()) return false;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
        index++;
      } else if (code >= 0xdc00 && code <= 0xdfff) return false;
    }
    return true;
  }

  function copyRecipes(value) {
    if (!Array.isArray(value) || value.length > MAX_RECIPES) throw new Error('The account recipe response is not valid. Reload it before continuing.');
    const recipeIds = new Set();
    const ingredientNames = new Map();
    const nameIds = new Map();
    const result = value.map(recipe => {
      if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe) ||
          Object.keys(recipe).sort().join('|') !== 'cuisine|dietary_tags|id|ingredients|name' ||
          typeof recipe.id !== 'string' || !ID_PATTERN.test(recipe.id) || recipeIds.has(recipe.id) ||
          !validText(recipe.name, 120) || !(recipe.cuisine === null || validText(recipe.cuisine, 80)) ||
          !Array.isArray(recipe.ingredients) || recipe.ingredients.length < 1 || recipe.ingredients.length > MAX_RECIPE_INGREDIENTS ||
          !Array.isArray(recipe.dietary_tags) || recipe.dietary_tags.length > MAX_DIETARY_TAGS ||
          recipe.dietary_tags.some(tag => !validText(tag, 100))) {
        throw new Error('The account recipe response is not valid. Reload it before continuing.');
      }
      recipeIds.add(recipe.id);
      const ingredientIds = new Set();
      const ingredients = recipe.ingredients.map(ingredient => {
        if (!ingredient || typeof ingredient !== 'object' || Array.isArray(ingredient) ||
            Object.keys(ingredient).sort().join('|') !== 'id|name' ||
            typeof ingredient.id !== 'string' || !ID_PATTERN.test(ingredient.id) || ingredientIds.has(ingredient.id) ||
            !validText(ingredient.name, MAX_NAME_LENGTH)) {
          throw new Error('The account recipe response is not valid. Reload it before continuing.');
        }
        ingredientIds.add(ingredient.id);
        const priorName = ingredientNames.get(ingredient.id);
        const nameKey = ingredient.name.normalize('NFKC').toLocaleLowerCase().split(/\s+/u).join(' ');
        const priorId = nameIds.get(nameKey);
        if ((priorName !== undefined && priorName !== ingredient.name) || (priorId !== undefined && priorId !== ingredient.id)) {
          throw new Error('The account recipe response is not valid. Reload it before continuing.');
        }
        ingredientNames.set(ingredient.id, ingredient.name);
        nameIds.set(nameKey, ingredient.id);
        return { id: ingredient.id, name: ingredient.name };
      });
      return { id: recipe.id, name: recipe.name, ingredients, cuisine: recipe.cuisine, dietary_tags: [...recipe.dietary_tags] };
    });
    if (ingredientNames.size > 500) throw new Error('The account recipe response is not valid. Reload it before continuing.');
    return result;
  }
  function recipesEqual(left, right) {
    try { return JSON.stringify(copyRecipes(left)) === JSON.stringify(copyRecipes(right)); }
    catch { return false; }
  }

  function validateRecipesSnapshot(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join('|') !== 'recipes|revision' ||
        !Number.isSafeInteger(value.revision) || value.revision < 0 || value.revision >= Number.MAX_SAFE_INTEGER) {
      throw new Error('The account recipe response is not valid. Reload it before continuing.');
    }
    return { revision: value.revision, recipes: copyRecipes(value.recipes) };
  }

  function validateMealPreferences(value) {
    const mealKeys = 'allergies|avoided_ingredients|dietary_restrictions|preferred_cuisines';
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join('|') !== 'meal|revision|wardrobe' ||
        !Number.isSafeInteger(value.revision) || value.revision < 0 ||
        !value.meal || typeof value.meal !== 'object' || Array.isArray(value.meal) ||
        Object.keys(value.meal).sort().join('|') !== mealKeys) {
      throw new Error('The account meal preferences response is not valid. Reload it before continuing.');
    }
    for (const values of Object.values(value.meal)) {
      if (!Array.isArray(values) || values.length > 50 || values.some(item => !validText(item, 100))) {
        throw new Error('The account meal preferences response is not valid. Reload it before continuing.');
      }
    }
    return { revision: value.revision, meal: Object.fromEntries(Object.entries(value.meal).map(([key, items]) => [key, [...items]])) };
  }

  function validateCandidates(value, revisions) {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
        value.pantry_revision !== revisions.pantryRevision ||
        value.preferences_revision !== revisions.preferencesRevision ||
        value.recipe_revision !== revisions.recipeRevision ||
        !Number.isSafeInteger(value.recipe_source_revision) || value.recipe_source_revision < 0 ||
        value.recipe_source_revision !== revisions.recipeRevision ||
        !Array.isArray(value.candidates)) throw new Error('Meal candidates were not valid. Reload the account context before continuing.');
    if (value.type === 'clarification') {
      if (Object.keys(value).sort().join('|') !== 'candidates|pantry_revision|preferences_revision|question|recipe_revision|recipe_source_revision|type' ||
          !validText(value.question, 500) || value.candidates.length !== 0) {
        throw new Error('Meal candidates were not valid. Reload the account context before continuing.');
      }
      return { ...value, candidates: [] };
    }
    const ranking = value.type === 'ranking';
    if ((!ranking && value.type !== 'recommendations') ||
        Object.keys(value).sort().join('|') !== 'candidates|pantry_revision|preferences_revision|provenance|recipe_revision|recipe_source_revision|type' ||
        value.candidates.length < 1 || value.candidates.length > 3 || !validText(value.provenance, 800)) {
      throw new Error('Meal candidates were not valid. Reload the account context before continuing.');
    }
    const ids = new Set();
    const candidates = value.candidates.map(candidate => {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) ||
          Object.keys(candidate).sort().join('|') !== 'cuisine|dietary_tags|id|ingredients|name|recipe_revision' ||
          typeof candidate.id !== 'string' || !ID_PATTERN.test(candidate.id) || ids.has(candidate.id) ||
          !Number.isSafeInteger(candidate.recipe_revision) || candidate.recipe_revision < 0 ||
          !validText(candidate.name, 120) ||
          !(candidate.cuisine === null || validText(candidate.cuisine, 80)) ||
          !Array.isArray(candidate.ingredients) || candidate.ingredients.length < 1 || candidate.ingredients.length > MAX_RECIPE_INGREDIENTS ||
          !Array.isArray(candidate.dietary_tags) || candidate.dietary_tags.length > MAX_DIETARY_TAGS ||
          candidate.dietary_tags.some(tag => !validText(tag, 100))) {
        throw new Error('Meal candidates were not valid. Reload the account context before continuing.');
      }
      ids.add(candidate.id);
      return { id: candidate.id, recipe_revision: candidate.recipe_revision, name: candidate.name,
        ingredients: copyIngredients(candidate.ingredients), cuisine: candidate.cuisine, dietary_tags: [...candidate.dietary_tags] };
    });
    return { ...value, candidates };
  }

  function sameMealCandidate(left, right) {
    return left.id === right.id && left.recipe_revision === right.recipe_revision && left.name === right.name &&
      left.cuisine === right.cuisine && left.dietary_tags.length === right.dietary_tags.length &&
      left.dietary_tags.every((tag, index) => tag === right.dietary_tags[index]) &&
      left.ingredients.length === right.ingredients.length &&
      left.ingredients.every((ingredient, index) => ingredient.id === right.ingredients[index].id &&
        ingredient.name === right.ingredients[index].name);
  }

  function makeId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function createController({ apiClient = null, getAccessToken = null, idFactory = makeId, onState = () => {} } = {}) {
    let dead = false;
    let generation = 0;
    let activeAbort = null;
    let activeMealRankingOperation = null;
    let state = {
      connected: !!apiClient && typeof getAccessToken === 'function',
      busy: false,
      snapshot: null,
      draft: [],
      preview: null,
      stale: false,
      mealContext: null,
      mealContextStale: false,
      recipesSnapshot: null,
      recipeDraft: [],
      recipePreview: null,
      editingRecipeId: null,
      candidates: null,
      mealRanking: null,
      mealClarification: null,
      mealError: null,
      error: null,
      notice: apiClient && typeof getAccessToken === 'function'
        ? 'Account pantry is separate from this device. Choose Load to retrieve it.'
        : 'Sign-in is not configured here. No account request has been made.',
    };

    function publish(next) {
      if (dead) return;
      state = next;
      onState(state);
    }

    function begin() {
      activeAbort?.abort();
      activeAbort = new AbortController();
      return { generation: ++generation, signal: activeAbort.signal };
    }

    function current(operation) {
      return !dead && operation.generation === generation && !operation.signal.aborted;
    }

    function clearPrivate({ connected = state.connected, notice, error = null } = {}) {
      publish({ connected, busy: false, snapshot: null, draft: [], preview: null, stale: false,
        mealContext: null, mealContextStale: false, recipesSnapshot: null, recipeDraft: [], recipePreview: null,
        editingRecipeId: null, candidates: null, mealRanking: null, mealClarification: null, mealError: null, error,
        notice: notice || 'Account pantry data was cleared from this page.' });
    }

    async function freshSession(operation) {
      let token;
      try { token = await getAccessToken(); }
      catch { throw Object.assign(new Error('Sign in again to use the account pantry.'), { kind: 'auth' }); }
      if (!current(operation)) return false;
      // The value is checked and immediately discarded; only the API client may use it for a request.
      if (typeof token !== 'string' || !token.trim()) {
        throw Object.assign(new Error('Sign in again to use the account pantry.'), { kind: 'auth' });
      }
      return true;
    }

    function fail(operation, error, action) {
      if (!current(operation)) return false;
      if (error?.status === 401 || error?.kind === 'auth') {
        generation++;
        activeAbort?.abort();
        clearPrivate({ connected: false, notice: 'Your sign-in session ended. Account pantry data was cleared from this page.' });
        return false;
      }
      if (error?.code === 'pantry_conflict') {
        publish({ ...state, busy: false, stale: true, preview: null, error: null,
          notice: 'The account pantry changed elsewhere. Reload it before editing or saving again.' });
        return false;
      }
      if (error?.status === 409 || ['recipe_conflict', 'recipes_conflict', 'meal_context_changed'].includes(error?.code)) {
        publish({ ...state, busy: false, mealContextStale: true, candidates: null, mealRanking: null, mealClarification: null,
          recipePreview: null, mealError: null,
          notice: 'Saved meal context changed elsewhere. Reload the pantry, preferences, and recipes before reviewing candidates.' });
        return false;
      }
      if (error instanceof Error && /response is not valid|candidates were not valid/.test(error.message)) {
        if (action === 'meal-context' || action === 'recipe-save' || action === 'candidates' || action === 'meal-ranking') {
          publish({ ...state, busy: false, mealContextStale: true, candidates: null, mealRanking: null, mealClarification: null,
            recipePreview: null, mealError: 'The account meal response was invalid. Reload the meal context before continuing.',
            notice: 'Saving and matching are paused until the account meal context is reloaded.' });
          return false;
        }
        publish({ ...state, busy: false, stale: true, preview: null, error: 'The account pantry response was invalid. Reload it before continuing.',
          notice: 'Saving is paused until a fresh account pantry is loaded.' });
        return false;
      }
      if (action === 'meal-ranking') {
        publish({ ...state, busy: false, mealRanking: null,
          mealError: 'AI ranking could not be completed. Your deterministic meal candidates remain available; try again later.',
          notice: null });
        return false;
      }
      const message = action === 'load'
        ? 'The account pantry could not be loaded. Try again.'
        : action === 'save'
          ? 'The account pantry could not be saved. Your confirmed preview remains available to retry or cancel.'
          : action === 'meal-context'
            ? 'The account meal context could not be loaded. Try again.'
            : action === 'recipe-save'
              ? 'The recipe library could not be saved. Your confirmed preview remains available to retry or cancel.'
              : 'Meal candidates could not be loaded. Reload the account context and try again.';
      if (action === 'meal-context' || action === 'recipe-save' || action === 'candidates' || action === 'meal-ranking') {
        publish({ ...state, busy: false, mealError: message, mealClarification: null,
          candidates: null, mealRanking: null, notice: null });
        return false;
      }
      publish({ ...state, busy: false, error: message, notice: null });
      return false;
    }

    async function load() {
      if (dead || !state.connected || !apiClient || state.busy) return false;
      const operation = begin();
      publish({ ...state, busy: true, error: null, notice: 'Loading the account pantry…' });
      try {
        if (!await freshSession(operation)) return false;
        const response = await apiClient.getPantry({ signal: operation.signal });
        if (!current(operation)) return false;
        const snapshot = validateSnapshot(response);
        publish({ ...state, busy: false, snapshot, draft: copyIngredients(snapshot.ingredients), preview: null,
          stale: false, error: null, mealContextStale: !!state.mealContext,
          candidates: null, mealRanking: null, mealClarification: null, mealError: null,
          notice: `Account pantry loaded · revision ${snapshot.revision}.` });
        return true;
      } catch (error) {
        return fail(operation, error, 'load');
      }
    }

    function setDraft(ingredients) {
      if (dead || !state.connected || !state.snapshot || state.busy || state.stale) return false;
      try {
        const draft = copyIngredients(ingredients);
        const sameAsSaved = JSON.stringify(draft) === JSON.stringify(state.snapshot.ingredients);
      publish({ ...state, draft, preview: null, error: null, candidates: null, mealRanking: null, mealClarification: null,
          mealError: sameAsSaved ? null : 'Save pantry draft edits or reload to cancel them before requesting meal candidates.',
          notice: 'Draft updated. Review it before saving.' });
        return true;
      } catch (error) {
        publish({ ...state, error: error.message || 'Check the pantry item names and try again.', preview: null, notice: null });
        return false;
      }
    }

    function addIngredient(name) {
      if (state.draft.length >= MAX_INGREDIENTS) {
        publish({ ...state, error: `The account pantry limit is ${MAX_INGREDIENTS} items.`, preview: null, notice: null });
        return false;
      }
      if (!validName(name)) {
        publish({ ...state, error: 'Enter a name of 1–100 characters without leading/trailing spaces or control characters.', preview: null, notice: null });
        return false;
      }
      return setDraft([...state.draft, { id: idFactory(), name }]);
    }

    function preview() {
      if (dead || !state.connected || !state.snapshot || state.busy || state.stale) return false;
      try {
        const ingredients = copyIngredients(state.draft);
        const frozenItems = ingredients.map(item => Object.freeze({ ...item }));
        const candidate = Object.freeze({ expectedRevision: state.snapshot.revision, ingredients: Object.freeze(frozenItems) });
        publish({ ...state, preview: candidate, error: null, notice: 'Review every account pantry item before confirming the save.' });
        return true;
      } catch (error) {
        publish({ ...state, preview: null, error: error.message || 'Check the pantry items and try again.', notice: null });
        return false;
      }
    }

    function cancelPreview() {
      if (dead || state.busy || !state.preview) return false;
      publish({ ...state, preview: null, error: null, notice: 'Preview canceled. The account pantry was not changed.' });
      return true;
    }

    async function confirmSave({ confirmed } = {}) {
      if (dead || confirmed !== true || !state.connected || !state.snapshot || !state.preview || state.busy || state.stale) return false;
      const candidate = state.preview;
      if (candidate.expectedRevision !== state.snapshot.revision) return false;
      const operation = begin();
      publish({ ...state, busy: true, error: null, notice: 'Saving the confirmed account pantry…' });
      try {
        if (!await freshSession(operation)) return false;
        const response = await apiClient.putPantry(candidate.expectedRevision,
          candidate.ingredients.map(item => ({ ...item })), { signal: operation.signal });
        if (!current(operation)) return false;
        const saved = validateSnapshot(response);
        if (saved.revision <= candidate.expectedRevision || JSON.stringify(saved.ingredients) !== JSON.stringify(candidate.ingredients)) {
          throw new Error('The saved account pantry response is not valid.');
        }
        publish({ ...state, busy: false, snapshot: saved, draft: copyIngredients(saved.ingredients), preview: null,
          stale: false, error: null, mealContextStale: !!state.mealContext,
          candidates: null, mealRanking: null, mealClarification: null, mealError: null,
          notice: `Account pantry saved · revision ${saved.revision}.` });
        return true;
      } catch (error) {
        return fail(operation, error, 'save');
      }
    }

    async function loadMealContext() {
      if (dead || !state.connected || !apiClient || state.busy || typeof apiClient.getPreferences !== 'function' ||
          typeof apiClient.getRecipes !== 'function') return false;
      const operation = begin();
      publish({ ...state, busy: true, mealError: null, candidates: null, mealRanking: null, mealClarification: null,
        notice: 'Loading account pantry, meal preferences, and recipes…' });
      try {
        if (!await freshSession(operation)) return false;
        const [pantryResponse, preferencesResponse, recipeResponse] = await Promise.all([
          apiClient.getPantry({ signal: operation.signal }),
          apiClient.getPreferences({ signal: operation.signal }),
          apiClient.getRecipes({ signal: operation.signal }),
        ]);
        if (!current(operation)) return false;
        const snapshot = validateSnapshot(pantryResponse);
        const mealPreferences = validateMealPreferences(preferencesResponse);
        const recipesSnapshot = validateRecipesSnapshot(recipeResponse);
        publish({ ...state, busy: false, snapshot, draft: copyIngredients(snapshot.ingredients), preview: null,
          stale: false, mealContext: { pantryRevision: snapshot.revision, preferences: mealPreferences },
          mealContextStale: false, recipesSnapshot, recipeDraft: copyRecipes(recipesSnapshot.recipes),
          recipePreview: null, editingRecipeId: null, candidates: null, mealRanking: null, mealClarification: null, mealError: null,
          error: null, notice: `Account meal context loaded · pantry ${snapshot.revision}, preferences ${mealPreferences.revision}, recipes ${recipesSnapshot.revision}.` });
        return true;
      } catch (error) {
        return fail(operation, error, 'meal-context');
      }
    }

    function setRecipeDraft(recipes) {
      if (dead || !state.connected || !state.recipesSnapshot || state.busy || state.mealContextStale) return false;
      try {
        const recipeDraft = copyRecipes(recipes);
        publish({ ...state, recipeDraft, recipePreview: null, candidates: null, mealRanking: null, mealClarification: null,
          mealError: null, notice: 'Recipe draft updated. Review it before saving.' });
        return true;
      } catch (error) {
        publish({ ...state, mealError: error.message || 'Check the recipe details and try again.', recipePreview: null,
          candidates: null, mealRanking: null, notice: null });
        return false;
      }
    }

    function upsertRecipe(recipe) {
      if (dead || !state.snapshot || !state.recipesSnapshot || state.busy || state.mealContextStale) return false;
      const pantryById = new Map(state.snapshot.ingredients.map(item => [item.id, item]));
      if (!recipe || typeof recipe !== 'object' || !validText(recipe.name, 120) ||
          !(recipe.cuisine === null || recipe.cuisine === '' || validText(recipe.cuisine, 80)) ||
          !Array.isArray(recipe.ingredientIds) || recipe.ingredientIds.length < 1 || recipe.ingredientIds.length > MAX_RECIPE_INGREDIENTS ||
          new Set(recipe.ingredientIds).size !== recipe.ingredientIds.length ||
          recipe.ingredientIds.some(id => typeof id !== 'string' || !pantryById.has(id)) ||
          !Array.isArray(recipe.dietaryTags) || recipe.dietaryTags.length > MAX_DIETARY_TAGS ||
          recipe.dietaryTags.some(tag => !validText(tag, 100))) {
        publish({ ...state, mealError: 'Choose a name and one or more ingredients from the loaded account pantry. Optional tags are unverified notes.', notice: null });
        return false;
      }
      const id = recipe.id || idFactory();
      const entry = { id, name: recipe.name, ingredients: recipe.ingredientIds.map(ingredientId => ({ ...pantryById.get(ingredientId) })),
        cuisine: recipe.cuisine || null, dietary_tags: [...recipe.dietaryTags] };
      const next = state.recipeDraft.filter(item => item.id !== id);
      next.push(entry);
      if (!setRecipeDraft(next)) return false;
      publish({ ...state, recipeDraft: copyRecipes(next), editingRecipeId: null, recipePreview: null,
        mealError: null, notice: 'Recipe added to this page draft. Review the recipe library before saving.' });
      return true;
    }

    function removeRecipe(id) {
      if (dead || !state.recipesSnapshot || state.busy || state.mealContextStale || typeof id !== 'string') return false;
      const next = state.recipeDraft.filter(recipe => recipe.id !== id);
      if (next.length === state.recipeDraft.length) return false;
      if (!setRecipeDraft(next)) return false;
      if (state.editingRecipeId === id) publish({ ...state, editingRecipeId: null });
      return true;
    }

    function editRecipe(id) {
      if (dead || state.busy || state.mealContextStale || !state.recipeDraft.some(recipe => recipe.id === id)) return false;
      publish({ ...state, editingRecipeId: id, recipePreview: null, mealError: null,
        notice: 'Edit the selected recipe in the page draft, then review the complete recipe library before saving.' });
      return true;
    }

    function cancelRecipeEdit() {
      if (dead || state.busy || !state.editingRecipeId) return false;
      publish({ ...state, editingRecipeId: null, mealError: null,
        notice: 'Recipe editing canceled. The recipe library draft was not changed.' });
      return true;
    }

    function previewRecipes() {
      if (dead || !state.connected || !state.recipesSnapshot || state.busy || state.mealContextStale) return false;
      try {
        const recipes = copyRecipes(state.recipeDraft).map(recipe => Object.freeze({ ...recipe,
          ingredients: Object.freeze(recipe.ingredients.map(item => Object.freeze({ ...item }))),
          dietary_tags: Object.freeze([...recipe.dietary_tags]) }));
        const preview = Object.freeze({ expectedRevision: state.recipesSnapshot.revision, recipes: Object.freeze(recipes) });
        publish({ ...state, recipePreview: preview, candidates: null, mealRanking: null, mealClarification: null, mealError: null,
          notice: 'Review each user-entered recipe and ingredient before confirming the save.' });
        return true;
      } catch (error) {
        publish({ ...state, recipePreview: null, mealError: error.message || 'Check the recipes and try again.', notice: null });
        return false;
      }
    }

    function cancelRecipePreview() {
      if (dead || state.busy || !state.recipePreview) return false;
      publish({ ...state, recipePreview: null, mealError: null, notice: 'Recipe preview canceled. The account recipe library was not changed.' });
      return true;
    }

    async function confirmRecipeSave({ confirmed } = {}) {
      if (dead || confirmed !== true || !state.connected || !state.recipesSnapshot || !state.recipePreview ||
          state.busy || state.mealContextStale || state.recipePreview.expectedRevision !== state.recipesSnapshot.revision) return false;
      const preview = state.recipePreview;
      const operation = begin();
      publish({ ...state, busy: true, mealError: null, notice: 'Saving the confirmed recipe library…' });
      try {
        if (!await freshSession(operation)) return false;
        const response = await apiClient.putRecipes(preview.expectedRevision, preview.recipes.map(recipe => ({
          ...recipe, ingredients: recipe.ingredients.map(item => ({ ...item })), dietary_tags: [...recipe.dietary_tags],
        })), { signal: operation.signal });
        if (!current(operation)) return false;
        const saved = validateRecipesSnapshot(response);
        if (saved.revision <= preview.expectedRevision || JSON.stringify(saved.recipes) !== JSON.stringify(preview.recipes)) {
          throw new Error('The saved recipe response is not valid. Reload it before continuing.');
        }
        const pantryRevision = state.snapshot?.revision;
        const preferenceRevision = state.mealContext?.preferences?.revision;
        publish({ ...state, busy: false, recipesSnapshot: saved, recipeDraft: copyRecipes(saved.recipes),
          recipePreview: null, editingRecipeId: null, mealContext: state.mealContext && pantryRevision !== undefined
            ? { pantryRevision, preferences: state.mealContext.preferences } : state.mealContext,
          candidates: null, mealRanking: null, mealClarification: null, mealError: null,
          notice: `Recipe library saved · revision ${saved.revision}${preferenceRevision !== undefined ? ` · preferences ${preferenceRevision}` : ''}.` });
        return true;
      } catch (error) { return fail(operation, error, 'recipe-save'); }
    }

    async function requestMealCandidates() {
      const mealContext = state.mealContext;
      const recipesSnapshot = state.recipesSnapshot;
      const pantrySnapshot = state.snapshot;
      if (dead || !state.connected || !mealContext || !recipesSnapshot || !pantrySnapshot || state.busy || state.mealContextStale) return false;
      if (state.preview || !pantryDraftMatchesSnapshot(state)) {
        publish({ ...state, candidates: null, mealRanking: null, mealClarification: null,
          mealError: 'Save pantry draft edits or reload to cancel them before requesting meal candidates.', notice: null });
        return false;
      }
      if (state.recipePreview || !recipesEqual(state.recipeDraft, recipesSnapshot.recipes)) {
        publish({ ...state, candidates: null, mealRanking: null, mealClarification: null, mealError: 'Save or cancel recipe draft changes before requesting candidates.', notice: null });
        return false;
      }
      if (!pantrySnapshot.ingredients.length) {
        publish({ ...state, candidates: null, mealRanking: null, mealClarification: 'What ingredients are available for this meal? No pantry is assumed.', mealError: null,
          notice: 'Clarification needed · no meal candidates were returned.' });
        return true;
      }
      if (!recipesSnapshot.recipes.length) {
        publish({ ...state, candidates: null, mealRanking: null, mealClarification: 'No user-entered recipe notes are saved. Add recipes to review possible matches.', mealError: null,
          notice: 'Clarification needed · no meal candidates were returned.' });
        return true;
      }
      const operation = begin();
      publish({ ...state, busy: true, candidates: null, mealRanking: null, mealClarification: null, mealError: null,
        notice: 'Checking saved recipe notes against the loaded account revisions…' });
      try {
        if (!await freshSession(operation)) return false;
        const response = await apiClient.getMealCandidates({ pantryRevision: mealContext.pantryRevision,
          preferencesRevision: mealContext.preferences.revision, recipeRevision: recipesSnapshot.revision,
          signal: operation.signal });
        if (!current(operation)) return false;
        const result = validateCandidates(response, { pantryRevision: mealContext.pantryRevision,
          preferencesRevision: mealContext.preferences.revision, recipeRevision: recipesSnapshot.revision });
        if (result.type === 'clarification') {
          publish({ ...state, busy: false, candidates: null, mealRanking: null, mealClarification: result.question, mealError: null,
            notice: 'Clarification needed · no meal candidates were returned.' });
        } else {
          publish({ ...state, busy: false, candidates: result, mealRanking: null, mealClarification: null, mealError: null,
            notice: `Read-only meal candidates loaded · pantry ${result.pantry_revision}, preferences ${result.preferences_revision}, recipes ${result.recipe_revision}.` });
        }
        return true;
      } catch (error) { return fail(operation, error, 'candidates'); }
    }

    async function requestMealRanking({ shareMealContextWithAI } = {}) {
      const mealContext = state.mealContext;
      const recipesSnapshot = state.recipesSnapshot;
      const pantrySnapshot = state.snapshot;
      const currentCandidates = state.candidates;
      if (dead || !state.connected || !mealContext || !recipesSnapshot || !pantrySnapshot || state.busy || state.mealContextStale) return false;
      if (shareMealContextWithAI !== true) {
        publish({ ...state, mealError: 'Review the sharing details and check the optional box before asking AI to rank candidates.', notice: null });
        return false;
      }
      if (!currentCandidates || currentCandidates.type !== 'recommendations' || currentCandidates.candidates.length === 0) {
        publish({ ...state, mealRanking: null, mealClarification: 'Find current deterministic meal candidates first. AI ranking is unavailable when clarification is needed.', mealError: null,
          notice: 'Clarification needed · no AI request was made.' });
        return true;
      }
      if (mealContext.preferences.meal.allergies.length > 0) {
        publish({ ...state, mealRanking: null, mealClarification: 'Saved allergy notes require careful label and cross-contact review. No AI ranking request was made, and recipe notes are not an allergy safety check.', mealError: null,
          notice: 'Clarification needed · no AI request was made.' });
        return true;
      }
      if (state.preview || !pantryDraftMatchesSnapshot(state) || state.recipePreview ||
          !recipesEqual(state.recipeDraft, recipesSnapshot.recipes)) {
        publish({ ...state, candidates: null, mealRanking: null, mealClarification: null,
          mealError: 'Save or cancel pantry and recipe draft changes before asking AI to rank candidates.', notice: null });
        return false;
      }
      const operation = begin();
      activeMealRankingOperation = operation;
      publish({ ...state, busy: true, mealRanking: null, mealClarification: null, mealError: null,
        notice: 'Sending only the current eligible recipe details for an AI ranking…' });
      try {
        if (!await freshSession(operation)) return false;
        const revisions = { pantryRevision: mealContext.pantryRevision,
          preferencesRevision: mealContext.preferences.revision, recipeRevision: recipesSnapshot.revision };
        const response = await apiClient.rankMealCandidates({ ...revisions,
          sourceCandidates: currentCandidates.candidates.map(candidate => ({ ...candidate,
            ingredients: candidate.ingredients.map(ingredient => ({ ...ingredient })),
            dietary_tags: [...candidate.dietary_tags] })),
          shareMealContextWithAI: true, signal: operation.signal });
        if (!current(operation)) return false;
        const result = validateCandidates(response, revisions);
        if (result.type === 'clarification') {
          publish({ ...state, busy: false, candidates: null, mealRanking: null, mealClarification: result.question,
            mealError: null, notice: 'Clarification needed · no ranked candidates were returned.' });
          return true;
        }
        const originals = new Map(currentCandidates.candidates.map(candidate => [candidate.id, candidate]));
        if (result.type !== 'ranking' || result.candidates.length !== originals.size ||
            result.candidates.some(candidate => !originals.has(candidate.id) ||
              !sameMealCandidate(candidate, originals.get(candidate.id)))) {
          throw new Error('Meal candidates were not valid. Reload the account context before continuing.');
        }
        publish({ ...state, busy: false, mealRanking: result, mealClarification: null, mealError: null,
          notice: 'AI reordered only the current eligible candidates. It did not add recipe facts or assess allergy safety.' });
        return true;
      } catch (error) { return fail(operation, error, 'meal-ranking'); }
      finally { if (activeMealRankingOperation === operation) activeMealRankingOperation = null; }
    }

    function clearMealResults() {
      if (dead) return false;
      let cancelledRanking = false;
      if (activeMealRankingOperation) {
        cancelledRanking = true;
        activeMealRankingOperation = null;
        generation++;
        activeAbort?.abort();
        activeAbort = null;
      }
      if (!cancelledRanking && !state.candidates && !state.mealRanking && !state.mealClarification) return true;
      publish({ ...state, busy: false, candidates: null, mealRanking: null, mealClarification: null, mealError: null,
        notice: 'Meal results cleared because the recipe or pantry details are being edited.' });
      return true;
    }

    function destroy() {
      if (dead) return;
      dead = true;
      generation++;
      activeAbort?.abort();
      activeMealRankingOperation = null;
      state = { connected: false, busy: false, snapshot: null, draft: [], preview: null, stale: false,
        mealContext: null, mealContextStale: false, recipesSnapshot: null, recipeDraft: [], recipePreview: null,
        editingRecipeId: null, candidates: null, mealRanking: null, mealClarification: null, mealError: null,
        error: null, notice: 'Sign-in is unavailable. Account pantry data was cleared from this page.' };
      onState(state);
    }

    return Object.freeze({ getState: () => state, load, setDraft, addIngredient, preview, cancelPreview, confirmSave,
      loadMealContext, setRecipeDraft, upsertRecipe, removeRecipe, editRecipe, cancelRecipeEdit, previewRecipes,
      cancelRecipePreview, confirmRecipeSave, requestMealCandidates, requestMealRanking, clearMealResults, destroy });
  }

  function initialize() {
    const panel = document.getElementById('account-panel');
    if (!panel || panel.dataset.initialized) return;
    panel.dataset.initialized = 'true';
    const $ = id => document.getElementById(id);
    const availability = $('availability');
    const loadButton = $('load');
    const reloadButton = $('reload');
    const editor = $('editor');
    const status = $('status');
    const error = $('error');
    const reviewError = $('review-error');
    const validation = $('validation');
    const list = $('ingredient-list');
    const dialog = $('review-dialog');
    const reviewList = $('review-list');
    const mealSection = $('recipe-section');
    const recipeList = $('recipe-list');
    const recipeIngredients = $('recipe-ingredients');
    const recipeEditor = $('recipe-editor');
    const recipeDialog = $('recipe-review-dialog');
    const recipeReviewList = $('recipe-review-list');
    const hasRecipeUI = !!mealSection;
    let controller = null;
    let renderedSnapshot = null;
    let renderedRecipeRevision = null;
    let renderedEditingRecipeId = null;
    let renderedCandidates = null;
    let renderedMealRanking = null;

    function clearForm() {
      $('ingredient-name').value = '';
      list.replaceChildren();
      reviewList.replaceChildren();
      validation.textContent = '';
      reviewError.textContent = '';
      reviewError.hidden = true;
      if (hasRecipeUI) {
        clearRecipeForm();
        recipeList.replaceChildren();
        recipeIngredients.replaceChildren();
        recipeReviewList.replaceChildren();
        $('candidate-list').replaceChildren();
        $('candidate-provenance').textContent = '';
        $('clarification').textContent = '';
        $('candidate-results').hidden = true;
        $('share-meal-context-with-ai').checked = false;
        if (recipeDialog.open) recipeDialog.close();
      }
      if (dialog.open) dialog.close();
      renderedSnapshot = null;
      renderedRecipeRevision = null;
      renderedEditingRecipeId = null;
      renderedCandidates = null;
      renderedMealRanking = null;
    }

    function clearRecipeForm() {
      if (!hasRecipeUI) return;
      $('recipe-name').value = '';
      $('recipe-cuisine').value = '';
      $('recipe-tags').value = '';
      recipeIngredients.replaceChildren();
      $('recipe-form-legend').textContent = 'Add a recipe note';
      $('save-recipe-draft').textContent = 'Add recipe to draft';
      $('cancel-recipe-edit').hidden = true;
    }

    function renderIngredients(state) {
      list.replaceChildren();
      if (!state.snapshot) return;
      for (const [index, ingredient] of state.draft.entries()) {
        const row = document.createElement('li');
        const label = document.createElement('label');
        const input = document.createElement('input');
        const remove = document.createElement('button');
        const inputId = `ingredient-${index}`;
        label.htmlFor = inputId;
        label.textContent = `Pantry item ${index + 1}`;
        input.id = inputId;
        input.type = 'text';
        input.maxLength = MAX_NAME_LENGTH;
        input.value = ingredient.name;
        input.autocomplete = 'off';
        input.disabled = state.busy || state.stale || !!state.preview;
        input.addEventListener('change', () => {
          const next = controller.getState().draft.map(item => ({ ...item }));
          next[index] = { ...next[index], name: input.value.trim() };
          controller.setDraft(next);
        });
        remove.type = 'button';
        remove.textContent = `Remove ${ingredient.name}`;
        remove.disabled = state.busy || state.stale || !!state.preview;
        remove.addEventListener('click', () => {
          const next = controller.getState().draft.filter((_, itemIndex) => itemIndex !== index);
          controller.setDraft(next);
        });
        row.append(label, input, remove);
        list.append(row);
      }
    }

    function renderRecipeEditor(state) {
      const recipe = state.editingRecipeId ? state.recipeDraft.find(item => item.id === state.editingRecipeId) : null;
      if (state.editingRecipeId !== renderedEditingRecipeId) {
        $('recipe-name').value = recipe?.name || '';
        $('recipe-cuisine').value = recipe?.cuisine || '';
        $('recipe-tags').value = recipe?.dietary_tags.join('\n') || '';
        $('recipe-form-legend').textContent = recipe ? 'Edit recipe note' : 'Add a recipe note';
        $('save-recipe-draft').textContent = recipe ? 'Update recipe draft' : 'Add recipe to draft';
        $('cancel-recipe-edit').hidden = !recipe;
        renderedEditingRecipeId = state.editingRecipeId;
      }
      const selected = new Set(recipe?.ingredients.map(item => item.id) || []);
      recipeIngredients.replaceChildren();
      for (const [index, ingredient] of (state.snapshot?.ingredients || []).entries()) {
        const row = document.createElement('li');
        const label = document.createElement('label');
        const input = document.createElement('input');
        const text = document.createElement('span');
        input.type = 'checkbox';
        input.value = ingredient.id;
        input.id = `recipe-ingredient-${index}`;
        input.checked = selected.has(ingredient.id);
        text.textContent = ingredient.name;
        label.htmlFor = input.id;
        label.append(input, text);
        row.append(label);
        recipeIngredients.append(row);
      }
      recipeEditor.querySelectorAll('input, textarea, button').forEach(control => {
        control.disabled = state.busy || state.mealContextStale || !state.recipesSnapshot || !!state.recipePreview;
      });
      $('cancel-recipe-edit').disabled = state.busy || !state.editingRecipeId;

      recipeList.replaceChildren();
      for (const item of state.recipeDraft || []) {
        const row = document.createElement('li');
        const heading = document.createElement('strong');
        const ingredientLine = document.createElement('p');
        const tagLine = document.createElement('p');
        const actions = document.createElement('div');
        const edit = document.createElement('button');
        const remove = document.createElement('button');
        heading.textContent = item.name;
        ingredientLine.textContent = `Ingredients: ${item.ingredients.map(ingredient => ingredient.name).join(', ')}${item.cuisine ? ` · Cuisine note: ${item.cuisine}` : ''}`;
        tagLine.textContent = `User-entered tags (unverified): ${item.dietary_tags.join(', ') || 'None'}`;
        edit.type = remove.type = 'button';
        edit.textContent = 'Edit draft';
        edit.disabled = state.busy || state.mealContextStale || !!state.recipePreview;
        edit.addEventListener('click', () => controller?.editRecipe(item.id));
        remove.textContent = `Remove ${item.name}`;
        remove.disabled = state.busy || state.mealContextStale || !!state.recipePreview;
        remove.addEventListener('click', () => controller?.removeRecipe(item.id));
        actions.className = 'actions';
        actions.append(edit, remove);
        row.append(heading, ingredientLine, tagLine, actions);
        recipeList.append(row);
      }

      $('review-recipes').disabled = state.busy || state.mealContextStale || !state.recipesSnapshot;
      $('find-meals').disabled = state.busy || state.mealContextStale || !state.mealContext || !state.recipesSnapshot ||
        state.preview !== null || !pantryDraftMatchesSnapshot(state) ||
        !!state.recipePreview || !recipesEqual(state.recipeDraft, state.recipesSnapshot.recipes);
      recipeReviewList.replaceChildren();
      if (state.recipePreview) {
        const revision = document.createElement('li');
        revision.textContent = `Expected recipe library revision: ${state.recipePreview.expectedRevision}`;
        recipeReviewList.append(revision);
        if (!state.recipePreview.recipes.length) {
          const empty = document.createElement('li');
          empty.textContent = 'Recipe library will be empty.';
          recipeReviewList.append(empty);
        }
        for (const entry of state.recipePreview.recipes) {
          const line = document.createElement('li');
          line.textContent = `${entry.name} · Ingredients: ${entry.ingredients.map(ingredient => ingredient.name).join(', ')} · Cuisine note: ${entry.cuisine || 'None'} · Unverified tags: ${entry.dietary_tags.join(', ') || 'None'}`;
          recipeReviewList.append(line);
        }
      }
      $('confirm-recipe-save').disabled = state.busy || state.mealContextStale || !state.recipePreview || !state.connected;
      $('cancel-recipe-review').disabled = state.busy;
      if (!state.recipePreview && recipeDialog.open) recipeDialog.close();

      const candidateList = $('candidate-list');
      candidateList.replaceChildren();
      if (state.candidates !== renderedCandidates || state.mealRanking !== renderedMealRanking) {
        $('share-meal-context-with-ai').checked = false;
        renderedCandidates = state.candidates;
        renderedMealRanking = state.mealRanking;
      }
      const clarification = $('clarification');
      clarification.hidden = !state.mealClarification;
      clarification.textContent = state.mealClarification || '';
      const displayedCandidates = state.mealRanking?.type === 'ranking' ? state.mealRanking : state.candidates;
      if (displayedCandidates?.type === 'recommendations' || displayedCandidates?.type === 'ranking') {
        for (const candidate of displayedCandidates.candidates) {
          const row = document.createElement('li');
          const heading = document.createElement('strong');
          const ingredients = document.createElement('p');
          const notes = document.createElement('p');
          heading.textContent = candidate.name;
          ingredients.textContent = `Saved recipe ingredients: ${candidate.ingredients.map(ingredient => ingredient.name).join(', ')}`;
          notes.textContent = `Cuisine note: ${candidate.cuisine || 'None'} · User-entered tags (unverified): ${candidate.dietary_tags.join(', ') || 'None'}`;
          row.append(heading, ingredients, notes);
          candidateList.append(row);
        }
        $('candidate-provenance').textContent = state.mealRanking
          ? 'AI reordered this exact set of current candidates. Names, ingredients, cuisine, and unverified tags are unchanged; no AI explanation or new recipe fact is shown.'
          : `Source notes: ${state.candidates.provenance}`;
      } else $('candidate-provenance').textContent = '';
      $('candidate-results').hidden = !state.mealClarification && !state.candidates;
      const hasRankableCandidates = state.candidates?.type === 'recommendations' &&
        state.candidates.candidates.length > 0 && state.mealContext?.preferences?.meal?.allergies?.length === 0;
      $('meal-ranking-controls').hidden = !hasRankableCandidates;
      $('share-meal-context-with-ai').disabled = state.busy || state.mealContextStale || !hasRankableCandidates;
      $('rank-meals').disabled = state.busy || state.mealContextStale || !hasRankableCandidates ||
        !$('share-meal-context-with-ai').checked;
    }

    function render(state) {
      availability.hidden = state.connected;
      if (!state.connected) availability.textContent = state.notice || 'Sign-in is not configured here. No account request has been made.';
      panel.hidden = !state.connected;
      status.textContent = state.notice || '';
      error.hidden = !state.error || !!state.preview;
      error.textContent = state.error || '';
      reviewError.hidden = !state.error || !state.preview;
      reviewError.textContent = state.error || '';
      if (!state.snapshot && renderedSnapshot !== null) clearForm();
      if (hasRecipeUI && !state.recipesSnapshot && renderedRecipeRevision !== null) {
        clearRecipeForm();
        recipeList.replaceChildren();
        recipeReviewList.replaceChildren();
        $('candidate-list').replaceChildren();
        $('candidate-provenance').textContent = '';
        $('clarification').textContent = '';
        $('candidate-results').hidden = true;
        $('share-meal-context-with-ai').checked = false;
        if (recipeDialog.open) recipeDialog.close();
        renderedRecipeRevision = null;
        renderedEditingRecipeId = null;
      }
      loadButton.hidden = !!state.snapshot;
      loadButton.disabled = state.busy || !state.connected;
      reloadButton.hidden = !state.stale;
      reloadButton.disabled = state.busy || !state.connected;
      editor.hidden = !state.snapshot;
      const locked = state.busy || state.stale || !state.connected || !!state.preview;
      editor.querySelectorAll('input, button').forEach(control => { control.disabled = locked; });
      $('review').disabled = state.busy || state.stale || !state.connected || !state.snapshot;
      $('ingredient-name').disabled = state.busy || state.stale || !!state.preview || !state.connected || !state.snapshot || state.draft.length >= MAX_INGREDIENTS;
      if (state.snapshot && state.snapshot !== renderedSnapshot) renderedSnapshot = state.snapshot;
      renderIngredients(state);
      if (hasRecipeUI) {
        $('load-meal-context').disabled = state.busy || !state.connected;
        $('load-meal-context').textContent = state.mealContextStale ? 'Reload meal context and recipes' : 'Load meal context and recipes';
        mealSection.hidden = !state.recipesSnapshot;
        $('meal-status').textContent = state.mealContext ? (state.notice || '') : '';
        $('meal-error').hidden = !state.mealError;
        $('meal-error').textContent = state.mealError || '';
        recipeEditor.hidden = !state.recipesSnapshot;
        if (state.recipesSnapshot) {
          renderedRecipeRevision = state.recipesSnapshot.revision;
          renderRecipeEditor(state);
        }
      }
      if (state.preview) {
        reviewList.replaceChildren();
        const heading = document.createElement('li');
        heading.textContent = `Expected account revision: ${state.preview.expectedRevision}`;
        reviewList.append(heading);
        if (state.preview.ingredients.length === 0) {
          const empty = document.createElement('li');
          empty.textContent = 'Pantry will be empty.';
          reviewList.append(empty);
        }
        for (const item of state.preview.ingredients) {
          const li = document.createElement('li');
          li.textContent = item.name;
          reviewList.append(li);
        }
      } else reviewList.replaceChildren();
      $('add-ingredient').disabled = locked;
      $('review').disabled = locked;
      $('confirm-save').disabled = state.busy || state.stale || !state.preview || !state.connected;
      $('cancel-review').disabled = state.busy;
      if (!state.preview && dialog.open) dialog.close();
    }

    function connect() {
      controller?.destroy();
      controller = null;
      clearForm();
      status.textContent = '';
      error.hidden = true;
      error.textContent = '';
      editor.hidden = true;
      panel.hidden = true;
      const session = window.LifePlannerSessionProvider;
      const api = window.LifePlannerApiClient;
      if (!session || typeof session.getAccessToken !== 'function' || !api || typeof api.createApiClient !== 'function') {
        availability.hidden = false;
        availability.textContent = 'Sign-in is not configured here. No account request has been made.';
        return;
      }
      try {
        const client = api.createApiClient({ getAccessToken: () => session.getAccessToken(),
          baseUrl: typeof session.apiBaseUrl === 'string' ? session.apiBaseUrl : '/' });
        controller = createController({ apiClient: client, getAccessToken: () => session.getAccessToken(), onState: render });
        render(controller.getState());
      } catch {
        availability.hidden = false;
        availability.textContent = 'Sign-in could not be connected. No account request has been made.';
      }
    }

    loadButton.addEventListener('click', () => controller?.load().catch(() => {}));
    reloadButton.addEventListener('click', () => controller?.load().catch(() => {}));
    $('add-ingredient').addEventListener('click', () => {
      validation.textContent = '';
      const name = $('ingredient-name').value.trim();
      if (controller?.addIngredient(name)) $('ingredient-name').value = '';
    });
    $('ingredient-name').addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        $('add-ingredient').click();
      }
    });
    editor.addEventListener('submit', event => {
      event.preventDefault();
      validation.textContent = '';
      if (controller?.preview()) dialog.showModal();
    });
    $('cancel-review').addEventListener('click', () => {
      controller?.cancelPreview();
      dialog.close();
    });
    dialog.addEventListener('close', () => {
      if (controller?.getState().preview && !dialog.open) controller.cancelPreview();
    });
    $('confirm-save').addEventListener('click', async () => {
      if (!controller) return;
      const ok = await controller.confirmSave({ confirmed: true });
      if (ok && dialog.open) dialog.close();
    });
    if (hasRecipeUI) {
    $('load-meal-context').addEventListener('click', () => controller?.loadMealContext().catch(() => {}));
    recipeEditor.addEventListener('submit', event => {
      event.preventDefault();
      if (!controller) return;
      const state = controller.getState();
      const selected = [...recipeIngredients.querySelectorAll('input[type="checkbox"]:checked')].map(input => input.value);
      const editing = state.recipeDraft.find(recipe => recipe.id === state.editingRecipeId);
      const tags = $('recipe-tags').value.split(/\r?\n/).map(tag => tag.trim()).filter(Boolean);
      const ok = controller.upsertRecipe({ id: editing?.id, name: $('recipe-name').value.trim(),
        cuisine: $('recipe-cuisine').value.trim() || null, dietaryTags: tags, ingredientIds: selected });
      if (ok) { clearRecipeForm(); renderedEditingRecipeId = null; }
    });
    $('cancel-recipe-edit').addEventListener('click', () => {
      controller?.cancelRecipeEdit();
      clearRecipeForm();
      renderedEditingRecipeId = null;
    });
    $('review-recipes').addEventListener('click', () => {
      if (controller?.previewRecipes()) recipeDialog.showModal();
    });
    $('cancel-recipe-review').addEventListener('click', () => {
      controller?.cancelRecipePreview();
      recipeDialog.close();
    });
    recipeDialog.addEventListener('close', () => {
      if (controller?.getState().recipePreview && !recipeDialog.open) controller.cancelRecipePreview();
    });
    $('confirm-recipe-save').addEventListener('click', async () => {
      if (!controller) return;
      const ok = await controller.confirmRecipeSave({ confirmed: true });
      if (ok && recipeDialog.open) recipeDialog.close();
    });
    $('find-meals').addEventListener('click', () => controller?.requestMealCandidates().catch(() => {}));
    $('share-meal-context-with-ai').addEventListener('change', () => {
      if (controller) render(controller.getState());
    });
    editor.addEventListener('input', () => controller?.clearMealResults());
    recipeEditor.addEventListener('input', () => controller?.clearMealResults());
    $('rank-meals').addEventListener('click', () => {
      if (!controller) return;
      const consent = $('share-meal-context-with-ai').checked;
      $('share-meal-context-with-ai').checked = false;
      render(controller.getState());
      controller.requestMealRanking({ shareMealContextWithAI: consent }).catch(() => {});
    });
    }
    window.addEventListener('lifeplanner:session-changed', connect);
    connect();
  }

  return Object.freeze({ MAX_INGREDIENTS, MAX_NAME_LENGTH, createController, initialize, copyIngredients, validateSnapshot });
});
