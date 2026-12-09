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
    window.__applyKeys = [];
    window.__applyAttempts = 0;
    window.__outfitKeys = [];
    window.__outfitWrites = [];
    window.__accountRevision = 8;
    window.__accountEvent = { id: 'event-one', title: '<img src=x onerror=alert(1)>', kind: 'personal', start: '2026-12-01T12:00:00Z', end: '2026-12-01T13:00:00Z', linked_to: null, fixed: false };
    window.__accountWardrobe = { version: 1, revision: 3, garments: [
      { id: 'shirt-a', name: 'Cream shirt', category: 'top', color: 'Cream', occasion: 'any', available: true },
      { id: 'pants-a', name: 'Navy trousers', category: 'bottom', color: 'Navy', occasion: 'work', available: true },
      { id: 'shoes-a', name: 'Brown shoes', category: 'shoes', color: 'Brown', occasion: 'any', available: true }
    ], outfits: [{ id: 'look-a', name: 'Work look', items: { top: 'shirt-a', bottom: 'pants-a', shoes: 'shoes-a' } }] };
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
        return { plan_id: planId, revision: window.__accountRevision, items: [{ ...window.__accountEvent }] };
      },
      async previewMove(planId, change, { signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__savedPlanTokenCalls += 1;
        if (await getAccessToken() !== 'ephemeral-test-token') throw new Error('test token mismatch');
        window.__savedPlanApiCalls.push({ method: 'previewMove', planId, change });
        const before = { ...window.__accountEvent };
        const after = { ...before, start: change.new_start, end: new Date(Date.parse(change.new_start) + 60 * 60 * 1000).toISOString() };
        return { plan_id: planId, proposal_id: 'proposal-one', base_revision: window.__accountRevision, changes: [{ before, after }], explanation: 'Move the plan to the requested time.' };
      },
      async applyProposal(planId, proposalId, options) {
        if (options.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__savedPlanTokenCalls += 1;
        if (await getAccessToken() !== 'ephemeral-test-token') throw new Error('test token mismatch');
        window.__savedPlanApiCalls.push({ method: 'applyProposal', planId, proposalId, confirmed: options.confirmed });
        window.__applyKeys.push(options.idempotencyKey);
        window.__applyAttempts += 1;
        if (window.__applyAttempts === 1) throw Object.assign(new Error('lost response after possible commit'), { kind: 'network' });
        const preview = window.__savedPlanApiCalls.filter(call => call.method === 'previewMove').at(-1).change;
        window.__accountEvent = { ...window.__accountEvent, start: preview.new_start, end: new Date(Date.parse(preview.new_start) + 60 * 60 * 1000).toISOString() };
        window.__accountRevision += 1;
        return { plan_id: planId, proposal_id: proposalId, applied_revision: window.__accountRevision };
      },
      async getWardrobe({ signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__savedPlanTokenCalls += 1;
        if (await getAccessToken() !== 'ephemeral-test-token') throw new Error('test token mismatch');
        window.__savedPlanApiCalls.push({ method: 'getWardrobe' });
        return structuredClone(window.__accountWardrobe);
      },
      async attachOutfit(planId, itemId, selection, options) {
        if (options.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__savedPlanTokenCalls += 1;
        if (await getAccessToken() !== 'ephemeral-test-token') throw new Error('test token mismatch');
        window.__outfitKeys.push(options.idempotencyKey);
        window.__outfitWrites.push({ planId, itemId, selection, expectedPlanRevision: options.expectedPlanRevision,
          expectedWardrobeRevision: options.expectedWardrobeRevision, confirmed: options.confirmed });
        window.__savedPlanApiCalls.push({ method: 'attachOutfit' });
        const outfit = window.__accountWardrobe.outfits.find(candidate => candidate.id === selection.outfit_id);
        const garments = new Map(window.__accountWardrobe.garments.map(garment => [garment.id, garment]));
        const snapshot = { wardrobe_revision: window.__accountWardrobe.revision, occasion: selection.occasion,
          outfit_id: outfit.id, name: outfit.name, items: Object.entries(outfit.items).map(([slot, id]) => {
            const garment = garments.get(id); return { slot, garment_id: id, name: garment.name, category: garment.category, color: garment.color };
          }) };
        window.__accountRevision += 1;
        window.__accountEvent = { ...window.__accountEvent, outfit_snapshot: snapshot };
        return { plan_id: planId, item_id: itemId, applied_revision: window.__accountRevision, snapshot };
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

  await page.fill('owned-plan-move-time-event-one', '2026-03-07T12:00');
  await page.clickButton('Preview this move');
  const previewOutcome = await page.waitFor(`(() => {
    const text = document.querySelector('#owned-plan-detail').textContent;
    if (text.includes('Review this account-plan change')) return 'preview';
    const status = document.querySelector('#owned-plans-status');
    return status.getAttribute('role') === 'alert' ? status.textContent : false;
  })()`, 'server-backed move preview or actionable error');
  assert.equal(previewOutcome, 'preview');
  const previewState = await page.evaluate(`(() => ({
    text: document.querySelector('#owned-plan-detail').textContent,
    applyCalls: window.__savedPlanApiCalls.filter(call => call.method === 'applyProposal').length,
    preview: window.__savedPlanApiCalls.filter(call => call.method === 'previewMove').at(-1),
    deviceRecords: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.match(previewState.text, /Before:/);
  assert.match(previewState.text, /After:/);
  assert.equal(previewState.applyCalls, 0, 'requesting a preview never applies it');
  assert.equal(previewState.preview.change.type, 'move_item');
  assert.equal(previewState.preview.change.item_id, 'event-one');
  assert.equal(previewState.deviceRecords, before, 'preview never writes the device calendar');
  await page.clickButton('Cancel preview', 'document.querySelector("#owned-plan-detail")');
  const afterCancel = await page.evaluate('({ detail: document.querySelector("#owned-plan-detail").textContent, status: document.querySelector("#owned-plans-status").textContent })');
  assert.equal(afterCancel.detail.includes('Review this account-plan change'), false, JSON.stringify(afterCancel));
  assert.match(afterCancel.status, /Preview canceled/);
  assert.equal(await page.evaluate('window.__savedPlanApiCalls.filter(call => call.method === "applyProposal").length'), 0, 'cancel never applies');

  await page.fill('owned-plan-move-time-event-one', '2026-03-07T12:00');
  await page.clickButton('Preview this move');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Review this account-plan change")', 'second move preview');
  await page.clickButton('Confirm and save account plan');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Retry confirmation safely")', 'uncertain apply retry guidance');
  assert.equal(await page.evaluate('window.__applyKeys.length'), 1);
  await page.clickButton('Retry confirmation safely');
  await page.waitFor('document.querySelector("#owned-plans-status").textContent.includes("Move saved to your account")', 'account plan reloaded after confirmation');
  const afterApply = await page.evaluate(`(() => ({
    keys: window.__applyKeys,
    eventStart: document.querySelector('#owned-plan-detail').textContent,
    status: document.querySelector('#owned-plans-status').textContent,
    calls: window.__savedPlanApiCalls,
    deviceRecords: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.equal(afterApply.keys.length, 2);
  assert.equal(afterApply.keys[0], afterApply.keys[1], 'an uncertain retry must reuse the same idempotency key');
  assert.match(afterApply.status, /Move saved to your account and the latest plan was reloaded/);
  assert.equal(afterApply.calls.filter(call => call.method === 'readPlan').length, 2, 'confirmation reloads the account plan after retry');
  assert.match(afterApply.eventStart, /Sat, Mar 7, 12:00 PM/);
  assert.equal(afterApply.deviceRecords, before, 'confirmed account moves never write the device calendar');

  await page.clickButton('Load account wardrobe');
  await page.waitFor('document.querySelector("#owned-plans-status").textContent.includes("Loaded account wardrobe revision 3")', 'explicit account wardrobe load');
  await page.evaluate(`(() => {
    const choice = document.querySelector('#owned-plan-outfit-choice-event-one');
    choice.value = 'look-a'; choice.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await page.clickButton('Review outfit for this event');
  await page.waitFor('document.querySelector("#owned-plans-status").getAttribute("role") === "alert"', 'occasion mismatch rejected');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-detail").textContent.includes("Review account outfit attachment")'), false,
    'a work-only garment cannot be attached while the default casual occasion is selected');
  await page.evaluate(`(() => {
    const occasion = document.querySelector('#owned-plan-outfit-occasion-event-one');
    const choice = document.querySelector('#owned-plan-outfit-choice-event-one');
    occasion.value = 'work'; choice.value = 'look-a';
  })()`);
  await page.clickButton('Review outfit for this event');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Review account outfit attachment")', 'copied outfit preview');
  const outfitPreview = await page.evaluate(`(() => ({
    text: document.querySelector('#owned-plan-detail').textContent,
    writes: window.__outfitWrites.length,
    device: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.match(outfitPreview.text, /Plan revision 9 · wardrobe revision 3/);
  assert.match(outfitPreview.text, /Cream shirt/);
  assert.equal(outfitPreview.writes, 0, 'preview is read-only');
  assert.equal(outfitPreview.device, before, 'preview does not change the device calendar');
  await page.clickButton('Cancel outfit preview', 'document.querySelector("#owned-plan-detail")');
  assert.equal(await page.evaluate('window.__outfitWrites.length'), 0, 'cancel writes nothing');

  await page.evaluate(`(() => {
    document.querySelector('#owned-plan-outfit-occasion-event-one').value = 'work';
    document.querySelector('#owned-plan-outfit-choice-event-one').value = 'look-a';
  })()`);
  await page.clickButton('Review outfit for this event');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Review account outfit attachment")', 'second outfit preview');
  await page.clickButton('Confirm and attach outfit', 'document.querySelector("#owned-plan-detail")');
  await page.waitFor('document.querySelector("#owned-plans-status").textContent.includes("Outfit attached to the account plan")', 'confirmed account outfit attachment and refresh');
  const attached = await page.evaluate(`(() => ({
    writes: window.__outfitWrites, keys: window.__outfitKeys,
    text: document.querySelector('#owned-plan-detail').textContent,
    calls: window.__savedPlanApiCalls.filter(call => call.method === 'attachOutfit').length,
    device: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.equal(attached.writes.length, 1);
  assert.equal(attached.writes[0].expectedPlanRevision, 9);
  assert.equal(attached.writes[0].expectedWardrobeRevision, 3);
  assert.equal(attached.writes[0].confirmed, true);
  assert.match(attached.text, /Cream shirt · Navy trousers · Brown shoes/);
  assert.equal(attached.calls, 1);
  assert.equal(attached.device, before, 'account outfit attachment never changes device calendar storage');
  assert.ok(attached.keys[0], 'confirmation carries an idempotency key');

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

test('first account plan requires an explicit confirmation and never writes the device calendar', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  await page.navigate('/apps/web/index.html');
  await browser.setNarrowViewport();

  assert.equal(await page.evaluate('document.querySelector("#owned-plans-controls").hidden'), true,
    'without an injected session the account plan form is unavailable');
  await page.evaluate(`(() => {
    window.__accountPlan = null;
    window.__createCalls = [];
    window.__savedPlanApiCalls = [];
    window.__providerCalls = 0;
    window.__createApi = {
      async listPlans({ signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__savedPlanApiCalls.push('listPlans');
        return { plans: window.__accountPlan ? [{ plan_id: window.__accountPlan.plan_id, revision: window.__accountPlan.revision }] : [], next_after: null };
      },
      async readPlan(planId, { signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__savedPlanApiCalls.push('readPlan');
        if (!window.__accountPlan || window.__accountPlan.plan_id !== planId) throw Object.assign(new Error('missing'), { kind: 'http', status: 404 });
        return structuredClone(window.__accountPlan);
      },
      async createPlan(planId, body, { signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__createCalls.push({ planId, body: structuredClone(body) });
        if (window.__holdCreate) {
          await new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
        await new Promise(resolve => setTimeout(resolve, 120));
        window.__accountPlan = { plan_id: planId, revision: 0, items: structuredClone(body.items) };
        return structuredClone(window.__accountPlan);
      },
      async chatIntent() { window.__providerCalls += 1; throw new Error('not used by account-plan creation'); }
    };
    Object.defineProperty(window, 'LifePlannerApiClient', { configurable: true, value: {
      createApiClient: () => window.__createApi
    } });
    window.LifePlannerSessionProvider = null;
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  assert.equal(await page.evaluate('window.__savedPlanApiCalls.length'), 0, 'absence of a session causes no account requests');
  await page.evaluate(`(() => {
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'ephemeral-test-token', apiBaseUrl: '/' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  assert.equal(await page.evaluate('document.querySelector("#owned-plans-controls").hidden'), false,
    'the injected session enables account-only controls');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-create").hidden'), true,
    'creation starts after the account confirms there are no plans');
  const before = await page.evaluate('JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))');

  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelector("#owned-plan-create").hidden === false', 'session A empty account onboarding form');
  await page.fill('owned-plan-create-name', 'Alice private draft');
  await page.evaluate(`(() => {
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'session-b-token', apiBaseUrl: '/' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.waitFor('document.querySelector("#owned-plan-create-name").value === ""', 'session change clears prior account draft');
  const switched = await page.evaluate(`(() => ({
    title: document.querySelector('#owned-plan-create-name').value,
    preview: document.querySelector('#owned-plan-create-preview').textContent,
    privateText: document.querySelector('#owned-plans').textContent.includes('Alice private draft'),
    detail: document.querySelector('#owned-plan-detail').textContent
  }))()`);
  assert.deepEqual(switched, { title: '', preview: '', privateText: false, detail: '' },
    'direct valid-session-A to valid-session-B replacement clears private UI data');

  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelector("#owned-plan-create").hidden === false', 'empty account onboarding form');
  await page.fill('owned-plan-create-name', 'DST check');
  await page.fill('owned-plan-create-start', '2026-03-08T02:30');
  await page.fill('owned-plan-create-end', '2026-03-08T03:30');
  await page.click('#owned-plan-create-preview-button');
  await page.waitFor('document.querySelector("#owned-plans-status").getAttribute("role") === "alert"', 'ambiguous/nonexistent local time rejected');
  assert.equal(await page.evaluate('window.__createCalls.length'), 0, 'invalid daylight-saving time is rejected before preview or save');

  await page.fill('owned-plan-create-name', '<img src=x onerror=alert(1)>');
  await page.fill('owned-plan-create-start', '2026-12-08T12:00');
  await page.fill('owned-plan-create-end', '2026-12-08T13:00');
  await page.evaluate('document.querySelector("#owned-plan-create-name").focus()');
  await page.key('Enter', 'Enter', 13);
  await page.waitFor('document.querySelector("#owned-plan-create-preview").textContent.includes("Review this new account plan")', 'local-only preview');
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true,
    'the creation form fits the narrow mobile viewport');
  assert.equal(await page.evaluate('window.__createCalls.length'), 0, 'preview does not send an account mutation');
  assert.equal(await page.evaluate('!!document.querySelector("#owned-plan-create-preview img")'), false,
    'entered content is rendered as text');
  await page.clickButton('Cancel preview', 'document.querySelector("#owned-plan-create-preview")');
  assert.equal(await page.evaluate('window.__createCalls.length'), 0, 'cancel leaves the account unchanged');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-create-preview").textContent'), '');

  await page.evaluate('window.__holdCreate = true');
  await page.click('#owned-plan-create-preview-button');
  await page.waitFor('document.querySelector("#owned-plan-create-preview").textContent.includes("Review this new account plan")', 'second preview');
  await page.clickButton('Confirm and save account plan', 'document.querySelector("#owned-plan-create-preview")');
  await page.waitFor('window.__createCalls.length === 1', 'account create request started');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-create-preview button").disabled'), true, 'confirmation is disabled during the pending save');
  await page.evaluate(`(() => {
    window.LifePlannerSessionProvider = null;
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.waitFor('document.querySelector("#owned-plans-controls").hidden === true', 'sign-out aborts pending creation');
  const pendingCleared = await page.evaluate(`(() => ({
    title: document.querySelector('#owned-plan-create-name').value,
    preview: document.querySelector('#owned-plan-create-preview').textContent,
    plan: document.querySelector('#owned-plan-detail').textContent
  }))()`);
  assert.deepEqual(pendingCleared, { title: '', preview: '', plan: '' }, 'sign-out clears pending account draft and preview');
  assert.equal(await page.evaluate('window.__accountPlan'), null, 'aborted pending request did not create an account plan');

  await page.evaluate(`(() => {
    window.__holdCreate = false;
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'ephemeral-test-token', apiBaseUrl: '/' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelector("#owned-plan-create").hidden === false', 'empty account available after reconnect');
  await page.fill('owned-plan-create-name', '<img src=x onerror=alert(1)>');
  await page.fill('owned-plan-create-start', '2026-12-08T12:00');
  await page.fill('owned-plan-create-end', '2026-12-08T13:00');
  await page.click('#owned-plan-create-preview-button');
  await page.waitFor('document.querySelector("#owned-plan-create-preview").textContent.includes("Review this new account plan")', 'preview after reconnect');
  await page.clickButton('Confirm and save account plan', 'document.querySelector("#owned-plan-create-preview")');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-create-preview button").disabled'), true,
    'confirmation is disabled during the pending save');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("<img src=x onerror=alert(1)>")', 'saved response rendered in account plan browser');
  const created = await page.evaluate(`(() => ({
    calls: window.__createCalls,
    apiCalls: window.__savedPlanApiCalls,
    planText: document.querySelector('#owned-plan-detail').textContent,
    planOptions: document.querySelector('#owned-plans-list').textContent,
    deviceRecords: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)])),
    controlsHidden: document.querySelector('#owned-plans-controls').hidden
  }))()`);
  assert.equal(created.calls.length, 2, 'one pending attempt was aborted and one explicit confirmation created the plan');
  assert.match(created.calls[1].planId, /^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(created.calls[1].body.items.length, 1, 'first account plan contains exactly the one reviewed event');
  assert.equal(created.calls[1].body.items[0].title, '<img src=x onerror=alert(1)>');
  assert.equal(created.calls[1].body.items[0].kind, 'personal');
  assert.equal(created.calls[1].body.items[0].linked_to, null);
  assert.equal(created.calls[1].body.items[0].fixed, false);
  assert.match(created.planText, /plan/);
  assert.equal(created.controlsHidden, false, 'saved plan is available to the account-plan browser and assistant');
  assert.equal(await page.evaluate('window.__providerCalls'), 0, 'account-plan creation does not call the AI provider');
  assert.equal(created.deviceRecords, before, 'account creation never modifies local device calendar data');

  const savedPlanId = await page.evaluate('window.__accountPlan.plan_id');
  const readsBeforeReopen = await page.evaluate('window.__savedPlanApiCalls.filter(call => call === "readPlan").length');
  await page.clickButton(`Plan ${savedPlanId} · revision 0`, 'document.querySelector("#owned-plans-list")');
  await page.waitFor(`window.__savedPlanApiCalls.filter(call => call === "readPlan").length > ${readsBeforeReopen}`, 'explicit plan selection read request');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("<img src=x onerror=alert(1)>")', 'selected saved plan opened for later chat');

  await page.evaluate(`(() => {
    window.LifePlannerSessionProvider = null;
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.waitFor('document.querySelector("#owned-plans-controls").hidden === true', 'sign-out clears private account controls');
  const cleared = await page.evaluate(`(() => ({
    title: document.querySelector('#owned-plan-create-name').value,
    preview: document.querySelector('#owned-plan-create-preview').textContent,
    plan: document.querySelector('#owned-plan-detail').textContent,
    list: document.querySelector('#owned-plans-list').textContent
  }))()`);
  assert.deepEqual(cleared, { title: '', preview: '', plan: '', list: '' }, 'disconnect clears private draft and result text');
});

test('a populated account plan list can create a distinct plan after review and confirmation', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  await page.navigate('/apps/web/index.html');
  await page.evaluate(`(() => {
    window.__accountPlans = {
      'existing-plan': {
        plan_id: 'existing-plan', revision: 4,
        items: [{ id: 'existing-event', title: 'Existing account commitment', kind: 'personal',
          start: '2026-12-09T17:00:00.000Z', end: '2026-12-09T18:00:00.000Z', linked_to: null, fixed: false }]
      }
    };
    window.__planApiCalls = [];
    window.__createCalls = [];
    window.__providerCalls = 0;
    window.__accountApi = {
      async listPlans({ signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__planApiCalls.push('listPlans');
        return { plans: Object.values(window.__accountPlans).map(plan => ({ plan_id: plan.plan_id, revision: plan.revision })), next_after: null };
      },
      async readPlan(planId, { signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__planApiCalls.push('readPlan');
        if (!window.__accountPlans[planId]) throw Object.assign(new Error('missing'), { kind: 'http', status: 404 });
        return structuredClone(window.__accountPlans[planId]);
      },
      async createPlan(planId, body, { signal }) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        window.__createCalls.push({ planId, body: structuredClone(body) });
        const plan = { plan_id: planId, revision: 0, items: structuredClone(body.items) };
        window.__accountPlans[planId] = plan;
        return structuredClone(plan);
      },
      async chatIntent() {
        window.__providerCalls += 1;
        throw new Error('AI must not be called by plan creation');
      }
    };
    Object.defineProperty(window, 'LifePlannerApiClient', { configurable: true, value: {
      createApiClient: () => window.__accountApi
    } });
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'ephemeral-test-token', apiBaseUrl: '/' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);

  assert.equal(await page.evaluate('document.querySelector("#owned-plans-controls").hidden'), false);
  const deviceBefore = await page.evaluate('JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))');
  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelectorAll("#owned-plans-list .owned-plan-choice").length === 1', 'existing account plan list loaded');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-create").hidden'), false,
    'the additional-plan form is available beside a populated list');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-create-title").textContent'), 'Create another account plan');
  assert.match(await page.evaluate('document.querySelector("#owned-plans-list").textContent'), /Plan existing-plan · revision 4/);

  const times = await page.evaluate(`(() => {
    const start = new Date(); start.setHours(start.getHours() + 2, 0, 0, 0);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const local = value => [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'), String(value.getDate()).padStart(2, '0')].join('-') + 'T' + String(value.getHours()).padStart(2, '0') + ':' + String(value.getMinutes()).padStart(2, '0');
    return { start: local(start), end: local(end) };
  })()`);
  await page.fill('owned-plan-create-name', 'New account plan event');
  await page.fill('owned-plan-create-kind', 'study');
  await page.fill('owned-plan-create-start', times.start);
  await page.fill('owned-plan-create-end', times.end);
  await page.click('#owned-plan-create-preview-button');
  await page.waitFor('document.querySelector("#owned-plan-create-preview").textContent.includes("Review this new account plan")', 'additional plan preview');
  assert.equal(await page.evaluate('window.__createCalls.length'), 0, 'preview makes no create request');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-create-preview").textContent.includes("New account plan event")'), true);
  assert.equal(await page.evaluate('JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))'), deviceBefore,
    'preview leaves device storage unchanged');
  await page.clickButton('Cancel preview', 'document.querySelector("#owned-plan-create-preview")');
  assert.equal(await page.evaluate('window.__createCalls.length'), 0, 'cancel makes no create request');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-create-preview").textContent'), '');
  assert.match(await page.evaluate('document.querySelector("#owned-plans-list").textContent'), /Plan existing-plan · revision 4/);

  await page.click('#owned-plan-create-preview-button');
  await page.waitFor('document.querySelector("#owned-plan-create-preview").textContent.includes("Review this new account plan")', 'preview reopened for confirmation');
  assert.equal(await page.evaluate('window.__createCalls.length'), 0, 'reopening preview still does not create');
  await page.clickButton('Confirm and save account plan', 'document.querySelector("#owned-plan-create-preview")');
  await page.waitFor('window.__createCalls.length === 1 && document.querySelector("#owned-plan-detail").textContent.includes("New account plan event")',
    'explicit confirmation creates and opens the new plan');

  const created = await page.evaluate(`(() => {
    const choices = [...document.querySelectorAll('#owned-plans-list .owned-plan-choice')];
    return {
      createCalls: window.__createCalls,
      planText: document.querySelector('#owned-plans-list').textContent,
      buttons: choices.map(button => ({ label: button.textContent, pressed: button.getAttribute('aria-pressed') })),
      activeText: document.activeElement?.textContent,
      activeTag: document.activeElement?.tagName,
      activeTabIndex: document.activeElement?.tabIndex,
      detail: document.querySelector('#owned-plan-detail').textContent,
      device: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
    };
  })()`);
  assert.equal(created.createCalls.length, 1, 'only explicit confirmation sends a create');
  const newPlanId = created.createCalls[0].planId;
  assert.notEqual(newPlanId, 'existing-plan', 'new plan receives a unique ID');
  assert.equal(created.createCalls[0].body.items.length, 1);
  assert.equal(created.createCalls[0].body.items[0].title, 'New account plan event');
  assert.match(created.planText, /Plan existing-plan · revision 4/, 'the prior account plan remains listed');
  assert.match(created.planText, new RegExp(`Plan ${newPlanId} · revision 0`), 'new plan joins the loaded account list');
  assert.deepEqual(created.buttons, [
    { label: 'Plan existing-plan · revision 4', pressed: 'false' },
    { label: `Plan ${newPlanId} · revision 0`, pressed: 'true' }
  ], 'new account plan is selected while the prior plan stays available');
  assert.match(created.detail, /New account plan event/);
  assert.equal(created.activeTag, 'H3', 'focus moves to the newly opened plan heading');
  assert.equal(created.activeTabIndex, -1, 'the selected plan heading is programmatically focusable');
  assert.equal(created.device, deviceBefore, 'account plan creation never changes device localStorage');
  assert.equal(await page.evaluate('window.__providerCalls'), 0, 'account plan creation never calls the AI provider');

  await page.evaluate(`(() => {
    window.LifePlannerSessionProvider = null;
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.waitFor('document.querySelector("#owned-plans-controls").hidden === true', 'sign-out hides account controls');
  const signedOut = await page.evaluate(`(() => ({
    list: document.querySelector('#owned-plans-list').textContent,
    detail: document.querySelector('#owned-plan-detail').textContent,
    preview: document.querySelector('#owned-plan-create-preview').textContent,
    status: document.querySelector('#owned-plans-status').textContent
  }))()`);
  assert.deepEqual(signedOut, { list: '', detail: '', preview: '', status: '' }, 'sign-out clears the account plan list and selected plan');
  assert.equal(signedOut.list.includes(newPlanId) || signedOut.detail.includes('New account plan event'), false,
    'sign-out removes private account-plan content');
  assert.equal(await page.evaluate('JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))'), deviceBefore,
    'sign-out continues to leave device localStorage unchanged');
});
