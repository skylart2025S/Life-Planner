import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

const planItem = {
  id: 'event-a', title: 'Gym', kind: 'workout',
  start: '2026-12-04T10:00:00Z', end: '2026-12-04T11:00:00Z',
  linked_to: null, fixed: false,
};
const secondItem = { ...planItem, id: 'event-b', title: 'Run' };

test('assistant consent, inert proposal confirmation, account refresh, sign-out and device isolation', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/index.html');

  assert.equal(await page.evaluate('document.querySelector("#ai-chat-controls").hidden'), true);
  assert.match(await page.evaluate('document.querySelector("#ai-chat-availability").textContent'), /sign-in is not configured/i);
  const deviceBefore = await page.evaluate('JSON.stringify(Object.keys(localStorage).sort().map(k => [k, localStorage.getItem(k)]))');

  await page.evaluate(`(() => {
    window.__aiCalls = [];
    window.__aiRevision = 7;
    window.__aiForceAuthFailure = false;
    window.__aiPlans = {
      'plan-a': { revision: 7, item: ${JSON.stringify(planItem)} },
      'plan-b': { revision: 3, item: ${JSON.stringify(secondItem)} }
    };
    const api = {
      async listPlans(options) {
        if (window.__aiForceAuthFailure) throw Object.assign(new Error('expired'), { status: 401 });
        window.__aiCalls.push({ method: 'listPlans', limit: options.limit });
        return { plans: Object.entries(window.__aiPlans).map(([plan_id, value]) => ({ plan_id, revision: value.revision })), next_after: null };
      },
      async readPlan(id, options) {
        window.__aiCalls.push({ method: 'readPlan', id, from: options.from, to: options.to });
        const entry = window.__aiPlans[id];
        return { plan_id: id, revision: entry.revision, items: [{ ...entry.item }] };
      },
      async chatIntent(id, options) {
        window.__aiCalls.push({ method: 'chatIntent', id, message: options.message,
          continuation: options.continuation || null, consent: options.sharePlanWithAI });
        if (window.__aiCalls.filter(call => call.method === 'chatIntent').length <= 2)
          return { type: 'clarification', question: 'Which workout should move?' };
        const entry = window.__aiPlans[id];
        return { type: 'proposal', plan_id: id, proposal_id: 'proposal-' + id, base_revision: entry.revision,
          changes: [{ before: { ...entry.item }, after: { ...entry.item, start: '2026-12-04T12:00:00Z', end: '2026-12-04T13:00:00Z' } }],
          explanation: '<img src=x onerror=alert(1)> Move the workout.' };
      },
      async applyProposal(id, proposalId, options) {
        window.__aiCalls.push({ method: 'applyProposal', id, proposalId, confirmed: options.confirmed, key: options.idempotencyKey });
        const entry = window.__aiPlans[id];
        entry.item = { ...entry.item, start: '2026-12-04T12:00:00Z', end: '2026-12-04T13:00:00Z' };
        entry.revision++;
        return { plan_id: id, proposal_id: proposalId, applied_revision: entry.revision };
      }
    };
    Object.defineProperty(window, 'LifePlannerApiClient', { configurable: true, value: { createApiClient: () => api } });
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'ephemeral-test-token', apiBaseUrl: '/' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);

  assert.equal(await page.evaluate('document.querySelector("#ai-chat-controls").hidden'), false);
  await page.click('#ai-chat-load-plans');
  await page.waitFor('document.querySelectorAll("#ai-chat-plan option").length === 3', 'account plan picker');
  await page.evaluate(`(() => { const s=document.querySelector('#ai-chat-plan'); s.value='plan-a'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await page.click('#ai-chat-load-plan');
  await page.waitFor('!document.querySelector("#ai-chat-form").hidden', 'selected plan snapshot');
  assert.match(await page.evaluate('document.querySelector("#assistant").textContent'), /31-day snapshot/i);
  await page.evaluate(`(() => { const m=document.querySelector('#ai-chat-message'); m.value='Move my workout to noon'; m.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#ai-chat-share').checked=true; document.querySelector('#ai-chat-share').dispatchEvent(new Event('change',{bubbles:true})); const s=document.querySelector('#ai-chat-plan'); s.value='plan-b'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  assert.equal(await page.evaluate('document.querySelector("#ai-chat-share").checked'), false, 'changing the selected account plan revokes one-time consent');
  await page.click('#ai-chat-load-plan');
  await page.waitFor('!document.querySelector("#ai-chat-form").hidden', 'second selected plan snapshot');
  await page.evaluate(`document.querySelector('#ai-chat-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
  await page.waitFor('document.querySelector("#ai-chat-result").textContent.includes("Choose to share")', 'consent is required again for the new plan');
  assert.equal(await page.evaluate('window.__aiCalls.filter(c => c.method === "chatIntent").length'), 0);
  await page.evaluate(`(() => { const s=document.querySelector('#ai-chat-plan'); s.value='plan-a'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await page.click('#ai-chat-load-plan');
  await page.waitFor('!document.querySelector("#ai-chat-form").hidden', 'original plan reloaded');
  await page.evaluate(`(() => { const m=document.querySelector('#ai-chat-message'); m.value='Move my workout to noon'; m.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#ai-chat-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); })()`);
  await page.waitFor('document.querySelector("#ai-chat-result").textContent.includes("Choose to share")', 'consent rejection message');
  assert.equal(await page.evaluate('window.__aiCalls.filter(c => c.method === "chatIntent").length'), 0, 'without explicit consent no provider call is made');

  await page.check('ai-chat-share', true);
  await page.click('#ai-chat-send');
  await page.waitFor('document.querySelector("#ai-chat-answer") !== null', 'clarification answer field');
  assert.match(await page.evaluate('document.querySelector("#ai-chat-result").textContent'), /Which workout should move\?/);
  await page.evaluate(`(() => { const a=document.querySelector('#ai-chat-answer'); a.value='Gym on Friday at noon'; a.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await page.check('ai-chat-share', true);
  await page.clickButton('Start a different request');
  assert.equal(await page.evaluate('document.querySelector("#ai-chat-share").checked'), false,
    'abandoning the clarification revokes the checked per-message consent');
  await page.evaluate(`(() => { const m=document.querySelector('#ai-chat-message'); m.value='Move my workout to noon'; m.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#ai-chat-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); })()`);
  await page.waitFor('document.querySelector("#ai-chat-result").textContent.includes("Choose to share")', 'consent required for the restarted request');
  assert.equal(await page.evaluate('window.__aiCalls.filter(c => c.method === "chatIntent").length'), 1,
    'restarting cannot reuse clarification consent');
  await page.check('ai-chat-share', true);
  await page.click('#ai-chat-send');
  await page.waitFor('document.querySelector("#ai-chat-answer") !== null', 'fresh clarification answer field');
  await page.evaluate(`(() => { const a=document.querySelector('#ai-chat-answer'); a.value='Gym on Friday at noon'; a.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await page.check('ai-chat-share', true);
  await page.click('#ai-chat-send');
  await page.waitFor('document.querySelector("#ai-chat-result").textContent.includes("Confirm and save proposal")', 'validated proposal');
  const preview = await page.evaluate(`(() => ({
    text: document.querySelector('#ai-chat-result').textContent,
    executable: !!document.querySelector('#ai-chat-result img'),
    applyCount: window.__aiCalls.filter(c => c.method === 'applyProposal').length,
    chat: window.__aiCalls.find(c => c.method === 'chatIntent'),
    continuation: window.__aiCalls.filter(c => c.method === 'chatIntent')[2],
    device: JSON.stringify(Object.keys(localStorage).sort().map(k => [k, localStorage.getItem(k)]))
  }))()`);
  assert.equal(preview.executable, false, 'untrusted explanation is rendered as text');
  assert.match(preview.text, /<img src=x onerror=alert\(1\)>/);
  assert.equal(preview.applyCount, 0, 'proposals are preview-only until confirmation');
  assert.deepEqual(preview.chat, { method: 'chatIntent', id: 'plan-a', message: 'Move my workout to noon', continuation: null, consent: true });
  assert.deepEqual(preview.continuation, {
    method: 'chatIntent', id: 'plan-a', message: 'Gym on Friday at noon',
    continuation: { plan_id: 'plan-a', revision: 7,
      original_request: 'Move my workout to noon', question: 'Which workout should move?',
      answer: 'Gym on Friday at noon' }, consent: true,
  });
  assert.equal(preview.device, deviceBefore, 'AI preview does not touch local calendar storage');

  await page.clickButton('Confirm and save proposal to my account plan');
  await page.waitFor('document.querySelector("#ai-chat-status").textContent.includes("latest plan was reloaded")', 'confirmed account update and reload');
  const saved = await page.evaluate(`(() => ({
    calls: window.__aiCalls, status: document.querySelector('#ai-chat-status').textContent,
    device: JSON.stringify(Object.keys(localStorage).sort().map(k => [k, localStorage.getItem(k)]))
  }))()`);
  assert.equal(saved.calls.filter(c => c.method === 'applyProposal').length, 1);
  assert.equal(saved.calls.filter(c => c.method === 'readPlan').length, 4, 'each plan selection and post-confirmation reload reads the account plan');
  assert.match(saved.status, /saved to the account plan/i);
  assert.equal(saved.device, deviceBefore, 'confirmed account update still does not touch local calendar storage');

  await page.evaluate('window.__aiForceAuthFailure = true');
  await page.click('#ai-chat-load-plans');
  await page.waitFor('document.querySelector("#ai-chat-availability").textContent.includes("session expired")', 'expired session revokes account data');
  const authExpired = await page.evaluate(`(() => ({
    controlsHidden: document.querySelector('#ai-chat-controls').hidden,
    planText: document.querySelector('#ai-chat-plan').textContent,
    resultText: document.querySelector('#ai-chat-result').textContent,
    message: document.querySelector('#ai-chat-message').value
  }))()`);
  assert.equal(authExpired.controlsHidden, true);
  assert.equal(authExpired.planText.includes('plan-a'), false, 'expired-token plan IDs are removed from the DOM');
  assert.equal(authExpired.resultText, '');
  assert.equal(authExpired.message, '');

  await page.evaluate(`(() => { delete window.LifePlannerSessionProvider; window.dispatchEvent(new Event('lifeplanner:session-changed')); })()`);
  assert.equal(await page.evaluate('document.querySelector("#ai-chat-controls").hidden'), true, 'sign-out hides connected controls');
  assert.equal(await page.evaluate('document.querySelector("#ai-chat-result").textContent.includes("Move the workout")'), false, 'sign-out clears the proposal from the page');
  assert.equal(await page.evaluate('document.querySelector("#ai-chat-message").value'), '', 'sign-out clears message text');
});
