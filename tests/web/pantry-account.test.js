'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Pantry = require('../../apps/web/pantry-account.js');

function initialPantry() {
  return { revision: 3, ingredients: [{ id: 'rice_1', name: 'Rice' }] };
}

function fakeApi(initial = initialPantry()) {
  let saved = structuredClone(initial);
  const calls = [];
  return {
    calls,
    current: () => structuredClone(saved),
    async getPantry({ signal } = {}) {
      calls.push({ method: 'GET', signal });
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { kind: 'aborted' });
      return structuredClone(saved);
    },
    async putPantry(expectedRevision, ingredients, { signal } = {}) {
      calls.push({ method: 'PUT', expectedRevision, ingredients: structuredClone(ingredients), signal });
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { kind: 'aborted' });
      if (expectedRevision !== saved.revision) throw Object.assign(new Error('stale'), { status: 409, code: 'pantry_conflict' });
      saved = { revision: saved.revision + 1, ingredients: structuredClone(ingredients) };
      return structuredClone(saved);
    },
  };
}

function makeController(api, token = async () => 'fresh-token', extras = {}) {
  return Pantry.createController({ apiClient: api, getAccessToken: token,
    idFactory: (() => { let id = 0; return () => `new_${++id}`; })(), ...extras });
}

test('no session means no request and only a fresh host token can authorize explicit loading', async () => {
  let calls = 0;
  const unavailable = Pantry.createController();
  assert.equal(unavailable.getState().connected, false);
  assert.equal(await unavailable.load(), false);
  assert.equal(calls, 0);

  const api = fakeApi();
  let tokenCalls = 0;
  const c = makeController(api, async () => { tokenCalls++; return 'fresh-token'; });
  assert.equal(api.calls.length, 0, 'constructing a controller does not fetch account data');
  assert.equal(await c.load(), true);
  assert.equal(tokenCalls, 1);
  assert.deepEqual(api.calls.map(call => call.method), ['GET']);
  assert.equal(c.getState().snapshot.revision, 3);
  assert.equal(c.getState().draft[0].name, 'Rice');
});

test('an absent or failed fresh token sends no account request and clears private state', async () => {
  const api = fakeApi();
  const c = makeController(api, async () => '');
  assert.equal(await c.load(), false);
  assert.equal(api.calls.length, 0);
  assert.equal(c.getState().connected, false);
  assert.equal(c.getState().snapshot, null);

  const secondApi = fakeApi();
  let valid = true;
  const second = makeController(secondApi, async () => valid ? 'valid-token' : null);
  assert.equal(await second.load(), true);
  assert.equal(second.addIngredient('Oats'), true);
  assert.equal(second.preview(), true);
  valid = false;
  assert.equal(await second.confirmSave({ confirmed: true }), false);
  assert.equal(secondApi.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(second.getState().connected, false);
  assert.deepEqual(second.getState().draft, []);
});

test('add, edit, remove and preview are local draft operations until explicit confirmed save', async () => {
  const api = fakeApi();
  const c = makeController(api);
  assert.equal(await c.load(), true);
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(c.addIngredient('Rolled oats'), true);
  assert.equal(c.setDraft([{ ...c.getState().draft[0], name: 'Brown rice' }, c.getState().draft[1]]), true);
  assert.equal(c.setDraft(c.getState().draft.slice(0, 1)), true, 'remove is represented by replacing the draft');
  assert.equal(c.getState().draft[0].name, 'Brown rice');
  assert.equal(c.preview(), true);
  assert.equal(Object.isFrozen(c.getState().preview), true);
  assert.equal(c.getState().preview.expectedRevision, 3);
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(await c.confirmSave({ confirmed: false }), false);
  assert.equal(await c.confirmSave(), false);
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(c.cancelPreview(), true);
  assert.equal(c.getState().preview, null);
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 0);

  assert.equal(c.preview(), true);
  assert.equal(await c.confirmSave({ confirmed: true }), true);
  const write = api.calls.find(call => call.method === 'PUT');
  assert.equal(write.expectedRevision, 3);
  assert.deepEqual(write.ingredients, [{ id: 'rice_1', name: 'Brown rice' }]);
  assert.equal(c.getState().snapshot.revision, 4);
  assert.equal(c.getState().preview, null);
});

test('validates pantry bounds and IDs while leaving name-equivalence rules to the API', async () => {
  const api = fakeApi({ revision: 0, ingredients: [] });
  const c = makeController(api);
  await c.load();
  assert.equal(c.setDraft(Array.from({ length: 51 }, (_, index) => ({ id: `i${index}`, name: `Food ${index}` }))), false);
  assert.equal(c.setDraft([{ id: 'bad id', name: 'Food' }]), false);
  assert.equal(c.setDraft([{ id: 'valid', name: ' Food ' }]), false);
  assert.equal(c.setDraft([{ id: 'one', name: 'Straße' }, { id: 'two', name: 'STRASSE' }]), true);
  assert.equal(c.preview(), true);
  assert.equal(c.getState().preview.ingredients[0].name, 'Straße');
  await c.cancelPreview();
  assert.equal(c.setDraft(Array.from({ length: 50 }, (_, index) => ({ id: `i${index}`, name: `Food ${index}` }))), true);
  assert.equal(c.addIngredient('Extra'), false);
  assert.equal(c.getState().draft.length, 50);
  assert.equal(c.preview(), true);
});

test('a stale revision locks all writes and requires a fresh explicit reload', async () => {
  const api = fakeApi();
  const c = makeController(api);
  await c.load();
  c.addIngredient('Oats');
  c.preview();
  const originalPut = api.putPantry;
  api.putPantry = async (...args) => {
    api.calls.push({ method: 'PUT-409', expectedRevision: args[0] });
    throw Object.assign(new Error('private stale detail'), { status: 409, code: 'pantry_conflict' });
  };
  assert.equal(await c.confirmSave({ confirmed: true }), false);
  assert.equal(c.getState().stale, true);
  assert.equal(c.getState().preview, null);
  assert.match(c.getState().notice, /Reload it/i);
  assert.equal(c.addIngredient('More'), false);
  assert.equal(c.preview(), false);
  assert.equal(api.calls.filter(call => call.method.startsWith('PUT')).length, 1);
  api.putPantry = originalPut;
  assert.equal(await c.load(), true);
  assert.equal(c.getState().stale, false);
  assert.equal(c.getState().snapshot.revision, 3);
});

test('401 clears loaded pantry, draft, preview, and connection state', async () => {
  const api = fakeApi();
  const c = makeController(api);
  await c.load();
  c.addIngredient('Private draft');
  c.preview();
  api.putPantry = async () => { throw Object.assign(new Error('unauthorized'), { status: 401 }); };
  assert.equal(await c.confirmSave({ confirmed: true }), false);
  assert.equal(c.getState().connected, false);
  assert.equal(c.getState().snapshot, null);
  assert.deepEqual(c.getState().draft, []);
  assert.equal(c.getState().preview, null);
});

test('disconnect aborts pending work and clears every private pantry value', async () => {
  const api = fakeApi();
  let resolveRead;
  api.getPantry = ({ signal } = {}) => new Promise((resolve, reject) => {
    resolveRead = resolve;
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { kind: 'aborted' })), { once: true });
  });
  const c = makeController(api);
  const pending = c.load();
  while (!resolveRead) await new Promise(resolve => setImmediate(resolve));
  c.destroy();
  resolveRead?.(initialPantry());
  assert.equal(await pending, false);
  assert.equal(c.getState().connected, false);
  assert.equal(c.getState().snapshot, null);
  assert.deepEqual(c.getState().draft, []);
  assert.equal(c.getState().preview, null);
});

class FakeElement {
  constructor(id = '') {
    this.id = id;
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.value = '';
    this.textContent = '';
  }
  addEventListener(type, callback) {
    const callbacks = this.listeners.get(type) || [];
    callbacks.push(callback);
    this.listeners.set(type, callbacks);
  }
  dispatch(type, event = {}) {
    for (const callback of this.listeners.get(type) || []) callback({ preventDefault() {}, key: '', ...event });
  }
  click() { if (!this.disabled) this.dispatch('click'); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = [...children]; }
  querySelectorAll() { return []; }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch('close'); }
}

function renderedPage() {
  const ids = ['account-panel', 'availability', 'load', 'reload', 'editor', 'status', 'error', 'validation',
    'ingredient-list', 'review-dialog', 'review-error', 'review-list', 'ingredient-name', 'add-ingredient', 'review', 'cancel-review', 'confirm-save'];
  const elements = new Map(ids.map(id => [id, new FakeElement(id)]));
  const documentStub = {
    readyState: 'complete',
    getElementById: id => elements.get(id) || null,
    createElement: () => new FakeElement(),
  };
  const windowListeners = new Map();
  const windowStub = {
    LifePlannerSessionProvider: null,
    LifePlannerApiClient: null,
    addEventListener(type, callback) { windowListeners.set(type, callback); },
    dispatch(type) { windowListeners.get(type)?.(); },
  };
  globalThis.document = documentStub;
  globalThis.window = windowStub;
  return { elements, window: windowStub, cleanup() { delete globalThis.document; delete globalThis.window; } };
}

test('rendered boundary does not load until clicked, renders names as text, previews, cancels, and confirms separately', async () => {
  const page = renderedPage();
  const api = fakeApi({ revision: 0, ingredients: [{ id: 'quote', name: '<script>not markup</script>' }] });
  page.window.LifePlannerSessionProvider = { async getAccessToken() { return 'host-token'; } };
  page.window.LifePlannerApiClient = { createApiClient() { return api; } };
  Pantry.initialize();
  assert.equal(api.calls.length, 0, 'initialization and sign-in do not fetch account data');
  page.elements.get('load').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.calls[0].method, 'GET');
  const list = page.elements.get('ingredient-list');
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].children[1].value, '<script>not markup</script>');
  assert.equal(list.children[0].children[1].innerHTML, undefined);
  page.elements.get('ingredient-name').value = 'Oats';
  page.elements.get('add-ingredient').click();
  page.elements.get('editor').dispatch('submit');
  assert.equal(page.elements.get('review-dialog').open, true);
  assert.equal(page.elements.get('review-list').children.at(-1).textContent, 'Oats');
  page.elements.get('cancel-review').click();
  assert.equal(page.elements.get('review-dialog').open, false);
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 0);
  page.elements.get('editor').dispatch('submit');
  page.elements.get('confirm-save').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.calls.filter(call => call.method === 'PUT').length, 1);
  assert.equal(api.providerCalls || 0, 0, 'the pantry page never calls an AI provider');
  page.cleanup();
});

test('save failures remain visible in the open review dialog', async () => {
  const page = renderedPage();
  const api = fakeApi({ revision: 2, ingredients: [] });
  page.window.LifePlannerSessionProvider = { async getAccessToken() { return 'host-token'; } };
  page.window.LifePlannerApiClient = { createApiClient() { return api; } };
  Pantry.initialize();
  page.elements.get('load').click();
  await new Promise(resolve => setImmediate(resolve));
  page.elements.get('ingredient-name').value = 'Oats';
  page.elements.get('add-ingredient').click();
  page.elements.get('editor').dispatch('submit');
  api.putPantry = async () => { throw Object.assign(new Error('private network details'), { kind: 'network' }); };
  page.elements.get('confirm-save').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.elements.get('review-dialog').open, true);
  assert.equal(page.elements.get('review-error').hidden, false);
  assert.equal(page.elements.get('review-error').textContent,
    'The account pantry could not be saved. Your confirmed preview remains available to retry or cancel.');
  assert.equal(page.elements.get('error').hidden, true, 'page-level alert is hidden behind the modal');
  page.cleanup();
});

test('rendered page without host session makes no request and account activation remains explicit-load', async () => {
  const page = renderedPage();
  const api = fakeApi();
  page.window.LifePlannerApiClient = { createApiClient() { return api; } };
  Pantry.initialize();
  assert.equal(page.elements.get('availability').hidden, false);
  assert.match(page.elements.get('availability').textContent, /not configured/i);
  assert.equal(api.calls.length, 0);
  page.window.LifePlannerSessionProvider = { async getAccessToken() { return 'new-session'; } };
  page.window.dispatch('lifeplanner:session-changed');
  assert.equal(api.calls.length, 0, 'session changes do not trigger a pantry request');
  page.elements.get('load').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(api.calls.map(call => call.method), ['GET']);
  page.cleanup();
});

test('page markup exposes keyboard-accessible boundaries and accurate pantry disclosure', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../apps/web/pantry.html'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '../../apps/web/pantry-account.js'), 'utf8');
  for (const id of ['load', 'availability', 'account-panel', 'status', 'error', 'ingredient-name', 'add-ingredient',
    'ingredient-list', 'review-dialog', 'review-error', 'cancel-review', 'confirm-save', 'reload']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /<dialog[^>]*>[\s\S]*id="review-error" role="alert" aria-live="assertive"/);
  assert.match(html, /not verified/i);
  assert.match(html, /not sent to AI in this slice/i);
  assert.match(html, /not evidence of allergy safety/i);
  assert.match(html, /No account request has been made/i);
  assert.doesNotMatch(source, /localStorage|sessionStorage|recommendOutfits/);
  assert.match(source, /getAccessToken\(\)/);
  assert.match(source, /putPantry\(candidate\.expectedRevision/);
});
