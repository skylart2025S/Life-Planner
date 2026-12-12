import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('account history undo previews safely, confirms by keyboard, retries idempotently, and clears on session end', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/index.html');
  const initial = await page.evaluate(`(() => {
    const start = new Date(); start.setHours(10, 0, 0, 0);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    window.__undoPlan = { plan_id: 'account-plan', revision: 4, items: [{ id: 'meeting', title: 'Planning meeting',
      kind: 'personal', start: start.toISOString(), end: end.toISOString(), linked_to: null, fixed: false }] };
    window.__undoHistory = [{ proposal_id: 'source-change', applied_revision: 4,
      created_at: new Date().toISOString(), proposal_type: 'move', change_count: 1, undoable: true }];
    window.__undoCalls = [];
    window.__undoKeys = [];
    window.__undoApplyAttempts = 0;
    window.__previewedUndo = null;
    window.__localBeforeUndo = JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]));
    window.LifePlannerApiClient = { createApiClient: () => ({
      async listPlans() { window.__undoCalls.push({ method: 'listPlans' }); return { plans: [{ plan_id: 'account-plan', revision: window.__undoPlan.revision }], next_after: null }; },
      async readPlan(planId) { window.__undoCalls.push({ method: 'readPlan', planId }); return structuredClone(window.__undoPlan); },
      async readHistory(planId, options) { window.__undoCalls.push({ method: 'readHistory', planId, limit: options.limit, before: options.before ?? null });
        return { plan_id: planId, revision: window.__undoPlan.revision, entries: structuredClone(window.__undoHistory), next_before: null }; },
      async previewUndo(planId, options) {
        window.__undoCalls.push({ method: 'previewUndo', planId, query: options.query ?? null });
        const before = structuredClone(window.__undoPlan.items[0]);
        const after = { ...before, start: new Date(Date.parse(before.start) - 60 * 60 * 1000).toISOString(),
          end: new Date(Date.parse(before.end) - 60 * 60 * 1000).toISOString() };
        window.__previewedUndo = { plan_id: planId, proposal_id: 'undo-preview', base_revision: window.__undoPlan.revision,
          changes: [{ before, after }], explanation: 'Restore the earlier confirmed time.' };
        return structuredClone(window.__previewedUndo);
      },
      async applyProposal(planId, proposalId, options) {
        window.__undoApplyAttempts += 1;
        window.__undoKeys.push(options.idempotencyKey);
        window.__undoCalls.push({ method: 'applyProposal', planId, proposalId, confirmed: options.confirmed });
        if (window.__undoApplyAttempts === 1) throw Object.assign(new Error('response lost after possible commit'), { kind: 'network' });
        window.__undoPlan.items[0] = structuredClone(window.__previewedUndo.changes[0].after);
        window.__undoPlan.revision += 1;
        window.__undoHistory = [
          { proposal_id: 'undo-change', applied_revision: window.__undoPlan.revision, created_at: new Date().toISOString(),
            proposal_type: 'undo', change_count: 1, undoable: false },
          { ...window.__undoHistory[0], undoable: false },
        ];
        return { plan_id: planId, proposal_id: proposalId, applied_revision: window.__undoPlan.revision };
      },
    }) };
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'browser-session-token' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
    return { device: window.__localBeforeUndo };
  })()`);

  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelector("#owned-plans-list button") !== null', 'account plan list');
  await page.clickButton('Plan account-plan · revision 4');
  await page.waitFor('document.querySelector("#owned-plan-history-list button") !== null', 'eligible latest account history entry');
  const metadata = await page.evaluate(`(() => ({
    text: document.querySelector('#owned-plan-history-list').textContent,
    buttons: [...document.querySelectorAll('#owned-plan-history-list button')].map(button => button.textContent),
    device: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)])),
    historyRequest: window.__undoCalls.find(call => call.method === 'readHistory')
  }))()`);
  assert.match(metadata.text, /Move · revision 4 · 1 changed item/);
  assert.doesNotMatch(metadata.text, /user_id|source-change/);
  assert.deepEqual(metadata.buttons, ['Preview undo of latest change']);
  assert.deepEqual(metadata.historyRequest, { method: 'readHistory', planId: 'account-plan', limit: 20, before: null });
  assert.equal(metadata.device, initial.device, 'account history reads never touch browser calendar storage');

  await page.clickButton('Preview undo of latest change');
  await page.waitFor('document.querySelector("#owned-plan-undo-preview").textContent.includes("Review account-plan undo")', 'server-derived undo preview');
  const preview = await page.evaluate(`(() => ({
    text: document.querySelector('#owned-plan-undo-preview').textContent,
    applyCalls: window.__undoCalls.filter(call => call.method === 'applyProposal').length,
    request: window.__undoCalls.find(call => call.method === 'previewUndo'),
    device: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.match(preview.text, /Nothing changes until you confirm/);
  assert.match(preview.text, /Current account snapshot/);
  assert.match(preview.text, /Restored snapshot/);
  assert.deepEqual(preview.request, { method: 'previewUndo', planId: 'account-plan', query: null });
  assert.equal(preview.applyCalls, 0, 'preview does not apply or write the account plan');
  assert.equal(preview.device, initial.device, 'preview has no device storage side effects');

  await page.clickButton('Cancel undo preview', `document.querySelector('#owned-plan-undo-preview')`);
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-undo-preview").textContent'), '');
  assert.equal(await page.evaluate('window.__undoCalls.filter(call => call.method === "applyProposal").length'), 0, 'cancel never applies');

  await page.clickButton('Preview undo of latest change');
  await page.waitFor('document.querySelector("#owned-plan-undo-preview").textContent.includes("Confirm and save this undo")', 'second explicit preview');
  await page.evaluate('document.querySelector("#owned-plan-undo-preview .primary-button").focus()');
  await page.key('Enter', 'Enter', 13);
  await page.waitFor('document.querySelector("#owned-plan-undo-preview").textContent.includes("Retry same undo confirmation safely")', 'uncertain apply keeps retry action');
  await page.evaluate('document.querySelector("#owned-plan-undo-preview .primary-button").focus()');
  await page.key('Enter', 'Enter', 13);
  await page.waitFor('document.querySelector("#owned-plan-history-status").textContent.includes("Undo saved to your account")', 'confirmed undo reloads plan and history');

  const saved = await page.evaluate(`(() => ({
    keys: window.__undoKeys,
    attempts: window.__undoApplyAttempts,
    apiMethods: window.__undoCalls.map(call => call.method),
    planRevision: document.querySelector('#owned-plan-detail h3').textContent,
    event: document.querySelector('#owned-plan-detail').textContent,
    history: document.querySelector('#owned-plan-history-list').textContent,
    historyUndoButtons: document.querySelectorAll('#owned-plan-history-list button').length,
    device: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.equal(saved.attempts, 2);
  assert.equal(saved.keys.length, 2);
  assert.equal(saved.keys[0], saved.keys[1], 'uncertain retry reuses the same idempotency key');
  assert.match(saved.planRevision, /revision 5/);
  assert.match(saved.history, /Undo · revision 5/);
  assert.equal(saved.historyUndoButtons, 0, 'an undo record cannot itself be undone');
  assert.equal(saved.device, initial.device, 'confirmed account undo never writes the separate device calendar');

  await page.evaluate(`(() => { delete window.LifePlannerSessionProvider; window.dispatchEvent(new Event('lifeplanner:session-changed')); })()`);
  assert.equal(await page.evaluate('document.querySelector("#owned-plans-controls").hidden'), true);
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-history-list").textContent'), '', 'session end clears private history');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-undo-preview").textContent'), '', 'session end clears preview and recovery UI');
  assert.equal(await page.evaluate('JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))'), initial.device);
});
