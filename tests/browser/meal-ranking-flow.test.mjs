import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('AI meal ranking is visibly opt-in per request, only reorders current facts, and never calls on allergy clarification', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/pantry.html');
  await page.evaluate(`(() => {
    const clone = value => JSON.parse(JSON.stringify(value));
    const pantry = { revision: 2, ingredients: [{ id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' }] };
    let preferences = { revision: 4, meal: { allergies: [], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: ['Mexican'] }, wardrobe: { preferred_colors: [], preferred_styles: [] } };
    const recipes = { revision: 7, recipes: [
      { id: 'rice-bowl', name: 'Rice bowl', ingredients: [{ id: 'rice', name: 'Rice' }], cuisine: 'Mexican', dietary_tags: ['unverified'] },
      { id: 'bean-bowl', name: 'Bean bowl', ingredients: [{ id: 'beans', name: 'Beans' }], cuisine: 'Mexican', dietary_tags: ['unverified'] },
    ] };
    const sourceCandidates = recipes.recipes.map(recipe => ({ ...clone(recipe), recipe_revision: recipes.revision }));
    window.__rankCalls = [];
    window.__mealCalls = [];
    window.__setAllergies = values => { preferences = { ...preferences, meal: { ...preferences.meal, allergies: [...values] } }; };
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'ephemeral-account-token' };
    window.LifePlannerApiClient = { createApiClient() { return {
      async getPantry() { window.__mealCalls.push('pantry'); return clone(pantry); },
      async getPreferences() { window.__mealCalls.push('preferences'); return clone(preferences); },
      async getRecipes() { window.__mealCalls.push('recipes'); return clone(recipes); },
      async getMealCandidates(options) {
        window.__mealCalls.push('candidates');
        if (preferences.meal.allergies.length) return { type: 'clarification', question: 'Saved allergy notes need trusted label review; no candidates were returned.',
          candidates: [], pantry_revision: 2, preferences_revision: preferences.revision, recipe_revision: 7, recipe_source_revision: 7 };
        return { type: 'recommendations', pantry_revision: 2, preferences_revision: 4, recipe_revision: 7,
          recipe_source_revision: 7, candidates: clone(sourceCandidates), provenance: 'Deterministic, user-entered notes.' };
      },
      async rankMealCandidates(options) {
        window.__rankCalls.push(clone({ ...options, signal: undefined }));
        return { type: 'ranking', pantry_revision: 2, preferences_revision: 4, recipe_revision: 7,
          recipe_source_revision: 7, candidates: clone(sourceCandidates).reverse(), provenance: 'Ranking response.' };
      },
    }; } };
    localStorage.setItem('device-calendar-test-data', 'preserve-me');
    window.__storageBefore = JSON.stringify(Object.entries(localStorage));
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.click('#load-meal-context');
  await page.waitFor('document.querySelector("#recipe-section").hidden === false', 'account meal context');
  await page.click('#find-meals');
  await page.waitFor('document.querySelector("#candidate-list").textContent.includes("Rice bowl")', 'deterministic candidates');
  assert.equal(await page.evaluate('document.querySelector("#meal-ranking-controls").hidden'), false);
  assert.equal(await page.evaluate('document.querySelector("#share-meal-context-with-ai").checked'), false);
  assert.equal(await page.evaluate('document.querySelector("#rank-meals").disabled'), true);
  const disclosure = await page.evaluate('document.querySelector("#meal-ranking-disclosure").textContent');
  assert.match(disclosure, /OpenAI/i);
  assert.match(disclosure, /candidate IDs and recipe names/i);
  assert.match(disclosure, /ingredient names/i);
  assert.match(disclosure, /unverified tags/i);
  assert.match(disclosure, /saved preferences, plan data, and any freeform request are not sent/i);
  assert.match(disclosure, /not an allergy-safety check/i);
  await page.click('#share-meal-context-with-ai');
  assert.equal(await page.evaluate('document.querySelector("#rank-meals").disabled'), false);
  await page.click('#rank-meals');
  await page.waitFor('window.__rankCalls.length === 1 && document.querySelector("#candidate-list").textContent.startsWith("Bean bowl")', 'AI ranking results');
  const ranked = await page.evaluate(`(() => ({ call: window.__rankCalls[0],
    candidateText: document.querySelector('#candidate-list').textContent,
    status: document.querySelector('#candidate-provenance').textContent,
    checked: document.querySelector('#share-meal-context-with-ai').checked,
    buttonDisabled: document.querySelector('#rank-meals').disabled,
    disclosureVisible: document.querySelector('#meal-ranking-controls').hidden,
    storage: JSON.stringify(Object.entries(localStorage)) }))()`);
  assert.deepEqual(Object.keys(ranked.call).sort(), ['pantryRevision', 'preferencesRevision', 'recipeRevision', 'shareMealContextWithAI', 'sourceCandidates']);
  assert.equal(ranked.call.shareMealContextWithAI, true);
  assert.deepEqual(ranked.call.sourceCandidates.map(item => item.id), ['rice-bowl', 'bean-bowl']);
  assert.match(ranked.candidateText, /Bean bowl/);
  assert.match(ranked.status, /exact set of current candidates/i);
  assert.doesNotMatch(ranked.status, /Ranking response/);
  assert.equal(ranked.checked, false, 'consent resets after one request');
  assert.equal(ranked.buttonDisabled, true);
  assert.equal(ranked.disclosureVisible, false, 'ranking consent stays available for a new explicit request while candidates remain current');
  assert.equal(ranked.storage, await page.evaluate('window.__storageBefore'));

  await page.fill('recipe-name', 'Edited rice bowl');
  assert.equal(await page.evaluate('document.querySelector("#candidate-results").hidden'), true,
    'editing recipe details clears deterministic and AI results');
  assert.equal(await page.evaluate('document.querySelector("#share-meal-context-with-ai").checked'), false);
  assert.equal(await page.evaluate('window.__rankCalls.length'), 1);

  await page.evaluate(`(() => {
    window.__setAllergies(['Peanuts']);
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.click('#load-meal-context');
  await page.waitFor('document.querySelector("#recipe-section").hidden === false', 'allergy account context');
  await page.click('#find-meals');
  await page.waitFor('document.querySelector("#clarification").hidden === false', 'allergy clarification');
  assert.equal(await page.evaluate('document.querySelector("#meal-ranking-controls").hidden'), true);
  assert.equal(await page.evaluate('document.querySelector("#candidate-list").children.length'), 0);
  assert.equal(await page.evaluate('window.__rankCalls.length'), 1, 'allergy clarification never calls the ranking method');
  assert.match(await page.evaluate('document.querySelector("#clarification").textContent'), /allergy/i);
  assert.equal(await page.evaluate('JSON.stringify(Object.entries(localStorage))'), await page.evaluate('window.__storageBefore'));

  await page.evaluate('window.dispatchEvent(new Event("lifeplanner:session-changed"))');
  assert.equal(await page.evaluate('document.querySelector("#candidate-list").textContent'), '');
  assert.equal(await page.evaluate('document.querySelector("#candidate-results").hidden'), true);
});
