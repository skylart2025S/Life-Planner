'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiClientError, createApiClient } = require('../../apps/web/api-client.js');

function response(payload, { status = 200 } = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}
function recommendation(overrides = {}) {
  return {
    type: 'recommendations', wardrobe_revision: 4, preference_revision: 6,
    candidates: [{ id: 'saved-outfit', name: 'Office look', items: [
      { slot: 'top', garment_id: 'linen-shirt', name: 'Linen shirt', color: 'Cream' },
      { slot: 'bottom', garment_id: 'trousers', name: 'Trousers', color: 'Camel' },
      { slot: 'shoes', garment_id: 'loafers', name: 'Loafers', color: 'Brown' },
    ] }], provenance: 'Ranked by saved preferred colors.', ...overrides,
  };
}

test('requires per-request consent before token retrieval and sends only occasion plus literal consent', async () => {
  let tokenCalls = 0, fetchCall;
  const api = createApiClient({
    getAccessToken: () => { tokenCalls++; return 'session-token'; },
    fetchImpl: async (url, init) => { fetchCall = { url, init }; return response({ type: 'clarification', question: 'Do you have a different occasion in mind?', wardrobe_revision: 4, preference_revision: 6 }); },
  });
  assert.throws(() => api.recommendOutfits({ occasion: 'work', shareWardrobeWithAI: false }),
    error => error instanceof ApiClientError && error.kind === 'consent');
  assert.throws(() => api.recommendOutfits({ occasion: 'work' }), /Choose to share/);
  assert.equal(tokenCalls, 0);
  const result = await api.recommendOutfits({ occasion: 'work', shareWardrobeWithAI: true });
  assert.equal(result.type, 'clarification');
  assert.equal(fetchCall.url, '/v1/wardrobe/outfit-recommendations');
  assert.equal(fetchCall.init.method, 'POST');
  assert.deepEqual(JSON.parse(fetchCall.init.body), { occasion: 'work', share_wardrobe_with_ai: true });
  assert.equal(fetchCall.init.credentials, 'omit');
  assert.equal(fetchCall.init.cache, 'no-store');
  assert.equal(tokenCalls, 1);
});

test('validates recommendation and clarification response contracts and rejects malformed candidates', async () => {
  const payloads = [recommendation(), { type: 'clarification', question: 'Which occasion?', wardrobe_revision: 4, preference_revision: 6 }];
  const api = createApiClient({ getAccessToken: () => 't', fetchImpl: async () => response(payloads.shift()) });
  const result = await api.recommendOutfits({ occasion: 'casual', shareWardrobeWithAI: true });
  assert.equal(result.candidates[0].items[0].name, 'Linen shirt');
  assert.equal((await api.recommendOutfits({ occasion: 'casual', shareWardrobeWithAI: true })).type, 'clarification');

  for (const malformed of [
    recommendation({ candidates: [] }),
    recommendation({ wardrobe_revision: -1 }),
    recommendation({ candidates: [{ id: 'saved-outfit', name: 'Office', items: [{ slot: 'unsupported', garment_id: 'shirt', name: 'Shirt', color: 'Red' }] }] }),
    { type: 'clarification', question: '', wardrobe_revision: 4, preference_revision: 6 },
    { type: 'clarification', question: 'x'.repeat(501), wardrobe_revision: 4, preference_revision: 6 },
    { type: 'clarification', question: 'Which occasion?', wardrobe_revision: -1, preference_revision: 6 },
    { type: 'clarification', question: 'Which occasion?', wardrobe_revision: 4, preference_revision: 1.5 },
  ]) {
    const invalid = createApiClient({ getAccessToken: () => 't', fetchImpl: async () => response(malformed) });
    await assert.rejects(invalid.recommendOutfits({ occasion: 'casual', shareWardrobeWithAI: true }),
      error => error instanceof ApiClientError && error.kind === 'response');
  }
  const textPayload = recommendation({ candidates: [{ id: 'saved-outfit', name: '<img src=x>', items: [
    { slot: 'top', garment_id: 'shirt', name: '<script>alert(1)</script>', color: 'Red' },
    { slot: 'bottom', garment_id: 'pants', name: 'Pants', color: 'Blue' },
    { slot: 'shoes', garment_id: 'shoes', name: 'Shoes', color: 'Black' },
  ] }] });
  const textOnly = createApiClient({ getAccessToken: () => 't', fetchImpl: async () => response(textPayload) });
  const textResult = await textOnly.recommendOutfits({ occasion: 'casual', shareWardrobeWithAI: true });
  assert.equal(textResult.candidates[0].name, '<img src=x>', 'HTML-looking provider text remains plain data for textContent rendering');
});

test('rejects unsupported occasions and honors cancellation without a request', async () => {
  let calls = 0;
  const api = createApiClient({ getAccessToken: () => 't', fetchImpl: async () => { calls++; return response(recommendation()); } });
  assert.throws(() => api.recommendOutfits({ occasion: 'any', shareWardrobeWithAI: true }), /Choose a valid occasion/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(api.recommendOutfits({ occasion: 'work', shareWardrobeWithAI: true, signal: controller.signal }),
    error => error.kind === 'aborted');
  assert.equal(calls, 0);
});

test('maps stale owner-context conflicts to the reload instruction', async () => {
  const api = createApiClient({ getAccessToken: () => 't', fetchImpl: async () => response({
    error: { code: 'outfit_context_changed', message: 'sensitive details are not trusted' },
  }, { status: 409 }) });
  await assert.rejects(api.recommendOutfits({ occasion: 'work', shareWardrobeWithAI: true }), error =>
    error instanceof ApiClientError && error.status === 409 &&
    error.code === 'outfit_context_changed' && /Reload before trying again/.test(error.message));
});
