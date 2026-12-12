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

function movedPlan(revision, start = item.start) {
  return { plan_id: 'plan-a', revision, items: [{ ...item, start, end: new Date(Date.parse(start) + 60 * 60 * 1000).toISOString() }] };
}

function proposalFor(plan, newStart, proposalId = 'proposal-1') {
  const before = plan.items[0];
  return {
    plan_id: plan.plan_id,
    proposal_id: proposalId,
    base_revision: plan.revision,
    changes: [{ before, after: { ...before, start: newStart, end: new Date(Date.parse(newStart) + 60 * 60 * 1000).toISOString() } }],
    explanation: 'Move this plan item to the requested time.',
  };
}

function historyEntry({ id = 'change-2', revision = 2, type = 'move', undoable = true, count = 1 } = {}) {
  return { proposal_id: id, applied_revision: revision, created_at: '2026-12-11T10:00:00Z',
    proposal_type: type, change_count: count, undoable };
}

function historyPage(planId, revision, entries = [historyEntry({ revision })], nextBefore = null) {
  return { plan_id: planId, revision, entries, next_before: nextBefore };
}

function uiTestDocument() {
  class Element {
    constructor(tag, ownerDocument) {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.parentNode = null;
      this._text = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
    }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this._text = String(value); this.replaceChildren(); }
    get lastChild() { return this.children[this.children.length - 1] || null; }
    append(...nodes) {
      for (const node of nodes) {
        node.parentNode = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }
    focus() { this.ownerDocument.activeElement = this; }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
      const matches = node => selector.startsWith('#')
        ? node.id === selector.slice(1)
        : selector.startsWith('[') && selector.endsWith(']')
          ? node.attributes.has(selector.slice(1, -1))
          : node.tagName.toLowerCase() === selector.toLowerCase();
      const found = [];
      const visit = node => {
        for (const child of node.children) {
          if (matches(child)) found.push(child);
          visit(child);
        }
      };
      visit(this);
      return found;
    }
    dispatchEvent(type, event = {}) {
      event.target ||= this;
      event.defaultPrevented ||= false;
      event.preventDefault ||= function () { this.defaultPrevented = true; };
      event.stopPropagation ||= function () { this.cancelBubble = true; };
      let node = this;
      while (node) {
        event.currentTarget = node;
        for (const listener of node.listeners.get(type) || []) listener.call(node, event);
        if (event.cancelBubble) break;
        node = node.parentNode;
      }
      return !event.defaultPrevented;
    }
  }
  const ids = [
    'owned-plans', 'owned-plans-availability', 'owned-plans-controls', 'owned-plans-load',
    'owned-plans-load-wardrobe', 'owned-plans-more', 'owned-plans-status', 'owned-plans-list',
    'owned-plan-week', 'owned-plan-detail', 'owned-plan-history-status', 'owned-plan-history-list',
    'owned-plan-history-more', 'owned-plan-undo-preview', 'owned-plan-create', 'owned-plan-create-form',
    'owned-plan-create-name', 'owned-plan-create-kind', 'owned-plan-create-start', 'owned-plan-create-end',
    'owned-plan-create-fixed', 'owned-plan-create-preview-button', 'owned-plan-create-preview',
    'owned-plan-create-title',
  ];
  const document = {
    readyState: 'complete', activeElement: null,
    elements: new Map(ids.map(id => [id, new Element(id.endsWith('form') ? 'form' : 'div', null)])),
    getElementById(id) { return this.elements.get(id) || null; },
    createElement(tag) { return new Element(tag, this); },
    addEventListener() {},
  };
  for (const node of document.elements.values()) node.ownerDocument = document;
  return document;
}

function undoProposal(plan, { proposalId = 'undo-proposal', restoredStart = item.start } = {}) {
  const before = plan.items[0];
  return { plan_id: plan.plan_id, proposal_id: proposalId, base_revision: plan.revision,
    changes: [{ before, after: { ...before, start: restoredStart,
      end: new Date(Date.parse(restoredStart) + (Date.parse(before.end) - Date.parse(before.start))).toISOString() } }],
    explanation: 'Restore the previous confirmed account-plan change.' };
}

function wardrobe(revision = 4) {
  return { version: 1, revision, garments: [
    { id: 'shirt-1', name: 'Linen shirt', category: 'top', color: 'Cream', occasion: 'any', available: true },
    { id: 'trouser-1', name: 'Trousers', category: 'bottom', color: 'Navy', occasion: 'work', available: true },
    { id: 'shoe-1', name: 'Shoes', category: 'shoes', color: 'Brown', occasion: 'any', available: true },
  ], outfits: [{ id: 'look-1', name: 'Work look', items: { top: 'shirt-1', bottom: 'trouser-1', shoes: 'shoe-1' } }] };
}

function outfitSnapshot(revision = 4) {
  return { wardrobe_revision: revision, occasion: 'work', outfit_id: 'look-1', name: 'Work look', items: [
    { slot: 'top', garment_id: 'shirt-1', name: 'Linen shirt', category: 'top', color: 'Cream' },
    { slot: 'bottom', garment_id: 'trouser-1', name: 'Trousers', category: 'bottom', color: 'Navy' },
    { slot: 'shoes', garment_id: 'shoe-1', name: 'Shoes', category: 'shoes', color: 'Brown' },
  ] };
}

const createDraft = Object.freeze({ title: 'Book appointment', kind: 'task',
  start: '2026-12-03T10:00:00Z', end: '2026-12-03T11:00:00Z', fixed: false });

function createdPlan(planId, itemId, draft = createDraft, revision = 0) {
  return { plan_id: planId, revision, items: [{ id: itemId, title: draft.title, kind: draft.kind,
    start: draft.start, end: draft.end, linked_to: null, fixed: draft.fixed }] };
}

async function selectedPlanController(apiClient, options = {}) {
  const controller = createController({ apiClient, getRange: () => range, ...options });
  await controller.refresh();
  await controller.selectPlan('plan-a');
  return controller;
}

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

test('account move preview is server-backed, confirmation is literal, and cancel never applies', async () => {
  const remote = movedPlan(2);
  const calls = [];
  let keys = 0;
  const apiClient = {
    async listPlans() { return { plans: [summary('plan-a', remote.revision)], next_after: null }; },
    async readPlan(id) { calls.push(['read', id]); return { ...remote, plan_id: id }; },
    async previewMove(id, change, options) {
      calls.push(['preview', id, change, options.signal instanceof AbortSignal]);
      assert.equal(change.type, 'move_item');
      return proposalFor(remote, change.new_start, `proposal-${calls.filter(call => call[0] === 'preview').length}`);
    },
    async applyProposal() { calls.push(['apply']); return { plan_id: 'plan-a', proposal_id: 'proposal-1', applied_revision: 3 }; },
  };
  const controller = await selectedPlanController(apiClient, { createIdempotencyKey: () => `key-${++keys}` });
  assert.equal(await controller.previewMove('evt-1', '2026-12-02T12:00:00Z'), true);
  assert.equal(controller.getState().previewProposal.changes[0].before.start, item.start);
  assert.equal(controller.getState().previewProposal.changes[0].after.start, '2026-12-02T12:00:00Z');
  assert.equal(calls.filter(call => call[0] === 'apply').length, 0);
  assert.equal(await controller.confirmProposal({ confirmed: false }), false);
  assert.equal(calls.filter(call => call[0] === 'apply').length, 0);
  assert.equal(controller.cancelProposal(), true);
  assert.equal(controller.getState().previewProposal, null);
  assert.equal(await controller.previewMove('evt-1', '2026-12-02T13:00:00Z'), true);
  assert.equal(keys, 2, 'a newly generated proposal gets a fresh confirmation key');
  assert.equal(calls.filter(call => call[0] === 'apply').length, 0);
  controller.destroy();
});

test('confirmed account move retries an uncertain apply with the same key, then rereads the account plan', async () => {
  let remote = movedPlan(2);
  const keys = [];
  const reads = [];
  let applyAttempt = 0;
  const apiClient = {
    async listPlans() { return { plans: [summary('plan-a', remote.revision)], next_after: null }; },
    async readPlan(id) { reads.push(id); return { ...remote, plan_id: id }; },
    async previewMove(id, change) {
      assert.equal(id, 'plan-a');
      return proposalFor(remote, change.new_start);
    },
    async applyProposal(id, proposalId, options) {
      applyAttempt++;
      keys.push(options.idempotencyKey);
      assert.equal(options.confirmed, true);
      if (applyAttempt === 1) throw Object.assign(new Error('connection dropped after request'), { kind: 'network' });
      remote = movedPlan(3, '2026-12-02T12:00:00Z');
      return { plan_id: id, proposal_id: proposalId, applied_revision: remote.revision };
    },
  };
  let keyCount = 0;
  const controller = await selectedPlanController(apiClient, { createIdempotencyKey: () => `same-retry-key-${++keyCount}` });
  assert.equal(await controller.previewMove('evt-1', '2026-12-02T12:00:00Z'), true);
  assert.equal(await controller.confirmProposal({ confirmed: true }), false);
  assert.equal(controller.getState().applyOutcomeUncertain, true);
  assert.equal(controller.cancelProposal(), false, 'uncertain apply must retain its proposal and retry key');
  assert.equal(await controller.confirmProposal({ confirmed: true }), true);
  assert.deepEqual(keys, ['same-retry-key-1', 'same-retry-key-1']);
  assert.equal(keyCount, 1);
  assert.equal(reads.length, 2, 'the selected plan is reread after the successful apply');
  assert.equal(controller.getState().selectedPlan.revision, 3);
  assert.equal(controller.getState().selectedPlan.items[0].start, '2026-12-02T12:00:00Z');
  assert.equal(controller.getState().previewProposal, null);
  assert.equal(controller.getState().applyOutcomeUncertain, false);
  controller.destroy();
});

test('successful apply remains confirmed when post-apply reread fails and can be safely reselected', async () => {
  let remote = movedPlan(2);
  let reads = 0;
  let applies = 0;
  const apiClient = {
    async listPlans() { return { plans: [summary('plan-a', remote.revision)], next_after: null }; },
    async readPlan(id) {
      reads++;
      if (reads === 2) throw Object.assign(new Error('temporary read outage'), { kind: 'network' });
      return { ...remote, plan_id: id };
    },
    async previewMove(id, change) { return proposalFor(remote, change.new_start); },
    async applyProposal(id, proposalId) {
      applies++;
      remote = movedPlan(3, '2026-12-02T12:00:00Z');
      return { plan_id: id, proposal_id: proposalId, applied_revision: remote.revision };
    },
  };
  const controller = await selectedPlanController(apiClient, { createIdempotencyKey: () => 'confirmed-save-key' });
  assert.equal(await controller.previewMove('evt-1', '2026-12-02T12:00:00Z'), true);
  assert.equal(await controller.confirmProposal({ confirmed: true }), true, 'server-confirmed apply stays successful despite the view reread failure');
  assert.equal(applies, 1);
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().selectedPlan, null);
  assert.equal(controller.getState().previewProposal, null);
  assert.equal(controller.getState().applyOutcomeUncertain, false);
  assert.match(controller.getState().notice, /move was saved to your account/i);
  assert.match(controller.getState().notice, /could not be reloaded/i);
  assert.equal(controller.getState().error.message, controller.getState().notice);
  assert.equal(await controller.selectPlan('plan-a'), true, 'the plan can be reopened to fetch current account state');
  assert.equal(controller.getState().selectedPlan.revision, 3);
  assert.equal(controller.getState().selectedPlan.items[0].start, '2026-12-02T12:00:00Z');
  assert.equal(applies, 1, 'reselecting only rereads; it never repeats the confirmed apply');
  controller.destroy();
});

test('fixed and dependent account events cannot be moved by this workflow', async () => {
  const fixed = { ...item, fixed: true };
  const dependent = { ...item, linked_to: 'root-item' };
  for (const unavailable of [fixed, dependent]) {
    let previews = 0;
    const controller = await selectedPlanController({
      async listPlans() { return { plans: [summary('plan-a')], next_after: null }; },
      async readPlan(id) { return { plan_id: id, revision: 1, items: [unavailable] }; },
      async previewMove() { previews++; throw new Error('must not call'); },
    });
    assert.equal(await controller.previewMove(unavailable.id, '2026-12-02T12:00:00Z'), false);
    assert.equal(previews, 0);
    assert.equal(controller.getState().previewProposal, null);
    controller.destroy();
  }
});

test('move preview rejects silent non-time changes and duration changes', async () => {
  const newStart = '2026-12-02T12:00:00Z';
  const mutations = [
    after => { after.title = 'Unreviewed title change'; },
    after => { after.kind = 'work'; },
    after => { after.linked_to = 'another-item'; },
    after => { after.fixed = true; },
    after => { after.end = new Date(Date.parse(after.start) + 2 * 60 * 60 * 1000).toISOString(); },
  ];
  for (const mutate of mutations) {
    const remote = movedPlan(2);
    let applies = 0;
    const apiClient = {
      async listPlans() { return { plans: [summary('plan-a', remote.revision)], next_after: null }; },
      async readPlan(id) { return { ...remote, plan_id: id }; },
      async previewMove(id, change) {
        const proposal = proposalFor(remote, change.new_start);
        mutate(proposal.changes[0].after);
        return proposal;
      },
      async applyProposal() { applies++; return { plan_id: 'plan-a', proposal_id: 'proposal-1', applied_revision: 3 }; },
    };
    const controller = await selectedPlanController(apiClient, { createIdempotencyKey: () => 'invalid-preview-key' });
    assert.equal(await controller.previewMove('evt-1', newStart), false);
    assert.equal(controller.getState().previewProposal, null);
    assert.equal(controller.getState().error.kind, 'response');
    assert.equal(await controller.confirmProposal({ confirmed: true }), false);
    assert.equal(applies, 0, 'an invalid preview cannot reach the apply adapter');
    controller.destroy();
  }
});

test('stale preview/apply conflicts refresh the selected plan and session loss clears account state', async () => {
  let remote = movedPlan(2);
  let failPreview = true;
  let failApply = false;
  const apiClient = {
    async listPlans() { return { plans: [summary('plan-a', remote.revision)], next_after: null }; },
    async readPlan(id) { return { ...remote, plan_id: id }; },
    async previewMove() {
      if (failPreview) { failPreview = false; remote = movedPlan(3); throw Object.assign(new Error('stale'), { status: 409, kind: 'http' }); }
      return proposalFor(remote, '2026-12-02T12:00:00Z');
    },
    async applyProposal(id, proposalId) {
      if (failApply) throw Object.assign(new Error('stale'), { status: 409, kind: 'http' });
      return { plan_id: id, proposal_id: proposalId, applied_revision: remote.revision + 1 };
    },
  };
  const controller = await selectedPlanController(apiClient, { createIdempotencyKey: () => 'unique-preview-key' });
  assert.equal(await controller.previewMove('evt-1', '2026-12-02T12:00:00Z'), false);
  assert.equal(controller.getState().selectedPlan.revision, 3);
  assert.equal(controller.getState().error.kind, 'conflict');
  assert.equal(controller.getState().previewProposal, null);
  failApply = true;
  assert.equal(await controller.previewMove('evt-1', '2026-12-02T12:00:00Z'), true);
  assert.equal(await controller.confirmProposal({ confirmed: true }), false, 'stale applies are not reported as successful');
  assert.equal(controller.getState().selectedPlan.revision, 3);
  assert.equal(controller.getState().previewProposal, null);
  assert.equal(controller.getState().error.kind, 'conflict');
  controller.destroy();

  const unauthorized = await selectedPlanController({
    async listPlans() { return { plans: [summary('plan-a')], next_after: null }; },
    async readPlan(id) { return { ...movedPlan(2), plan_id: id }; },
    async previewMove() { return proposalFor(movedPlan(2), '2026-12-02T12:00:00Z'); },
    async applyProposal() { throw Object.assign(new Error('expired session secret'), { kind: 'auth' }); },
  }, { createIdempotencyKey: () => 'auth-failure-key' });
  await unauthorized.previewMove('evt-1', '2026-12-02T12:00:00Z');
  assert.equal(await unauthorized.confirmProposal({ confirmed: true }), false);
  assert.equal(unauthorized.getState().status, 'unauthenticated');
  assert.deepEqual(unauthorized.getState().plans, []);
  assert.equal(unauthorized.getState().selectedPlan, null);
  assert.equal(unauthorized.getState().previewProposal, null);
  assert.equal(JSON.stringify(unauthorized.getState()).includes('secret'), false);
  unauthorized.destroy();
});

test('account outfit preview copies only an explicitly loaded owner wardrobe; cancel and unconfirmed actions write nothing', async () => {
  const calls = [];
  const controller = await selectedPlanController({
    async listPlans() { return { plans: [summary('plan-a', 9)], next_after: null }; },
    async readPlan(id) { return { plan_id: id, revision: 9, items: [item] }; },
    async getWardrobe() { calls.push('wardrobe-read'); return wardrobe(4); },
    async attachOutfit(...args) { calls.push(['attach', ...args]); return { plan_id: 'plan-a', item_id: 'evt-1', applied_revision: 10, snapshot: outfitSnapshot() }; },
  }, { createIdempotencyKey: () => 'outfit-key' });
  assert.equal(await controller.previewOutfit('evt-1', 'look-1', 'work'), false, 'wardrobe must be loaded explicitly first');
  assert.equal(await controller.loadWardrobe(), true);
  assert.equal(await controller.previewOutfit('evt-1', 'other-account-look', 'work'), false, 'unknown IDs from outside the returned wardrobe are rejected');
  assert.equal(await controller.previewOutfit('evt-1', 'look-1', 'work'), true);
  const preview = controller.getState().outfitPreview;
  assert.equal(preview.planRevision, 9);
  assert.equal(preview.wardrobeRevision, 4);
  assert.equal(preview.snapshot.items[0].name, 'Linen shirt');
  assert.equal(Object.isFrozen(preview.snapshot.items), true);
  assert.equal(await controller.confirmOutfit({ confirmed: false }), false);
  assert.equal(calls.some(call => Array.isArray(call) && call[0] === 'attach'), false);
  assert.equal(controller.cancelOutfitPreview(), true);
  assert.equal(calls.some(call => Array.isArray(call) && call[0] === 'attach'), false, 'cancel never writes');
  assert.equal(controller.getState().selectedPlan.revision, 9);
  controller.destroy();
});

test('account outfit confirmation uses both reviewed revisions and reuses the key after uncertain outcome', async () => {
  let planRevision = 9, wardrobeRevision = 4, attempt = 0, keyCount = 0;
  const keys = [], writes = [], reads = [];
  const controller = await selectedPlanController({
    async listPlans() { return { plans: [summary('plan-a', planRevision)], next_after: null }; },
    async readPlan(id) { reads.push('plan'); return { plan_id: id, revision: planRevision, items: [{ ...item, outfit_snapshot: planRevision > 9 ? outfitSnapshot() : null }] }; },
    async getWardrobe() { reads.push('wardrobe'); return wardrobe(wardrobeRevision); },
    async attachOutfit(id, itemId, selection, options) {
      writes.push({ id, itemId, selection, options: { ...options, signal: undefined } });
      keys.push(options.idempotencyKey); attempt++;
      if (attempt === 1) throw Object.assign(new Error('response lost'), { kind: 'network' });
      planRevision++;
      return { plan_id: id, item_id: itemId, applied_revision: planRevision, snapshot: outfitSnapshot(wardrobeRevision) };
    },
  }, { createIdempotencyKey: () => `outfit-key-${++keyCount}` });
  assert.equal(await controller.loadWardrobe(), true);
  assert.equal(await controller.previewOutfit('evt-1', 'look-1', 'work'), true);
  assert.equal(await controller.confirmOutfit({ confirmed: true }), false);
  assert.equal(controller.getState().outfitOutcomeUncertain, true);
  assert.equal(await controller.confirmOutfit({ confirmed: true }), true);
  assert.deepEqual(keys, ['outfit-key-1', 'outfit-key-1']);
  assert.equal(keyCount, 1);
  assert.equal(writes[0].options.expectedPlanRevision, 9);
  assert.equal(writes[0].options.expectedWardrobeRevision, 4);
  assert.equal(writes[0].options.confirmed, true);
  assert.equal(reads.filter(read => read === 'plan').length, 2, 'post-save account plan refresh happens');
  assert.equal(reads.filter(read => read === 'wardrobe').length, 2, 'post-save owner wardrobe refresh happens');
  assert.equal(controller.getState().selectedPlan.revision, 10);
  assert.equal(controller.getState().selectedPlan.items[0].outfit_snapshot.name, 'Work look');
  controller.destroy();
});

test('account outfit conflict refreshes both resources and requires a fresh review; auth loss clears account data', async () => {
  let conflict = true, planRevision = 9, wardrobeRevision = 4;
  const calls = [];
  const controller = await selectedPlanController({
    async listPlans() { return { plans: [summary('plan-a', planRevision)], next_after: null }; },
    async readPlan(id) { calls.push('plan-read'); return { plan_id: id, revision: planRevision, items: [item] }; },
    async getWardrobe() { calls.push('wardrobe-read'); return wardrobe(wardrobeRevision); },
    async attachOutfit() {
      if (conflict) { conflict = false; planRevision = 10; wardrobeRevision = 5; throw Object.assign(new Error('stale'), { status: 409, kind: 'http' }); }
      throw Object.assign(new Error('expired session response'), { kind: 'http', status: 401, code: 'invalid_token' });
    },
  }, { createIdempotencyKey: () => 'key' });
  await controller.loadWardrobe();
  await controller.previewOutfit('evt-1', 'look-1', 'work');
  assert.equal(await controller.confirmOutfit({ confirmed: true }), false);
  assert.equal(controller.getState().outfitPreview, null);
  assert.equal(controller.getState().selectedPlan.revision, 10);
  assert.equal(controller.getState().wardrobe.revision, 5);
  assert.equal(calls.filter(call => call === 'plan-read').length, 2);
  assert.equal(calls.filter(call => call === 'wardrobe-read').length, 2);
  assert.equal(controller.getState().error.kind, 'conflict');
  await controller.previewOutfit('evt-1', 'look-1', 'work');
  assert.equal(await controller.confirmOutfit({ confirmed: true }), false);
  assert.equal(controller.getState().status, 'unauthenticated');
  assert.deepEqual(controller.getState().plans, []);
  assert.equal(controller.getState().selectedPlan, null);
  assert.equal(controller.getState().wardrobe, null);
  assert.equal(controller.getState().outfitPreview, null);
  controller.destroy();
});

test('controller rejects incomplete or category-mismatched historical outfit snapshots', async () => {
  const valid = outfitSnapshot();
  const malformed = [
    { ...valid, items: [valid.items[2]] },
    { ...valid, items: [valid.items[0], valid.items[2]] },
    { ...valid, items: [valid.items[0], valid.items[1], { ...valid.items[2], category: 'layer' }] },
  ];
  for (const outfit_snapshot of malformed) {
    const controller = createController({ apiClient: {
      async listPlans() { return { plans: [summary('plan-a')], next_after: null }; },
      async readPlan(id) { return { plan_id: id, revision: 2, items: [{ ...item, outfit_snapshot }] }; },
    }, getRange: () => range });
    await controller.refresh();
    assert.equal(await controller.selectPlan('plan-a'), false);
    assert.equal(controller.getState().selectedPlan, null);
    assert.equal(controller.getState().error.kind, 'response');
    controller.destroy();
  }
});

test('account-plan creation makes no request without an authenticated session', async () => {
  const calls = [];
  const controller = createController({
    apiClient: {
      async listPlans() { calls.push('list'); return { plans: [], next_after: null }; },
      async readPlan() { calls.push('read'); throw new Error('not expected'); },
      async createPlan() { calls.push('create'); throw new Error('not expected'); },
    },
    getAccessToken: () => null,
  });
  assert.equal(await controller.previewCreate(createDraft), false);
  assert.equal(controller.getState().status, 'unauthenticated');
  assert.equal(controller.getState().createPreview, null);
  assert.deepEqual(calls, []);
  controller.destroy();
});

test('account-plan creation validates strict event details before token or API access', async () => {
  let tokenCalls = 0, apiCalls = 0;
  const controller = createController({
    apiClient: {
      async listPlans() { apiCalls++; return { plans: [], next_after: null }; },
      async readPlan() { apiCalls++; throw new Error('not expected'); },
      async createPlan() { apiCalls++; throw new Error('not expected'); },
    },
    getAccessToken: () => { tokenCalls++; return 'session'; },
  });
  const invalid = [
    { ...createDraft, start: '2026-02-30T10:00:00Z' },
    { ...createDraft, start: '2026-12-03T10:00:00' },
    { ...createDraft, end: createDraft.start },
    { ...createDraft, end: '2027-02-01T10:00:00Z' },
    { ...createDraft, padding: true },
    { ...createDraft, title: 'bad\u0000title' },
    { ...createDraft, fixed: 'false' },
  ];
  for (const draft of invalid) assert.equal(await controller.previewCreate(draft), false);
  assert.equal(tokenCalls, 0);
  assert.equal(apiCalls, 0);
  assert.equal(controller.getState().createPreview, null);
  assert.equal(controller.getState().error.kind, 'request');
  controller.destroy();
});

test('explicit create preview can be canceled without a request or device-calendar write', async () => {
  let apiCalls = 0, storageWrites = 0;
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem() { storageWrites++; } };
  try {
    const controller = createController({
      apiClient: {
        async listPlans() { apiCalls++; return { plans: [], next_after: null }; },
        async readPlan() { apiCalls++; throw new Error('not expected'); },
        async createPlan() { apiCalls++; throw new Error('not expected'); },
      },
      getAccessToken: () => 'session',
      createIdempotencyKey: (() => { let id = 0; return () => `stable-${++id}`; })(),
    });
    assert.equal(await controller.previewCreate(createDraft), true);
    const preview = controller.getState().createPreview;
    assert.deepEqual({ ...preview, planId: 'stable-1', itemId: 'stable-2' },
      { planId: 'stable-1', itemId: 'stable-2', title: createDraft.title, kind: createDraft.kind,
        start: createDraft.start, end: createDraft.end, fixed: false });
    assert.equal(apiCalls, 0);
    assert.equal(controller.cancelCreate(), true);
    assert.equal(controller.getState().createPreview, null);
    assert.match(controller.getState().notice, /canceled/i);
    assert.equal(apiCalls, 0);
    assert.equal(storageWrites, 0);
    controller.destroy();
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test('confirmed account plan is saved with one explicit event and can be reopened', async () => {
  const calls = [];
  let saved = null;
  const apiClient = {
    async listPlans() { return { plans: saved ? [{ plan_id: saved.plan_id, revision: saved.revision }] : [], next_after: null }; },
    async readPlan(id, options) { calls.push(['read', id, options]); if (!saved) throw Object.assign(new Error('missing'), { status: 404, code: 'not_found' }); return saved; },
    async createPlan(id, payload, options) { calls.push(['create', id, payload, options]); saved = createdPlan(id, payload.items[0].id, { ...payload.items[0] }); return saved; },
  };
  const controller = createController({ apiClient, getAccessToken: () => 'session',
    getRange: () => ({ from: createDraft.start, to: createDraft.end }),
    createIdempotencyKey: (() => { let id = 0; return () => `create-${++id}`; })(),
  });
  await controller.refresh();
  assert.equal(await controller.previewCreate(createDraft), true);
  assert.equal(await controller.confirmCreate({ confirmed: false }), false);
  assert.equal(calls.length, 0);
  assert.equal(await controller.confirmCreate({ confirmed: true }), true);
  assert.equal(calls.filter(call => call[0] === 'create').length, 1);
  const [_, planId, payload, options] = calls.find(call => call[0] === 'create');
  const state = controller.getState();
  assert.equal(payload.items.length, 1);
  assert.equal(planId, 'create-1');
  assert.equal(payload.items[0].id, 'create-2');
  assert.equal(payload.items[0].linked_to, null);
  assert.equal(options.signal instanceof AbortSignal, true);
  assert.equal(Object.hasOwn(options, 'idempotencyKey'), false, 'create API has no Idempotency-Key contract');
  assert.equal(state.createPreview, null);
  assert.deepEqual(state.createSaved, { plan_id: planId, revision: 0 });
  assert.equal(state.selectedPlan.plan_id, planId);
  assert.equal(await controller.selectPlan(planId), true);
  assert.equal(controller.getState().selectedPlan.items[0].title, createDraft.title);
  assert.equal(calls.filter(call => call[0] === 'read').length, 1);
  controller.destroy();
});

test('uncertain create retries with stable plan and event IDs after read confirms absence', async () => {
  const creates = [], reads = [];
  let attempt = 0;
  const controller = createController({
    apiClient: {
      async listPlans() { return { plans: [], next_after: null }; },
      async readPlan(id, options) { reads.push([id, options]); throw Object.assign(new Error('missing'), { status: 404, code: 'not_found' }); },
      async createPlan(id, payload) {
        creates.push([id, payload]); attempt++;
        if (attempt === 1) throw Object.assign(new Error('connection lost'), { kind: 'network' });
        return createdPlan(id, payload.items[0].id, { ...payload.items[0] });
      },
    },
    getAccessToken: () => 'session',
    createIdempotencyKey: (() => { let id = 0; return () => `stable-${++id}`; })(),
  });
  assert.equal(await controller.previewCreate(createDraft), true);
  const original = controller.getState().createPreview;
  assert.equal(await controller.confirmCreate({ confirmed: true }), false);
  assert.equal(controller.getState().createOutcomeUncertain, true);
  assert.deepEqual(controller.getState().createPreview, original);
  assert.equal(await controller.confirmCreate({ confirmed: true }), true);
  assert.equal(reads.length, 1);
  assert.equal(creates.length, 2);
  assert.equal(creates[0][0], creates[1][0]);
  assert.equal(creates[0][1].items[0].id, creates[1][1].items[0].id);
  assert.deepEqual(creates[0][1], creates[1][1]);
  assert.deepEqual(controller.getState().createSaved, { plan_id: original.planId, revision: 0 });
  controller.destroy();
});

test('lost create response is reconciled by read without duplicate POST; mismatched ID conflicts without overwrite', async () => {
  const ids = ['plan-one', 'event-one', 'plan-two', 'event-two'];
  let committed = null, creates = 0;
  const controller = createController({
    apiClient: {
      async listPlans() { return { plans: [], next_after: null }; },
      async readPlan(id) {
        if (!committed) throw Object.assign(new Error('missing'), { status: 404, code: 'not_found' });
        return { ...committed, plan_id: id };
      },
      async createPlan(id, payload) {
        creates++;
        committed = creates === 1 ? createdPlan(id, payload.items[0].id, { ...payload.items[0] })
          : createdPlan(id, 'somebody-elses-event', { ...payload.items[0] });
        throw Object.assign(new Error('response lost'), { kind: 'network' });
      },
    },
    getAccessToken: () => 'session',
    createIdempotencyKey: () => ids.shift(),
  });
  assert.equal(await controller.previewCreate(createDraft), true);
  assert.equal(await controller.confirmCreate({ confirmed: true }), false);
  assert.equal(await controller.confirmCreate({ confirmed: true }), true);
  assert.equal(creates, 1, 'the successful first POST is never repeated');
  assert.deepEqual(controller.getState().createSaved, { plan_id: 'plan-one', revision: 0 });

  committed = null;
  assert.equal(await controller.previewCreate(createDraft), true);
  assert.equal(await controller.confirmCreate({ confirmed: true }), false);
  assert.equal(await controller.confirmCreate({ confirmed: true }), false);
  assert.equal(creates, 2, 'mismatch is detected by read and never overwritten');
  assert.equal(controller.getState().createPreview, null);
  assert.match(controller.getState().error.message, /Nothing was overwritten/);
  controller.destroy();
});

test('session loss and controller destruction clear private create draft and result', async () => {
  let token = 'session', createCalls = 0;
  const controller = createController({
    apiClient: {
      async listPlans() { return { plans: [], next_after: null }; },
      async readPlan() { throw Object.assign(new Error('missing'), { status: 404, code: 'not_found' }); },
      async createPlan() { createCalls++; throw new Error('not expected'); },
    },
    getAccessToken: () => token,
  });
  assert.equal(await controller.previewCreate(createDraft), true);
  token = null;
  assert.equal(await controller.confirmCreate({ confirmed: true }), false);
  assert.equal(controller.getState().status, 'unauthenticated');
  assert.equal(controller.getState().createPreview, null);
  assert.equal(controller.getState().createSaved, null);
  assert.equal(createCalls, 0);

  token = 'session';
  assert.equal(await controller.previewCreate(createDraft), true);
  controller.destroy();
  assert.equal(controller.getState().createPreview, null);
  assert.equal(controller.getState().createSaved, null);
});

test('account history is bounded, typed, owner-free, and only a current eligible entry can create an inert undo preview', async () => {
  const remote = movedPlan(2, '2026-12-02T12:00:00Z');
  const calls = [];
  let keys = 0;
  const controller = createController({ createIdempotencyKey: () => `undo-key-${++keys}`, getRange: () => range,
    apiClient: {
      async listPlans(options) { calls.push(['list', options.limit]); return { plans: [summary('plan-a', 2)], next_after: null }; },
      async readPlan(id) { calls.push(['plan', id]); return { ...remote, plan_id: id }; },
      async readHistory(id, options) { calls.push(['history', id, options.limit, options.before]); return historyPage(id, 2); },
      async previewUndo(id) { calls.push(['undo-preview', id]); return undoProposal(remote); },
      async applyProposal() { calls.push(['apply']); throw new Error('Preview must not apply'); },
    } });
  await controller.refresh();
  assert.equal(await controller.selectPlan('plan-a'), true);
  assert.equal(controller.getState().historyRevision, 2);
  assert.deepEqual(controller.getState().historyEntries, [Object.freeze(historyEntry())]);
  assert.equal(Object.hasOwn(controller.getState().historyEntries[0], 'user_id'), false);
  assert.equal(await controller.previewUndo('not-latest'), false);
  assert.equal(await controller.previewUndo('change-2'), true);
  assert.equal(controller.getState().undoPreview.base_revision, 2);
  assert.equal(calls.filter(call => call[0] === 'apply').length, 0);
  assert.equal(keys, 1);
  assert.equal(await controller.confirmUndo({ confirmed: false }), false);
  assert.equal(calls.filter(call => call[0] === 'apply').length, 0);
  assert.equal(controller.cancelUndoPreview(), true);
  assert.equal(controller.getState().undoPreview, null);
  assert.equal(await controller.previewUndo('change-2'), true);
  assert.equal(keys, 2, 'a newly requested preview uses a new in-memory confirmation key');
  assert.equal(calls.filter(call => call[0] === 'apply').length, 0);
  assert.equal(calls.find(call => call[0] === 'history')[2], 20);
  controller.destroy();
});

test('tampered undo response is rejected and cannot authorize apply', async () => {
  const remote = movedPlan(2, '2026-12-02T12:00:00Z');
  let applied = 0, keyCount = 0;
  const malicious = undoProposal(remote);
  malicious.changes[0].after.title = '<script>tampered</script>';
  const controller = await selectedPlanController({
    async listPlans() { return { plans: [summary('plan-a', 2)], next_after: null }; },
    async readPlan(id) { return { ...remote, plan_id: id }; },
    async readHistory(id) { return historyPage(id, 2); },
    async previewUndo() { return malicious; },
    async applyProposal() { applied++; return { plan_id: 'plan-a', proposal_id: 'undo-proposal', applied_revision: 3 }; },
  }, { createIdempotencyKey: () => `key-${++keyCount}` });
  assert.equal(await controller.previewUndo('change-2'), false);
  assert.equal(controller.getState().undoPreview, null);
  assert.equal(controller.getState().error.kind, 'response');
  assert.equal(keyCount, 0);
  assert.equal(applied, 0);
  controller.destroy();
});

test('confirmed undo retries an uncertain apply with the same key and reloads plan plus bounded history', async () => {
  let remote = movedPlan(2, '2026-12-02T12:00:00Z');
  let entries = [historyEntry()];
  const keys = [], reads = [], pages = [];
  let attempts = 0, keyCount = 0;
  const controller = createController({ getRange: () => range, createIdempotencyKey: () => `undo-retry-${++keyCount}`,
    apiClient: {
      async listPlans() { return { plans: [summary('plan-a', remote.revision)], next_after: null }; },
      async readPlan(id) { reads.push(id); return { ...remote, plan_id: id }; },
      async readHistory(id, options) { pages.push({ id, ...options }); return historyPage(id, remote.revision, entries); },
      async previewUndo(id) { return undoProposal(remote); },
      async applyProposal(id, proposalId, options) {
        attempts++; keys.push(options.idempotencyKey);
        assert.equal(options.confirmed, true);
        if (attempts === 1) throw Object.assign(new Error('response lost after possible commit'), { kind: 'network' });
        remote = movedPlan(3, item.start);
        entries = [historyEntry({ id: 'undo-3', revision: 3, type: 'undo', undoable: false }), historyEntry({ revision: 2, undoable: false })];
        return { plan_id: id, proposal_id: proposalId, applied_revision: 3 };
      },
    } });
  await controller.refresh();
  await controller.selectPlan('plan-a');
  assert.equal(await controller.previewUndo('change-2'), true);
  assert.equal(await controller.confirmUndo({ confirmed: true }), false);
  assert.equal(controller.getState().undoOutcomeUncertain, true);
  assert.equal(controller.cancelUndoPreview(), false, 'uncertain result keeps the same recoverable key');
  assert.equal(await controller.confirmUndo({ confirmed: true }), true);
  assert.deepEqual(keys, ['undo-retry-1', 'undo-retry-1']);
  assert.equal(keyCount, 1);
  assert.equal(controller.getState().selectedPlan.revision, 3);
  assert.equal(controller.getState().historyRevision, 3);
  assert.equal(controller.getState().historyEntries[0].proposal_type, 'undo');
  assert.equal(controller.getState().undoPreview, null);
  assert.equal(controller.getState().undoOutcomeUncertain, false);
  assert.equal(reads.length, 2, 'latest account plan is reloaded after confirmed undo');
  assert.equal(pages.length, 2, 'history is refreshed after confirmed undo');
  controller.destroy();
});

test('a saved undo is not replayed when reloading its latest plan fails', async () => {
  const remote = movedPlan(2, '2026-12-02T12:00:00Z');
  const applyKeys = [];
  let keyCount = 0;
  let planReads = 0;
  const controller = await selectedPlanController({
    async listPlans() { return { plans: [summary('plan-a', 2)], next_after: null }; },
    async readPlan(id) {
      planReads++;
      if (planReads > 1) throw new Error('temporary read failure after save');
      return { ...remote, plan_id: id };
    },
    async readHistory(id) { return historyPage(id, 2); },
    async previewUndo() { return undoProposal(remote); },
    async applyProposal(planId, proposalId, options) {
      applyKeys.push({ planId, proposalId, key: options.idempotencyKey });
      return { plan_id: planId, proposal_id: proposalId, applied_revision: 3 };
    },
  }, { createIdempotencyKey: () => `saved-undo-${++keyCount}` });

  assert.equal(await controller.previewUndo('change-2'), true);
  assert.equal(await controller.confirmUndo({ confirmed: true }), true, 'the server-confirmed apply remains successful');
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().selectedPlan, null);
  assert.equal(controller.getState().undoPreview, null);
  assert.equal(controller.getState().undoOutcomeUncertain, false);
  assert.equal(keyCount, 1);
  assert.equal(applyKeys.length, 1);
  assert.equal(await controller.confirmUndo({ confirmed: true }), false, 'there is no proposal/key to replay after a successful save');
  assert.equal(applyKeys.length, 1);
  assert.equal(applyKeys[0].key, 'saved-undo-1');
  controller.destroy();
});

test('undo preview keeps keyboard focus through rerender, focuses the preview, and Escape returns to its trigger', async () => {
  const remote = movedPlan(2, '2026-12-02T12:00:00Z');
  const pending = deferred();
  let applyCalls = 0;
  const apiClient = {
    async listPlans() { return { plans: [summary('plan-a', 2)], next_after: null }; },
    async readPlan(id) { return { ...remote, plan_id: id }; },
    async readHistory(id) { return historyPage(id, 2); },
    previewUndo() { return pending.promise; },
    async applyProposal() { applyCalls++; throw new Error('Escape cancellation must never confirm.'); },
  };
  const document = uiTestDocument();
  const window = {
    LifePlannerSessionProvider: { getAccessToken: () => 'session' },
    LifePlannerApiClient: { createApiClient: () => apiClient },
    LifePlannerOwnedPlanBrowser: require('../../apps/web/owned-plan-browser.js'),
    CalendarDomain: { isoToLocal: () => '2026-12-02T12:00', localToISO: value => value },
    addEventListener() {},
  };
  const context = vm.createContext({ document, window, Date, Intl, console });
  vm.runInContext(fs.readFileSync(require.resolve('../../apps/web/owned-plans-ui.js'), 'utf8'), context);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await new Promise(resolve => setImmediate(resolve)); };

  document.getElementById('owned-plans-load').dispatchEvent('click');
  await flush();
  document.getElementById('owned-plans-list').querySelector('button').dispatchEvent('click');
  await flush();
  const trigger = document.getElementById('owned-plan-history-list').querySelector('[data-undo-source]');
  assert.ok(trigger);
  trigger.focus();
  trigger.dispatchEvent('click');
  assert.equal(document.activeElement, document.getElementById('owned-plan-history-status'),
    'focus remains on a live status while the trigger is replaced during preview loading');

  pending.resolve(undoProposal(remote));
  await flush();
  const heading = document.getElementById('owned-plan-undo-preview').querySelector('#owned-plan-undo-title');
  assert.ok(heading);
  assert.equal(document.activeElement, heading, 'the newly opened preview receives programmatic focus');
  const escape = { key: 'Escape', defaultPrevented: false };
  heading.dispatchEvent('keydown', escape);
  assert.equal(escape.defaultPrevented, true);
  const restoredTrigger = document.getElementById('owned-plan-history-list').querySelector('[data-undo-source]');
  assert.ok(restoredTrigger);
  assert.equal(document.activeElement, restoredTrigger, 'cancel returns focus to the latest history undo action');
  assert.equal(applyCalls, 0);
});

test('valid session A to session B clears private account-plan DOM before constructing the replacement client', async () => {
  const planA = movedPlan(2, '2026-12-02T12:00:00Z');
  const apiA = {
    async listPlans() { return { plans: [summary('plan-a', 2)], next_after: null }; },
    async readPlan(id) { return { ...planA, plan_id: id }; },
    async readHistory(id) { return historyPage(id, 2); },
    async previewUndo() { return undoProposal(planA); },
    async applyProposal() { throw new Error('Session switch must never apply.'); },
  };
  const apiB = {
    async listPlans() { return { plans: [], next_after: null }; },
    async readPlan() { throw new Error('No plan should be selected for session B.'); },
  };
  const document = uiTestDocument();
  let activeSession = 'A';
  let bConstructionSnapshot = null;
  const listeners = new Map();
  const window = {
    LifePlannerSessionProvider: { getAccessToken: () => activeSession },
    LifePlannerApiClient: { createApiClient: () => {
      if (activeSession === 'B') {
        bConstructionSnapshot = {
          detail: document.getElementById('owned-plan-detail').textContent,
          history: document.getElementById('owned-plan-history-list').textContent,
          preview: document.getElementById('owned-plan-undo-preview').textContent,
          status: document.getElementById('owned-plan-history-status').textContent,
          controlsHidden: document.getElementById('owned-plans-controls').hidden,
          availabilityHidden: document.getElementById('owned-plans-availability').hidden,
        };
        return apiB;
      }
      return apiA;
    } },
    LifePlannerOwnedPlanBrowser: require('../../apps/web/owned-plan-browser.js'),
    CalendarDomain: { isoToLocal: () => '2026-12-02T12:00', localToISO: value => value },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    dispatchEvent(event) { for (const listener of listeners.get(event.type) || []) listener.call(window, event); },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../apps/web/owned-plans-ui.js'), 'utf8'),
    vm.createContext({ document, window, Date, Intl, console }));
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await new Promise(resolve => setImmediate(resolve)); };

  document.getElementById('owned-plans-load').dispatchEvent('click');
  await flush();
  document.getElementById('owned-plans-list').querySelector('button').dispatchEvent('click');
  await flush();
  document.getElementById('owned-plan-history-list').querySelector('[data-undo-source]').dispatchEvent('click');
  await flush();
  assert.match(document.getElementById('owned-plan-detail').textContent, /plan-a/);
  assert.match(document.getElementById('owned-plan-history-list').textContent, /revision 2/);
  assert.match(document.getElementById('owned-plan-undo-preview').textContent, /Review account-plan undo/);

  activeSession = 'B';
  window.dispatchEvent({ type: 'lifeplanner:session-changed' });
  assert.deepEqual(bConstructionSnapshot, {
    detail: '', history: '', preview: '', status: '', controlsHidden: true, availabilityHidden: false,
  }, 'session A account data is cleared synchronously before session B client construction');
});

test('stale undo conflict discards the preview and key, reloads current history, and never retries automatically', async () => {
  let remote = movedPlan(2, '2026-12-02T12:00:00Z');
  let revision = 2, reads = 0, historyReads = 0, applies = 0, keys = 0;
  const controller = createController({ getRange: () => range, createIdempotencyKey: () => `stale-key-${++keys}`,
    apiClient: {
      async listPlans() { return { plans: [summary('plan-a', revision)], next_after: null }; },
      async readPlan(id) { reads++; return { ...movedPlan(revision, reads > 1 ? '2026-12-02T14:00:00Z' : remote.items[0].start), plan_id: id }; },
      async readHistory(id) { historyReads++; return historyPage(id, revision,
        [historyEntry({ id: `change-${revision}`, revision, undoable: true })]); },
      async previewUndo() { return undoProposal(remote); },
      async applyProposal() { applies++; revision = 3; throw Object.assign(new Error('stale preview'), { status: 409, code: 'plan_conflict' }); },
    } });
  await controller.refresh();
  await controller.selectPlan('plan-a');
  assert.equal(await controller.previewUndo('change-2'), true);
  assert.equal(await controller.confirmUndo({ confirmed: true }), false);
  assert.equal(applies, 1);
  assert.equal(keys, 1);
  assert.equal(controller.getState().undoPreview, null);
  assert.equal(controller.getState().undoOutcomeUncertain, false);
  assert.equal(controller.getState().selectedPlan.revision, 3);
  assert.equal(controller.getState().historyEntries[0].proposal_id, 'change-3');
  assert.equal(reads, 2, 'stale response triggers a plan reload');
  assert.equal(historyReads, 2, 'stale response also reloads history');
  assert.match(controller.getState().error.message, /changed before/i);
  assert.equal(await controller.confirmUndo({ confirmed: true }), false, 'a stale preview is never auto-retried');
  assert.equal(applies, 1);
  controller.destroy();
});

test('changing selected plan or ending the session clears account history and undo recovery state', async () => {
  const plans = { 'plan-a': movedPlan(2, '2026-12-02T12:00:00Z'), 'plan-b': { plan_id: 'plan-b', revision: 0, items: [] } };
  const controller = createController({ getRange: () => range,
    apiClient: {
      async listPlans() { return { plans: [summary('plan-a', 2), summary('plan-b', 0)], next_after: null }; },
      async readPlan(id) { return { ...plans[id], plan_id: id }; },
      async readHistory(id, options) { return historyPage(id, plans[id].revision, id === 'plan-a' ? [historyEntry()] : []); },
      async previewUndo() { return undoProposal(plans['plan-a']); },
      async applyProposal() { throw new Error('not expected'); },
    } });
  await controller.refresh();
  await controller.selectPlan('plan-a');
  assert.equal(await controller.previewUndo('change-2'), true);
  assert.equal(controller.getState().historyEntries.length, 1);
  assert.equal(controller.getState().undoPreview !== null, true);
  assert.equal(await controller.selectPlan('plan-b'), true);
  assert.equal(controller.getState().selectedPlan.plan_id, 'plan-b');
  assert.equal(controller.getState().historyEntries.length, 0);
  assert.equal(controller.getState().undoPreview, null);
  assert.equal(controller.getState().undoSourceId, null);
  await controller.selectPlan('plan-a');
  await controller.previewUndo('change-2');
  controller.destroy();
  assert.equal(controller.getState().historyEntries.length, 0);
  assert.equal(controller.getState().undoPreview, null);
  assert.equal(controller.getState().undoOutcomeUncertain, false);
});

test('malformed history metadata fails closed without exposing owner identifiers', async () => {
  const remote = movedPlan(2);
  const controller = await selectedPlanController({
    async listPlans() { return { plans: [summary('plan-a', 2)], next_after: null }; },
    async readPlan(id) { return { ...remote, plan_id: id }; },
    async readHistory(id) { const page = historyPage(id, 2); page.entries[0].user_id = 'private-owner'; return page; },
    async previewUndo() { throw new Error('not expected'); },
  });
  assert.equal(controller.getState().historyEntries.length, 0);
  assert.equal(controller.getState().historyError.kind, 'response');
  assert.equal(JSON.stringify(controller.getState()).includes('private-owner'), false);
  controller.destroy();
});
