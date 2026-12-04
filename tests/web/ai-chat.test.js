const fs = require('node:fs');
const vm = require('node:vm');
('use strict');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createController, normalizeProposal, safeError } = require('../../apps/web/ai-chat.js');
const item = {
  id: 'event-a',
  title: 'Gym',
  kind: 'workout',
  start: '2026-12-04T10:00:00Z',
  end: '2026-12-04T11:00:00Z',
  linked_to: null,
  fixed: false,
};
const plan = { plan_id: 'plan-a', revision: 7, items: [item] };
const moved = { ...item, start: '2026-12-04T12:00:00Z', end: '2026-12-04T13:00:00Z' };
const proposal = (changes = [{ before: item, after: moved }], overrides = {}) => ({
  type: 'proposal',
  plan_id: 'plan-a',
  proposal_id: 'proposal-a',
  base_revision: 7,
  changes,
  explanation: 'Move the gym plan.',
  ...overrides,
});
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
async function loaded(api, opts = {}) {
  const c = createController({
    apiClient: api,
    now: () => new Date('2026-12-04T08:00:00Z'),
    ...opts,
  });
  await c.refresh();
  await c.selectPlan('plan-a');
  return c;
}
function consent(c, message) {
  const selected = c.getState().selectedPlan;
  return {
    message,
    sharePlanWithAI: true,
    consentBinding: {
      planId: selected.plan_id,
      revision: selected.revision,
      message,
    },
  };
}
function continuationConsent(c, answer) {
  const selected = c.getState().selectedPlan;
  const continuation = { ...c.getState().pendingClarification, answer };
  return {
    message: answer,
    sharePlanWithAI: true,
    consentBinding: {
      planId: selected.plan_id,
      revision: selected.revision,
      message: answer,
      continuation,
    },
  };
}
function fake(overrides = {}) {
  const calls = [];
  const api = {
    async listPlans(o) {
      calls.push(['list', o]);
      return { plans: [{ plan_id: 'plan-a', revision: 7 }], next_after: null };
    },
    async readPlan(id, o) {
      calls.push(['read', id, o]);
      return { ...plan, plan_id: id };
    },
    async chatIntent(id, o) {
      calls.push(['chat', id, o]);
      return { type: 'clarification', question: 'Which day?' };
    },
    async applyProposal(id, p, o) {
      calls.push(['apply', id, p, o]);
      return { plan_id: id, proposal_id: p, applied_revision: 8 };
    },
    ...overrides,
  };
  return { api, calls };
}
test('unconfigured assistant makes no request', async () => {
  let n = 0;
  const c = createController();
  assert.equal(c.getState().status, 'unconfigured');
  assert.equal(await c.refresh(), false);
  assert.equal(await c.send({ message: 'move it', sharePlanWithAI: true }), false);
  assert.equal(n, 0);
  c.destroy();
});
test('lists account-owned IDs and reads only a listed ID in a bounded 31-day window', async () => {
  const { api, calls } = fake();
  const c = createController({ apiClient: api, now: () => new Date('2026-12-04T08:00:00Z') });
  await c.refresh();
  assert.deepEqual(c.getState().plans, [{ plan_id: 'plan-a', revision: 7 }]);
  assert.equal(await c.selectPlan('other-plan'), false);
  assert.equal(calls.filter((x) => x[0] === 'read').length, 0);
  await c.selectPlan('plan-a');
  const read = calls.find((x) => x[0] === 'read');
  assert.equal(read[1], 'plan-a');
  assert.equal(Date.parse(read[2].to) - Date.parse(read[2].from), 31 * 864e5);
  c.destroy();
});
test('clearing selected plan drops snapshot and proposal but makes no API mutation', async () => {
  const { api, calls } = fake();
  const c = await loaded(api);
  assert.equal(c.getState().selectedPlan.plan_id, 'plan-a');
  assert.equal(c.clearSelection(), true);
  assert.equal(c.getState().selectedPlan, null);
  assert.equal(c.getState().snapshotRange, null);
  assert.equal(calls.filter((x) => x[0] === 'apply').length, 0);
  c.destroy();
});
test('missing explicit per-message sharing consent prevents a chat request', async () => {
  const { api, calls } = fake();
  const c = await loaded(api);
  assert.equal(await c.send({ message: 'Move gym', sharePlanWithAI: false }), false);
  assert.equal(calls.filter((x) => x[0] === 'chat').length, 0);
  assert.equal(c.getState().error.kind, 'consent');
  c.destroy();
});
test('chat sends only the selected plan ID, this message, timezone, one-time consent and cancellation signal', async () => {
  const { api, calls } = fake();
  const c = await loaded(api);
  assert.equal(await c.send(consent(c, '  Move gym after lunch  ')), true);
  const call = calls.find((x) => x[0] === 'chat');
  assert.equal(call[1], 'plan-a');
  assert.deepEqual(
    { message: call[2].message, share: call[2].sharePlanWithAI },
    { message: 'Move gym after lunch', share: true },
  );
  assert.ok(call[2].timezone);
  assert.ok(call[2].signal instanceof AbortSignal);
  assert.equal(c.getState().result.type, 'clarification');
  c.destroy();
});
test('clarification and unsupported responses are typed and rendered as inert text values', async () => {
  for (const reply of [
    { type: 'clarification', question: '<img src=x>' },
    { type: 'unsupported', reason: '<script>blocked</script>' },
  ]) {
    const { api } = fake({
      async chatIntent() {
        return reply;
      },
    });
    const c = await loaded(api);
    assert.equal(await c.send(consent(c, 'help')), true);
    assert.equal(c.getState().result.type, reply.type);
    const text =
      reply.type === 'clarification' ? c.getState().result.question : c.getState().result.reason;
    assert.equal(text, reply.type === 'clarification' ? '<img src=x>' : '<script>blocked</script>');
    c.destroy();
  }
});
test('clarification answer keeps structured original context and requires fresh consent', async () => {
  const { api, calls } = fake({
    async chatIntent(id, options) {
      calls.push(['chat', id, options]);
      return options.continuation ? proposal() : { type: 'clarification', question: 'Which workout?' };
    },
  });
  const c = await loaded(api);
  assert.equal(await c.send(consent(c, 'Move my workout to Friday')), true);
  assert.deepEqual(c.getState().pendingClarification, {
    plan_id: 'plan-a', revision: 7,
    original_request: 'Move my workout to Friday', question: 'Which workout?',
  });
  const count = calls.filter((x) => x[0] === 'chat').length;
  assert.equal(await c.send({ message: 'Gym at noon', sharePlanWithAI: false }), false);
  assert.equal(calls.filter((x) => x[0] === 'chat').length, count);
  assert.equal(await c.send(continuationConsent(c, 'Gym at noon')), true);
  const followup = calls.filter((x) => x[0] === 'chat')[1][2];
  assert.deepEqual(followup.continuation, {
    plan_id: 'plan-a', revision: 7,
    original_request: 'Move my workout to Friday', question: 'Which workout?', answer: 'Gym at noon',
  });
  assert.equal(c.getState().result.type, 'proposal');
  assert.equal(c.getState().pendingClarification, null);
  assert.equal(calls.filter((x) => x[0] === 'apply').length, 0);
  assert.equal(await c.confirmProposal({ confirmed: false }), false);
  assert.equal(await c.confirmProposal({ confirmed: true }), true);
  assert.equal(calls.filter((x) => x[0] === 'apply').length, 1);
  c.destroy();
});
test('clearing a clarification invalidates its continuation before any provider call', async () => {
  const { api, calls } = fake();
  const c = await loaded(api);
  await c.send(consent(c, 'Move my workout to Friday'));
  assert.ok(c.getState().pendingClarification);
  assert.equal(c.clearClarification(), true);
  assert.equal(c.getState().pendingClarification, null);
  const count = calls.filter((x) => x[0] === 'chat').length;
  assert.equal(await c.send(continuationConsent(c, 'Gym at noon')), false);
  assert.equal(calls.filter((x) => x[0] === 'chat').length, count);
  c.destroy();
});
test('valid move proposal is bound to selected plan revision and exact fetched before image', async () => {
  const n = normalizeProposal(proposal(), plan);
  assert.equal(n.plan_id, 'plan-a');
  assert.equal(n.base_revision, 7);
  assert.deepEqual(n.changes[0].before, item);
  assert.deepEqual(n.changes[0].after, moved);
});
test('proposal before image differing from fetched snapshot is rejected', () => {
  assert.throws(
    () =>
      normalizeProposal(proposal([{ before: { ...item, title: 'Forged' }, after: moved }]), plan),
    /Before image mismatch/,
  );
});
test('wrong proposal plan or base revision is rejected', () => {
  assert.throws(() => normalizeProposal(proposal(undefined, { plan_id: 'plan-b' }), plan));
  assert.throws(() => normalizeProposal(proposal(undefined, { base_revision: 6 }), plan));
});
test('immutable event fields and duration are rejected', () => {
  for (const after of [
    { ...moved, title: 'Changed' },
    { ...moved, kind: 'meal' },
    { ...moved, linked_to: 'event-b' },
    { ...moved, fixed: true },
    { ...moved, end: '2026-12-04T14:00:00Z' },
  ])
    assert.throws(() => normalizeProposal(proposal([{ before: item, after }]), plan));
});
test('duplicate, unknown, additional-field and unchanged proposal changes are rejected', () => {
  assert.throws(() =>
    normalizeProposal(
      proposal([
        { before: item, after: moved },
        { before: item, after: moved },
      ]),
      plan,
    ),
  );
  assert.throws(() =>
    normalizeProposal(
      proposal([{ before: { ...item, id: 'event-b' }, after: { ...moved, id: 'event-b' } }]),
      plan,
    ),
  );
  assert.throws(() =>
    normalizeProposal(proposal([{ before: { ...item, extra: 'x' }, after: moved }]), plan),
  );
  assert.throws(() => normalizeProposal(proposal([{ before: item, after: { ...item } }]), plan));
  assert.throws(() =>
    normalizeProposal(proposal([{ before: item, after: { ...moved, id: 'event-b' } }]), plan),
  );
});
test('provider output is never applied before explicit confirmation', async () => {
  const { api, calls } = fake({
    async chatIntent() {
      return proposal();
    },
    async readPlan(id, o) {
      this.count = (this.count || 0) + 1;
      return { ...plan, revision: this.count > 1 ? 8 : 7 };
    },
  });
  const c = await loaded(api, { createIdempotencyKey: () => 'confirm-key' });
  await c.send(consent(c, 'Move gym'));
  assert.equal(c.getState().result.type, 'proposal');
  assert.equal(calls.filter((x) => x[0] === 'apply').length, 0);
  assert.equal(await c.confirmProposal({ confirmed: false }), false);
  assert.equal(calls.filter((x) => x[0] === 'apply').length, 0);
  assert.equal(await c.confirmProposal({ confirmed: true }), true);
  const call = calls.find((x) => x[0] === 'apply');
  assert.equal(call[1], 'plan-a');
  assert.equal(call[2], 'proposal-a');
  assert.equal(call[3].confirmed, true);
  assert.equal(call[3].idempotencyKey, 'confirm-key');
  assert.ok(call[3].signal instanceof AbortSignal);
  assert.equal(c.getState().selectedPlan.revision, 8);
  assert.equal(
    c.getState().notice,
    'Proposal saved to the account plan and the latest plan was reloaded.',
  );
  c.destroy();
});
test('consent must bind the exact selected plan, revision, and message', async () => {
  const { api, calls } = fake({
    async listPlans() {
      return {
        plans: [
          { plan_id: 'plan-a', revision: 7 },
          { plan_id: 'plan-b', revision: 2 },
        ],
        next_after: null,
      };
    },
  });
  const c = createController({ apiClient: api, now: () => new Date('2026-12-04T08:00:00Z') });
  await c.refresh();
  await c.selectPlan('plan-a');
  const oldConsent = consent(c, 'Move gym');
  c.clearSelection();
  await c.selectPlan('plan-b');
  assert.equal(await c.send(oldConsent), false);
  assert.equal(calls.filter((x) => x[0] === 'chat').length, 0);
  assert.equal(c.getState().error.kind, 'consent');
  c.destroy();
});

test('uncertain apply locks other operations and retries with the same idempotency key', async () => {
  const { api, calls } = fake({
    async chatIntent() {
      return proposal();
    },
    async readPlan(id, options) {
      const count = calls.filter((x) => x[0] === 'read').length;
      return { ...plan, revision: count > 1 ? 8 : 7 };
    },
    async applyProposal(id, proposalId, options) {
      calls.push(['apply', id, proposalId, options]);
      if (calls.filter((x) => x[0] === 'apply').length === 1)
        throw Object.assign(Error('connection lost after request'), { kind: 'network' });
      return { plan_id: id, proposal_id: proposalId, applied_revision: 8 };
    },
  });
  let generated = 0;
  const c = await loaded(api, {
    createIdempotencyKey: () => {
      generated++;
      return 'stable-retry-key';
    },
  });
  await c.send(consent(c, 'Move gym'));
  assert.equal(await c.confirmProposal({ confirmed: true }), false);
  assert.equal(c.getState().uncertainApply, true);
  const callsBefore = calls.length;
  assert.equal(await c.refresh(), false);
  assert.equal(await c.selectPlan('plan-a'), false);
  assert.equal(await c.send(consent(c, 'another request')), false);
  assert.equal(c.clearSelection(), false);
  assert.equal(c.clearResult(), false);
  assert.equal(calls.length, callsBefore);
  assert.equal(await c.confirmProposal({ confirmed: true }), true);
  const applyCalls = calls.filter((x) => x[0] === 'apply');
  assert.equal(applyCalls.length, 2);
  assert.deepEqual(
    applyCalls.map((x) => x[3].idempotencyKey),
    ['stable-retry-key', 'stable-retry-key'],
  );
  assert.equal(generated, 1);
  c.destroy();
});

test('an authentication failure after loading clears plan and proposal state immediately', async () => {
  const { api } = fake({
    async chatIntent() {
      throw Object.assign(Error('expired'), { status: 401 });
    },
  });
  const c = await loaded(api);
  assert.equal(c.getState().plans.length, 1);
  assert.ok(c.getState().selectedPlan);
  assert.equal(await c.send(consent(c, 'Move gym')), false);
  assert.equal(c.getState().status, 'unauthenticated');
  assert.deepEqual(c.getState().plans, []);
  assert.equal(c.getState().selectedPlan, null);
  assert.equal(c.getState().snapshotRange, null);
  assert.equal(c.getState().result, null);
  c.destroy();
});

test('proposal items outside the 31-day snapshot are fetched and checked at the same revision', async () => {
  const distant = {
    ...item,
    id: 'event-distant',
    start: '2027-04-12T10:00:00Z',
    end: '2027-04-12T11:00:00Z',
  };
  const distantMove = {
    ...distant,
    start: '2027-04-12T12:00:00Z',
    end: '2027-04-12T13:00:00Z',
  };
  let chats = 0;
  let applied = 0;
  const { api, calls } = fake({
    async readPlan(id, options) {
      calls.push(['read', id, options]);
      const from = Date.parse(options.from);
      const to = Date.parse(options.to);
      const isDistant = Date.parse(distant.start) >= from && Date.parse(distant.start) < to;
      const revision = applied ? 8 : 7;
      return {
        ...plan,
        revision,
        items: isDistant ? [...plan.items, distant] : plan.items,
      };
    },
    async chatIntent() {
      chats++;
      return proposal([{ before: distant, after: distantMove }], {
        base_revision: chats === 1 ? 7 : 8,
        proposal_id: `proposal-${chats}`,
      });
    },
    async applyProposal(id, proposalId, options) {
      calls.push(['apply', id, proposalId, options]);
      applied++;
      return { plan_id: id, proposal_id: proposalId, applied_revision: 8 };
    },
  });
  const c = await loaded(api);
  await c.send(consent(c, 'Move my April workout'));
  assert.equal(c.getState().result.type, 'proposal');
  assert.deepEqual(c.getState().result.changes[0].before, distant);
  assert.equal(await c.confirmProposal({ confirmed: true }), true);
  assert.equal(c.getState().selectedPlan.revision, 8);
  assert.ok(c.getState().selectedPlan.range);
  await c.send(consent(c, 'Move my April workout again'));
  assert.equal(c.getState().result.type, 'proposal');
  assert.deepEqual(c.getState().result.changes[0].before, distant);
  const reads = calls.filter((x) => x[0] === 'read');
  assert.equal(reads.length, 4);
  assert.equal(reads[0][2].from, reads[2][2].from);
  assert.equal(reads[1][2].from, reads[3][2].from);
  c.destroy();
});

test('initial and supplemental windows at both API date limits stay valid and include boundary events', async () => {
  const cases = [
    {
      now: new Date('2001-01-01T08:00:00Z'),
      distantStart: '2000-01-01T12:00:00Z',
    },
    {
      now: new Date('2100-01-01T08:00:00Z'),
      distantStart: '2100-12-31T12:00:00Z',
    },
  ];
  const minimum = Date.parse('2000-01-01T00:00:00.000Z');
  const maximum = Date.parse('2100-12-31T23:59:59.999Z');
  for (const { now, distantStart } of cases) {
    const anchor = {
      ...item,
      id: 'anchor-event',
      start: new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 10),
      ).toISOString(),
      end: new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 11),
      ).toISOString(),
    };
    const distant = {
      ...item,
      id: 'boundary-event',
      start: distantStart,
      end: new Date(Date.parse(distantStart) + 3600000).toISOString(),
    };
    const moved = {
      ...distant,
      start: new Date(Date.parse(distant.start) + 7200000).toISOString(),
      end: new Date(Date.parse(distant.end) + 7200000).toISOString(),
    };
    const calls = [];
    const api = {
      async listPlans() {
        return { plans: [{ plan_id: 'plan-a', revision: 7 }], next_after: null };
      },
      async readPlan(planId, window) {
        calls.push(window);
        const from = Date.parse(window.from);
        const to = Date.parse(window.to);
        assert.ok(from >= minimum, `window start before API minimum: ${window.from}`);
        assert.ok(to <= maximum, `window end after API maximum: ${window.to}`);
        assert.ok(to > from);
        assert.ok(to - from <= 31 * 864e5);
        const includesDistant = Date.parse(distant.start) >= from && Date.parse(distant.start) < to;
        return {
          plan_id: planId,
          revision: 7,
          items: includesDistant ? [anchor, distant] : [anchor],
        };
      },
      async chatIntent() {
        return proposal([{ before: distant, after: moved }]);
      },
      async applyProposal() {
        throw new Error('proposal must require a separate user confirmation');
      },
    };
    const c = createController({ apiClient: api, now: () => now });
    await c.refresh();
    await c.selectPlan('plan-a');
    const initial = c.getState().snapshotRange;
    assert.ok(Date.parse(initial.from) >= minimum);
    assert.ok(Date.parse(initial.to) <= maximum);
    assert.ok(Date.parse(initial.to) > Date.parse(initial.from));
    assert.ok(Date.parse(initial.to) - Date.parse(initial.from) <= 31 * 864e5);
    assert.equal(await c.send(consent(c, 'Move the boundary event')), true);
    assert.equal(c.getState().result.type, 'proposal');
    assert.deepEqual(c.getState().result.changes[0].before, distant);
    assert.equal(calls.length, 2);
    c.destroy();
  }
});

test('proposal referencing too many remote windows is rejected without applying', async () => {
  const changes = Array.from({ length: 9 }, (_, i) => {
    const before = {
      ...item,
      id: `event-${i}`,
      start: new Date(Date.UTC(2027, 3 + i * 2, 12, 10)).toISOString(),
      end: new Date(Date.UTC(2027, 3 + i * 2, 12, 11)).toISOString(),
    };
    return {
      before,
      after: {
        ...before,
        start: new Date(Date.parse(before.start) + 2 * 3600000).toISOString(),
        end: new Date(Date.parse(before.end) + 2 * 3600000).toISOString(),
      },
    };
  });
  const { api, calls } = fake({
    async readPlan(id, options) {
      calls.push(['read', id, options]);
      const from = Date.parse(options.from);
      const to = Date.parse(options.to);
      const found = changes
        .map((change) => change.before)
        .filter((entry) => {
          const start = Date.parse(entry.start);
          return start >= from && start < to;
        });
      return { ...plan, items: [...plan.items, ...found] };
    },
    async chatIntent() {
      return proposal(changes);
    },
  });
  const c = await loaded(api);
  assert.equal(await c.send(consent(c, 'Move these events')), false);
  assert.equal(c.getState().result, null);
  assert.equal(c.getState().error.kind, 'conflict');
  assert.equal(calls.filter((x) => x[0] === 'read').length, 8);
  assert.equal(calls.filter((x) => x[0] === 'apply').length, 0);
  c.destroy();
});

test('untrusted backend errors are replaced with fixed safe messages', async () => {
  const { api } = fake({
    async listPlans() {
      throw Object.assign(Error('leaked token: xyz'), { kind: 'http', code: 'ai_request_limit' });
    },
  });
  const c = createController({ apiClient: api });
  await c.refresh();
  assert.equal(
    c.getState().error.message,
    'AI requests are currently disabled or the account request limit was reached. No change was applied.',
  );
  assert.equal(c.getState().error.message.includes('xyz'), false);
  assert.equal(
    safeError(Error('secret')).message,
    'The request could not be completed. No change was applied.',
  );
  c.destroy();
});
test('cancel aborts pending send and ignores a late provider response', async () => {
  const d = deferred();
  let signal;
  const { api } = fake({
    async chatIntent(id, o) {
      signal = o.signal;
      return d.promise;
    },
  });
  const c = await loaded(api);
  const sending = c.send(consent(c, 'Move gym'));
  await new Promise((r) => setImmediate(r));
  assert.equal(signal.aborted, false);
  assert.equal(c.cancelPending(), true);
  assert.equal(signal.aborted, true);
  d.resolve({ type: 'clarification', question: 'late' });
  await sending;
  assert.equal(c.getState().result, null);
  assert.equal(c.getState().error.kind, 'canceled');
  c.destroy();
});
test('destroy on sign-in change cancels request and suppresses stale state updates', async () => {
  const d = deferred();
  let signal;
  let updates = 0;
  const { api } = fake({
    async chatIntent(id, o) {
      signal = o.signal;
      return d.promise;
    },
  });
  const c = await loaded(api, { onState: () => updates++ });
  const sending = c.send(consent(c, 'Move gym'));
  await new Promise((r) => setImmediate(r));
  const before = updates;
  c.destroy();
  assert.equal(signal.aborted, true);
  d.resolve({ type: 'clarification', question: 'late' });
  await sending;
  assert.equal(updates, before);
});

test('browser UI clears loaded account data and proposal content after authentication expires', async () => {
  class FakeElement {
    constructor(id = '') {
      this.id = id;
      this.children = [];
      this.handlers = {};
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.textContent = '';
    }
    addEventListener(name, handler) {
      this.handlers[name] = handler;
    }
    dispatch(name, event = {}) {
      return this.handlers[name]?.({ preventDefault() {}, ...event });
    }
    replaceChildren(...children) {
      this.children = children;
    }
    append(...children) {
      this.children.push(...children);
    }
  }
  const ids = [
    'assistant',
    'ai-chat-controls',
    'ai-chat-availability',
    'ai-chat-connection-status',
    'ai-chat-load-plans',
    'ai-chat-plan',
    'ai-chat-load-plan',
    'ai-chat-status',
    'ai-chat-form',
    'ai-chat-message',
    'ai-chat-message-label',
    'ai-chat-share',
    'ai-chat-send',
    'ai-chat-cancel-request',
    'ai-chat-result',
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, new FakeElement(id)]));
  const document = {
    readyState: 'complete',
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => new FakeElement(tag),
  };
  let chats = 0;
  const api = {
    async listPlans() {
      return { plans: [{ plan_id: 'plan-a', revision: 7 }], next_after: null };
    },
    async readPlan(planId) {
      return { ...plan, plan_id: planId };
    },
    async chatIntent() {
      chats++;
      if (chats === 1) return proposal();
      throw Object.assign(Error('expired'), { status: 401 });
    },
    async applyProposal() {
      throw Error('must not auto-apply');
    },
  };
  const sandbox = {
    document,
    console,
    AbortController,
    Intl,
    Date,
    Object,
    Array,
    Set,
    Number,
    Error,
    TypeError,
    RegExp,
    Promise,
    window: null,
    LifePlannerSessionProvider: { getAccessToken: async () => 'fake-session' },
    LifePlannerApiClient: { createApiClient: () => api },
    addEventListener() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve('../../apps/web/ai-chat.js'), 'utf8'), sandbox);
  await elements['ai-chat-load-plans'].dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  elements['ai-chat-plan'].value = 'plan-a';
  await elements['ai-chat-plan'].dispatch('change');
  await elements['ai-chat-load-plan'].dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements['ai-chat-form'].hidden, false);

  const message = elements['ai-chat-message'];
  const share = elements['ai-chat-share'];
  message.value = 'Move gym';
  message.dispatch('input');
  share.checked = true;
  share.dispatch('change');
  elements['ai-chat-form'].dispatch('submit');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements['ai-chat-result'].hidden, false);
  assert.ok(
    elements['ai-chat-result'].children.some(
      (child) => child.textContent === 'Review the proposed account-plan change',
    ),
  );

  message.value = 'Move gym again';
  message.dispatch('input');
  share.checked = true;
  share.dispatch('change');
  elements['ai-chat-form'].dispatch('submit');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements['ai-chat-availability'].hidden, false);
  assert.equal(elements['ai-chat-controls'].hidden, true);
  assert.equal(elements['ai-chat-form'].hidden, true);
  assert.equal(elements['ai-chat-result'].hidden, true);
  assert.deepEqual(elements['ai-chat-result'].children, []);
  assert.equal(elements['ai-chat-plan'].value, '');
  assert.deepEqual(
    elements['ai-chat-plan'].children.map((option) => option.textContent),
    ['Choose a plan after loading'],
  );
  assert.equal(elements['ai-chat-status'].textContent, '');
});

test('browser rendering uses textContent only and consent is cleared when message or plan changes', () => {
  const source = fs.readFileSync(require.resolve('../../apps/web/ai-chat.js'), 'utf8');
  const html = fs.readFileSync(require.resolve('../../apps/web/index.html'), 'utf8');
  assert.equal(source.includes('.innerHTML'), false);
  assert.match(source, /consentBinding\.planId !== s\.selectedPlan\.plan_id/);
  assert.match(source, /consentBinding\.revision !== s\.selectedPlan\.revision/);
  assert.match(source, /status === 'unauthenticated'[\s\S]*controls\.hidden = true/);
  assert.match(source, /sel\.addEventListener\('change',[\s\S]*consentBinding = null/);
  assert.match(html, /up to seven additional 31-day account-plan reads/);
  assert.match(html, /server also validates the full plan/);
  assert.match(
    source,
    /message\.addEventListener\('input',\s*\(\)\s*=>\s*\{\s*consentBinding\s*=\s*null;\s*share\.checked\s*=\s*false;\s*ctl\?\.clearClarification\(\);/,
  );
  assert.match(html, /ai-chat-message-label/);
  assert.match(source, /s\.pendingClarification\.original_request/);
  assert.match(source, /answerInput\.addEventListener\('input'/);
  assert.match(source, /restart\.addEventListener\('click',[\s\S]*consentBinding = null;[\s\S]*share\.checked = false;/);
  assert.match(html, /clarification reply also sends the original request and the assistant's question/i);
});
