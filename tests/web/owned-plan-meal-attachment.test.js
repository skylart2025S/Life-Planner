'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiClientError, createApiClient } = require('../../apps/web/api-client.js');
const { createController } = require('../../apps/web/owned-plan-browser.js');

const range = Object.freeze({ from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' });
const recipe = Object.freeze({ recipe_id: 'rice-bowl', recipe_revision: 3, recipe_source_revision: 3,
  name: 'Rice bowl', ingredients: Object.freeze([{ id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' }]),
  cuisine: 'Mexican', dietary_tags: Object.freeze(['plant-based']) });
const meal = Object.freeze({ id: 'meal-one', title: 'Lunch', kind: 'meal', start: '2026-12-02T12:00:00Z',
  end: '2026-12-02T13:00:00Z', linked_to: null, fixed: false });

function apiResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

test('API client sends only confirmed recipe ID and exact reviewed revisions with a required idempotency key', async () => {
  const calls = [];
  const client = createApiClient({ getAccessToken: () => 'ephemeral-owner-token', fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return apiResponse({ plan_id: 'plan-a', item_id: 'meal-one', applied_revision: 8, snapshot: recipe });
  } });
  const options = { recipeId: 'rice-bowl', expectedPlanRevision: 7, pantryRevision: 2,
    preferencesRevision: 4, recipeRevision: 3, confirmed: true, idempotencyKey: 'stable-meal-key' };
  assert.deepEqual(await client.attachMeal('plan-a', 'meal-one', options), {
    plan_id: 'plan-a', item_id: 'meal-one', applied_revision: 8, snapshot: recipe,
  });
  assert.equal(calls[0].url, '/v1/plans/plan-a/items/meal-one/meal');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ephemeral-owner-token');
  assert.equal(calls[0].init.headers['Idempotency-Key'], 'stable-meal-key');
  assert.deepEqual(JSON.parse(calls[0].init.body), { recipe_id: 'rice-bowl', expected_plan_revision: 7,
    pantry_revision: 2, preferences_revision: 4, recipe_revision: 3, confirmed: true });
  for (const invalid of [
    { ...options, confirmed: false }, { ...options, idempotencyKey: undefined },
    { ...options, recipeId: '../other' }, { ...options, unexpected: 'must not serialize' },
  ]) assert.throws(() => client.attachMeal('plan-a', 'meal-one', invalid), ApiClientError);
  assert.equal(calls.length, 1, 'invalid requests are rejected before any account request');
});

test('API client rejects a foreign-shaped or revision-mismatched meal snapshot', async () => {
  const bad = { ...recipe, recipe_source_revision: 2 };
  const client = createApiClient({ getAccessToken: () => 'token', fetchImpl: async () => apiResponse({
    plan_id: 'plan-a', item_id: 'meal-one', applied_revision: 8, snapshot: bad,
  }) });
  await assert.rejects(client.attachMeal('plan-a', 'meal-one', { recipeId: 'rice-bowl', expectedPlanRevision: 7,
    pantryRevision: 2, preferencesRevision: 4, recipeRevision: 3, confirmed: true, idempotencyKey: 'key' }),
  error => error instanceof ApiClientError && error.kind === 'response');
});

function mealApi({ uncertainFirst = false, conflict = false } = {}) {
  const calls = [];
  let revision = 7;
  let savedSnapshot = null;
  let attachCount = 0;
  const client = {
    async listPlans() { return { plans: [{ plan_id: 'plan-a', revision }], next_after: null }; },
    async readPlan(planId, options) {
      calls.push({ method: 'readPlan', options });
      return { plan_id: planId, revision, items: [{ ...meal, ...(savedSnapshot ? { meal_snapshot: savedSnapshot } : {}) }] };
    },
    async readHistory(planId) { return { plan_id: planId, revision, entries: savedSnapshot ? [{ proposal_id: 'meal-change', applied_revision: revision,
      created_at: '2026-12-02T13:00:00Z', proposal_type: 'meal_attachment', change_count: 1, undoable: true }] : [], next_before: null }; },
    async getPantry() { calls.push({ method: 'pantry' }); return { revision: 2, ingredients: [{ id: 'rice', name: 'Rice' }] }; },
    async getPreferences() { calls.push({ method: 'preferences' }); return { revision: 4, meal: {}, wardrobe: {} }; },
    async getRecipes() { calls.push({ method: 'recipes' }); return { revision: 3, recipes: [] }; },
    async getMealCandidates(options) {
      calls.push({ method: 'candidates', options });
      return { type: 'recommendations', pantry_revision: 2, preferences_revision: 4,
        recipe_revision: 3, recipe_source_revision: 3, candidates: [{ id: 'rice-bowl', recipe_revision: 3,
          name: 'Rice bowl', ingredients: [{ id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' }],
          cuisine: 'Mexican', dietary_tags: ['plant-based'] }] };
    },
    async attachMeal(planId, itemId, options) {
      calls.push({ method: 'attachMeal', planId, itemId, options });
      attachCount++;
      if (conflict) throw Object.assign(new Error('stale context'), { kind: 'conflict', status: 409 });
      if (uncertainFirst && attachCount === 1) throw Object.assign(new Error('response lost'), { kind: 'network' });
      revision++;
      savedSnapshot = recipe;
      return { plan_id: planId, item_id: itemId, applied_revision: revision, snapshot: recipe };
    },
  };
  return { client, calls };
}

async function openMealPlan(apiClient) {
  const keys = ['meal-key-1', 'meal-key-2'];
  const controller = createController({ apiClient, getRange: () => range, createIdempotencyKey: () => keys.shift() });
  assert.equal(await controller.refresh(), true);
  assert.equal(await controller.selectPlan('plan-a'), true);
  return controller;
}

test('candidate preview is read-only, cancel performs no write, and confirmation persists a verified snapshot', async () => {
  const { client, calls } = mealApi();
  const controller = await openMealPlan(client);
  assert.equal(await controller.loadMealCandidates('meal-one'), true);
  assert.deepEqual(calls.filter(call => ['pantry', 'preferences', 'recipes', 'candidates'].includes(call.method)).map(call => call.method),
    ['pantry', 'preferences', 'recipes', 'candidates']);
  assert.deepEqual(calls.find(call => call.method === 'candidates').options, {
    pantryRevision: 2, preferencesRevision: 4, recipeRevision: 3, signal: calls.find(call => call.method === 'candidates').options.signal,
  });
  assert.ok(calls.find(call => call.method === 'candidates').options.signal instanceof AbortSignal);
  assert.equal(await controller.previewMeal('meal-one', 'rice-bowl'), true);
  assert.equal(controller.getState().mealPreview.snapshot.name, 'Rice bowl');
  assert.equal(calls.filter(call => call.method === 'attachMeal').length, 0);
  assert.equal(await controller.confirmMeal({ confirmed: false }), false);
  assert.equal(await controller.cancelMealPreview(), true);
  assert.equal(calls.filter(call => call.method === 'attachMeal').length, 0, 'cancel is zero writes');
  assert.equal(await controller.previewMeal('meal-one', 'rice-bowl'), true);
  assert.equal(await controller.confirmMeal({ confirmed: true }), true);
  assert.equal(calls.filter(call => call.method === 'attachMeal').length, 1);
  assert.deepEqual(controller.getState().selectedPlan.items[0].meal_snapshot, recipe);
  assert.equal(controller.getState().historyEntries[0].proposal_type, 'meal_attachment');
  controller.destroy();
});

test('uncertain confirmation retains the preview and reuses the same key on safe retry', async () => {
  const { client, calls } = mealApi({ uncertainFirst: true });
  const controller = await openMealPlan(client);
  await controller.loadMealCandidates('meal-one');
  await controller.previewMeal('meal-one', 'rice-bowl');
  assert.equal(await controller.confirmMeal({ confirmed: true }), false);
  assert.equal(controller.getState().mealOutcomeUncertain, true);
  assert.equal(await controller.cancelMealPreview(), false, 'an uncertain mutation cannot be discarded');
  assert.equal(await controller.confirmMeal({ confirmed: true }), true);
  const writes = calls.filter(call => call.method === 'attachMeal');
  assert.equal(writes.length, 2);
  assert.equal(writes[0].options.idempotencyKey, writes[1].options.idempotencyKey);
  assert.equal(writes[1].options.expectedPlanRevision, 7);
  assert.equal(controller.getState().selectedPlan.revision, 8);
  controller.destroy();
});

test('a stale meal context fails closed, reloads the plan, and discards candidate and preview data', async () => {
  const { client, calls } = mealApi({ conflict: true });
  const controller = await openMealPlan(client);
  await controller.loadMealCandidates('meal-one');
  await controller.previewMeal('meal-one', 'rice-bowl');
  assert.equal(await controller.confirmMeal({ confirmed: true }), false);
  assert.equal(controller.getState().mealCandidates, null);
  assert.equal(controller.getState().mealPreview, null);
  assert.equal(controller.getState().selectedPlan.revision, 7);
  assert.equal(calls.filter(call => call.method === 'readPlan').length, 2, 'stale selection reloads current account plan');
  controller.destroy();
});
