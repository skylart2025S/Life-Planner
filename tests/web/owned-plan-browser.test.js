'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createController } = require('../../apps/web/owned-plan-browser.js');

const range = Object.freeze({ from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' });
const item = Object.freeze({
  id: 'evt-1', title: '<img src=x onerror=alert(1)>', kind: 'task',
  start: '2026-12-02T10:00:00Z', end: '2026-12-02T11:00:00Z', linked_to: null, fixed: false,
});
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function summary(id, revision = 1) { return { plan_id: id, revision, title: '<script>not a trusted title</script>' }; }

test('classic browser script can coexist with other app-level lexical declarations', () => {
  const source = fs.readFileSync(require.resolve('../../apps/web/owned-plan-browser.js'), 'utf8');
  const context = vm.createContext({});
  assert.doesNotThrow(() => vm.runInContext(`const ID_RE = 'owned by app.js';\n${source}`, context));
  assert.equal(typeof context.LifePlannerOwnedPlanBrowser.createController, 'function');
});

test('unconfigured controller is explicit and never invokes a missing API client', async () => {
  const states = [];
  const controller = createController({ onState: state => states.push(state) });
  assert.equal(controller.getState().status, 'unconfigured');
  assert.deepEqual(controller.getState().plans, []);
  assert.equal(await controller.refresh(), false);
  assert.equal(await controller.loadMore(), false);
  assert.equal(await controller.selectPlan('plan-1', range), false);
  assert.equal(states.at(-1).status, 'unconfigured');
  controller.destroy();
});

test('lists with a hard maximum page size, exposes only plan IDs/revisions, and follows only a supplied next cursor', async () => {
  const calls = [];
  const pages = [
    { plans: [summary('plan-a')], next_after: 'cursor-2' },
    { plans: [summary('plan-b', 4)], next_after: null },
  ];
  const controller = createController({
    apiClient: {
      async listPlans(options) { calls.push(options); return pages.shift(); },
      async readPlan() { throw new Error('not expected'); },
    },
  });
  assert.equal(await controller.refresh(), true);
  assert.deepEqual(controller.getState().plans, [{ plan_id: 'plan-a', revision: 1 }]);
  assert.equal(Object.hasOwn(controller.getState().plans[0], 'title'), false);
  assert.equal(calls[0].limit, 20);
  assert.equal(calls[0].after, undefined);
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.equal(await controller.loadMore(), true);
  assert.deepEqual(calls[1] && { limit: calls[1].limit, after: calls[1].after }, { limit: 20, after: 'cursor-2' });
  assert.deepEqual(controller.getState().plans.map(plan => plan.plan_id), ['plan-a', 'plan-b']);
  assert.equal(controller.getState().nextAfter, null);
  assert.equal(await controller.loadMore(), false);
  assert.equal(calls.length, 2);
  controller.destroy();
});

test('empty account-owned list has an empty state and no extra pagination call', async () => {
  let calls = 0;
  const controller = createController({ apiClient: {
    async listPlans() { calls++; return { plans: [], next_after: null }; },
    async readPlan() { throw new Error('not expected'); },
  } });
  assert.equal(await controller.refresh(), true);
  assert.equal(controller.getState().status, 'empty');
  assert.equal(await controller.loadMore(), false);
  assert.equal(calls, 1);
  controller.destroy();
});

test('configured controller is idle until a list request confirms whether plans exist', () => {
  let calls = 0;
  const controller = createController({ apiClient: {
    async listPlans() { calls++; return { plans: [], next_after: null }; },
    async readPlan() { throw new Error('not expected'); },
  } });
  assert.equal(controller.getState().status, 'idle');
  assert.equal(controller.getState().plans.length, 0);
  assert.equal(calls, 0);
  controller.destroy();
});

test('only a listed plan ID can be read, with a validated caller-provided RFC3339 range', async () => {
  const calls = [];
  const controller = createController({
    apiClient: {
      async listPlans() { return { plans: [summary('owned-1')], next_after: null }; },
      async readPlan(id, options) { calls.push({ id, options }); return { plan_id: id, revision: 2, items: [item] }; },
    },
    getRange: () => range,
  });
  await controller.refresh();
  assert.equal(await controller.selectPlan('not-loaded', range), false);
  assert.equal(calls.length, 0);
  assert.equal(await controller.selectPlan('owned-1'), true);
  assert.equal(calls[0].id, 'owned-1');
  assert.equal(calls[0].options.from, range.from);
  assert.equal(calls[0].options.to, range.to);
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(controller.getState().status, 'selection');
  assert.equal(controller.getState().selectedPlan.items[0].title, item.title);
  assert.equal(Object.isFrozen(controller.getState().selectedPlan.items[0]), true);
  assert.throws(() => { controller.getState().selectedPlan.items[0].title = 'mutated'; }, TypeError);
  // The value is plain text data; rendering it through textContent cannot create markup.
  assert.equal(typeof controller.getState().selectedPlan.items[0].title, 'string');
  controller.destroy();
});

test('invalid caller range is rejected before readPlan', async () => {
  let reads = 0;
  const controller = createController({
    apiClient: {
      async listPlans() { return { plans: [summary('plan-a')], next_after: null }; },
      async readPlan() { reads++; return { plan_id: 'plan-a', revision: 1, items: [] }; },
    },
    getRange: () => ({ from: '2026-02-30T00:00:00Z', to: '2026-03-01T00:00:00Z' }),
  });
  await controller.refresh();
  assert.equal(await controller.selectPlan('plan-a'), false);
  assert.equal(reads, 0);
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().error.kind, 'request');
  controller.destroy();
});

test('authentication failure is distinct from unconfigured and carries safe text only', async () => {
  const controller = createController({ apiClient: {
    async listPlans() { throw Object.assign(new Error('token secret and server trace'), { kind: 'auth' }); },
    async readPlan() { throw new Error('not expected'); },
  } });
  assert.equal(await controller.refresh(), false);
  assert.equal(controller.getState().status, 'unauthenticated');
  assert.equal(controller.getState().error.message, 'Sign in to view your saved plans.');
  assert.equal(JSON.stringify(controller.getState()).includes('token secret'), false);
  controller.destroy();
});

test('a newer refresh aborts the older request and stale results cannot overwrite it', async () => {
  const first = deferred();
  const calls = [];
  const controller = createController({ apiClient: {
    listPlans(options) { calls.push(options); return calls.length === 1 ? first.promise : Promise.resolve({ plans: [summary('fresh')], next_after: null }); },
    async readPlan() { throw new Error('not expected'); },
  } });
  const oldRefresh = controller.refresh();
  const oldSignal = calls[0].signal;
  assert.equal(await controller.refresh(), true);
  assert.equal(oldSignal.aborted, true);
  first.resolve({ plans: [summary('stale')], next_after: null });
  assert.equal(await oldRefresh, false);
  assert.deepEqual(controller.getState().plans.map(plan => plan.plan_id), ['fresh']);
  controller.destroy();
});

test('selecting during pagination aborts the page request and stale page cannot replace current state', async () => {
  const pagination = deferred();
  let listCount = 0;
  let paginationSignal;
  const controller = createController({
    apiClient: {
      listPlans(options) {
        listCount++;
        if (listCount === 1) return Promise.resolve({ plans: [summary('plan-a')], next_after: 'cursor' });
        paginationSignal = options.signal;
        return pagination.promise;
      },
      async readPlan(id) { return { plan_id: id, revision: 1, items: [] }; },
    },
    getRange: () => range,
  });
  await controller.refresh();
  const oldPage = controller.loadMore();
  assert.equal(await controller.selectPlan('plan-a'), true);
  assert.equal(paginationSignal.aborted, true);
  pagination.resolve({ plans: [summary('stale-page')], next_after: null });
  assert.equal(await oldPage, false);
  assert.deepEqual(controller.getState().plans.map(plan => plan.plan_id), ['plan-a']);
  assert.equal(controller.getState().selectedPlan.plan_id, 'plan-a');
  controller.destroy();
});

test('destroy aborts in-flight work and suppresses later state callbacks', async () => {
  const pending = deferred();
  const states = [];
  const controller = createController({
    apiClient: { listPlans: () => pending.promise, async readPlan() { throw new Error('not expected'); } },
    onState: state => states.push(state.status),
  });
  const refresh = controller.refresh();
  controller.destroy();
  pending.resolve({ plans: [summary('late')], next_after: null });
  assert.equal(await refresh, false);
  assert.deepEqual(states, ['idle', 'loading']);
});
