'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const D = require('../../apps/web/wardrobe-domain.js');
globalThis.Wardrobe = D;
const { createController, mergeWardrobes } = require('../../apps/web/wardrobe-account.js');

function memoryStore(initial = D.empty()) {
  let raw = initial.revision ? JSON.stringify(D.validate(initial)) : null;
  return {
    read() { return { token: raw, state: raw === null ? D.empty() : D.validate(JSON.parse(raw)) }; },
    write(token, next) {
      if (token !== raw) throw new Error('device changed');
      const current = raw === null ? D.empty() : D.validate(JSON.parse(raw));
      raw = JSON.stringify(D.validate({ ...next, revision: current.revision + 1 }));
      return this.read();
    },
    raw: () => raw,
  };
}
function localWardrobe() {
  const garments = [
    { id: 'shirt', name: 'Linen shirt', category: 'top', color: 'Cream', occasion: 'any', available: true },
    { id: 'pants', name: 'Trousers', category: 'bottom', color: 'Navy', occasion: 'work', available: true },
    { id: 'shoes', name: 'Shoes', category: 'shoes', color: 'Brown', occasion: 'any', available: true },
  ];
  return D.validate({ ...D.empty(), revision: 1, garments,
    outfits: [{ id: 'outfit', name: 'Office', items: { top: 'shirt', bottom: 'pants', shoes: 'shoes' } }] });
}
function accountWardrobe() {
  return { version: 1, revision: 4, garments: [
    { id: 'shirt', name: 'Existing tee', category: 'top', color: 'Black', occasion: 'any', available: true },
    { id: 'bottom', name: 'Jeans', category: 'bottom', color: 'Blue', occasion: 'any', available: true },
    { id: 'shoes', name: 'Sneakers', category: 'shoes', color: 'White', occasion: 'any', available: true },
  ], outfits: [{ id: 'outfit', name: 'Existing', items: { top: 'shirt', bottom: 'bottom', shoes: 'shoes' } }] };
}
function fakeLocks() { return { calls: [], async request(name, fn) { this.calls.push(name); return fn(); } }; }
function fakeApi(initial = accountWardrobe()) {
  let server = JSON.parse(JSON.stringify(initial));
  const preferences = { revision: 6,
    meal: { allergies: [], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: [] },
    wardrobe: { preferred_colors: ['Cream', 'Camel'], preferred_styles: [] } };
  const calls = [];
  const api = {
    async getWardrobe({ signal } = {}) {
      calls.push({ method: 'GET', signal });
      if (signal?.aborted) throw Object.assign(new Error('canceled'), { kind: 'aborted' });
      return JSON.parse(JSON.stringify(server));
    },
    async getPreferences({ signal } = {}) {
      calls.push({ method: 'GET-PREFERENCES', signal });
      if (signal?.aborted) throw Object.assign(new Error('canceled'), { kind: 'aborted' });
      return JSON.parse(JSON.stringify(preferences));
    },
    async putWardrobe(value, { expectedRevision, signal } = {}) {
      calls.push({ method: 'PUT', value: JSON.parse(JSON.stringify(value)), expectedRevision, signal });
      if (signal?.aborted) throw Object.assign(new Error('canceled'), { kind: 'aborted' });
      if (expectedRevision !== server.revision) throw Object.assign(new Error('Account wardrobe changed. Reload it before importing again.'), { status: 409, code: 'wardrobe_conflict' });
      server = { version: 1, revision: server.revision + 1, garments: value.garments, outfits: value.outfits };
      return JSON.parse(JSON.stringify(server));
    },
    calls,
    current: () => JSON.parse(JSON.stringify(server)),
  };
  return api;
}
function controller(apiClient, store = memoryStore(localWardrobe()), locks = fakeLocks(), idFactory) {
  return { view: createController({ apiClient, deviceStore: store, locks, idFactory, storageKey: D.KEY }), store, locks };
}

test('unconfigured session shows no account and makes no API call', async () => {
  let calls = 0;
  const c = createController({ deviceStore: memoryStore(), locks: fakeLocks(), storageKey: D.KEY });
  assert.equal(c.getState().connected, false);
  assert.match(c.getState().notice, /not configured/i);
  assert.equal(await c.load(), false);
  assert.equal(await c.prepareImport(), false);
  assert.equal(await c.confirmImport(), false);
  assert.equal(calls, 0);
});

test('merge remaps every imported ID and updates outfit garment references', () => {
  let n = 0;
  const merged = mergeWardrobes(accountWardrobe(), localWardrobe(), () => `imported-${++n}`);
  assert.equal(merged.garments.length, 6);
  assert.equal(merged.outfits.length, 2);
  const imported = merged.outfits.find(o => o.id === 'imported-4');
  assert.deepEqual(imported.items, { top: 'imported-1', bottom: 'imported-2', shoes: 'imported-3' });
  assert.deepEqual(merged.garments.slice(-3).map(g => g.id), ['imported-1', 'imported-2', 'imported-3']);
  assert.notEqual(merged.garments[0].id, merged.garments[3].id, 'same IDs in the two stores do not collide');
  const full = accountWardrobe();
  for (let i = 0; i < 197; i++) full.garments.push({ id: `extra-${i}`, name: `Extra ${i}`, category: 'layer', color: 'Gray', occasion: 'any', available: true });
  assert.throws(() => mergeWardrobes(full, localWardrobe()), /exceeds the account limit/);
});

test('preview and cancel never write either wardrobe; confirmed copy preserves device source', async () => {
  const local = memoryStore(localWardrobe()), localBefore = local.raw();
  const api = fakeApi(), c = controller(api, local, fakeLocks(), (() => { let n = 0; return () => `copy-${++n}`; })());
  assert.equal(await c.view.load(), true);
  assert.equal(await c.view.prepareImport(), true);
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 0);
  c.view.cancelImport();
  assert.equal(c.view.getState().preview, null);
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(local.raw(), localBefore);
  assert.equal(await c.view.prepareImport(), true);
  const preview = c.view.getState().preview;
  assert.equal(preview.sourceRevision, 1);
  assert.equal(await c.view.confirmImport(), true);
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 1);
  assert.equal(api.calls.find(call => call.method === 'PUT').expectedRevision, 4);
  assert.equal(api.current().garments.length, 6);
  assert.equal(api.current().outfits.length, 2);
  assert.equal(local.raw(), localBefore, 'account import copies without changing device data');
  assert.match(c.view.getState().notice, /device wardrobe is unchanged/i);
});

test('account revision conflict preserves the loaded data, marks stale, and offers reload', async () => {
  const api = fakeApi(), c = controller(api);
  await c.view.load(); await c.view.prepareImport();
  const backing = api;
  const originalPut = backing.putWardrobe;
  backing.putWardrobe = async (...args) => { backing.calls.push({ method: 'PUT-attempt' }); throw Object.assign(new Error('The account wardrobe changed. Reload it before importing again.'), { status: 409, code: 'wardrobe_conflict' }); };
  assert.equal(await c.view.confirmImport(), false);
  assert.equal(c.view.getState().account.revision, 4);
  assert.equal(c.view.getState().stale, true);
  assert.equal(c.view.getState().preview, null);
  assert.match(c.view.getState().notice, /Reload it/i);
  assert.equal(await c.view.prepareImport(), false);
  backing.putWardrobe = originalPut;
  assert.equal(await c.view.load(), true);
  assert.equal(c.view.getState().stale, false);
});

test('rejects a changed device revision/token at confirmation without an account write', async () => {
  const local = memoryStore(localWardrobe()), api = fakeApi(), locks = fakeLocks();
  const c = controller(api, local, locks);
  await c.view.load(); await c.view.prepareImport();
  const beforeChange = local.raw();
  local.write(beforeChange, D.updateGarment(local.read().state, { ...localWardrobe().garments[0], name: 'Changed locally' }));
  const afterChange = local.raw();
  assert.equal(await c.view.confirmImport(), false);
  assert.equal(api.calls.some(call => call.method === 'PUT'), false);
  assert.equal(local.raw(), afterChange, 'rejecting a source change does not overwrite local data');
  assert.match(c.view.getState().error, /device wardrobe changed/i);
  assert.equal(c.view.getState().preview, null, 'changed source requires a fresh preview');
  assert.match(c.view.getState().notice, /Preview the copy again/i);
  assert.ok(locks.calls.includes(D.KEY));
});

test('failed account write retains the account and device snapshots and does not overwrite device data', async () => {
  const local = memoryStore(localWardrobe()), rawBefore = local.raw(), api = fakeApi(), c = controller(api, local);
  await c.view.load(); await c.view.prepareImport();
  api.putWardrobe = async () => { throw Object.assign(new Error('The request could not be completed.'), { status: 503 }); };
  assert.equal(await c.view.confirmImport(), false);
  assert.equal(c.view.getState().account.revision, 4, 'the last known account snapshot remains visible');
  assert.ok(c.view.getState().preview, 'the exact confirmed candidate can be retried or canceled');
  assert.equal(local.raw(), rawBefore, 'a failed account write never changes local storage');
});

test('cancel is disabled and ignored while the confirmed account write is in flight', async () => {
  const local = memoryStore(localWardrobe()), api = fakeApi(), c = controller(api);
  await c.view.load(); await c.view.prepareImport();
  let resolvePut;
  api.putWardrobe = async (value, options) => {
    api.calls.push({ method: 'PUT-deferred', value, expectedRevision: options.expectedRevision });
    return new Promise(resolve => { resolvePut = resolve; });
  };
  const pending = c.view.confirmImport();
  await Promise.resolve();
  assert.equal(c.view.getState().busy, true);
  assert.ok(c.view.getState().preview);
  c.view.cancelImport();
  assert.ok(c.view.getState().preview, 'cancel while saving must not claim the import was canceled');
  assert.equal(c.view.getState().notice, 'Saving the confirmed merge to the account wardrobe…');
  resolvePut({ version: 1, revision: 5, garments: api.calls.find(call => call.method === 'PUT-deferred').value.garments,
    outfits: api.calls.find(call => call.method === 'PUT-deferred').value.outfits });
  assert.equal(await pending, true);
  assert.equal(c.view.getState().preview, null);
  assert.match(c.view.getState().notice, /Import saved to the account wardrobe/);
});

test('disconnect clears account data and cancels active account requests', async () => {
  const api = fakeApi(), c = controller(api);
  await c.view.load();
  assert.ok(c.view.getState().account);
  c.view.destroy();
  assert.equal(c.view.getState().connected, false);
  assert.equal(c.view.getState().account, null);
  assert.equal(c.view.getState().preview, null);
  assert.equal(await c.view.load(), false);
  assert.equal(api.calls.filter(call => call.method === 'GET' || call.method === 'GET-PREFERENCES').length, 2);
});

test('outfit recommendations require per-request consent and never mutate or attach wardrobe data', async () => {
  const api = fakeApi(), c = controller(api);
  await c.view.load();
  assert.equal(c.view.getState().preferences.revision, 6);
  assert.equal(await c.view.requestOutfitRecommendations('work', false), false);
  assert.equal(api.calls.some(call => call.method === 'RECOMMEND'), false);
  const expected = { type: 'recommendations', wardrobe_revision: 4, preference_revision: 6,
    candidates: [{ id: 'outfit', name: 'Existing', items: [
      { slot: 'top', garment_id: 'shirt', name: 'Existing tee', color: 'Black' },
      { slot: 'bottom', garment_id: 'bottom', name: 'Jeans', color: 'Blue' },
      { slot: 'shoes', garment_id: 'shoes', name: 'Sneakers', color: 'White' },
    ] }], provenance: 'Ranked by saved preferred colors.' };
  api.recommendOutfits = async ({ occasion, shareWardrobeWithAI, signal }) => {
    api.calls.push({ method: 'RECOMMEND', occasion, shareWardrobeWithAI, signal });
    return JSON.parse(JSON.stringify(expected));
  };
  const before = JSON.stringify(api.current());
  assert.equal(await c.view.requestOutfitRecommendations('work', true), true);
  assert.deepEqual(api.calls.filter(call => call.method === 'RECOMMEND').map(({ occasion, shareWardrobeWithAI }) => ({ occasion, shareWardrobeWithAI })),
    [{ occasion: 'work', shareWardrobeWithAI: true }]);
  assert.deepEqual(c.view.getState().recommendation, expected);
  assert.equal(c.view.getState().recommendationNotice.includes('Nothing was changed'), true);
  assert.equal(api.calls.some(call => call.method === 'PUT'), false, 'recommendations do not write or attach an outfit');
  assert.equal(JSON.stringify(api.current()), before);
  api.getWardrobe = async () => { throw Object.assign(new Error('The service is temporarily unavailable.'), { status: 503 }); };
  assert.equal(await c.view.load(), false);
  assert.equal(c.view.getState().recommendation, null, 'a failed reload clears a previous recommendation');
  assert.equal(c.view.getState().stale, true, 'failed reload requires refreshing the old account snapshot');
});

test('clarification is revision-bound and wardrobe revision mismatch clears results and marks stale', async () => {
  const api = fakeApi(), c = controller(api);
  await c.view.load();
  api.recommendOutfits = async () => ({ type: 'clarification', question: '<img src=x onerror=alert(1)>', wardrobe_revision: 4, preference_revision: 6 });
  assert.equal(await c.view.requestOutfitRecommendations('casual', true), true);
  assert.equal(c.view.getState().clarification.question, '<img src=x onerror=alert(1)>');
  assert.equal(c.view.getState().recommendation, null);
  api.recommendOutfits = async () => ({ type: 'clarification', question: 'No eligible outfit.', wardrobe_revision: 3, preference_revision: 6 });
  assert.equal(await c.view.requestOutfitRecommendations('casual', true), false);
  assert.equal(c.view.getState().clarification, null, 'stale clarification is not shown');
  assert.equal(c.view.getState().stale, true);
  assert.match(c.view.getState().recommendationNotice, /changed while this request was running/i);
  await c.view.load();
  api.recommendOutfits = async () => ({ type: 'clarification', question: 'No eligible outfit.', wardrobe_revision: 4, preference_revision: 5 });
  assert.equal(await c.view.requestOutfitRecommendations('casual', true), false);
  assert.equal(c.view.getState().clarification, null, 'preference-stale clarification is not shown');
  assert.equal(c.view.getState().stale, true);
  assert.match(c.view.getState().recommendationNotice, /changed while this request was running/i);
  await c.view.load();
  api.recommendOutfits = async () => ({ type: 'recommendations', wardrobe_revision: 5, preference_revision: 6,
    candidates: [{ id: 'outfit', name: 'Outfit', items: [{ slot: 'top', garment_id: 'shirt', name: 'Shirt', color: 'Blue' }] }], provenance: 'Ranked.' });
  assert.equal(await c.view.requestOutfitRecommendations('casual', true), false);
  assert.equal(c.view.getState().recommendation, null);
  assert.equal(c.view.getState().stale, true);
  assert.match(c.view.getState().recommendationNotice, /changed while this request was running/i);
  await c.view.load();
  api.recommendOutfits = async () => ({ type: 'recommendations', wardrobe_revision: 4, preference_revision: 6,
    candidates: [{ id: 'outfit', name: 'Forged name', items: [
      { slot: 'top', garment_id: 'shirt', name: 'Existing tee', color: 'Black' },
      { slot: 'bottom', garment_id: 'bottom', name: 'Jeans', color: 'Blue' },
      { slot: 'shoes', garment_id: 'shoes', name: 'Sneakers', color: 'White' },
    ] }], provenance: 'Ranked.' });
  assert.equal(await c.view.requestOutfitRecommendations('casual', true), false);
  assert.equal(c.view.getState().recommendation, null, 'a response not grounded in the saved wardrobe is never shown');
  assert.equal(c.view.getState().stale, true);
});

test('recommendation snapshots are rejected if a saved garment is unavailable, wrong category, or wrong occasion', async () => {
  for (const [description, mutate, occasion] of [
    ['unavailable', garment => { garment.available = false; }, 'work'],
    ['wrong category', garment => { garment.category = 'bottom'; }, 'work'],
    ['wrong occasion', garment => { garment.occasion = 'casual'; }, 'work'],
  ]) {
    const api = fakeApi(), c = controller(api);
    await c.view.load();
    mutate(c.view.getState().account.garments.find(garment => garment.id === 'shirt'));
    api.recommendOutfits = async () => ({ type: 'recommendations', wardrobe_revision: 4, preference_revision: 6,
      candidates: [{ id: 'outfit', name: 'Existing', items: [
        { slot: 'top', garment_id: 'shirt', name: 'Existing tee', color: 'Black' },
        { slot: 'bottom', garment_id: 'bottom', name: 'Jeans', color: 'Blue' },
        { slot: 'shoes', garment_id: 'shoes', name: 'Sneakers', color: 'White' },
      ] }], provenance: 'Ranked.' });
    assert.equal(await c.view.requestOutfitRecommendations(occasion, true), false, `${description} item`);
    assert.equal(c.view.getState().recommendation, null);
    assert.equal(c.view.getState().stale, true);
    c.view.destroy();
  }
});

test('a server-side account change during ranking marks the loaded snapshot stale', async () => {
  const api = fakeApi(), c = controller(api);
  await c.view.load();
  api.recommendOutfits = async () => { throw Object.assign(
    new Error('The account wardrobe or saved preferences changed. Reload before trying again.'),
    { status: 409, code: 'outfit_context_changed' }); };
  assert.equal(await c.view.requestOutfitRecommendations('work', true), false);
  assert.equal(c.view.getState().recommendation, null);
  assert.equal(c.view.getState().clarification, null);
  assert.equal(c.view.getState().stale, true);
  assert.match(c.view.getState().recommendationNotice, /changed while this request was running/i);
  assert.equal(c.view.getState().recommendationError, null);
});

test('recommendation cancellation aborts pending request and clears results on session loss', async () => {
  const api = fakeApi(), c = controller(api);
  await c.view.load();
  let signal;
  api.recommendOutfits = ({ signal: requestSignal }) => {
    signal = requestSignal;
    return new Promise((resolve, reject) => requestSignal.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { kind: 'aborted' }))));
  };
  const pending = c.view.requestOutfitRecommendations('work', true);
  assert.equal(c.view.getState().recommendationBusy, true);
  c.view.cancelRecommendations();
  assert.equal(signal.aborted, true);
  assert.equal(await pending, false);
  assert.equal(c.view.getState().recommendationBusy, false);
  assert.equal(c.view.getState().recommendation, null);
  api.recommendOutfits = async () => ({ type: 'recommendations', wardrobe_revision: 4, preference_revision: 6,
    candidates: [{ id: 'outfit', name: 'Existing', items: [
      { slot: 'top', garment_id: 'shirt', name: 'Existing tee', color: 'Black' },
      { slot: 'bottom', garment_id: 'bottom', name: 'Jeans', color: 'Blue' },
      { slot: 'shoes', garment_id: 'shoes', name: 'Sneakers', color: 'White' },
    ] }], provenance: 'Ranked.' });
  await c.view.requestOutfitRecommendations('work', true);
  api.recommendOutfits = async () => { throw Object.assign(new Error('Sign in is required.'), { status: 401, kind: 'auth' }); };
  assert.equal(await c.view.requestOutfitRecommendations('work', true), false);
  assert.equal(c.view.getState().connected, false);
  assert.equal(c.view.getState().account, null);
  assert.equal(c.view.getState().preferences, null);
  c.view.destroy();
  assert.equal(c.view.getState().account, null);
  assert.equal(c.view.getState().preferences, null);
  assert.equal(c.view.getState().recommendation, null);
  assert.equal(c.view.getState().clarification, null);
});

test('page clearly separates account and device wardrobes and keeps account wiring out of local editor', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../apps/web/wardrobe.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../../apps/web/wardrobe-account.js'), 'utf8');
  assert.match(html, /Saved on this device/);
  assert.match(html, /id="account-wardrobe-title">Account wardrobe/);
  assert.match(html, /Available with account sign-in/);
  assert.doesNotMatch(html, /Saved to your signed-in account/);
  assert.match(html, /No account request has been made/);
  assert.match(html, /Preview copy from this device/);
  assert.match(html, /Import to account/);
  assert.match(html, /id="account-ai-consent" type="checkbox"(?![^>]*checked)/);
  assert.match(html, /If eligible saved outfits exist, the server sends OpenAI/);
  assert.match(html, /opaque outfit IDs \(so a result can be matched to your saved outfits\)/);
  assert.match(html, /agree to share eligible saved outfit IDs/);
  assert.match(html, /saved preferred colors, for ranking/);
  assert.match(html, /may incur OpenAI usage charges/);
  assert.match(html, /Your device wardrobe and plan or calendar events are not sent/);
  assert.match(html, /nothing is saved, changed, or attached/);
  assert.match(html, /Account-wardrobe AI recommendations are separate/);
  assert.match(html, /Account-wardrobe recommendations are separate/);
  assert.match(app, /locks\.request\(storageKey, async \(\) =>/);
  assert.match(app, /source\.token !== candidate\.sourceToken/);
  assert.match(app, /getAccessToken: \(\) => session\.getAccessToken\(\)/);
  assert.match(app, /cancel\.disabled = s\.busy/);
  assert.match(app, /node\.textContent = text/);
  assert.doesNotMatch(app, /innerHTML|insertAdjacentHTML/);
  assert.match(app, /if \(dead \|\| state\.busy\) return;/);
  assert.doesNotMatch(app, /localStorage\.setItem|localStorage\.removeItem/);
});
