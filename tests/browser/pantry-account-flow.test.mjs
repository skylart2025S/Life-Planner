import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('account pantry is explicitly loaded, previewed, revision-guarded, and cleared on disconnect', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/index.html');
  assert.equal(await page.evaluate('Boolean(document.querySelector(".header-actions a[href=\\"pantry.html\\"]"))'), true,
    'the main planner exposes the pantry page');
  await page.navigate('/apps/web/pantry.html');
  const initial = await page.evaluate(`(() => {
    window.__accountCalls = [];
    const original = window.LifePlannerApiClient.createApiClient;
    window.LifePlannerApiClient = { createApiClient(options) {
      window.__factoryOptions = options;
      return original(options);
    } };
    localStorage.setItem('device-calendar-test-data', 'leave-unchanged');
    return { availability: document.querySelector('#availability').textContent,
      hidden: document.querySelector('#account-panel').hidden,
      text: document.body.textContent.replace(/\\s+/g, ' '),
      storage: JSON.stringify(Object.entries(localStorage)) };
  })()`);
  assert.match(initial.availability, /not configured/i);
  assert.equal(initial.hidden, true);
  assert.match(initial.text, /user-entered/i);
  assert.match(initial.text, /not.*verified/i);
  assert.match(initial.text, /not sent to AI/i);
  await page.evaluate('window.dispatchEvent(new Event("lifeplanner:session-changed"))');
  assert.deepEqual(await page.evaluate('window.__accountCalls'), [], 'without a host session, no account request is created');

  await page.evaluate(`(() => {
    let pantry = { revision: 4, ingredients: [{ id: 'rice', name: 'Rice' }] };
    window.__accountCalls = [];
    window.__putCount = 0;
    window.__conflict = false;
    window.__failSave = false;
    window.__saved = null;
    window.LifePlannerApiClient = { createApiClient() { return {
      async getPantry() {
        window.__accountCalls.push({ method: 'GET' });
        return structuredClone(pantry);
      },
      async putPantry(expectedRevision, ingredients) {
        window.__putCount++;
        window.__accountCalls.push({ method: 'PUT', expectedRevision, ingredients: structuredClone(ingredients) });
        if (window.__failSave) throw Object.assign(new Error('private network detail'), { kind: 'network' });
        if (window.__conflict) throw Object.assign(new Error('The pantry changed. Reload before saving again'),
          { status: 409, code: 'pantry_conflict' });
        window.__saved = { revision: expectedRevision + 1, ingredients: structuredClone(ingredients) };
        pantry = structuredClone(window.__saved);
        return structuredClone(pantry);
      },
    }; } };
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'temporary-account-token' };
    window.__localSnapshot = JSON.stringify(Object.entries(localStorage));
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  assert.deepEqual(await page.evaluate('window.__accountCalls'), [], 'session discovery is not an implicit load');

  await page.click('#load');
  await page.waitFor('document.querySelector("#ingredient-list").textContent.includes("Rice")', 'account pantry loaded');
  assert.deepEqual(await page.evaluate('window.__accountCalls.map(call => call.method)'), ['GET']);
  await page.fill('ingredient-name', 'Lentils');
  await page.click('#add-ingredient');
  await page.click('form button[type="submit"]');
  assert.equal(await page.evaluate('document.querySelector("#review-dialog").open'), true);
  assert.equal(await page.evaluate('window.__putCount'), 0, 'opening review is read-only');
  await page.click('#cancel-review');
  assert.equal(await page.evaluate('window.__putCount'), 0, 'cancel performs no write');

  await page.click('form button[type="submit"]');
  await page.evaluate('window.__failSave = true');
  await page.click('#confirm-save');
  await page.waitFor('document.querySelector("#review-error").hidden === false', 'save error appears inside confirmation dialog');
  assert.equal(await page.evaluate('document.querySelector("#review-dialog").open'), true);
  assert.equal(await page.evaluate('document.querySelector("#error").hidden'), true, 'page alert is not obscured behind modal');
  assert.match(await page.evaluate('document.querySelector("#review-error").textContent'), /could not be saved/i);
  await page.evaluate('window.__failSave = false');
  await page.click('#confirm-save');
  await page.waitFor('document.querySelector("#status").textContent.includes("revision 5")', 'confirmed pantry save');
  const saved = await page.evaluate(`(() => ({ call: window.__accountCalls.find(call => call.method === 'PUT'),
    pantry: window.__saved, storage: JSON.stringify(Object.entries(localStorage)) }))()`);
  assert.equal(saved.call.expectedRevision, 4);
  assert.deepEqual(saved.call.ingredients.map(item => item.name), ['Rice', 'Lentils']);
  assert.deepEqual(saved.pantry.ingredients.map(item => item.name), ['Rice', 'Lentils']);
  assert.equal(saved.storage, await page.evaluate('window.__localSnapshot'), 'account pantry never mutates device storage');
  assert.deepEqual(await page.evaluate('window.__accountCalls.map(call => call.method)'), ['GET', 'PUT', 'PUT']);

  await page.evaluate('window.__conflict = true');
  await page.fill('ingredient-name', 'Olive oil');
  await page.click('#add-ingredient');
  await page.click('form button[type="submit"]');
  await page.click('#confirm-save');
  await page.waitFor('document.querySelector("#reload").hidden === false', 'stale revision requires reload');
  assert.equal(await page.evaluate('document.querySelector("#add-ingredient").disabled'), true,
    'stale account snapshot prevents further draft changes');
  const writesAtConflict = await page.evaluate('window.__putCount');
  await page.click('#reload');
  await page.waitFor('document.querySelector("#reload").hidden === true', 'reload restores editing');
  assert.equal(await page.evaluate('window.__putCount'), writesAtConflict, 'reload never retries a failed save');
  assert.equal(await page.evaluate('document.querySelector("#ingredient-name").value'), '');
  assert.doesNotMatch(await page.evaluate('document.querySelector("#ingredient-list").textContent'), /Olive oil/);

  await page.fill('ingredient-name', 'Cumin');
  await page.click('#add-ingredient');
  await page.click('form button[type="submit"]');
  await page.evaluate(`(() => { delete window.LifePlannerSessionProvider; window.dispatchEvent(new Event('lifeplanner:session-changed')); })()`);
  assert.equal(await page.evaluate('document.querySelector("#account-panel").hidden'), true);
  assert.equal(await page.evaluate('document.querySelector("#ingredient-list").textContent.trim()'), '');
  assert.equal(await page.evaluate('document.querySelector("#ingredient-name").value'), '');
  assert.equal(await page.evaluate('document.querySelector("#review-dialog").open'), false);
  assert.equal(await page.evaluate('JSON.stringify(Object.entries(localStorage))'), await page.evaluate('window.__localSnapshot'));
});
