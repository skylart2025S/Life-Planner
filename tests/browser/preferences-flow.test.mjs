import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('account preference editor loads explicitly, confirms revision-checked saves, blocks stale writes and clears on disconnect', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/preferences.html');
  const initial = await page.evaluate(`(() => {
    return { availability: document.querySelector('#availability').textContent,
      hidden: document.querySelector('#account-panel').hidden, storage: JSON.stringify(Object.keys(localStorage)),
      words: document.body.textContent };
  })()`);
  assert.match(initial.availability, /not configured/i);
  assert.equal(initial.hidden, true);
  assert.match(initial.words.replace(/\s+/g, ' '), /stored separately from your device calendar and device wardrobe/i);
  const initialCopy = initial.words.replace(/\s+/g, ' ');
  assert.doesNotMatch(initialCopy, /Nothing entered here is sent to an AI or other provider/i,
    'the page must not imply preferred colors are never shared');
  assert.match(initialCopy, /For account outfit ranking, your saved preferred colors may be shared with OpenAI only after you give separate consent for that request/i);
  assert.match(initialCopy, /Meal preferences are not used for outfit ranking/i);
  assert.match(initialCopy, /Saved preferred styles are used only by our service to reorder the model-selected shortlist and are not sent to OpenAI/i);
  assert.match(initialCopy, /Wardrobe outfit-ranking disclosure/i);
  assert.equal(await page.evaluate('document.querySelector(".intro a")?.getAttribute("href")'),
    'wardrobe.html#account-outfit-recommendations');
  await page.navigate('/apps/web/wardrobe.html#account-outfit-recommendations');
  assert.equal(await page.evaluate('document.querySelector("#account-outfit-recommendations") !== null'), true,
    'the privacy disclosure link must resolve to a section on the wardrobe page');
  await page.navigate('/apps/web/preferences.html');
  await page.evaluate(`(() => {
    window.__accountCalls = [];
    const original = window.LifePlannerApiClient.createApiClient;
    window.LifePlannerApiClient = { createApiClient(options) { window.__apiOptions = options; return original(options); } };
  })()`);
  await page.evaluate(`(() => window.dispatchEvent(new Event('lifeplanner:session-changed')))()`);
  assert.deepEqual(await page.evaluate('window.__accountCalls'), [], 'no account access occurs before explicit Load');

  await page.evaluate(`(() => {
    let preferences = { revision: 8, meal: { allergies: ['peanut'], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: [] },
      wardrobe: { preferred_colors: ['Navy'], preferred_styles: [] } };
    window.__getCount = 0; window.__putCount = 0; window.__conflict = false; window.__saved = null;
    window.LifePlannerApiClient = { createApiClient() { return {
      async getPreferences() { window.__getCount++; window.__accountCalls.push({ method: 'GET' }); return structuredClone(preferences); },
      async putPreferences(candidate, options) { window.__putCount++; window.__accountCalls.push({ method: 'PUT', candidate: structuredClone(candidate), expectedRevision: options.expectedRevision });
        if (window.__conflict) throw Object.assign(new Error('changed'), { status: 409, code: 'preferences_conflict' });
        window.__saved = structuredClone(candidate); preferences = { ...structuredClone(candidate), revision: preferences.revision + 1 }; return structuredClone(preferences); },
    }; } };
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'temporary-test-token' };
    localStorage.setItem('device-calendar-test-data', 'leave-unchanged');
    window.__localSnapshot = JSON.stringify(Object.entries(localStorage));
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  assert.deepEqual(await page.evaluate('window.__accountCalls'), []);
  await page.click('#load');
  await page.waitFor('document.querySelector("#editor").hidden === false', 'preferences loaded');
  assert.equal(await page.evaluate('window.__getCount'), 1);
  await page.evaluate(`(() => { const field = document.querySelector('#allergies'); field.value = 'peanut\\nsesame'; field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.click('#editor button[type="submit"]');
  assert.equal(await page.evaluate('document.querySelector("#review-dialog").open'), true);
  assert.equal(await page.evaluate('window.__putCount'), 0, 'opening review never saves');
  await page.click('#cancel-review');
  assert.equal(await page.evaluate('window.__putCount'), 0, 'cancel never saves');
  await page.click('#editor button[type="submit"]');
  await page.click('#confirm-save');
  await page.waitFor('document.querySelector("#status").textContent.includes("revision 9")', 'preferences saved');
  const firstSave = await page.evaluate(`(() => ({ call: window.__accountCalls.find(call => call.method === 'PUT'), saved: window.__saved,
    storage: JSON.stringify(Object.entries(localStorage)) }))()`);
  assert.equal(firstSave.call.expectedRevision, 8);
  assert.deepEqual(firstSave.call.candidate.meal.allergies, ['peanut', 'sesame']);
  assert.deepEqual(firstSave.saved.wardrobe, { preferred_colors: ['Navy'], preferred_styles: [] });
  assert.equal(firstSave.storage, await page.evaluate('window.__localSnapshot'), 'preferences never alter device storage');
  assert.deepEqual(await page.evaluate('window.__accountCalls.map(call => call.method)'), ['GET', 'PUT'], 'the page calls only the account preferences resource');

  await page.evaluate('window.__conflict = true');
  await page.evaluate(`(() => { const field = document.querySelector('#preferred-styles'); field.value = 'Minimal'; field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.click('#editor button[type="submit"]'); await page.click('#confirm-save');
  await page.waitFor('document.querySelector("#reload").hidden === false || document.querySelector("#error").textContent !== ""', 'conflict response');
  assert.equal(await page.evaluate('document.querySelector("#reload").hidden'), false,
    `conflict must require reload: ${JSON.stringify(await page.evaluate('({status:document.querySelector("#status").textContent,error:document.querySelector("#error").textContent,puts:window.__putCount,conflict:window.__conflict})'))}`);
  assert.equal(await page.evaluate('document.querySelector("#preferred-styles").disabled'), true);
  const writesAtConflict = await page.evaluate('window.__putCount');
  await page.click('#reload');
  await page.waitFor('document.querySelector("#reload").hidden === true', 'successful reload clears stale gate');
  assert.equal(await page.evaluate('window.__putCount'), writesAtConflict, 'reload is read-only and no automatic retry occurs');
  assert.equal(await page.evaluate('document.querySelector("#preferred-styles").value'), '', 'reload replaces uncommitted draft with account data');

  await page.evaluate(`(() => { const field = document.querySelector('#preferred-styles'); field.value = 'Comfortable'; field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.click('#editor button[type="submit"]');
  await page.evaluate(`(() => { delete window.LifePlannerSessionProvider; window.dispatchEvent(new Event('lifeplanner:session-changed')); })()`);
  assert.equal(await page.evaluate('document.querySelector("#account-panel").hidden'), true);
  assert.equal(await page.evaluate('document.querySelector("#allergies").value + document.querySelector("#preferred-styles").value'), '');
  assert.equal(await page.evaluate('document.querySelector("#review-dialog").open'), false);
  assert.equal(await page.evaluate('JSON.stringify(Object.entries(localStorage))'), await page.evaluate('window.__localSnapshot'));
});
