'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiClientError, createApiClient } = require('../../apps/web/api-client.js');
const Pantry = require('../../apps/web/pantry-account.js');

function response(payload, { status = 200 } = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}
function candidate(id, name, ingredient) {
  return { id, recipe_revision: 7, name, ingredients: [{ id: ingredient.toLowerCase(), name: ingredient }],
    cuisine: 'Home note', dietary_tags: ['unverified'] };
}
const source = [candidate('rice-bowl', 'Rice bowl', 'Rice'), candidate('bean-bowl', 'Bean bowl', 'Beans')];
function ranking(candidates = source.slice().reverse(), overrides = {}) {
  return { type: 'ranking', pantry_revision: 2, preferences_revision: 4, recipe_revision: 7,
    recipe_source_revision: 7, candidates, provenance: 'AI reordered the exact candidate set.', ...overrides };
}
function clarification() {
  return { type: 'clarification', question: 'Reload context before ranking.', candidates: [],
    pantry_revision: 2, preferences_revision: 4, recipe_revision: 7, recipe_source_revision: 7 };
}
function api(payload, options = {}) {
  return createApiClient({ getAccessToken: () => 'ephemeral-session-token',
    fetchImpl: async () => response(payload), ...options });
}
function requestOptions(overrides = {}) {
  return { pantryRevision: 2, preferencesRevision: 4, recipeRevision: 7,
    sourceCandidates: source, shareMealContextWithAI: true, ...overrides };
}

function controllerApi({ rankMealCandidates } = {}) {
  const mealPreferences = { revision: 4,
    meal: { allergies: [], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: [] },
    wardrobe: { preferred_colors: [], preferred_styles: [] } };
  return {
    async getPantry() { return { revision: 2, ingredients: [{ id: 'rice', name: 'Rice' }] }; },
    async getPreferences() { return structuredClone(mealPreferences); },
    async getRecipes() { return { revision: 7, recipes: [{ id: 'rice-bowl', name: 'Rice bowl',
      ingredients: [{ id: 'rice', name: 'Rice' }], cuisine: 'Home note', dietary_tags: ['unverified'] }] }; },
    async getMealCandidates() { return { type: 'recommendations', pantry_revision: 2, preferences_revision: 4,
      recipe_revision: 7, recipe_source_revision: 7, candidates: source, provenance: 'Deterministic eligible recipe match.' }; },
    rankMealCandidates,
  };
}

function controller(api) {
  return Pantry.createController({ apiClient: api, getAccessToken: async () => 'ephemeral-session-token' });
}

test('requires one-request consent before token retrieval, then sends only revision refs and literal consent', async () => {
  let tokenCalls = 0;
  let fetchCall;
  const client = createApiClient({
    getAccessToken: () => { tokenCalls++; return 'ephemeral-session-token'; },
    fetchImpl: async (url, init) => { fetchCall = { url, init }; return response(ranking()); },
  });
  assert.throws(() => client.rankMealCandidates(requestOptions({ shareMealContextWithAI: false })),
    error => error instanceof ApiClientError && error.kind === 'consent');
  assert.throws(() => client.rankMealCandidates(requestOptions({ shareMealContextWithAI: undefined })),
    error => error instanceof ApiClientError && error.kind === 'consent');
  assert.equal(tokenCalls, 0);
  const result = await client.rankMealCandidates(requestOptions());
  assert.equal(result.type, 'ranking');
  assert.deepEqual(result.candidates.map(item => item.id), ['bean-bowl', 'rice-bowl']);
  assert.equal(fetchCall.url, '/v1/recipes/meal-recommendations');
  assert.equal(fetchCall.init.method, 'POST');
  assert.deepEqual(JSON.parse(fetchCall.init.body), {
    pantry_revision: 2, preferences_revision: 4, recipe_revision: 7, share_meal_context_with_ai: true,
  });
  assert.equal(fetchCall.init.credentials, 'omit');
  assert.equal(fetchCall.init.cache, 'no-store');
  assert.equal(tokenCalls, 1);
});

test('accepts the existing zero-candidate clarification contract without inventing candidate data', async () => {
  const result = await api(clarification()).rankMealCandidates(requestOptions());
  assert.equal(result.type, 'clarification');
  assert.deepEqual(result.candidates, []);
  assert.match(result.question, /Reload context/);
});

test('rejects candidate subsets, duplicates, unknown ids, changed recipe facts, and mismatched revisions', async () => {
  const invalidResponses = [
    ranking([source[0]]),
    ranking([source[0], source[0]]),
    ranking([candidate('invented', 'Invented recipe', 'Rice'), source[1]]),
    ranking([candidate('rice-bowl', 'New provider title', 'Rice'), source[1]]),
    ranking(source, { pantry_revision: 99 }),
    ranking(source, { preferences_revision: 3 }),
    ranking(source, { recipe_source_revision: 6 }),
    { type: 'clarification', question: '', candidates: [], pantry_revision: 2,
      preferences_revision: 4, recipe_revision: 7, recipe_source_revision: 7 },
    ranking(source, { unexpected: 'provider explanation' }),
  ];
  for (const invalid of invalidResponses) {
    await assert.rejects(api(invalid).rankMealCandidates(requestOptions()),
      error => error instanceof ApiClientError && error.kind === 'response');
  }
});

test('does not submit user recipe facts in the request body and rejects invalid source candidates locally', async () => {
  let calls = 0;
  const client = createApiClient({ getAccessToken: () => 'token', fetchImpl: async () => { calls++; return response(ranking()); } });
  assert.throws(() => client.rankMealCandidates(requestOptions({ sourceCandidates: [{ ...source[0], private_note: 'do not send' }, source[1]] })),
    error => error instanceof ApiClientError && error.kind === 'response');
  const abort = new AbortController(); abort.abort();
  await assert.rejects(client.rankMealCandidates(requestOptions({ signal: abort.signal })), error => error.kind === 'aborted');
  assert.equal(calls, 0);
});

test('editing while ranking is in flight aborts it and the rejected stale promise cannot restore results', async () => {
  let enteredRanking;
  let rejectRanking;
  const rankStarted = new Promise(resolve => { enteredRanking = resolve; });
  const api = controllerApi({ rankMealCandidates: ({ signal }) => new Promise((resolve, reject) => {
    rejectRanking = reject;
    enteredRanking();
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { kind: 'aborted' })), { once: true });
  }) });
  const account = controller(api);
  assert.equal(await account.loadMealContext(), true);
  assert.equal(await account.requestMealCandidates(), true);

  const pending = account.requestMealRanking({ shareMealContextWithAI: true });
  await rankStarted;
  assert.equal(account.getState().busy, true);
  assert.equal(account.getState().candidates.type, 'recommendations');

  assert.equal(account.clearMealResults(), true);
  assert.equal(account.getState().busy, false);
  assert.equal(account.getState().candidates, null);
  assert.equal(account.getState().mealRanking, null);
  assert.equal(account.getState().mealClarification, null);
  await assert.doesNotReject(pending);
  assert.equal(await pending, false);

  // A late result or abort rejection from the canceled generation must not publish over the edit state.
  rejectRanking(Object.assign(new Error('late private provider error'), { kind: 'provider' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(account.getState().busy, false);
  assert.equal(account.getState().candidates, null);
  assert.equal(account.getState().mealRanking, null);
  assert.equal(account.getState().mealClarification, null);
  assert.equal(account.getState().mealError, null);
});
