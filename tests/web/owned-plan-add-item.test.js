'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiClientError, createApiClient } = require('../../apps/web/api-client.js');
const { createController } = require('../../apps/web/owned-plan-browser.js');

const range = Object.freeze({ from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' });
const addDraft = Object.freeze({ title: 'Read quietly', kind: 'personal', start: '2026-12-03T15:00:00Z',
  end: '2026-12-03T16:00:00Z', fixed: false });
function item(id = 'new-event', values = addDraft) {
  return { id, ...values, linked_to: null, outfit_snapshot: null, meal_snapshot: null };
}
function proposal(planId, revision, event, id = 'proposal-add') {
  return { plan_id: planId, proposal_id: id, base_revision: revision,
    changes: [{ before: null, after: item(event.id, event) }], explanation: 'Add this event to the selected plan.' };
}
function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

test('API client posts the strict add-item proposal and accepts nullable snapshot fields from the service', async () => {
  const calls = [];
  const client = createApiClient({ getAccessToken: () => 'current-owner-token', fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return response(proposal('plan-a', 4, { id: 'new-event', ...addDraft, linked_to: null, fixed: false }));
  } });
  const expectedEvent = { id: 'new-event', ...addDraft, linked_to: null, fixed: false };
  const result = await client.previewAddItem('plan-a', 4, expectedEvent);
  assert.equal(result.proposal_id, 'proposal-add');
  assert.equal(calls[0].url, '/v1/plans/plan-a/proposals/items');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer current-owner-token');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    type: 'add_item', expected_revision: 4,
    item: { id: 'new-event', ...addDraft, linked_to: null, fixed: false },
  });
  assert.equal(result.changes[0].after.outfit_snapshot, null);
  assert.equal(result.changes[0].after.meal_snapshot, null);
});

test('API client rejects non-null snapshots, unexpected proposal shapes, and malformed event requests', async () => {
  const validEvent = { id: 'new-event', ...addDraft, linked_to: null, fixed: false };
  const badClient = createApiClient({ getAccessToken: () => 'token', fetchImpl: async () => response({
    ...proposal('plan-a', 4, { ...validEvent, meal_snapshot: null, outfit_snapshot: null }),
    changes: [{ before: null, after: { ...validEvent, meal_snapshot: { recipe_id: 'x' }, outfit_snapshot: null } }],
  }) });
  await assert.rejects(badClient.previewAddItem('plan-a', 4, validEvent), error => error instanceof ApiClientError && error.kind === 'response');
  const noRequestClient = createApiClient({ getAccessToken: () => 'token', fetchImpl: async () => { throw new Error('must not fetch'); } });
  for (const invalid of [
    { ...validEvent, linked_to: 'other-event' },
    { ...validEvent, fixed: 'false' },
    { ...validEvent, unexpected: true },
  ]) assert.throws(() => noRequestClient.previewAddItem('plan-a', 4, invalid), ApiClientError);
});

function accountApi({ applyMode = 'success', previewConflict = false } = {}) {
  const calls = [];
  let revisionA = 4;
  let added = null;
  let applyCount = 0;
  let proposalId;
  let pendingItem = null;
  let conflictOnce = previewConflict;
  const itemHistory = () => added ? [{ proposal_id: proposalId, applied_revision: revisionA,
    created_at: '2026-12-03T16:00:00Z', proposal_type: 'item_add', change_count: 1,
    undoable: true }] : [];
  const client = {
    async listPlans() { return { plans: [{ plan_id: 'plan-a', revision: revisionA }, { plan_id: 'plan-b', revision: 1 }], next_after: null }; },
    async readPlan(planId, options) {
      calls.push({ method: 'readPlan', planId, options });
      if (planId === 'plan-b') return { plan_id: planId, revision: 1, items: [] };
      return { plan_id: planId, revision: revisionA, items: added ? [added] : [] };
    },
    async readHistory(planId) {
      calls.push({ method: 'readHistory', planId });
      return { plan_id: planId, revision: planId === 'plan-a' ? revisionA : 1,
        entries: planId === 'plan-a' ? itemHistory() : [], next_before: null };
    },
    async previewAddItem(planId, expectedRevision, event) {
      calls.push({ method: 'previewAddItem', planId, expectedRevision, event });
      if (conflictOnce) {
        conflictOnce = false;
        revisionA++;
        throw Object.assign(new Error('stale plan'), { kind: 'conflict', status: 409 });
      }
      proposalId = 'proposal-add';
      pendingItem = item(event.id, event);
      return proposal(planId, expectedRevision, event, proposalId);
    },
    async applyProposal(planId, id, options) {
      calls.push({ method: 'applyProposal', planId, id, key: options.idempotencyKey, confirmed: options.confirmed });
      applyCount++;
      if (applyMode === 'committed-uncertain' && applyCount === 1) {
        proposalId = id; revisionA++; added = pendingItem;
        throw Object.assign(new Error('response lost after commit'), { kind: 'network' });
      }
      if (applyMode === 'absent-uncertain' && applyCount === 1) {
        throw Object.assign(new Error('response lost before commit'), { kind: 'network' });
      }
      proposalId = id; revisionA++; added = pendingItem;
      return { plan_id: planId, proposal_id: id, applied_revision: revisionA };
    },
  };
  return { client, calls, getApplyCount: () => applyCount };
}

async function openController(client, options = {}) {
  let nextId = 0;
  const controller = createController({ apiClient: client, getAccessToken: () => 'account-session-token',
    getRange: () => range, createIdempotencyKey: () => `generated-${++nextId}`, ...options });
  assert.equal(await controller.refresh(), true);
  assert.equal(await controller.selectPlan('plan-a'), true);
  return controller;
}

test('add-event preview is read-only, cancel clears it, and confirmation reloads plan plus item_add history', async () => {
  const { client, calls } = accountApi();
  const controller = await openController(client);
  assert.equal(await controller.previewAddItem(addDraft), true);
  assert.equal(controller.getState().previewProposal.changes[0].before, null);
  assert.equal(calls.filter(call => call.method === 'applyProposal').length, 0);
  assert.equal(await controller.confirmProposal({ confirmed: false }), false);
  assert.equal(await controller.cancelProposal(), true);
  assert.equal(controller.getState().addItemDraft, null);
  assert.equal(calls.filter(call => call.method === 'applyProposal').length, 0, 'cancel is zero writes');
  assert.equal(await controller.previewAddItem(addDraft), true);
  assert.equal(await controller.confirmProposal({ confirmed: true }), true);
  assert.equal(controller.getState().selectedPlan.items[0].title, addDraft.title);
  assert.equal(controller.getState().historyEntries[0].proposal_type, 'item_add');
  assert.equal(calls.filter(call => call.method === 'readPlan').length, 2, 'selected plan is re-read after apply');
  assert.equal(calls.filter(call => call.method === 'readHistory').length, 2, 'latest history is re-read after apply');
  assert.equal(calls.filter(call => call.method === 'applyProposal').length, 1);
  controller.destroy();
});

test('uncertain committed add reconciles from the account plan without a duplicate write', async () => {
  const { client, calls, getApplyCount } = accountApi({ applyMode: 'committed-uncertain' });
  const controller = await openController(client);
  assert.equal(await controller.previewAddItem(addDraft), true);
  assert.equal(await controller.confirmProposal({ confirmed: true }), false);
  assert.equal(controller.getState().applyOutcomeUncertain, true);
  assert.equal(await controller.confirmProposal({ confirmed: true }), true);
  assert.equal(getApplyCount(), 1, 'GET reconciliation detects the exact saved event without a second apply');
  assert.equal(controller.getState().historyEntries[0].proposal_type, 'item_add');
  const reads = calls.filter(call => call.method === 'readPlan');
  assert.equal(reads.length, 3, 'initial selection, uncertain-result reconciliation, then post-reconcile refresh');
  controller.destroy();
});

test('uncertain absent add replays exactly the same proposal and idempotency key only at the unchanged revision', async () => {
  const { client, calls } = accountApi({ applyMode: 'absent-uncertain' });
  const controller = await openController(client);
  await controller.previewAddItem(addDraft);
  assert.equal(await controller.confirmProposal({ confirmed: true }), false);
  assert.equal(await controller.confirmProposal({ confirmed: true }), true);
  const writes = calls.filter(call => call.method === 'applyProposal');
  assert.equal(writes.length, 2);
  assert.equal(writes[0].id, writes[1].id);
  assert.equal(writes[0].key, writes[1].key);
  assert.equal(writes[0].confirmed, true);
  assert.equal(calls.filter(call => call.method === 'readPlan').length, 3);
  controller.destroy();
});

test('stale preview reloads the plan; plan switch and session destruction clear the private event draft', async () => {
  const stale = accountApi({ previewConflict: true });
  const controller = await openController(stale.client);
  assert.equal(await controller.previewAddItem(addDraft), false);
  assert.equal(controller.getState().selectedPlan.revision, 5);
  assert.equal(controller.getState().addItemDraft, null);
  assert.equal(await controller.previewAddItem(addDraft), true);
  assert.equal(await controller.cancelProposal(), true);
  assert.equal(await controller.previewAddItem(addDraft), true);
  assert.equal(await controller.selectPlan('plan-b'), false, 'an active server preview must be canceled before switching plans');
  assert.equal(await controller.cancelProposal(), true);
  assert.equal(await controller.selectPlan('plan-b'), true);
  assert.equal(controller.getState().selectedPlan.plan_id, 'plan-b');
  assert.equal(controller.getState().addItemDraft, null);
  assert.equal(await controller.previewAddItem(addDraft), true);
  controller.destroy();
  assert.equal(controller.getState().addItemDraft, null);
  assert.ok(stale.calls.some(call => call.method === 'readPlan'));
});
