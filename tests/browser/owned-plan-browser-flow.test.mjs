import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('saved-plan browser lists and reopens an owned API plan without touching device calendar', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  await page.navigate('/apps/web/index.html');

  assert.match(await page.evaluate('document.querySelector("#owned-plans-availability").textContent'), /sign-in is not configured/i);
  assert.equal(await page.evaluate('document.querySelector("#owned-plans-controls").hidden'), true, 'without a session provider no account calls can start');
  assert.equal(await page.evaluate('document.querySelector("#owned-plans-status").textContent'), '');

  await page.evaluate(`(() => {
    window.__savedPlanApiCalls = [];
    window.__savedPlanTokenCalls = 0;
    Object.defineProperty(window, 'LifePlannerApiClient', { configurable: true, value: { createApiClient: ({ getAccessToken }) => ({
      async listPlans({ limit, after, signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__savedPlanTokenCalls += 1;
        if (await getAccessToken() !== 'ephemeral-test-token') throw new Error('test token mismatch');
        window.__savedPlanApiCalls.push({ method: 'listPlans', limit, after: after ?? null });
        return after
          ? { plans: [{ plan_id: 'plan-two', revision: 2 }], next_after: null }
          : { plans: [{ plan_id: 'plan-one', revision: 7 }], next_after: 'plan-one' };
      },
      async readPlan(planId, { from, to, signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__savedPlanTokenCalls += 1;
        if (await getAccessToken() !== 'ephemeral-test-token') throw new Error('test token mismatch');
        window.__savedPlanApiCalls.push({ method: 'readPlan', planId, from, to });
        return { plan_id: planId, revision: 8, items: [{ id: 'event-one', title: '<img src=x onerror=alert(1)>', kind: 'personal', start: '2026-12-01T12:00:00Z', end: '2026-12-01T13:00:00Z', linked_to: null, fixed: false }] };
      }
    }) } });
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'ephemeral-test-token', apiBaseUrl: '/' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  assert.equal(await page.evaluate('document.querySelector("#owned-plans-controls").hidden'), false, 'session host reveals read-only browser controls');
  assert.match(await page.evaluate('document.querySelector("#owned-plans-status").textContent'), /Choose Load account plans/, 'a newly connected session is not mistaken for an empty plan list');
  const before = await page.evaluate('JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))');

  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelectorAll("#owned-plans-list button").length === 1', 'first page of account plan metadata');
  assert.match(await page.evaluate('document.querySelector("#owned-plans-status").textContent'), /Loaded 1 account plan/);
  assert.equal(await page.evaluate('document.querySelector("#owned-plans-more").hidden'), false, 'pagination only appears when server supplies a cursor');
  await page.clickButton('Load more plans');
  await page.waitFor('document.querySelectorAll("#owned-plans-list button").length === 2', 'next account-plan page');

  await page.fill('owned-plan-week', '2026-03-07');
  await page.clickButton('Plan plan-one · revision 7');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("plan-one")', 'selected account plan details');
  const rendered = await page.evaluate(`(() => ({
    detail: document.querySelector("#owned-plan-detail").textContent,
    executableMarkup: !!document.querySelector("#owned-plan-detail img"),
    calls: window.__savedPlanApiCalls,
    tokenCalls: window.__savedPlanTokenCalls,
    deviceRecords: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.match(rendered.detail, /<img src=x onerror=alert\(1\)>/, 'untrusted event titles render as plain text');
  assert.equal(rendered.executableMarkup, false, 'event text cannot create HTML elements');
  assert.deepEqual(rendered.calls, [
    { method: 'listPlans', limit: 20, after: null },
    { method: 'listPlans', limit: 20, after: 'plan-one' },
    { method: 'readPlan', planId: 'plan-one', from: '2026-03-07T05:00:00.000Z', to: '2026-03-14T04:00:00.000Z' }
  ]);
  assert.equal(rendered.tokenCalls, 3, 'the sign-in token callback is called per request and is not persisted');
  assert.equal(rendered.deviceRecords, before, 'opening account plans never imports or mutates device records');
  assert.match(await page.evaluate('document.querySelector("#owned-plan-detail").textContent'), /personal/);

  await page.evaluate(`(() => {
    Object.defineProperty(window, 'LifePlannerApiClient', { configurable: true, value: { createApiClient: () => { throw new TypeError('baseUrl must be same-origin'); } } });
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'ephemeral-test-token', apiBaseUrl: 'https://invalid.example' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  const disconnected = await page.evaluate(`(() => ({
    status: document.querySelector('#owned-plans-availability').textContent,
    controlsHidden: document.querySelector('#owned-plans-controls').hidden,
    staleText: document.querySelector('#owned-plans').textContent.includes('plan-one') || document.querySelector('#owned-plans').textContent.includes('<img src=x')
  }))()`);
  assert.match(disconnected.status, /could not be connected; account plans are hidden/i);
  assert.equal(disconnected.controlsHidden, true);
  assert.equal(disconnected.staleText, false, 'failed session setup removes previously loaded account data from the DOM');

  await page.evaluate(`(() => {
    delete window.LifePlannerSessionProvider;
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  const signedOut = await page.evaluate(`(() => ({
    status: document.querySelector('#owned-plans-availability').textContent,
    controlsHidden: document.querySelector('#owned-plans-controls').hidden,
    staleText: document.querySelector('#owned-plans').textContent.includes('plan-one') || document.querySelector('#owned-plans').textContent.includes('<img src=x')
  }))()`);
  assert.match(signedOut.status, /sign-in is not available; account plans are hidden/i);
  assert.equal(signedOut.controlsHidden, true);
  assert.equal(signedOut.staleText, false, 'sign-out removes previously loaded account data from the DOM');
});
