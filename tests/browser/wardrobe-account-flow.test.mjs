import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('account wardrobe is explicit, previews a copy, confirms separately, and clears on disconnect', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/wardrobe.html');
  const initial = await page.evaluate(`(() => {
    window.__apiFactoryCalls = 0;
    const original = window.LifePlannerApiClient.createApiClient;
    window.LifePlannerApiClient = { createApiClient(options) { window.__apiFactoryCalls++; return original(options); } };
    return { message: document.querySelector('#account-wardrobe-availability').textContent,
      deviceLabel: document.querySelector('.device-label').textContent,
      accountLabel: document.querySelector('.account-label').textContent,
      accountCalls: window.__apiFactoryCalls };
  })()`);
  assert.match(initial.message, /not configured/i);
  assert.match(initial.deviceLabel, /this device/i);
  assert.match(initial.accountLabel, /Available with account sign-in/i);
  assert.doesNotMatch(initial.accountLabel, /saved/i);
  await page.evaluate(`(() => window.dispatchEvent(new Event('lifeplanner:session-changed')))()`);
  assert.equal(await page.evaluate('window.__apiFactoryCalls'), 0, 'no session must not create a client or call the service');

  const setup = await page.evaluate(`(() => {
    const D = window.Wardrobe;
    const local = D.validate({ version: 1, revision: 3, garments: [
      { id: 'shirt', name: 'Linen shirt', category: 'top', color: 'Cream', occasion: 'any', available: true },
      { id: 'pants', name: 'Trousers', category: 'bottom', color: 'Navy', occasion: 'work', available: true },
      { id: 'shoes', name: 'Shoes', category: 'shoes', color: 'Brown', occasion: 'any', available: true },
    ], outfits: [{ id: 'office', name: 'Office', items: { top: 'shirt', bottom: 'pants', shoes: 'shoes' } }] });
    localStorage.setItem(D.KEY, JSON.stringify(local));
    window.__accountCalls = [];
    let account = { version: 1, revision: 6, garments: [], outfits: [] };
    const api = {
      async getWardrobe() { window.__accountCalls.push({ method: 'GET' }); return structuredClone(account); },
      async getPreferences() { return { revision: 0,
        meal: { dietary_restrictions: [], allergies: [], avoided_ingredients: [], preferred_cuisines: [] },
        wardrobe: { preferred_colors: [], preferred_styles: [] } }; },
      async putWardrobe(value, options) { window.__accountCalls.push({ method: 'PUT', value: structuredClone(value), expectedRevision: options.expectedRevision });
        account = { version: 1, revision: account.revision + 1, garments: value.garments, outfits: value.outfits }; return structuredClone(account); },
    };
    window.LifePlannerApiClient = { createApiClient() { window.__apiFactoryCalls++; return api; } };
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'temporary-browser-token' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
    return { localRaw: localStorage.getItem(D.KEY), deviceGarments: local.garments.length };
  })()`);
  await page.click('#account-wardrobe-load');
  await page.waitFor('document.querySelector("#account-wardrobe-list").textContent.includes("revision 6")', 'account wardrobe loaded');
  await page.click('#account-wardrobe-import');
  await page.waitFor('document.querySelector("#account-wardrobe-preview").textContent.includes("After import: 3 clothing items and 1 outfit.")', 'copy preview');
  await page.click('#account-wardrobe-confirm');
  assert.equal(await page.evaluate('document.querySelector("#account-wardrobe-dialog").open'), true);
  assert.equal(await page.evaluate('window.__accountCalls.filter(call => call.method === "PUT").length'), 0, 'preview does not write');
  await page.click('#account-wardrobe-dialog-cancel');
  assert.equal(await page.evaluate('window.__accountCalls.filter(call => call.method === "PUT").length'), 0, 'cancel does not write');
  assert.equal(await page.evaluate('localStorage.getItem(window.Wardrobe.KEY)'), setup.localRaw);

  await page.click('#account-wardrobe-import');
  await page.click('#account-wardrobe-confirm');
  await page.click('#account-wardrobe-dialog-confirm');
  await page.waitFor('document.querySelector("#account-wardrobe-status").textContent.includes("device wardrobe is unchanged")', 'copy imported to account');
  const saved = await page.evaluate(`(() => {
    const put = window.__accountCalls.find(call => call.method === 'PUT');
    const ids = new Set(put.value.garments.map(g => g.id));
    return { puts: window.__accountCalls.filter(call => call.method === 'PUT').length,
      expectedRevision: put.expectedRevision, garmentCount: put.value.garments.length,
      outfitCount: put.value.outfits.length,
      refsGrounded: put.value.outfits.every(outfit => Object.values(outfit.items).every(id => ids.has(id))),
      localRaw: localStorage.getItem(window.Wardrobe.KEY) };
  })()`);
  assert.deepEqual(saved, { puts: 1, expectedRevision: 6, garmentCount: 3, outfitCount: 1, refsGrounded: true, localRaw: setup.localRaw });

  await page.evaluate(`(() => { delete window.LifePlannerSessionProvider; window.dispatchEvent(new Event('lifeplanner:session-changed')); })()`);
  assert.equal(await page.evaluate('document.querySelector("#account-wardrobe-controls").hidden'), true);
  assert.equal(await page.evaluate('document.querySelector("#account-wardrobe-list").textContent'), '', 'disconnect clears account wardrobe data from the page');
  assert.equal(await page.evaluate('localStorage.getItem(window.Wardrobe.KEY)'), setup.localRaw, 'disconnect leaves this-device wardrobe untouched');
});
