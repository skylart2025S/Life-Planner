'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiClientError, createApiClient } = require('../../apps/web/api-client.js');

function response(payload, { status = 200, contentType = 'application/json' } = {}) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new Response(text, { status, headers: { 'Content-Type': contentType } });
}
function harness(result = { plans: [], next_after: null }) {
  const calls = [];
  const client = createApiClient({
    getAccessToken: async () => 'temporary-access-token',
    fetchImpl: async (url, init) => { calls.push({ url, init }); return result instanceof Error ? Promise.reject(result) : result; },
  });
  return { client, calls };
}

test('uses an ephemeral token callback and never persists or exposes its value in results/errors', async () => {
  let callsToToken = 0;
  let fetchCall;
  const client = createApiClient({
    getAccessToken: () => { callsToToken++; return 'secret-access-token'; },
    fetchImpl: async (url, init) => { fetchCall = { url, init }; return response({ plans: [], next_after: null }); },
  });
  const result = await client.listPlans();
  assert.deepEqual(result, { plans: [], next_after: null });
  assert.equal(callsToToken, 1);
  assert.equal(fetchCall.init.headers.Authorization, 'Bearer secret-access-token');
  assert.equal(JSON.stringify(client).includes('secret-access-token'), false);
  assert.equal(JSON.stringify(result).includes('secret-access-token'), false);
  assert.equal(fetchCall.init.credentials, 'omit');
  assert.equal(fetchCall.init.redirect, 'error');
  assert.equal(fetchCall.init.cache, 'no-store');
  assert.equal(fetchCall.init.headers['Content-Type'], undefined);
});

test('fails closed for absent credentials and requests AI sharing only with explicit consent', async () => {
  let calls = 0, tokenCalls = 0;
  const client = createApiClient({ getAccessToken: () => { tokenCalls++; return null; }, fetchImpl: async () => { calls++; } });
  await assert.rejects(client.listPlans(), error => error instanceof ApiClientError && error.kind === 'auth');
  const ready = createApiClient({ getAccessToken: () => { tokenCalls++; return 't'; }, fetchImpl: async () => { calls++; return response({ type: 'clarification', question: 'When?' }); } });
  assert.throws(() => ready.chatIntent('plan', { message: 'Move it', timezone: 'UTC', sharePlanWithAI: false }), /Choose to share/);
  assert.throws(() => ready.chatIntent('plan', { message: 'Move it', timezone: 'UTC' }), /Choose to share/);
  assert.equal(calls, 0);
  assert.equal(tokenCalls, 1, 'AI consent is checked before accessing the ephemeral token callback');
});

test('uses the exact owned plan routes, query parameters, encoded identifiers, and snake-case consent field', async () => {
  const responses = [
    { plans: [{ plan_id: 'p-1', revision: 3 }], next_after: null },
    { plan_id: 'plan-a', revision: 3, items: [] },
    { plan_id: 'new', revision: 0, items: [] },
    { plan_id: 'plan-a', proposal_id: 'preview', base_revision: 3, changes: [], explanation: 'Review this.' },
    { plan_id: 'plan-a', proposal_id: 'preview', applied_revision: 4 },
    { type: 'clarification', question: 'Which day?' },
    { type: 'proposal', plan_id: 'plan-a', proposal_id: 'ai-preview', base_revision: 3, changes: [], explanation: 'Review this preview.' },
  ];
  const calls = []; let tokenCount = 0;
  const client = createApiClient({
    baseUrl: '/api/', getAccessToken: () => `token-${++tokenCount}`,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return response(responses[calls.length - 1]); },
  });
  assert.equal((await client.listPlans({ limit: 5, after: 'p-0' })).plans[0].revision, 3);
  assert.equal((await client.readPlan('plan-a', { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' })).items.length, 0);
  await client.createPlan('new', { items: [] });
  await client.previewMove('plan-a', { type: 'move_item', item_id: 'gym', new_start: '2026-12-01T09:00:00Z' });
  assert.equal((await client.applyProposal('plan-a', 'preview', { confirmed: true, idempotencyKey: 'stable-key' })).applied_revision, 4);
  assert.equal((await client.chatIntent('plan-a', { message: 'Move gym', timezone: 'America/New_York', sharePlanWithAI: true })).type, 'clarification');
  const continuation = { plan_id: 'plan-a', revision: 3,
    original_request: 'Move gym', question: 'When?', answer: 'Move gym later' };
  assert.equal((await client.chatIntent('plan-a', { message: 'Move gym later', timezone: 'America/New_York', sharePlanWithAI: true, continuation })).type, 'proposal');

  assert.match(calls[0].url, /^\/api\/v1\/plans\?limit=5&after=p-0$/);
  assert.match(calls[1].url, /^\/api\/v1\/plans\/plan-a\?from=.*&to=/);
  assert.equal(calls[2].url, '/api/v1/plans/new');
  assert.equal(calls[3].url, '/api/v1/plans/plan-a/proposals');
  assert.equal(calls[4].url, '/api/v1/plans/plan-a/proposals/preview/apply');
  assert.equal(calls[4].init.headers['Idempotency-Key'], 'stable-key');
  assert.deepEqual(JSON.parse(calls[5].init.body), { message: 'Move gym', timezone: 'America/New_York', share_plan_with_ai: true });
  assert.deepEqual(JSON.parse(calls[6].init.body), { message: 'Move gym later', timezone: 'America/New_York', share_plan_with_ai: true, continuation });
  assert.equal(calls[5].url, '/api/v1/plans/plan-a/chat-intents');
  assert.equal(calls[6].url, '/api/v1/plans/plan-a/chat-intents');
  assert.equal(calls.every(call => call.init.method !== 'POST' || call.init.headers['Content-Type'] === 'application/json'), true);
  assert.deepEqual(calls.map(call => call.init.headers.Authorization), Array.from({ length: 7 }, (_, i) => `Bearer token-${i + 1}`));
  assert.equal(tokenCount, 7, 'fetches a fresh ephemeral access token for each request');
});

test('reads bounded typed account history and requests a server-derived undo preview with an exact empty JSON body', async () => {
  const history = { plan_id: 'plan-a', revision: 7, entries: [
    { proposal_id: 'change-7', applied_revision: 7, created_at: '2026-12-11T13:00:00Z',
      proposal_type: 'outfit_attachment', change_count: 2, undoable: true },
    { proposal_id: 'change-6', applied_revision: 6, created_at: '2026-12-10T13:00:00Z',
      proposal_type: 'move', change_count: 1, undoable: false },
  ], next_before: 6 };
  const proposal = { plan_id: 'plan-a', proposal_id: 'undo-preview', base_revision: 7,
    changes: [{ before: { id: 'evt', title: 'Meeting', kind: 'personal', start: '2026-12-11T10:00:00Z',
      end: '2026-12-11T11:00:00Z', linked_to: null, fixed: false }, after: {
      id: 'evt', title: 'Meeting', kind: 'personal', start: '2026-12-11T10:00:00Z',
      end: '2026-12-11T11:00:00Z', linked_to: null, fixed: false,
      outfit_snapshot: { wardrobe_revision: 2, occasion: 'work', outfit_id: 'look', name: 'Work look', items: [
        { slot: 'top', garment_id: 'shirt', name: 'Shirt', category: 'top', color: 'Cream' },
        { slot: 'bottom', garment_id: 'pants', name: 'Pants', category: 'bottom', color: 'Navy' },
        { slot: 'shoes', garment_id: 'shoes', name: 'Shoes', category: 'shoes', color: 'Brown' },
      ] },
    } }], explanation: 'Restore the previous account-plan snapshot.' };
  const calls = [];
  const client = createApiClient({ getAccessToken: () => 'ephemeral-token',
    fetchImpl: async (url, init) => { calls.push({ url, init }); return response(calls.length === 1 ? history : proposal); } });
  assert.deepEqual(await client.readHistory('plan-a', { limit: 2, before: 8 }), history);
  assert.deepEqual(await client.previewUndo('plan-a'), proposal);
  assert.equal(calls[0].url, '/v1/plans/plan-a/history?limit=2&before=8');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[1].url, '/v1/plans/plan-a/undo');
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.body, '{}');
  assert.equal(calls[1].init.headers['Content-Type'], 'application/json');
  assert.equal(new URL(calls[1].url, 'https://example.invalid').search, '');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer ephemeral-token');
});

test('history client rejects unbounded, malformed, and foreign-shaped response data before exposing it', async () => {
  let tokenCalls = 0, fetchCalls = 0;
  const client = createApiClient({ getAccessToken: () => { tokenCalls++; return 'token'; },
    fetchImpl: async () => { fetchCalls++; return response({ plan_id: 'plan-a', revision: 1,
      entries: [{ proposal_id: 'change', applied_revision: 1, created_at: '2026-12-11T13:00:00Z',
        proposal_type: 'move', change_count: 1, undoable: true, user_id: 'should-not-be-here' }], next_before: null }); } });
  for (const options of [{ limit: 0 }, { limit: 21 }, { limit: 1.5 }, { before: 0 }, { before: '1' }, { extra: true }]) {
    assert.throws(() => client.readHistory('plan-a', options), error => error instanceof ApiClientError && error.kind === 'request');
  }
  await assert.rejects(client.readHistory('plan-a'), error => error instanceof ApiClientError && error.kind === 'response');
  assert.equal(tokenCalls, 1);
  assert.equal(fetchCalls, 1);
});

test('account-plan creation has a valid empty history page and undo preview accepts no client-selected inverse', async () => {
  const calls = [];
  const client = createApiClient({ getAccessToken: () => 'token', fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return response(calls.length === 1
      ? { plan_id: 'new-plan', revision: 0, entries: [], next_before: null }
      : { plan_id: 'new-plan', proposal_id: 'nothing-to-undo', base_revision: 0, changes: [], explanation: '' });
  } });
  assert.deepEqual(await client.readHistory('new-plan'), { plan_id: 'new-plan', revision: 0, entries: [], next_before: null });
  assert.equal(calls[0].url, '/v1/plans/new-plan/history?limit=10');
  assert.throws(() => client.previewUndo('new-plan', { inverse: [{ before: {}, after: {} }] }),
    error => error instanceof ApiClientError && error.kind === 'request');
  assert.equal(calls.length, 1, 'caller-supplied inverse is rejected before a request');
  await assert.rejects(client.previewUndo('new-plan'), error => error instanceof ApiClientError && error.kind === 'response');
  assert.equal(calls[1].url, '/v1/plans/new-plan/undo');
  assert.equal(calls[1].init.body, '{}');
});

test('rejects unbound continuation context before fetching', () => {
  let requests = 0;
  const client = createApiClient({ getAccessToken: () => 'token', fetchImpl: async () => { requests++; } });
  assert.throws(() => client.chatIntent('plan-a', {
    message: 'Friday', timezone: 'UTC', sharePlanWithAI: true,
    continuation: { plan_id: 'plan-b', revision: 4, original_request: 'Move gym',
      question: 'When?', answer: 'Friday' },
  }), /Clarification no longer matches/);
  assert.equal(requests, 0);
});

test('uses a same-origin relative base by default and propagates caller abort signals', async () => {
  const { client, calls } = harness(response({ plans: [], next_after: null }));
  await client.listPlans();
  assert.equal(calls[0].url, '/v1/plans?limit=20');
  const controller = new AbortController();
  const abortClient = createApiClient({ getAccessToken: () => 'token', fetchImpl: async (_url, init) => {
    assert.equal(init.signal, controller.signal);
    controller.abort();
    const error = new Error('aborted'); error.name = 'AbortError'; throw error;
  } });
  await assert.rejects(abortClient.listPlans({ signal: controller.signal }), error => error.kind === 'aborted');
});

test('rejects any absolute, network-path, backslash, or control-character base before token retrieval', () => {
  let tokenCalls = 0;
  const slash = String.fromCharCode(92);
  for (const baseUrl of ['https://attacker.example', '//attacker.example/api', 'http://localhost/api',
    `/${slash}attacker.example/api`, `/${slash}${slash}attacker.example/api`, '/\tattacker', '/\nattacker']) {
    assert.throws(() => createApiClient({ baseUrl, getAccessToken: () => { tokenCalls++; return 'token'; }, fetchImpl: async () => response({}) }), /same-origin path/);
  }
  assert.equal(tokenCalls, 0);
});

test('returns API response data and typed sanitized errors without echoing untrusted content', async () => {
  const payload = { error: { code: 'invalid_request', message: 'secret user schedule text', request_id: 'req-123' } };
  const { client } = harness(response(payload, { status: 400 }));
  await assert.rejects(client.listPlans(), error => {
    assert.equal(error instanceof ApiClientError, true);
    assert.equal(error.kind, 'http');
    assert.equal(error.status, 400);
    assert.equal(error.code, 'invalid_request');
    assert.equal(error.requestId, 'req-123');
    assert.equal(error.message.includes('secret user schedule text'), false);
    return true;
  });
  const unknown = harness(response({ error: { code: 'other', message: 'private', request_id: '../private' } }, { status: 500 }));
  await assert.rejects(unknown.client.listPlans(), error => error.code === null && error.requestId === null && !error.message.includes('private'));
  const conflict = harness(response({ error: { code: 'plan_conflict', message: 'schedule title', request_id: 'safe-id' } }, { status: 409 }));
  await assert.rejects(conflict.client.listPlans(), error => error.code === 'plan_conflict' && error.status === 409 && !error.message.includes('schedule title'));
  const unavailable = harness(response({ error: { code: 'temporarily_unavailable', message: 'db details', request_id: 'safe-id' } }, { status: 503 }));
  await assert.rejects(unavailable.client.listPlans(), error => error.code === 'temporarily_unavailable' && !error.message.includes('db details'));
});

test('rejects malformed JSON, non-JSON responses, invalid response shapes, and oversized bodies', async () => {
  for (const result of [
    response('{broken'),
    response('<html>error</html>', { contentType: 'text/html' }),
    response('[]'),
  ]) {
    const { client } = harness(result);
    await assert.rejects(client.listPlans(), ApiClientError);
  }
  const large = createApiClient({ getAccessToken: () => 't', maxResponseBytes: 12,
    fetchImpl: async () => response('x'.repeat(20)) });
  await assert.rejects(large.listPlans(), error => error.kind === 'response' && /too large/.test(error.message));
  const largeRequest = createApiClient({ getAccessToken: () => 'token', fetchImpl: async () => assert.fail('oversized body must not be sent') });
  await assert.rejects(largeRequest.createPlan('plan', { items: [], padding: 'x'.repeat(65_536) }),
    error => error.kind === 'request' && /too large/.test(error.message));
  const noStream = createApiClient({ getAccessToken: () => 'token', fetchImpl: async () => ({
    ok: true, status: 200, headers: new Headers({ 'Content-Type': 'application/json' }),
    text: async () => JSON.stringify({ plans: [], next_after: null }),
  }) });
  await assert.rejects(noStream.listPlans(), error => error.kind === 'response' && /unreadable/.test(error.message));
});

test('passes caller signals to fetch, avoids fetch for already aborted requests, and validates confirmation', async () => {
  const controller = new AbortController(); controller.abort();
  const { client, calls } = harness(response({}));
  await assert.rejects(client.listPlans({ signal: controller.signal }), error => error.kind === 'aborted');
  assert.equal(calls.length, 0);
  assert.throws(() => client.applyProposal('plan', 'proposal', { confirmed: false, idempotencyKey: 'key' }), error => error.kind === 'consent');
  assert.throws(() => client.applyProposal('plan', 'proposal', { confirmed: true }), error => error.kind === 'request');
  assert.equal(calls.length, 0);
});

test('reads and replaces an account wardrobe with fresh ephemeral tokens and exact revision contract', async () => {
  const account = { version: 1, revision: 2, garments: [], outfits: [] };
  const saved = { version: 1, revision: 3, garments: [
    { id: 'shirt-1', name: 'Linen shirt', category: 'top', color: 'Cream', occasion: 'any', available: true, style_tags: ['linen'] },
    { id: 'trouser-1', name: 'Trousers', category: 'bottom', color: 'Navy', occasion: 'work', available: true, style_tags: [] },
    { id: 'shoes-1', name: 'Shoes', category: 'shoes', color: 'Brown', occasion: 'any', available: true, style_tags: [] },
  ], outfits: [{ id: 'outfit-1', name: 'Work outfit', items: { top: 'shirt-1', bottom: 'trouser-1', shoes: 'shoes-1' } }] };
  const calls = []; let tokenNumber = 0;
  const client = createApiClient({ getAccessToken: () => `ephemeral-${++tokenNumber}`,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response(calls.length === 1 ? account : saved);
    } });
  assert.deepEqual(await client.getWardrobe(), account);
  assert.deepEqual(await client.putWardrobe({ garments: saved.garments, outfits: saved.outfits }, { expectedRevision: 2 }), saved);
  assert.equal(calls[0].url, '/v1/wardrobe');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[1].url, '/v1/wardrobe');
  assert.equal(calls[1].init.method, 'PUT');
  assert.deepEqual(JSON.parse(calls[1].init.body), { expected_revision: 2, garments: saved.garments, outfits: saved.outfits });
  assert.deepEqual(calls.map(call => call.init.headers.Authorization), ['Bearer ephemeral-1', 'Bearer ephemeral-2']);
  assert.equal(tokenNumber, 2);
});

test('strictly rejects malformed wardrobe responses and invalid writes before network access', async () => {
  for (const wardrobe of [
    { version: 2, revision: 0, garments: [], outfits: [] },
    { version: 1, revision: 0, garments: [{ id: 'g', name: ' shirt', category: 'top', color: 'red', occasion: 'any', available: true }], outfits: [] },
    { version: 1, revision: 0, garments: [{ id: 'g', name: 'shirt', category: 'top', color: 'red', occasion: 'any', available: true, style_tags: ['linen', 'LINEN'] }], outfits: [] },
    { version: 1, revision: 0, garments: [{ id: 'g', name: 'shirt', category: 'top', color: 'red', occasion: 'any', available: true, style_tags: ['x'.repeat(41)] }], outfits: [] },
    { version: 1, revision: 0, garments: [{ id: 'g', name: 'shirt', category: 'top', color: 'red', occasion: 'any', available: true }], outfits: [{ id: 'o', name: 'bad outfit', items: { top: 'g', bottom: 'missing', shoes: 'missing' } }] },
  ]) {
    const { client } = harness(response(wardrobe));
    await assert.rejects(client.getWardrobe(), ApiClientError);
  }
  let tokenCalls = 0, fetchCalls = 0;
  const client = createApiClient({ getAccessToken: () => { tokenCalls++; return 't'; }, fetchImpl: async () => { fetchCalls++; } });
  assert.throws(() => client.getWardrobe({ unexpected: true }), ApiClientError);
  for (const [body, options] of [
    [{ garments: [], outfits: [], extra: true }, { expectedRevision: 0 }],
    [{ garments: [], outfits: [] }, { expectedRevision: true }],
    [{ garments: [{ id: '../x' }], outfits: [] }, { expectedRevision: 0 }],
  ]) assert.throws(() => client.putWardrobe(body, options), ApiClientError);
  assert.equal(tokenCalls, 0);
  assert.equal(fetchCalls, 0);
});

test('sanitizes account wardrobe conflicts and rechecks cancellation after ephemeral token retrieval', async () => {
  const conflict = harness(response({ error: { code: 'wardrobe_conflict', message: 'private account contents', request_id: 'safe-id' } }, { status: 409 }));
  await assert.rejects(conflict.client.getWardrobe(), error => error.code === 'wardrobe_conflict' && !error.message.includes('private'));
  const abort = new AbortController(); let fetchCalls = 0;
  const client = createApiClient({ getAccessToken: async () => { abort.abort(); return 'ephemeral'; }, fetchImpl: async () => { fetchCalls++; } });
  await assert.rejects(client.getWardrobe({ signal: abort.signal }), error => error.kind === 'aborted');
  assert.equal(fetchCalls, 0);
});

test('attaches an owned wardrobe outfit with both reviewed revisions and fresh-token idempotency', async () => {
  const snapshot = { wardrobe_revision: 4, occasion: 'work', outfit_id: 'look-1', name: 'Work look', items: [
    { slot: 'top', garment_id: 'shirt-1', name: 'Linen shirt', category: 'top', color: 'Cream' },
    { slot: 'bottom', garment_id: 'trouser-1', name: 'Trousers', category: 'bottom', color: 'Navy' },
    { slot: 'shoes', garment_id: 'shoe-1', name: 'Shoes', category: 'shoes', color: 'Brown' },
  ] };
  const calls = []; let token = 0;
  const client = createApiClient({ getAccessToken: () => `fresh-${++token}`,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response({ plan_id: 'plan-a', item_id: 'event-a', applied_revision: 10, snapshot });
    } });
  const result = await client.attachOutfit('plan-a', 'event-a', { outfit_id: 'look-1', occasion: 'work' }, {
    expectedPlanRevision: 9, expectedWardrobeRevision: 4, confirmed: true, idempotencyKey: 'same-key' });
  assert.deepEqual(result.snapshot, snapshot);
  assert.equal(calls[0].url, '/v1/plans/plan-a/items/event-a/outfit');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer fresh-1');
  assert.equal(calls[0].init.headers['Idempotency-Key'], 'same-key');
  assert.deepEqual(JSON.parse(calls[0].init.body), { outfit_id: 'look-1', occasion: 'work',
    expected_plan_revision: 9, expected_wardrobe_revision: 4, confirmed: true });
  assert.throws(() => client.attachOutfit('plan-a', 'event-a', { outfit_id: 'look-1', occasion: 'work' }, {
    expectedPlanRevision: 9, expectedWardrobeRevision: 4, confirmed: false, idempotencyKey: 'same-key' }), error => error.kind === 'consent');
  assert.equal(calls.length, 1, 'unconfirmed requests do not reach the transport');
});

test('rejects incomplete or slot/category-mismatched persisted outfit snapshots', async () => {
  const base = { wardrobe_revision: 2, occasion: 'work', outfit_id: 'look', name: 'Work look', items: [
    { slot: 'top', garment_id: 'shirt', name: 'Shirt', category: 'top', color: 'Cream' },
    { slot: 'bottom', garment_id: 'pants', name: 'Pants', category: 'bottom', color: 'Navy' },
    { slot: 'shoes', garment_id: 'shoes', name: 'Shoes', category: 'shoes', color: 'Brown' },
  ] };
  const invalid = [
    { ...base, items: [base.items[2]] },
    { ...base, items: [base.items[0], base.items[2]] },
    { ...base, items: [base.items[0], base.items[1], { ...base.items[2], category: 'layer' }] },
  ];
  for (const outfit_snapshot of invalid) {
    const { client } = harness(response({ plan_id: 'plan-a', revision: 3, items: [{
      id: 'event-a', title: 'Meeting', kind: 'personal', start: '2026-12-02T10:00:00Z',
      end: '2026-12-02T11:00:00Z', linked_to: null, fixed: false, outfit_snapshot,
    }] }));
    await assert.rejects(client.readPlan('plan-a', { from: '2026-12-02T00:00:00Z', to: '2026-12-03T00:00:00Z' }), error => error.kind === 'response');
  }
});

test('reads and replaces explicit account preferences using the exact route and revision contract', async () => {
  const preferences = { revision: 4,
    meal: { allergies: ['peanut'], dietary_restrictions: ['vegetarian'], avoided_ingredients: [], preferred_cuisines: ['Thai'] },
    wardrobe: { preferred_colors: ['Navy'], preferred_styles: ['Classic'] } };
  const saved = { ...preferences, revision: 5 };
  const calls = []; let tokenCount = 0;
  const client = createApiClient({ baseUrl: '/api', getAccessToken: () => `preferences-token-${++tokenCount}`,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return response(calls.length === 1 ? preferences : saved); } });
  assert.deepEqual(await client.getPreferences(), preferences);
  assert.deepEqual(await client.putPreferences({ meal: preferences.meal, wardrobe: preferences.wardrobe }, { expectedRevision: 4 }), saved);
  assert.deepEqual(calls.map(call => [call.url, call.init.method]), [['/api/v1/preferences', 'GET'], ['/api/v1/preferences', 'PUT']]);
  assert.deepEqual(JSON.parse(calls[1].init.body), { expected_revision: 4, meal: preferences.meal, wardrobe: preferences.wardrobe });
  assert.deepEqual(calls.map(call => call.init.headers.Authorization), ['Bearer preferences-token-1', 'Bearer preferences-token-2']);
  assert.equal(calls.every(call => !call.url.includes('ai') && !call.url.includes('calendar')), true);
});

test('strictly validates account preference response and writes before network access', async () => {
  const valid = { revision: 0,
    meal: { allergies: [], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: [] },
    wardrobe: { preferred_colors: [], preferred_styles: [] } };
  for (const preferences of [
    { ...valid, revision: -1 },
    { ...valid, meal: { ...valid.meal, unknown: [] } },
    { ...valid, wardrobe: { ...valid.wardrobe, preferred_styles: [' '] } },
    { ...valid, meal: { ...valid.meal, allergies: ['x'.repeat(101)] } },
    { ...valid, meal: { ...valid.meal, allergies: Array(51).fill('x') } },
  ]) {
    const { client } = harness(response(preferences));
    await assert.rejects(client.getPreferences(), error => error.kind === 'response');
  }
  let tokenCalls = 0, fetchCalls = 0;
  const client = createApiClient({ getAccessToken: () => { tokenCalls++; return 't'; }, fetchImpl: async () => { fetchCalls++; } });
  for (const [value, options] of [
    [{ meal: valid.meal, wardrobe: valid.wardrobe, extra: true }, { expectedRevision: 0 }],
    [{ meal: { ...valid.meal, allergies: ['\0'] }, wardrobe: valid.wardrobe }, { expectedRevision: 0 }],
    [{ meal: valid.meal, wardrobe: valid.wardrobe }, { expectedRevision: -1 }],
    [{ meal: valid.meal, wardrobe: { ...valid.wardrobe, preferred_colors: Array(51).fill('red') } }, { expectedRevision: 0 }],
  ]) assert.throws(() => client.putPreferences(value, options), error => error.kind === 'request');
  assert.throws(() => client.getPreferences({ unexpected: true }), error => error.kind === 'request');
  assert.equal(tokenCalls, 0); assert.equal(fetchCalls, 0);
});

test('maps concurrent preference updates to a sanitized, typed conflict', async () => {
  const conflict = harness(response({ error: { code: 'preferences_conflict', message: 'private account preferences', request_id: 'safe-id' } }, { status: 409 }));
  await assert.rejects(conflict.client.getPreferences(), error => error.status === 409 && error.code === 'preferences_conflict' && !error.message.includes('private'));
});

test('reads and replaces the owner pantry at the exact route with fresh ephemeral tokens', async () => {
  const saved = { id: 'rice-1', name: 'Brown rice' };
  const calls = []; let tokenNumber = 0;
  const client = createApiClient({ baseUrl: '/api/', getAccessToken: () => `pantry-${++tokenNumber}`,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response(calls.length === 1
        ? { revision: 0, ingredients: [] }
        : { revision: 1, ingredients: [saved] });
    } });

  assert.deepEqual(await client.getPantry(), { revision: 0, ingredients: [] });
  assert.deepEqual(await client.putPantry(0, [saved]), { revision: 1, ingredients: [saved] });
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method]), [
    ['/api/v1/pantry', 'GET'], ['/api/v1/pantry', 'PUT'],
  ]);
  assert.equal(calls[0].init.body, undefined);
  assert.deepEqual(JSON.parse(calls[1].init.body), { expected_revision: 0, ingredients: [saved] });
  assert.deepEqual(calls.map(call => call.init.headers.Authorization), ['Bearer pantry-1', 'Bearer pantry-2']);
  assert.equal(tokenNumber, 2, 'each call requests a fresh ephemeral token');
  assert.equal(calls.every(call => !/[?&](?:owner|owner_id|user_id)=/i.test(call.url)), true);
  assert.equal(JSON.stringify(client).includes('pantry-1'), false);
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.cache, 'no-store');
});

test('rejects malformed pantry responses and writes before requesting a token', async () => {
  const valid = { revision: 0, ingredients: [] };
  for (const pantry of [
    { ...valid, extra: true },
    { ...valid, revision: -1 },
    { ...valid, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, ingredients: [{ id: 'bad/id', name: 'Rice' }] },
    { ...valid, ingredients: [{ id: 'rice', name: ' Rice' }] },
    { ...valid, ingredients: [{ id: 'rice', name: 'Rice ' }] },
    { ...valid, ingredients: [{ id: 'rice', name: '\0Rice' }] },
    { ...valid, ingredients: [{ id: 'rice', name: 'x'.repeat(101) }] },
    { ...valid, ingredients: [{ id: 'rice', name: '\ud800' }] },
    { ...valid, ingredients: [{ id: 'rice', name: 'Rice' }, { id: 'rice', name: 'Beans' }] },
    { ...valid, ingredients: Array.from({ length: 51 }, (_, i) => ({ id: `i-${i}`, name: `item ${i}` })) },
  ]) {
    const { client } = harness(response(pantry));
    await assert.rejects(client.getPantry(), error => error.kind === 'response');
  }

  let tokenCalls = 0, fetchCalls = 0;
  const client = createApiClient({ getAccessToken: () => { tokenCalls++; return 't'; },
    fetchImpl: async () => { fetchCalls++; return response(valid); } });
  const malformed = [
    [true, []], [-1, []], [Number.MAX_SAFE_INTEGER, []], [0, null], [0, Array(51).fill({ id: 'x', name: 'item' })],
    [0, [{ id: 'bad/id', name: 'Rice' }]], [0, [{ id: 'rice', name: ' Rice' }]],
    [0, [{ id: 'rice', name: 'Rice\n' }]], [0, [{ id: 'rice', name: 'x'.repeat(101) }]],
    [0, [{ id: 'rice', name: '\ud800' }]], [0, [{ id: 'rice', name: 'Rice', extra: true }]],
    [0, [{ id: 'rice', name: 'Rice' }, { id: 'rice', name: 'Beans' }]],
  ];
  for (const [revision, ingredients] of malformed) {
    assert.throws(() => client.putPantry(revision, ingredients), error => error.kind === 'request');
  }
  assert.throws(() => client.getPantry({ ownerId: 'other-owner' }), error => error.kind === 'request');
  assert.throws(() => client.putPantry(0, [], { ownerId: 'other-owner' }), error => error.kind === 'request');
  assert.equal(tokenCalls, 0);
  assert.equal(fetchCalls, 0);
});

test('leaves pantry name-equivalence decisions to the API without Unicode normalization', async () => {
  const casefoldNames = [{ id: 'one', name: 'Straße' }, { id: 'two', name: 'STRASSE' }];
  let capturedBody;
  const rejectedByServer = createApiClient({ getAccessToken: () => 'temporary',
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return response({ error: { code: 'invalid_request', message: 'untrusted' } }, { status: 422 });
    } });
  await assert.rejects(rejectedByServer.putPantry(0, casefoldNames), error => error.code === 'invalid_request');
  assert.deepEqual(capturedBody.ingredients, casefoldNames, 'server receives original names for authoritative casefold validation');

  const compatibilityNames = [{ id: 'fullwidth', name: 'Ｒｉｃｅ' }, { id: 'ascii', name: 'Rice' }];
  const acceptsDistinct = createApiClient({ getAccessToken: () => 'temporary',
    fetchImpl: async () => response({ revision: 1, ingredients: compatibilityNames }) });
  assert.deepEqual(await acceptsDistinct.putPantry(0, compatibilityNames), { revision: 1, ingredients: compatibilityNames });
});

test('sanitizes pantry conflicts and does not fetch after cancellation while obtaining a token', async () => {
  const conflict = harness(response({ error: {
    code: 'pantry_conflict', message: 'private pantry contents', request_id: 'safe-id',
  } }, { status: 409 }));
  await assert.rejects(conflict.client.putPantry(0, []), error => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'pantry_conflict');
    assert.match(error.message, /pantry changed/i);
    assert.equal(error.message.includes('private'), false);
    return true;
  });

  const controller = new AbortController(); let fetchCalls = 0;
  const client = createApiClient({ getAccessToken: async () => {
    controller.abort();
    return 'temporary-token';
  }, fetchImpl: async () => { fetchCalls++; return response({ revision: 0, ingredients: [] }); } });
  await assert.rejects(client.getPantry({ signal: controller.signal }), error => error.kind === 'aborted');
  assert.equal(fetchCalls, 0);
});

test('applies the shared response-size bound to pantry snapshots', async () => {
  const client = createApiClient({ maxResponseBytes: 64, getAccessToken: () => 'temporary',
    fetchImpl: async () => response({ revision: 0, ingredients: [{ id: 'rice', name: 'x'.repeat(100) }] }) });
  await assert.rejects(client.getPantry(), error => error.kind === 'response' && /too large/i.test(error.message));
});

const recipeCatalog = [
  { id: 'rice-bowl', name: 'Chickpea rice bowl', ingredients: [
    { id: 'rice', name: 'Brown rice' }, { id: 'chickpea', name: 'Chickpeas' },
  ], cuisine: 'Mediterranean', dietary_tags: ['vegan', 'gluten-free'] },
  { id: 'rice-soup', name: 'Rice and chickpea soup', ingredients: [
    { id: 'rice', name: 'Brown rice' }, { id: 'chickpea', name: 'Chickpeas' },
  ], cuisine: null, dietary_tags: ['vegan'] },
];

test('reads and replaces the exact account recipe-library contract with fresh ephemeral tokens', async () => {
  const calls = []; let tokenNumber = 0;
  const client = createApiClient({ baseUrl: '/api/', getAccessToken: () => `recipe-${++tokenNumber}`,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response(calls.length === 1
        ? { revision: 4, recipes: recipeCatalog }
        : { revision: 5, recipes: recipeCatalog });
    } });

  assert.deepEqual(await client.getRecipes(), { revision: 4, recipes: recipeCatalog });
  assert.deepEqual(await client.putRecipes(4, recipeCatalog), { revision: 5, recipes: recipeCatalog });
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method]), [
    ['/api/v1/recipes', 'GET'], ['/api/v1/recipes', 'PUT'],
  ]);
  assert.equal(calls[0].init.body, undefined);
  assert.deepEqual(JSON.parse(calls[1].init.body), { expected_revision: 4, recipes: recipeCatalog });
  assert.deepEqual(calls.map(call => call.init.headers.Authorization), ['Bearer recipe-1', 'Bearer recipe-2']);
  assert.equal(tokenNumber, 2, 'each request obtains a fresh token from the host');
  assert.equal(calls.every(call => !call.url.includes('Chickpeas') && !call.url.includes('rice-bowl')), true);
  assert.equal(calls.every(call => call.init.credentials === 'omit' && call.init.cache === 'no-store'), true);
  assert.equal(JSON.stringify(client).includes('recipe-1'), false);
});

test('rejects malformed recipes, unknown fields, and oversized recipe catalogs', async () => {
  const good = { revision: 1, recipes: recipeCatalog };
  const tooManyRecipes = { revision: 1, recipes: Array.from({ length: 101 }, (_, index) => ({
    ...recipeCatalog[0], id: `recipe-${index}`,
  })) };
  const tooManyUniqueIngredients = { revision: 1, recipes: Array.from({ length: 11 }, (_, recipeIndex) => ({
    id: `recipe-${recipeIndex}`, name: 'Recipe', cuisine: null, dietary_tags: [],
    ingredients: Array.from({ length: 50 }, (_, ingredientIndex) => ({
      id: `i-${recipeIndex}-${ingredientIndex}`, name: `Ingredient ${recipeIndex}-${ingredientIndex}`,
    })),
  })) };
  const invalidResponses = [
    { ...good, extra: true },
    { ...good, revision: -1 },
    { ...good, revision: Number.MAX_SAFE_INTEGER + 1 },
    tooManyRecipes,
    tooManyUniqueIngredients,
    { revision: 1, recipes: [{ ...recipeCatalog[0], extra: true }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], name: ' Recipe' }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], name: '\ud800' }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], cuisine: 'x'.repeat(81) }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], dietary_tags: Array(51).fill('vegan') }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], dietary_tags: [' vegan'] }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], ingredients: [{ id: 'bad/id', name: 'Rice' }] }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], ingredients: [{ ...recipeCatalog[0].ingredients[0], extra: true }] }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], ingredients: [recipeCatalog[0].ingredients[0], recipeCatalog[0].ingredients[0]] }] },
    { revision: 1, recipes: [{ ...recipeCatalog[0], ingredients: [{ id: 'rice', name: 'Brown rice' }, { id: 'rice', name: 'White rice' }] }] },
    { revision: 1, recipes: [recipeCatalog[0], { ...recipeCatalog[1], id: recipeCatalog[0].id }] },
  ];
  for (const payload of invalidResponses) {
    const { client } = harness(response(payload));
    await assert.rejects(client.getRecipes(), error => error.kind === 'response');
  }
  const badSaveResponse = createApiClient({ getAccessToken: () => 't', fetchImpl: async () => response({
    revision: 2, recipes: [{ ...recipeCatalog[0], name: 'Server changed this' }],
  }) });
  await assert.rejects(badSaveResponse.putRecipes(1, [recipeCatalog[0]]), error => error.kind === 'response');
});

test('validates recipe-library writes before auth and strips no unknown data into the request', () => {
  let tokenCalls = 0, fetchCalls = 0;
  const client = createApiClient({ getAccessToken: () => { tokenCalls++; return 't'; },
    fetchImpl: async () => { fetchCalls++; return response({ revision: 1, recipes: recipeCatalog }); } });
  for (const [revision, recipes, options] of [
    [0, [{ ...recipeCatalog[0], secret: 'do not send' }], {}],
    [0, [{ ...recipeCatalog[0], ingredients: [] }], {}],
    [0, [{ ...recipeCatalog[0], dietary_tags: ['\0'] }], {}],
    [0, [{ ...recipeCatalog[0], name: 'x'.repeat(121) }], {}],
    [0, [{ ...recipeCatalog[0], ingredients: Array(51).fill(recipeCatalog[0].ingredients[0]) }], {}],
    [0, Array.from({ length: 101 }, (_, index) => ({ ...recipeCatalog[0], id: `recipe-${index}` })), {}],
    [Number.MAX_SAFE_INTEGER, recipeCatalog, {}],
    [0, recipeCatalog, { ownerId: 'other-account' }],
  ]) assert.throws(() => client.putRecipes(revision, recipes, options), error => error.kind === 'request');
  assert.throws(() => client.getRecipes({ ownerId: 'other-account' }), error => error.kind === 'request');
  assert.equal(tokenCalls, 0);
  assert.equal(fetchCalls, 0);
});

test('sends only revision references to the meal-candidate route and validates bound results', async () => {
  const recommended = { type: 'recommendations', pantry_revision: 7, preferences_revision: 8, recipe_revision: 9,
    recipe_source_revision: 9, candidates: [{ id: 'rice-bowl', recipe_revision: 9,
      name: 'Chickpea rice bowl', ingredients: recipeCatalog[0].ingredients,
      cuisine: 'Mediterranean', dietary_tags: ['vegan'] }], provenance: 'Copied from the trusted catalog.' };
  const clarification = { type: 'clarification', question: 'Review the saved allergy notes before proceeding.', candidates: [],
    pantry_revision: 7, preferences_revision: 8, recipe_revision: 9, recipe_source_revision: 9 };
  const calls = []; let tokenNumber = 0;
  const client = createApiClient({ baseUrl: '/api', getAccessToken: () => `meal-${++tokenNumber}`,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response(calls.length === 1 ? recommended : clarification);
    } });
  assert.deepEqual(await client.getMealCandidates({ pantryRevision: 7, preferencesRevision: 8, recipeRevision: 9 }), recommended);
  assert.deepEqual(await client.getMealCandidates({ pantryRevision: 7, preferencesRevision: 8, recipeRevision: 9 }), clarification);
  assert.deepEqual(calls.map(call => [call.url, call.init.method]), [
    ['/api/v1/recipes/meal-candidates', 'POST'], ['/api/v1/recipes/meal-candidates', 'POST'],
  ]);
  assert.deepEqual(calls.map(call => JSON.parse(call.init.body)), [
    { pantry_revision: 7, preferences_revision: 8, recipe_revision: 9 },
    { pantry_revision: 7, preferences_revision: 8, recipe_revision: 9 },
  ]);
  assert.deepEqual(calls.map(call => call.init.headers.Authorization), ['Bearer meal-1', 'Bearer meal-2']);
  assert.equal(calls.every(call => !call.url.includes('rice-bowl') && !call.url.includes('Chickpeas')), true);
  assert.equal(calls.every(call => !call.init.body.includes('Chickpeas') && !call.init.body.includes('Mediterranean')), true);
  assert.equal(calls.every(call => call.init.credentials === 'omit' && call.init.cache === 'no-store'), true);
  assert.equal(tokenNumber, 2);
});

test('rejects malformed meal-candidate context and hides server error details', async () => {
  const good = { type: 'recommendations', pantry_revision: 7, preferences_revision: 8, recipe_revision: 9,
    recipe_source_revision: 9, candidates: [{ id: 'rice-bowl', recipe_revision: 9,
      name: 'Chickpea rice bowl', ingredients: recipeCatalog[0].ingredients,
      cuisine: 'Mediterranean', dietary_tags: ['vegan'] }], provenance: 'Copied from the trusted catalog.' };
  for (const payload of [
    { ...good, extra: 'private' },
    { ...good, pantry_revision: 6 },
    { ...good, recipe_source_revision: 8 },
    { ...good, candidates: [{ ...good.candidates[0], recipe_revision: 8 }] },
    { ...good, candidates: [{ ...good.candidates[0], recipe_revision: -1 }] },
    { ...good, candidates: [{ ...good.candidates[0], ingredients: [{ id: 'bad/id', name: 'Rice' }] }] },
    { ...good, candidates: [{ ...good.candidates[0], secret: 'private' }] },
    { ...good, candidates: [{ ...good.candidates[0], dietary_tags: [' vegan'] }] },
    { type: 'clarification', question: 'Need context', candidates: [good.candidates[0]], pantry_revision: 7,
      preferences_revision: 8, recipe_revision: 9, recipe_source_revision: 9 },
    { type: 'clarification', question: 'Need context', candidates: [], pantry_revision: 7,
      preferences_revision: 8, recipe_revision: 9, recipe_source_revision: 9, secret: 'private' },
  ]) {
    const { client } = harness(response(payload));
    await assert.rejects(client.getMealCandidates({ pantryRevision: 7, preferencesRevision: 8, recipeRevision: 9 }), error => error.kind === 'response');
  }
  let tokens = 0, calls = 0;
  const client = createApiClient({ getAccessToken: () => { tokens++; return 't'; }, fetchImpl: async () => { calls++; return response(good); } });
  for (const options of [
    {}, { pantryRevision: -1, preferencesRevision: 8, recipeRevision: 9 },
    { pantryRevision: Number.MAX_SAFE_INTEGER + 1, preferencesRevision: 8, recipeRevision: 9 },
    { pantryRevision: 7, preferencesRevision: 8, recipeRevision: 9, pantry: ['rice'] },
  ]) assert.throws(() => client.getMealCandidates(options), error => error.kind === 'request');
  assert.equal(tokens, 0); assert.equal(calls, 0);

  const conflict = harness(response({ error: { code: 'meal_context_changed', message: 'private pantry and allergy facts', request_id: 'meal-conflict' } }, { status: 409 }));
  await assert.rejects(conflict.client.getMealCandidates({ pantryRevision: 7, preferencesRevision: 8, recipeRevision: 9 }), error => {
    assert.equal(error.code, 'meal_context_changed');
    assert.equal(error.status, 409);
    assert.equal(error.requestId, 'meal-conflict');
    assert.doesNotMatch(error.message, /private pantry|allergy facts/);
    return true;
  });
  const unavailable = harness(response({ error: {
    code: 'meal_candidates_unavailable', message: 'provider details and private meal data', request_id: 'meal-unavailable',
  } }, { status: 503 }));
  await assert.rejects(unavailable.client.getMealCandidates({ pantryRevision: 7, preferencesRevision: 8, recipeRevision: 9 }), error => {
    assert.equal(error.code, 'meal_candidates_unavailable');
    assert.equal(error.status, 503);
    assert.doesNotMatch(error.message, /provider details|private meal data/);
    return true;
  });
  const missingSession = createApiClient({ getAccessToken: () => { throw new Error('do not expose this'); },
    fetchImpl: async () => assert.fail('an unavailable session must not fetch') });
  await assert.rejects(missingSession.getRecipes(), error => error.kind === 'auth' && !error.message.includes('do not expose'));
});

test('applies the common response bound to account recipe data', async () => {
  const client = createApiClient({ maxResponseBytes: 64, getAccessToken: () => 'temporary',
    fetchImpl: async () => response({ revision: 1, recipes: recipeCatalog }) });
  await assert.rejects(client.getRecipes(), error => error.kind === 'response' && /too large/i.test(error.message));
});
