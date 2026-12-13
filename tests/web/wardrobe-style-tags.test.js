'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../../apps/web/wardrobe-domain.js');
const Account = require('../../apps/web/wardrobe-account.js');
const { createApiClient } = require('../../apps/web/api-client.js');

const garment = (id, category = 'top', extra = {}) => ({ id, name: `Item ${id}`, category, color: 'Blue',
  occasion: 'any', available: true, style_tags: [], ...extra });
function wardrobe(revision = 3, garments = []) { return { version: 1, revision, garments, outfits: [] }; }
function response(payload) {
  return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
}

test('style tag parsing trims and case-fold deduplicates while preserving first spelling', () => {
  assert.deepEqual(D.parseStyleTags('  Minimal, linen , MINIMAL, STRASSE, Straße,  '), ['Minimal', 'linen', 'STRASSE']);
  assert.deepEqual(D.parseStyleTags('Soft,  soft ,Tailored'), ['Soft', 'Tailored']);
  assert.deepEqual(D.parseStyleTags('ﬀ, FF, Ａ, A'), ['ﬀ', 'Ａ', 'A'], 'case folding preserves compatibility-distinct exact labels');
});

test('style tags enforce service bounds, trimmed values, controls and case-fold uniqueness', () => {
  assert.throws(() => D.parseStyleTags(Array.from({ length: 11 }, (_, index) => `style-${index}`).join(',')), /no more than 10/);
  assert.throws(() => D.parseStyleTags('x'.repeat(41)), /1–40/);
  assert.throws(() => D.validateStyleTags([' linen']), /1–40/);
  assert.throws(() => D.validateStyleTags(['linen', 'LINEN']), /unique/);
  assert.throws(() => D.validateStyleTags(['bad\nlabel']), /control/);
  assert.throws(() => D.validateStyleTags(['bad\u0085label']), /control/);
  assert.deepEqual(D.validateStyleTags([]), []);
});

test('legacy device garments read as untagged and keep their revision until the next normal write', () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const legacy = wardrobe(8, [{ id: 'legacy', name: 'Old tee', category: 'top', color: 'White', occasion: 'any', available: true }]);
  const raw = JSON.stringify(legacy); storage.setItem(D.KEY, raw);
  const store = D.createStore(storage), loaded = store.read();
  assert.equal(loaded.token, raw, 'migration does not rewrite storage just by reading');
  assert.equal(loaded.state.revision, 8);
  assert.deepEqual(loaded.state.garments[0].style_tags, []);
  const saved = store.write(loaded.token, loaded.state);
  assert.equal(saved.state.revision, 9);
  assert.deepEqual(JSON.parse(storage.getItem(D.KEY)).garments[0].style_tags, []);
});

test('account import preserves account and device tags while remapping only imported IDs', () => {
  globalThis.Wardrobe = D;
  const account = wardrobe(5, [garment('existing', 'top', { style_tags: ['Classic'] })]);
  const device = wardrobe(2, [garment('device-top', 'top', { style_tags: ['linen', 'Relaxed'] })]);
  const merged = Account.mergeWardrobes(account, device, () => 'imported-id');
  assert.deepEqual(merged.garments.map(item => item.style_tags), [['Classic'], ['linen', 'Relaxed']]);
  assert.equal(merged.garments[1].id, 'imported-id');
});

test('account add and edit save with explicit revision, preserve tags and reject stale writes', async () => {
  globalThis.Wardrobe = D;
  let server = wardrobe(5, [garment('existing', 'top', { style_tags: ['Classic'] })]);
  const calls = [];
  const api = {
    getWardrobe: async () => structuredClone(server),
    getPreferences: async () => ({ revision: 2, meal: { allergies: [], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: [] },
      wardrobe: { preferred_colors: [], preferred_styles: ['minimal'] } }),
    putWardrobe: async (value, options) => {
      calls.push({ value: structuredClone(value), expectedRevision: options.expectedRevision });
      if (options.expectedRevision !== server.revision) throw Object.assign(new Error('conflict'), { status: 409, code: 'wardrobe_conflict' });
      server = { version: 1, revision: server.revision + 1, garments: structuredClone(value.garments), outfits: structuredClone(value.outfits) };
      return structuredClone(server);
    },
  };
  const controller = Account.createController({ apiClient: api, idFactory: () => 'new-item' });
  assert.equal(await controller.load(), true);
  assert.deepEqual(controller.getState().account.garments[0].style_tags, ['Classic']);
  assert.equal(await controller.saveGarment({ name: 'Linen shirt', category: 'top', color: 'Cream', occasion: 'any', available: true, style_tags: ['linen', 'Linen', 'soft'] }), true);
  assert.equal(calls[0].expectedRevision, 5);
  assert.deepEqual(calls[0].value.garments[1].style_tags, ['linen', 'soft']);
  assert.equal(controller.getState().account.revision, 6);
  assert.equal(await controller.saveGarment({ id: 'new-item', name: 'Updated shirt', category: 'top', color: 'Cream', occasion: 'any', available: true, style_tags: ['office'] }), true);
  assert.equal(calls[1].expectedRevision, 6);
  assert.deepEqual(calls[1].value.garments.find(item => item.id === 'new-item').style_tags, ['office']);

  server = { ...server, revision: server.revision + 1 };
  assert.equal(await controller.saveGarment({ id: 'new-item', name: 'Stale edit', category: 'top', color: 'Cream', occasion: 'any', available: true, style_tags: [] }), false);
  assert.equal(calls[2].expectedRevision, 7);
  assert.equal(controller.getState().stale, true);
  assert.match(controller.getState().notice, /reload.*before saving/i);
  assert.equal(await controller.saveGarment({ id: 'new-item', name: 'Blocked edit', category: 'top', color: 'Cream', occasion: 'any', available: true, style_tags: [] }), false);
  assert.equal(calls.length, 3, 'no further writes before fresh load');
  await controller.load();
  assert.equal(controller.getState().stale, false);
  controller.destroy();
  assert.equal(controller.getState().account, null, 'session teardown clears loaded account state');
});

test('API wardrobe writes add style_tags but recommendation request contract stays unchanged', async () => {
  const calls = [];
  const client = createApiClient({ getAccessToken: () => 'token', fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (init.method === 'PUT') return response({ version: 1, revision: 1, garments: [
      garment('tagged', 'top', { style_tags: ['Linen'] }),
    ], outfits: [] });
    if (url.endsWith('/outfit-recommendations')) return response({ type: 'clarification',
      question: 'Add an eligible saved outfit.', wardrobe_revision: 1, preference_revision: 2 });
    return response({ version: 1, revision: 1, garments: [garment('tagged', 'top', { style_tags: ['Linen'] })], outfits: [] });
  } });
  await client.putWardrobe({ garments: [garment('tagged', 'top')], outfits: [] }, { expectedRevision: 0 });
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.garments[0].style_tags, []);
  assert.equal(body.expected_revision, 0);
  await client.recommendOutfits({ occasion: 'work', shareWardrobeWithAI: true });
  assert.deepEqual(JSON.parse(calls[1].init.body), { occasion: 'work', share_wardrobe_with_ai: true });
  assert.equal(calls[1].init.body.includes('style_tags'), false);
  assert.equal(calls[1].init.body.includes('preferred_styles'), false);
});
