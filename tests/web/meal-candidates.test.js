'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Pantry = require('../../apps/web/pantry-account.js');

const pantry = () => ({ revision: 2, ingredients: [
  { id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' }, { id: 'lime', name: 'Lime' },
] });
const preferences = (allergies = []) => ({ revision: 4,
  meal: { allergies, dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: ['Mexican'] },
  wardrobe: { preferred_colors: [], preferred_styles: [] } });
const recipe = () => ({ id: 'rice-bowl', name: 'Rice and beans', ingredients: [
  { id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' },
], cuisine: 'Mexican', dietary_tags: ['plant-based'] });
const candidates = () => ({ type: 'recommendations', pantry_revision: 2, preferences_revision: 4,
  recipe_revision: 1, recipe_source_revision: 1, candidates: [{ ...recipe(), recipe_revision: 1 }],
  provenance: 'Matched user-entered notes against loaded account revisions.' });

function fakeApi({ allergies = [], initialRecipes = [], candidateResponse = null } = {}) {
  let currentPantry = pantry();
  let currentPreferences = preferences(allergies);
  let currentRecipes = { revision: initialRecipes.length ? 1 : 0, recipes: structuredClone(initialRecipes) };
  let mealResult = candidateResponse || candidates();
  const calls = [];
  return {
    calls,
    setMealResult(value) { mealResult = value; },
    setAllergies(value) { currentPreferences = preferences(value); },
    async getPantry({ signal } = {}) {
      calls.push({ method: 'pantry', signal });
      if (signal?.aborted) throw new Error('aborted');
      return structuredClone(currentPantry);
    },
    async putPantry(expectedRevision, ingredients, { signal } = {}) {
      calls.push({ method: 'pantry-put', expectedRevision, signal });
      currentPantry = { revision: currentPantry.revision + 1, ingredients: structuredClone(ingredients) };
      return structuredClone(currentPantry);
    },
    async getPreferences({ signal } = {}) {
      calls.push({ method: 'preferences', signal });
      if (signal?.aborted) throw new Error('aborted');
      return structuredClone(currentPreferences);
    },
    async getRecipes({ signal } = {}) {
      calls.push({ method: 'recipes', signal });
      if (signal?.aborted) throw new Error('aborted');
      return structuredClone(currentRecipes);
    },
    async putRecipes(expectedRevision, recipes, { signal } = {}) {
      calls.push({ method: 'recipes-put', expectedRevision, recipes: structuredClone(recipes), signal });
      if (signal?.aborted) throw new Error('aborted');
      if (expectedRevision !== currentRecipes.revision) throw Object.assign(new Error('private stale detail'), { status: 409, code: 'recipe_conflict' });
      currentRecipes = { revision: currentRecipes.revision + 1, recipes: structuredClone(recipes) };
      return structuredClone(currentRecipes);
    },
    async getMealCandidates(options) {
      const { signal, ...revisionOnly } = options;
      calls.push({ method: 'meal-candidates', request: revisionOnly, signal });
      if (signal?.aborted) throw new Error('aborted');
      if (currentPreferences.meal.allergies.length) {
        return { type: 'clarification', question: 'Saved allergy notes need label and cross-contact review; no candidates were returned.',
          pantry_revision: 2, preferences_revision: currentPreferences.revision, recipe_revision: currentRecipes.revision,
          recipe_source_revision: currentRecipes.revision, candidates: [] };
      }
      return structuredClone(mealResult);
    },
  };
}

function controller(api, token = async () => 'temporary-account-token') {
  return Pantry.createController({ apiClient: api, getAccessToken: token,
    idFactory: (() => { let id = 0; return () => `recipe_${++id}`; })() });
}

test('recipes are page drafts until a revision-checked preview is separately confirmed', async () => {
  const api = fakeApi();
  const c = controller(api);
  assert.equal(api.calls.length, 0, 'constructing the controller makes no account request');
  assert.equal(await c.loadMealContext(), true);
  assert.deepEqual(api.calls.slice(0, 3).map(call => call.method), ['pantry', 'preferences', 'recipes']);
  assert.equal(c.getState().recipesSnapshot.revision, 0);
  assert.equal(c.upsertRecipe({ name: 'Rice bowl', cuisine: 'Mexican', dietaryTags: ['plant-based'], ingredientIds: ['rice', 'beans'] }), true);
  assert.equal(api.calls.filter(call => call.method === 'recipes-put').length, 0);
  const createdId = c.getState().recipeDraft[0].id;
  assert.equal(c.editRecipe(createdId), true);
  assert.equal(c.cancelRecipeEdit(), true);
  assert.equal(c.getState().recipeDraft[0].name, 'Rice bowl', 'canceling edit preserves the recipe draft');
  assert.equal(c.upsertRecipe({ id: createdId, name: 'Rice and beans', cuisine: null, dietaryTags: [], ingredientIds: ['rice', 'beans'] }), true);
  assert.equal(c.getState().recipeDraft[0].name, 'Rice and beans');
  assert.equal(c.removeRecipe(createdId), true);
  assert.equal(c.getState().recipeDraft.length, 0);
  assert.equal(c.upsertRecipe({ name: 'Rice and beans', cuisine: null, dietaryTags: [], ingredientIds: ['rice', 'beans'] }), true);
  assert.equal(c.previewRecipes(), true);
  assert.equal(c.getState().recipePreview.expectedRevision, 0);
  assert.equal(api.calls.filter(call => call.method === 'recipes-put').length, 0, 'preview is read-only');
  assert.equal(await c.confirmRecipeSave({ confirmed: false }), false);
  assert.equal(await c.confirmRecipeSave(), false);
  assert.equal(c.cancelRecipePreview(), true);
  assert.equal(api.calls.filter(call => call.method === 'recipes-put').length, 0, 'cancel performs no write');
  assert.equal(c.previewRecipes(), true);
  assert.equal(await c.confirmRecipeSave({ confirmed: true }), true);
  const write = api.calls.find(call => call.method === 'recipes-put');
  assert.equal(write.expectedRevision, 0);
  assert.deepEqual(write.recipes[0].ingredients, [{ id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' }]);
  assert.equal(c.getState().recipesSnapshot.revision, 1);
  assert.equal(c.getState().recipePreview, null);
});

test('matching uses only loaded revisions and renders clarification with zero candidates for allergy notes', async () => {
  const api = fakeApi({ initialRecipes: [recipe()] });
  const c = controller(api);
  await c.loadMealContext();
  assert.equal(await c.requestMealCandidates(), true);
  const request = api.calls.find(call => call.method === 'meal-candidates').request;
  assert.deepEqual(request, { pantryRevision: 2, preferencesRevision: 4, recipeRevision: 1 });
  assert.equal(c.getState().candidates.type, 'recommendations');
  assert.equal(c.getState().candidates.candidates[0].name, 'Rice and beans');

  api.setAllergies(['Peanuts']);
  assert.equal(await c.loadMealContext(), true);
  assert.equal(await c.requestMealCandidates(), true);
  assert.equal(c.getState().mealClarification.includes('allergy notes'), true);
  assert.equal(c.getState().candidates, null);
  assert.deepEqual(c.getState().candidates?.candidates || [], []);
});

test('unsaved pantry edits clear old results and block candidate requests until saved or reloaded', async () => {
  const api = fakeApi({ initialRecipes: [recipe()] });
  const c = controller(api);
  await c.loadMealContext();
  assert.equal(await c.requestMealCandidates(), true);
  const candidateCallsBeforeEdit = api.calls.filter(call => call.method === 'meal-candidates').length;
  assert.equal(c.addIngredient('Oats'), true);
  assert.equal(c.getState().candidates, null, 'old candidates are removed when pantry draft changes');
  assert.match(c.getState().mealError, /Save pantry draft edits or reload to cancel them/);
  assert.equal(await c.requestMealCandidates(), false);
  assert.equal(api.calls.filter(call => call.method === 'meal-candidates').length, candidateCallsBeforeEdit,
    'dirty pantry draft sends no candidate request');
  assert.equal(c.setDraft(c.getState().snapshot.ingredients), true, 'restoring the loaded facts cancels pantry draft edits');
  assert.equal(c.getState().mealError, null);
  assert.equal(await c.requestMealCandidates(), true);
  assert.equal(api.calls.filter(call => call.method === 'meal-candidates').length, candidateCallsBeforeEdit + 1);
});

test('missing pantry or recipe context asks for clarification without requesting candidates', async () => {
  const api = fakeApi();
  const c = controller(api);
  await c.loadMealContext();
  assert.match(c.getState().recipeDraft.length ? 'has-notes' : 'empty', /empty/);
  assert.equal(await c.requestMealCandidates(), true);
  assert.match(c.getState().mealClarification, /No user-entered recipe notes/);
  assert.equal(api.calls.some(call => call.method === 'meal-candidates'), false);
});

test('stale recipe or meal revisions lock matching until context reload', async () => {
  const api = fakeApi({ initialRecipes: [recipe()] });
  const c = controller(api);
  await c.loadMealContext();
  api.getMealCandidates = async options => {
    api.calls.push({ method: 'meal-candidates', request: { pantryRevision: options.pantryRevision,
      preferencesRevision: options.preferencesRevision, recipeRevision: options.recipeRevision } });
    throw Object.assign(new Error('private stale response detail'), { status: 409, code: 'meal_context_changed' });
  };
  assert.equal(await c.requestMealCandidates(), false);
  assert.equal(c.getState().mealContextStale, true);
  assert.equal(c.getState().candidates, null);
  assert.match(c.getState().notice, /Reload.*pantry.*preferences.*recipes/i);
  assert.equal(await c.requestMealCandidates(), false, 'stale context cannot be retried');
  api.getMealCandidates = async options => candidates();
  assert.equal(await c.loadMealContext(), true);
  assert.equal(c.getState().mealContextStale, false);
});

test('authorization failure and account teardown clear recipes, candidates, and previews', async () => {
  const api = fakeApi({ initialRecipes: [recipe()] });
  const c = controller(api);
  await c.loadMealContext();
  await c.requestMealCandidates();
  c.editRecipe('rice-bowl');
  c.previewRecipes();
  api.putRecipes = async () => { throw Object.assign(new Error('private auth detail'), { status: 401 }); };
  assert.equal(await c.confirmRecipeSave({ confirmed: true }), false);
  assert.equal(c.getState().connected, false);
  assert.equal(c.getState().recipesSnapshot, null);
  assert.deepEqual(c.getState().recipeDraft, []);
  assert.equal(c.getState().recipePreview, null);
  assert.equal(c.getState().candidates, null);
  assert.equal(c.getState().mealClarification, null);

  const second = controller(fakeApi({ initialRecipes: [recipe()] }));
  await second.loadMealContext();
  second.destroy();
  assert.equal(second.getState().recipesSnapshot, null);
  assert.deepEqual(second.getState().recipeDraft, []);
  assert.equal(second.getState().candidates, null);
});

test('a canceled token retrieval performs no fetch and candidate output rejects malformed or mismatched data', async () => {
  const api = fakeApi({ initialRecipes: [recipe()] });
  let resolveToken;
  const c = controller(api, () => new Promise(resolve => { resolveToken = resolve; }));
  const pending = c.loadMealContext();
  while (!resolveToken) await new Promise(resolve => setImmediate(resolve));
  c.destroy();
  resolveToken('temporary-token');
  assert.equal(await pending, false);
  assert.equal(api.calls.length, 0);

  const invalidApi = fakeApi({ initialRecipes: [recipe()] });
  const invalid = controller(invalidApi);
  await invalid.loadMealContext();
  invalidApi.setMealResult({ ...candidates(), pantry_revision: 999 });
  assert.equal(await invalid.requestMealCandidates(), false);
  assert.equal(invalid.getState().candidates, null);
  assert.equal(invalid.getState().mealContextStale, true);
});

test('controller leaves browser storage untouched and markup accurately discloses recipe boundaries', async () => {
  const before = JSON.stringify(Object.entries(globalThis.localStorage || {}));
  const c = controller(fakeApi({ initialRecipes: [recipe()] }));
  await c.loadMealContext();
  await c.requestMealCandidates();
  c.destroy();
  assert.equal(JSON.stringify(Object.entries(globalThis.localStorage || {})), before);
  const html = fs.readFileSync(path.join(__dirname, '../../apps/web/pantry.html'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '../../apps/web/pantry-account.js'), 'utf8');
  for (const id of ['load-meal-context', 'recipe-section', 'recipe-editor', 'recipe-list', 'recipe-review-dialog', 'find-meals', 'candidate-results']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /user-entered and unverified/i);
  assert.match(html, /no trusted external recipe source/i);
  assert.match(html, /no AI or other provider call/i);
  assert.match(html, /Nothing here touches this device's local storage or calendar/i);
  assert.doesNotMatch(source, /localStorage|sessionStorage/);
  assert.match(source, /getMealCandidates\(\{ pantryRevision:/);
});
