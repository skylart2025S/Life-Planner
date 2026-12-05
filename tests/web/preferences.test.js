'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createController } = require('../../apps/web/preferences.js');

const values = () => ({ revision: 2,
  meal: { allergies: ['peanut'], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: [] },
  wardrobe: { preferred_colors: ['Navy'], preferred_styles: [] } });

test('does not load without an explicit action; saves only after confirm caller provides candidate and uses loaded revision', async () => {
  const calls = []; let stored = values();
  const apiClient = {
    async getPreferences() { calls.push('GET'); return structuredClone(stored); },
    async putPreferences(candidate, options) { calls.push({ method: 'PUT', candidate, expectedRevision: options.expectedRevision });
      stored = { ...structuredClone(candidate), revision: stored.revision + 1 }; return structuredClone(stored); },
  };
  const controller = createController({ apiClient });
  assert.deepEqual(calls, []);
  assert.equal(controller.getState().preferences, null);
  assert.equal(await controller.load(), true);
  const candidate = { meal: { ...stored.meal, preferred_cuisines: ['Thai'] }, wardrobe: stored.wardrobe };
  assert.equal(await controller.save(candidate), true);
  assert.deepEqual(calls, ['GET', { method: 'PUT', candidate, expectedRevision: 2 }]);
  assert.equal(controller.getState().preferences.revision, 3);
});

test('a conflict disables writes until a successful reload replaces stale account state', async () => {
  let reads = 0, writes = 0, expected = [];
  const apiClient = { async getPreferences() { reads++; return { ...values(), revision: reads }; },
    async putPreferences(_draft, options) { writes++; expected.push(options.expectedRevision);
      if (writes === 1) throw Object.assign(new Error('changed'), { status: 409, code: 'preferences_conflict' });
      return { ...values(), revision: 3 }; } };
  const controller = createController({ apiClient });
  await controller.load();
  const draft = { meal: values().meal, wardrobe: values().wardrobe };
  assert.equal(await controller.save(draft), false);
  assert.equal(controller.getState().stale, true);
  assert.equal(await controller.save(draft), false);
  assert.equal(writes, 1, 'stale state blocks another write');
  assert.equal(await controller.load(), true);
  assert.equal(controller.getState().stale, false);
  assert.equal(controller.getState().preferences.revision, 2);
  assert.equal(await controller.save(draft), true, 'a fresh explicit review can save against the reloaded revision');
  assert.deepEqual(expected, [1, 2]);
  assert.equal(controller.getState().preferences.revision, 3);
});

test('disconnect destroys in-flight work and clears all loaded values from state', async () => {
  let resolveRead; const states = [];
  const apiClient = { getPreferences: () => new Promise(resolve => { resolveRead = resolve; }), putPreferences: async () => assert.fail('must not save') };
  const controller = createController({ apiClient, onState: state => states.push(state) });
  const load = controller.load();
  controller.destroy();
  resolveRead(values());
  assert.equal(await load, false);
  assert.equal(controller.getState().connected, false);
  assert.equal(controller.getState().preferences, null);
  assert.match(controller.getState().notice, /cleared/i);
  assert.equal(states.at(-1).preferences, null);
});
