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
