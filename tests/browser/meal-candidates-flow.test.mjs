import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('account recipes are confirmed separately, matched by revisions, and cleared on allergy, stale, and session changes', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.navigate('/apps/web/pantry.html');
  await page.evaluate(`(() => {
    const clone = value => JSON.parse(JSON.stringify(value));
    let pantry = { revision: 2, ingredients: [{ id: 'rice', name: 'Rice' }, { id: 'beans', name: 'Beans' }] };
    let preferences = { revision: 4, meal: { allergies: [], dietary_restrictions: [], avoided_ingredients: [], preferred_cuisines: ['Mexican'] }, wardrobe: { preferred_colors: [], preferred_styles: [] } };
    let recipes = { revision: 0, recipes: [] };
    window.__mealCalls = [];
    window.__recipeWrites = 0;
    window.__staleWrite = false;
    window.__candidateConflict = false;
    window.__candidateAuthFailure = false;
    window.__savedRecipe = null;
    window.__setAllergies = values => { preferences.meal.allergies = [...values]; };
    window.__accountPantry = pantry;
    window.LifePlannerSessionProvider = { getAccessToken: async () => 'ephemeral-owner-token' };
    window.LifePlannerApiClient = { createApiClient() { return {
      async getPantry() { window.__mealCalls.push({ method: 'pantry' }); return clone(pantry); },
      async getPreferences() { window.__mealCalls.push({ method: 'preferences' }); return clone(preferences); },
      async getRecipes() { window.__mealCalls.push({ method: 'recipes' }); return clone(recipes); },
      async putRecipes(expectedRevision, nextRecipes) {
        window.__recipeWrites++;
        window.__mealCalls.push({ method: 'put-recipes', expectedRevision });
        if (window.__staleWrite) throw Object.assign(new Error('private stale information'), { status: 409, code: 'recipes_conflict' });
        if (expectedRevision !== recipes.revision) throw Object.assign(new Error('stale'), { status: 409, code: 'recipes_conflict' });
        recipes = { revision: recipes.revision + 1, recipes: clone(nextRecipes) };
        window.__savedRecipe = clone(recipes.recipes[0] || null);
        return clone(recipes);
      },
      async getMealCandidates(options) {
        const { signal, ...request } = options;
        window.__mealCalls.push({ method: 'candidates', request });
        if (window.__candidateAuthFailure) throw Object.assign(new Error('private auth info'), { status: 401 });
        if (window.__candidateConflict) throw Object.assign(new Error('private stale info'), { status: 409, code: 'meal_context_changed' });
        if (preferences.meal.allergies.length) return { type: 'clarification',
          question: 'Saved allergy notes need label and cross-contact review; this contract cannot evaluate them, so it returned no meal candidates.',
          pantry_revision: pantry.revision, preferences_revision: preferences.revision, recipe_revision: recipes.revision,
          recipe_source_revision: recipes.revision, candidates: [] };
        if (!recipes.recipes.length || !pantry.ingredients.length) return { type: 'clarification', question: 'More meal context is needed.',
          pantry_revision: pantry.revision, preferences_revision: preferences.revision, recipe_revision: recipes.revision,
          recipe_source_revision: recipes.revision, candidates: [] };
        return { type: 'recommendations', pantry_revision: pantry.revision, preferences_revision: preferences.revision,
          recipe_revision: recipes.revision, recipe_source_revision: recipes.revision,
          candidates: [{ ...clone(recipes.recipes[0]), recipe_revision: recipes.revision }],
          provenance: 'Deterministic comparison of user-entered recipe notes and loaded account revisions.' };
      },
    }; } };
    localStorage.setItem('device-calendar-test-data', 'keep-this');
    window.__deviceStorageBefore = JSON.stringify(Object.entries(localStorage));
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  assert.equal(await page.evaluate('document.querySelector("#account-panel").hidden'), false);
  await page.click('#load-meal-context');
  await page.waitFor('document.querySelector("#recipe-section").hidden === false && document.querySelector("#recipe-ingredients").children.length === 2', 'loaded pantry recipe choices');
  assert.deepEqual(await page.evaluate('window.__mealCalls.map(call => call.method)'), ['pantry', 'preferences', 'recipes']);

  await page.fill('recipe-name', 'Rice bowl');
  await page.fill('recipe-cuisine', 'Mexican');
  await page.evaluate(`(() => { const field = document.getElementById('recipe-tags');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, 'plant-based');
    field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.check('recipe-ingredient-0', true);
  await page.check('recipe-ingredient-1', true);
  await page.click('#save-recipe-draft');
  assert.equal(await page.evaluate('window.__recipeWrites'), 0, 'adding a recipe only changes a page draft');
  await page.click('#review-recipes');
  assert.equal(await page.evaluate('document.querySelector("#recipe-review-dialog").open'), true);
  assert.equal(await page.evaluate('document.querySelector("#recipe-review-list").textContent.includes("Rice bowl")'), true);
  await page.click('#cancel-recipe-review');
  assert.equal(await page.evaluate('window.__recipeWrites'), 0, 'canceling review performs no account write');

  await page.click('#review-recipes');
  await page.click('#confirm-recipe-save');
  await page.waitFor('window.__recipeWrites === 1 && document.querySelector("#recipe-list").textContent.includes("Rice bowl")', 'confirmed recipe save');
  assert.equal(await page.evaluate('window.__savedRecipe.ingredients.map(item => item.name).join(",")'), 'Rice,Beans');
  await page.fill('ingredient-name', 'Oats');
  await page.click('#add-ingredient');
  assert.equal(await page.evaluate('document.querySelector("#find-meals").disabled'), true,
    'meal matching is disabled while pantry draft differs from its saved snapshot');
  assert.match(await page.evaluate('document.querySelector("#meal-error").textContent'), /Save pantry draft edits or reload to cancel them/);
  assert.equal(await page.evaluate('window.__mealCalls.filter(call => call.method === "candidates").length'), 0,
    'no candidate request has been sent for unsaved pantry edits');
  await page.clickButton('Remove Oats');
  assert.equal(await page.evaluate('document.querySelector("#find-meals").disabled'), false,
    'restoring the loaded pantry draft re-enables matching');
  await page.click('#find-meals');
  await page.waitFor('document.querySelector("#candidate-list").textContent.includes("Rice bowl")', 'deterministic meal candidate');
  const result = await page.evaluate(`(() => ({ call: window.__mealCalls.find(call => call.method === 'candidates'),
    text: document.querySelector('#candidate-results').textContent,
    storage: JSON.stringify(Object.entries(localStorage)) }))()`);
  assert.deepEqual(Object.keys(result.call.request).sort(), ['pantryRevision', 'preferencesRevision', 'recipeRevision']);
  assert.deepEqual(result.call.request, { pantryRevision: 2, preferencesRevision: 4, recipeRevision: 1 });
  assert.match(result.text, /Saved recipe ingredients: Rice, Beans/);
  assert.equal(result.storage, await page.evaluate('window.__deviceStorageBefore'));

  await page.evaluate(`(() => { window.__staleWrite = true; })()`);
  await page.click('#review-recipes');
  await page.click('#confirm-recipe-save');
  await page.waitFor('document.querySelector("#load-meal-context").textContent.includes("Reload")', 'recipe conflict requires reload');
  assert.equal(await page.evaluate('document.querySelector("#candidate-results").hidden'), true, 'stale recipe context clears prior candidates');
  const writesAtConflict = await page.evaluate('window.__recipeWrites');
  await page.click('#load-meal-context');
  await page.waitFor('document.querySelector("#load-meal-context").textContent.includes("Load meal context")', 'explicit context reload');
  assert.equal(await page.evaluate('window.__recipeWrites'), writesAtConflict, 'reload does not retry a stale write');

  await page.evaluate(`(() => { window.__staleWrite = false; window.__mealCalls = []; window.__candidateConflict = false;
    window.__setAllergies(['Peanuts']);
    window.dispatchEvent(new Event('lifeplanner:session-changed')); })()`);
  await page.click('#load-meal-context');
  await page.waitFor('document.querySelector("#recipe-section").hidden === false', 'allergy context loaded');
  await page.click('#find-meals');
  await new Promise(resolve => setTimeout(resolve, 200));
  const allergyState = await page.evaluate(`(() => ({ clarificationHidden: document.querySelector('#clarification').hidden,
    clarification: document.querySelector('#clarification').textContent, errorHidden: document.querySelector('#meal-error').hidden,
    error: document.querySelector('#meal-error').textContent, status: document.querySelector('#meal-status').textContent,
    calls: window.__mealCalls }))()`);
  assert.equal(allergyState.clarificationHidden, false, JSON.stringify(allergyState));
  assert.equal(await page.evaluate('document.querySelector("#meal-error").hidden'), true,
    await page.evaluate('document.querySelector("#meal-error").textContent'));
  assert.equal(await page.evaluate('document.querySelector("#candidate-list").children.length'), 0);
  assert.match(await page.evaluate('document.querySelector("#clarification").textContent'), /allergy notes/i);

  await page.evaluate(`(() => {
    const original = window.LifePlannerApiClient.createApiClient;
    const client = original();
    window.__candidateAuthFailure = true;
    window.LifePlannerApiClient = { createApiClient() { return client; } };
    window.dispatchEvent(new Event('lifeplanner:session-changed'));
  })()`);
  await page.click('#load-meal-context');
  await page.waitFor('document.querySelector("#recipe-section").hidden === false', 'reloaded context before auth failure');
  await page.click('#find-meals');
  await page.waitFor('document.querySelector("#account-panel").hidden === true', 'auth failure clears account UI');
  const cleared = await page.evaluate(`(() => ({ recipes: document.querySelector('#recipe-list').textContent,
    candidates: document.querySelector('#candidate-list').textContent,
    name: document.querySelector('#recipe-name').value,
    dialogOpen: document.querySelector('#recipe-review-dialog').open,
    storage: JSON.stringify(Object.entries(localStorage)) }))()`);
  assert.equal(cleared.recipes, '');
  assert.equal(cleared.candidates, '');
  assert.equal(cleared.name, '');
  assert.equal(cleared.dialogOpen, false);
  assert.equal(cleared.storage, await page.evaluate('window.__deviceStorageBefore'));
});
