import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('account clothing style tags add/edit/cancel safely, reject stale revisions, and clear on sign-out', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/wardrobe.html');
  await page.evaluate(`(() => {
    window.__accountCalls = [];
    window.__account = { version: 1, revision: 6, garments: [
      { id: 'shirt', name: 'Linen shirt', category: 'top', color: 'Cream', occasion: 'any', available: true, style_tags: ['Classic'] },
    ], outfits: [] };
    window.__prefs = { revision: 4, meal: { allergies: [], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: [] },
      wardrobe: { preferred_colors: ['Cream'], preferred_styles: ['minimal'] } };
    window.__conflict = false;
    const api = {
      async getWardrobe() { window.__accountCalls.push({ method: 'GET' }); return structuredClone(window.__account); },
      async getPreferences() { return structuredClone(window.__prefs); },
      async putWardrobe(value, options) {
        window.__accountCalls.push({ method: 'PUT', value: structuredClone(value), expectedRevision: options.expectedRevision });
        if (window.__conflict || options.expectedRevision !== window.__account.revision) {
          throw Object.assign(new Error('private stale snapshot'), { status: 409, code: 'wardrobe_conflict' });
        }
        window.__account = { version: 1, revision: window.__account.revision + 1,
          garments: structuredClone(value.garments), outfits: structuredClone(value.outfits) };
        return structuredClone(window.__account);
      },
      async recommendOutfits(args) {
        // Signals are transport controls, not part of the user-authorized provider request body.
        window.__recommendArgs = { occasion: args.occasion, shareWardrobeWithAI: args.shareWardrobeWithAI };
        return { type: 'clarification', question: 'Add an eligible saved outfit.',
          wardrobe_revision: window.__account.revision, preference_revision: window.__prefs.revision };
      },
    };
    window.LifePlannerApiClient = { createApiClient() { return api; } };
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'temporary-browser-token' };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.click('#account-wardrobe-load');
  await page.waitFor('document.querySelector("#account-wardrobe-list").textContent.includes("revision 6")', 'account snapshot loads');
  assert.match(await page.evaluate('document.querySelector("#account-outfit-recommendations > p").textContent'), /style tags are not sent to OpenAI/i);
  assert.match(await page.evaluate('document.querySelector("#account-outfit-recommendations > p").textContent'), /preferred styles.*service.*reorder.*provider-selected shortlist/i);

  await page.fill('account-garment-name', 'Weekend shirt');
  await page.fill('account-garment-category', 'top');
  await page.fill('account-garment-color', 'Blue');
  await page.fill('account-garment-occasion', 'casual');
  await page.fill('account-garment-style-tags', '  minimal, MINIMAL, <img src=x onerror=alert(1)>  ');
  await page.click('#account-garment-save');
  await page.waitFor('document.querySelector("#account-wardrobe-status").textContent.includes("saved")', 'tagged account clothing is saved');
  const saved = await page.evaluate(`(() => ({
    call: window.__accountCalls.filter(item => item.method === 'PUT').at(-1),
    text: document.querySelector('#account-wardrobe-list').textContent,
    injected: document.querySelector('#account-wardrobe-list img') !== null,
    revision: window.__account.revision,
  }))()`);
  assert.equal(saved.call.expectedRevision, 6);
  assert.deepEqual(saved.call.value.garments[1].style_tags, ['minimal', '<img src=x onerror=alert(1)>']);
  assert.match(saved.text, /<img src=x onerror=alert\(1\)>/);
  assert.equal(saved.injected, false, 'user style tags render as text, never markup');
  assert.equal(saved.revision, 7);

  await page.evaluate(`(() => document.querySelector('button.account-garment-edit[data-garment-id="shirt"]').click())()`);
  await page.fill('account-garment-name', 'Edited shirt');
  await page.fill('account-garment-style-tags', 'workwear, classic');
  await page.click('#account-garment-save');
  await page.waitFor('window.__account.revision === 8', 'edited account clothing saves with latest revision');
  const edited = await page.evaluate(`(() => ({ call: window.__accountCalls.filter(item => item.method === 'PUT').at(-1),
    tags: window.__account.garments.find(item => item.id === 'shirt').style_tags }))()`);
  assert.equal(edited.call.expectedRevision, 7);
  assert.deepEqual(edited.tags, ['workwear', 'classic']);

  const putsBeforeCancel = await page.evaluate('window.__accountCalls.filter(item => item.method === "PUT").length');
  await page.evaluate(`(() => document.querySelector('button.account-garment-edit[data-garment-id="shirt"]').click())()`);
  await page.fill('account-garment-name', 'Canceled edit');
  await page.click('#account-garment-cancel');
  assert.equal(await page.evaluate('window.__accountCalls.filter(item => item.method === "PUT").length'), putsBeforeCancel);
  assert.match(await page.evaluate('document.querySelector("#account-wardrobe-list").textContent'), /Edited shirt/);

  await page.evaluate('window.__account.revision++');
  await page.evaluate(`(() => document.querySelector('button.account-garment-edit[data-garment-id="shirt"]').click())()`);
  await page.fill('account-garment-name', 'Stale edit');
  await page.click('#account-garment-save');
  await page.waitFor('document.querySelector("#account-wardrobe-status").textContent.includes("before saving")', 'stale account edit is rejected');
  const stale = await page.evaluate(`(() => ({ stale: document.querySelector('#account-wardrobe-reload').hidden === false,
    savedName: window.__account.garments.find(item => item.id === 'shirt').name,
    writes: window.__accountCalls.filter(item => item.method === 'PUT').length }))()`);
  assert.equal(stale.stale, true);
  assert.equal(stale.savedName, 'Edited shirt', 'conflicting update leaves latest server data unchanged');
  await page.click('#account-wardrobe-reload');
  await page.waitFor('document.querySelector("#account-wardrobe-list").textContent.includes("revision 9")', 'fresh wardrobe can be loaded');
  assert.equal(await page.evaluate('document.querySelector("#account-garment-id").value'), '', 'reload clears the stale draft before accepting a new revision');
  assert.equal(await page.evaluate('document.querySelector("#account-garment-name").value'), '');

  await page.fill('account-ai-occasion', 'work');
  await page.check('account-ai-consent', true);
  const requestReady = await page.evaluate(`(() => ({ disabled: document.querySelector('#account-ai-submit').disabled,
    occasion: document.querySelector('#account-ai-occasion').value, consent: document.querySelector('#account-ai-consent').checked,
    loaded: document.querySelector('#account-wardrobe-list').textContent }))()`);
  assert.equal(requestReady.disabled, false, JSON.stringify(requestReady));
  await page.click('#account-ai-submit');
  await page.waitFor('window.__recommendArgs !== undefined', 'recommendation action receives explicit consent');
  assert.deepEqual(await page.evaluate('window.__recommendArgs'), { occasion: 'work', shareWardrobeWithAI: true });

  await page.evaluate(`(() => { delete window.LifePlannerSessionProvider; window.dispatchEvent(new Event('lifeplanner:session-changed')); })()`);
  assert.equal(await page.evaluate('document.querySelector("#account-garment-editor").hidden'), true);
  assert.equal(await page.evaluate('document.querySelector("#account-garment-name").value'), '', 'sign-out clears editor contents');
  assert.equal(await page.evaluate('document.querySelector("#account-wardrobe-list").textContent'), '', 'sign-out clears rendered account data');
  assert.equal(await page.evaluate('document.querySelector("#account-ai-consent").checked'), false);
});
