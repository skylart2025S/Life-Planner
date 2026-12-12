import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('account meal candidates are revision-bound, previewed separately, and saved only after confirmation with same-key retry', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/index.html');
  await page.evaluate(`(() => {
    const clone = value => JSON.parse(JSON.stringify(value));
    window.__mealBrowserCalls = [];
    window.__mealAttachKeys = [];
    window.__mealAttachAttempts = 0;
    window.__mealRevision = 7;
    window.__mealSnapshot = null;
    window.__mealItem = { id: 'meal-one', title: 'Lunch', kind: 'meal', start: '2026-12-02T12:00:00Z',
      end: '2026-12-02T13:00:00Z', linked_to: null, fixed: false };
    window.__deviceCalendarBefore = JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]));
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'meal-owner-token', apiBaseUrl: '/' };
    Object.defineProperty(window, 'LifePlannerApiClient', { configurable: true, value: { createApiClient: () => ({
      async listPlans() { window.__mealBrowserCalls.push('listPlans'); return { plans: [{ plan_id: 'meal-plan', revision: window.__mealRevision }], next_after: null }; },
      async readPlan(planId) { window.__mealBrowserCalls.push('readPlan'); return { plan_id: planId, revision: window.__mealRevision,
        items: [{ ...window.__mealItem, ...(window.__mealSnapshot ? { meal_snapshot: clone(window.__mealSnapshot) } : {}) }] }; },
      async readHistory(planId) { window.__mealBrowserCalls.push('readHistory'); return { plan_id: planId, revision: window.__mealRevision,
        entries: window.__mealSnapshot ? [{ proposal_id: 'meal-change', applied_revision: window.__mealRevision,
          created_at: '2026-12-02T13:00:00Z', proposal_type: 'meal_attachment', change_count: 1, undoable: true }] : [], next_before: null }; },
      async getPantry() { window.__mealBrowserCalls.push('getPantry'); return { revision: 2, ingredients: [{ id: 'rice', name: 'Rice' }] }; },
      async getPreferences() { window.__mealBrowserCalls.push('getPreferences'); return { revision: 4,
        meal: { allergies: [], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: [] },
        wardrobe: { preferred_colors: [], preferred_styles: [] } }; },
      async getRecipes() { window.__mealBrowserCalls.push('getRecipes'); return { revision: 3, recipes: [] }; },
      async getMealCandidates(options) {
        window.__mealBrowserCalls.push({ method: 'candidates', revisions: { pantryRevision: options.pantryRevision,
          preferencesRevision: options.preferencesRevision, recipeRevision: options.recipeRevision } });
        return { type: 'recommendations', pantry_revision: 2, preferences_revision: 4, recipe_revision: 3,
          recipe_source_revision: 3, candidates: [{ id: 'rice-bowl', recipe_revision: 3, name: 'Rice bowl',
            ingredients: [{ id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' }], cuisine: 'Mexican', dietary_tags: ['plant-based'] }] };
      },
      async attachMeal(planId, itemId, options) {
        window.__mealBrowserCalls.push({ method: 'attachMeal', planId, itemId, options: {
          recipeId: options.recipeId, expectedPlanRevision: options.expectedPlanRevision,
          pantryRevision: options.pantryRevision, preferencesRevision: options.preferencesRevision,
          recipeRevision: options.recipeRevision, confirmed: options.confirmed } });
        window.__mealAttachKeys.push(options.idempotencyKey);
        window.__mealAttachAttempts++;
        if (window.__mealAttachAttempts === 1) throw Object.assign(new Error('request response lost'), { kind: 'network' });
        window.__mealRevision++;
        window.__mealSnapshot = { recipe_id: 'rice-bowl', recipe_revision: 3, recipe_source_revision: 3,
          name: 'Rice bowl', ingredients: [{ id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' }],
          cuisine: 'Mexican', dietary_tags: ['plant-based'] };
        return { plan_id: planId, item_id: itemId, applied_revision: window.__mealRevision, snapshot: clone(window.__mealSnapshot) };
      }
    }) } });
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.click('#owned-plans-load');
  await page.waitFor('document.querySelectorAll("#owned-plans-list button").length === 1', 'account plan list');
  await page.fill('owned-plan-week', '2026-12-02');
  await page.clickButton('Plan meal-plan · revision 7');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Lunch")', 'meal plan event');
  const localBefore = await page.evaluate('window.__deviceCalendarBefore');

  await page.clickButton('Find eligible account recipes');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Rice bowl")', 'eligible meal candidate');
  const candidateCall = await page.evaluate('window.__mealBrowserCalls.find(call => call && call.method === "candidates")');
  assert.deepEqual(candidateCall.revisions, { pantryRevision: 2, preferencesRevision: 4, recipeRevision: 3 });
  assert.deepEqual(await page.evaluate('window.__mealBrowserCalls.filter(call => typeof call === "string").slice(-3)'),
    ['getPantry', 'getPreferences', 'getRecipes']);

  const selectMeal = value => page.evaluate(`(() => {
    const node = document.getElementById('owned-plan-meal-choice-meal-one');
    if (!node) throw new Error('Missing meal choice');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(node, ${JSON.stringify(value)});
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await selectMeal('rice-bowl');
  await page.clickButton('Review this recipe');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Review account meal attachment")', 'meal snapshot preview');
  assert.equal(await page.evaluate('document.activeElement.id'), 'owned-plan-meal-preview-title', 'opening the preview moves focus to its heading');
  const preview = await page.evaluate(`(() => ({ text: document.querySelector('#owned-plan-detail').textContent,
    writes: window.__mealAttachAttempts, device: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)])) }))()`);
  assert.match(preview.text, /recipe catalog revision 3/i);
  assert.match(preview.text, /Recorded ingredients/);
  assert.match(preview.text, /Rice/);
  assert.match(preview.text, /Beans/);
  assert.match(preview.text, /do not establish that a meal is safe for allergies/i);
  assert.equal(preview.writes, 0, 'preview is read-only');
  assert.equal(preview.device, localBefore, 'preview does not touch local calendar storage');

  await page.clickButton('Cancel meal preview');
  assert.equal(await page.evaluate('window.__mealAttachAttempts'), 0, 'cancel performs zero account writes');
  assert.equal(await page.evaluate('document.activeElement.id'), 'owned-plan-meal-review-meal-one', 'cancel restores focus to the original review action');
  await selectMeal('rice-bowl');
  await page.clickButton('Review this recipe');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Review account meal attachment")', 'second preview');
  assert.equal(await page.evaluate('document.activeElement.id'), 'owned-plan-meal-preview-title', 'reopened preview moves focus to its heading');
  await page.clickButton('Confirm and save meal to account plan');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Retry same save safely")', 'uncertain save recovery');
  assert.equal(await page.evaluate('document.querySelector("#owned-plan-detail").textContent.includes("Retry the same confirmation")'), true);
  await page.clickButton('Retry same save safely');
  await page.waitFor('document.querySelector("#owned-plan-detail").textContent.includes("Recorded meal: Rice bowl")', 'saved account-plan meal snapshot');
  const final = await page.evaluate(`(() => ({
    attachCalls: window.__mealBrowserCalls.filter(call => call && call.method === 'attachMeal'),
    keys: window.__mealAttachKeys,
    text: document.querySelector('#owned-plan-detail').textContent,
    history: document.querySelector('#owned-plan-history-list').textContent,
    device: JSON.stringify(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))
  }))()`);
  assert.equal(final.attachCalls.length, 2);
  assert.equal(final.attachCalls[0].options.expectedPlanRevision, 7);
  assert.equal(final.attachCalls[0].options.pantryRevision, 2);
  assert.equal(final.attachCalls[0].options.preferencesRevision, 4);
  assert.equal(final.attachCalls[0].options.recipeRevision, 3);
  assert.equal(final.attachCalls[0].options.confirmed, true);
  assert.equal(final.keys[0], final.keys[1], 'uncertain retry reuses the same idempotency key');
  assert.match(final.text, /Recorded meal: Rice bowl/);
  assert.match(final.history, /Meal attached/);
  assert.equal(final.device, localBefore, 'account meal attachment does not write device calendar storage');
});
