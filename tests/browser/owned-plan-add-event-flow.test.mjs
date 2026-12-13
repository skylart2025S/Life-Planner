import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('selected account plan can add one event through exact preview, cancel, reconcile, plan switch, and session clear without touching device calendar', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/index.html');
  await page.evaluate(`(() => {
    const clone = value => JSON.parse(JSON.stringify(value));
    window.__addEventCalls = [];
    window.__addEventApplyCount = 0;
    window.__addEventRevision = 4;
    window.__addEventItems = [];
    window.__addEventProposal = null;
    window.__localCalendarBefore = JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]));
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'account-owner-token', apiBaseUrl: '/' };
    Object.defineProperty(window, 'LifePlannerApiClient', { configurable: true, value: { createApiClient: () => ({
      async listPlans() {
        window.__addEventCalls.push({ method: 'listPlans' });
        return { plans: [{ plan_id: 'plan-a', revision: window.__addEventRevision }, { plan_id: 'plan-b', revision: 1 }], next_after: null };
      },
      async readPlan(planId) {
        window.__addEventCalls.push({ method: 'readPlan', planId });
        if (planId === 'plan-b') return { plan_id: planId, revision: 1, items: [] };
        return { plan_id: planId, revision: window.__addEventRevision, items: clone(window.__addEventItems) };
      },
      async readHistory(planId) {
        window.__addEventCalls.push({ method: 'readHistory', planId });
        const entries = window.__addEventItems.length ? [{ proposal_id: window.__addEventProposal.proposal_id,
          applied_revision: window.__addEventRevision, created_at: '2026-12-03T16:00:00Z',
          proposal_type: 'item_add', change_count: 1, undoable: true }] : [];
        return { plan_id: planId, revision: planId === 'plan-a' ? window.__addEventRevision : 1, entries, next_before: null };
      },
      async previewAddItem(planId, expectedRevision, event) {
        window.__addEventCalls.push({ method: 'previewAddItem', planId, expectedRevision, event: clone(event) });
        window.__addEventProposal = { plan_id: planId, proposal_id: 'add-proposal-1', base_revision: expectedRevision,
          changes: [{ before: null, after: { ...clone(event), outfit_snapshot: null, meal_snapshot: null } }],
          explanation: 'The new event fits in the available plan time.' };
        return clone(window.__addEventProposal);
      },
      async applyProposal(planId, proposalId, options) {
        window.__addEventCalls.push({ method: 'applyProposal', planId, proposalId, key: options.idempotencyKey, confirmed: options.confirmed });
        window.__addEventApplyCount++;
        if (window.__addEventApplyCount === 1) {
          // Model a committed request whose response was lost. The browser must
          // read the account plan and reconcile the stable event, not write twice.
          window.__addEventRevision++;
          window.__addEventItems.push(clone(window.__addEventProposal.changes[0].after));
          throw Object.assign(new Error('response lost after commit'), { kind: 'network' });
        }
        throw new Error('A second apply would duplicate the event');
      }
    }) } });
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);

  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelectorAll("#owned-plans-list button").length === 2', 'two saved plans');
  await page.fill('owned-plan-week', '2026-12-02');
  await page.clickButton('Plan plan-a · revision 4');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Plan plan-a")', 'selected account plan');
  const localBefore = await page.evaluate('window.__localCalendarBefore');

  await page.fill('owned-plan-add-item-title', 'Read quietly');
  await page.fill('owned-plan-add-item-kind', 'personal');
  await page.fill('owned-plan-add-item-start', '2026-12-03T10:00');
  await page.fill('owned-plan-add-item-end', '2026-12-03T11:00');
  await page.clickButton('Review event to add');
  await page.waitFor('document.querySelector("#owned-plan-add-item-preview-title") !== null', 'server event preview');
  assert.equal(await page.evaluate('document.activeElement.id'), 'owned-plan-add-item-preview-title', 'preview opening hands focus to its heading');
  const beforeConfirm = await page.evaluate(`(() => ({
    text: document.querySelector('#owned-plan-detail').textContent,
    preview: window.__addEventCalls.find(call => call.method === 'previewAddItem'),
    applies: window.__addEventApplyCount,
    local: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.match(beforeConfirm.text, /exact server proposal/i);
  assert.match(beforeConfirm.text, /calendar stored on this device is untouched/i);
  assert.deepEqual(beforeConfirm.preview.event && Object.keys(beforeConfirm.preview.event).sort(),
    ['end', 'fixed', 'id', 'kind', 'linked_to', 'start', 'title']);
  assert.equal(beforeConfirm.preview.expectedRevision, 4);
  assert.equal(beforeConfirm.applies, 0, 'preview is a zero-write read');
  assert.equal(beforeConfirm.local, localBefore, 'preview leaves local calendar storage unchanged');

  await page.clickButton('Cancel event preview');
  assert.equal(await page.evaluate('window.__addEventApplyCount'), 0, 'cancel performs no apply');
  assert.equal(await page.evaluate('document.activeElement.id'), 'owned-plan-add-item-review', 'cancel returns focus to the original review control');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-detail").textContent.includes("Read quietly")'), false);

  // A preview is draft state only; cancel it before switching plans. The next
  // selection must not inherit the prior title or proposal.
  await page.fill('owned-plan-add-item-title', 'Private draft');
  await page.clickButton('Review event to add');
  await page.waitFor('document.querySelector("#owned-plan-add-item-preview-title") !== null', 'second event preview');
  await page.clickButton('Cancel event preview');
  await page.clickButton('Plan plan-b · revision 1');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Plan plan-b")', 'switched account plan');
  assert.equal(await page.evaluate('document.getElementById("owned-plan-add-item-title").value'), '');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-detail").textContent.includes("Private draft")'), false);

  // Start a private draft in the new plan then replace the account session.
  // The UI must dispose of that controller and erase rendered private content.
  await page.fill('owned-plan-add-item-title', 'Session-only draft');
  await page.fill('owned-plan-add-item-start', '2026-12-03T10:00');
  await page.fill('owned-plan-add-item-end', '2026-12-03T11:00');
  await page.clickButton('Review event to add');
  await page.waitFor('document.querySelector("#owned-plan-add-item-preview-title") !== null', 'session-only preview');
  await page.evaluate(`(() => {
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'replacement-owner-token', apiBaseUrl: '/' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.length === 0', 'old session detail cleared');
  const afterSessionChange = await page.evaluate(`(() => ({
    detail: document.querySelector('#owned-plan-detail').textContent,
    list: document.querySelector('#owned-plans-list').textContent,
    availability: document.querySelector('#owned-plans-availability').textContent,
    applies: window.__addEventApplyCount,
    local: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.equal(afterSessionChange.detail, '');
  assert.equal(afterSessionChange.list, '');
  assert.doesNotMatch(afterSessionChange.availability, /Session-only draft|Read quietly|Private draft/);
  assert.equal(afterSessionChange.applies, 0);
  assert.equal(afterSessionChange.local, localBefore, 'all account-plan add flows leave the device calendar untouched');

  // End-to-end uncertain result reconciliation uses one apply only.
  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelectorAll("#owned-plans-list button").length === 2', 'replacement session plan list');
  await page.clickButton('Plan plan-a · revision 4');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Plan plan-a")', 'replacement session selected plan');
  await page.fill('owned-plan-add-item-title', 'Read quietly');
  await page.fill('owned-plan-add-item-start', '2026-12-03T10:00');
  await page.fill('owned-plan-add-item-end', '2026-12-03T11:00');
  await page.clickButton('Review event to add');
  await page.waitFor('document.querySelector("#owned-plan-add-item-preview-title") !== null', 'confirmed event preview');
  await page.clickButton('Confirm and add event to account plan');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Check account plan and retry safely")', 'uncertain committed event');
  await page.clickButton('Check account plan and retry safely');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Read quietly") && document.querySelector("#owned-plan-history-list").textContent.includes("Event added")', 'reconciled saved event');
  const final = await page.evaluate(`(() => ({
    applyCalls: window.__addEventCalls.filter(call => call.method === 'applyProposal'),
    readCalls: window.__addEventCalls.filter(call => call.method === 'readPlan').length,
    history: document.querySelector('#owned-plan-history-list').textContent,
    local: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.equal(final.applyCalls.length, 1, 'reconciliation did not replay the committed addition');
  assert.equal(final.applyCalls[0].confirmed, true);
  assert.match(final.history, /Event added/);
  assert.ok(final.readCalls >= 4, 'plan is read for selection and uncertain-result reconciliation');
  assert.equal(final.local, localBefore);
});
