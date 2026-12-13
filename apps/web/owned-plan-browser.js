(function () {
'use strict';

// Browser/controller for plans already owned by the signed-in account, including
// server-backed previews and explicitly confirmed changes. Authentication and token
// refresh belong to the injected API client and caller.
const PAGE_SIZE = 20;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const SAFE_ERRORS = Object.freeze({
  auth: 'Sign in to view your saved plans.',
  network: 'Could not reach the saved-plans service. Try again.',
  http: 'Could not load that saved plan. Try again.',
  response: 'The saved-plans service returned an unexpected response.',
  request: 'The saved-plan request was not valid.',
  conflict: 'This plan changed before the move could be saved. The latest version has been reloaded; review it before trying again.',
  consent: 'Confirm the preview before applying this move.',
  savedReload: 'The move was saved to your account, but the selected plan could not be reloaded. Reopen the plan to check its latest state; the move will not be applied again.',
  savedReloadAuth: 'The move was saved to your account, but your sign-in ended before the plan could be reloaded. Sign in again to verify the latest state; the move will not be applied again.',
  outfitSavedReload: 'The outfit was attached to your account plan, but the latest plan could not be reloaded. Reopen it to verify; the outfit will not be attached again.',
  mealSavedReload: 'The meal was attached to your account plan, but the latest plan could not be reloaded. Reopen it to verify; the meal will not be attached again.',
  addItemSavedReload: 'The event was added to your account plan, but the latest plan could not be reloaded. Reopen the plan to verify; it will not be added again.',
  addItemConflict: 'The plan changed before this event could be added. The latest version has been reloaded; review it before trying again.',
  addItemUncertain: 'The event save result is uncertain. Retry to reconcile the account plan before any safe replay.',
  undoSavedReload: 'The undo was saved to your account, but the latest plan could not be reloaded. Reopen it to verify; the undo will not be applied again.',
  createConflict: 'A plan with this identifier already exists with different contents. Nothing was overwritten.',
  createUncertain: 'The create result is uncertain. Retry to check the account plan before sending the same create again.',
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

function validRfc3339(value) {
  if (typeof value !== 'string') return false;
  const match = RFC3339_RE.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth && Number.isFinite(Date.parse(value));
}

function validatedRange(range) {
  if (!isRecord(range) || !validRfc3339(range.from) || !validRfc3339(range.to)
      || Date.parse(range.to) <= Date.parse(range.from)) {
    throw new TypeError('A valid RFC3339 range with to after from is required.');
  }
  return Object.freeze({ from: range.from, to: range.to });
}

function validatedCreateDraft(draft) {
  if (!isRecord(draft) || Object.keys(draft).some(key => !['title', 'kind', 'start', 'end', 'fixed'].includes(key)) ||
      typeof draft.title !== 'string' || draft.title.length < 1 || draft.title.length > 200 || /[\x00-\x1f\x7f]/.test(draft.title) ||
      typeof draft.kind !== 'string' || draft.kind.length < 1 || draft.kind.length > 32 || /[\x00-\x1f\x7f]/.test(draft.kind) ||
      !validRfc3339(draft.start) || !validRfc3339(draft.end) || Date.parse(draft.end) <= Date.parse(draft.start) ||
      Date.parse(draft.end) - Date.parse(draft.start) > 31 * 24 * 60 * 60 * 1000 ||
      (Object.hasOwn(draft, 'fixed') && typeof draft.fixed !== 'boolean')) {
    throw new TypeError('Provide one valid plan event with a strict RFC3339 start and end.');
  }
  return Object.freeze({ title: draft.title, kind: draft.kind, start: draft.start, end: draft.end,
    fixed: draft.fixed === true });
}

function createPayloadMatches(planValue, planId, draft, itemId) {
  let plan;
  try { plan = normalizePlan(planValue, planId); } catch { return false; }
  if (plan.items.length !== 1) return false;
  const item = plan.items[0];
  return item.id === itemId && item.title === draft.title && item.kind === draft.kind &&
    Date.parse(item.start) === Date.parse(draft.start) && Date.parse(item.end) === Date.parse(draft.end) &&
    item.linked_to === null && item.fixed === draft.fixed;
}

function safeError(error) {
  if (error && (error.kind === 'auth' || error.status === 401 || error.code === 'invalid_token')) return Object.freeze({ kind: 'auth', message: SAFE_ERRORS.auth });
  if (error && (error.kind === 'conflict' || error.status === 409 || error.status === 404)) {
    return Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict });
  }
  const kind = error && typeof error.kind === 'string' && Object.hasOwn(SAFE_ERRORS, error.kind)
    ? error.kind : 'response';
  return Object.freeze({ kind, message: SAFE_ERRORS[kind] });
}

function normalizePage(page) {
  if (!isRecord(page) || !Array.isArray(page.plans) || page.plans.length > PAGE_SIZE
      || !(page.next_after === null || validId(page.next_after))) {
    throw Object.assign(new Error('Invalid plan page.'), { kind: 'response' });
  }
  const seen = new Set();
  const plans = [];
  for (const plan of page.plans) {
    if (!isRecord(plan) || !validId(plan.plan_id) || !Number.isSafeInteger(plan.revision) || plan.revision < 0) {
      throw Object.assign(new Error('Invalid plan summary.'), { kind: 'response' });
    }
    if (!seen.has(plan.plan_id)) {
      seen.add(plan.plan_id);
      // Do not accept/display server-provided titles or arbitrary properties.
      plans.push(Object.freeze({ plan_id: plan.plan_id, revision: plan.revision }));
    }
  }
  return { plans, nextAfter: page.next_after };
}

function normalizeHistoryPage(page, expectedPlanId, requestedLimit = 20) {
  if (!isRecord(page) || Object.keys(page).sort().join('|') !== 'entries|next_before|plan_id|revision' ||
      page.plan_id !== expectedPlanId || !Number.isSafeInteger(page.revision) || page.revision < 0 ||
      !Array.isArray(page.entries) || page.entries.length > requestedLimit ||
      !(page.next_before === null || (Number.isSafeInteger(page.next_before) && page.next_before > 0 && page.next_before <= 2 ** 63 - 1))) {
    throw Object.assign(new Error('Invalid account history page.'), { kind: 'response' });
  }
  const seen = new Set();
  let priorRevision = Number.MAX_SAFE_INTEGER;
  const entries = page.entries.map(entry => {
    const required = ['proposal_id', 'applied_revision', 'created_at', 'proposal_type', 'change_count', 'undoable'];
    if (!isRecord(entry) || Object.keys(entry).sort().join('|') !== required.sort().join('|') ||
        !validId(entry.proposal_id) || seen.has(entry.proposal_id) ||
        !Number.isSafeInteger(entry.applied_revision) || entry.applied_revision < 1 ||
        entry.applied_revision >= priorRevision || entry.applied_revision > page.revision ||
        !validRfc3339(entry.created_at) || !['move', 'item_add', 'outfit_attachment', 'meal_attachment', 'undo'].includes(entry.proposal_type) ||
        !Number.isSafeInteger(entry.change_count) || entry.change_count < 1 || entry.change_count > 500 ||
        typeof entry.undoable !== 'boolean' ||
        (entry.undoable && (entry.proposal_type === 'undo' || entry.applied_revision !== page.revision))) {
      throw Object.assign(new Error('Invalid account history entry.'), { kind: 'response' });
    }
    seen.add(entry.proposal_id);
    priorRevision = entry.applied_revision;
    return Object.freeze({ proposal_id: entry.proposal_id, applied_revision: entry.applied_revision,
      created_at: entry.created_at, proposal_type: entry.proposal_type,
      change_count: entry.change_count, undoable: entry.undoable });
  });
  if (page.next_before !== null && (!entries.length || page.next_before !== entries.at(-1).applied_revision)) {
    throw Object.assign(new Error('Invalid account history cursor.'), { kind: 'response' });
  }
  return Object.freeze({ plan_id: page.plan_id, revision: page.revision,
    entries: Object.freeze(entries), next_before: page.next_before });
}

function normalizePlan(plan, expectedId) {
  if (!isRecord(plan) || plan.plan_id !== expectedId || !Number.isSafeInteger(plan.revision)
      || plan.revision < 0 || !Array.isArray(plan.items) || plan.items.length > 500) {
    throw Object.assign(new Error('Invalid plan details.'), { kind: 'response' });
  }
  const items = plan.items.map(item => {
    if (!isRecord(item) || typeof item.id !== 'string' || !validId(item.id)
        || typeof item.title !== 'string' || item.title.length < 1 || item.title.length > 200
        || typeof item.kind !== 'string' || item.kind.length < 1 || item.kind.length > 32
        || !validRfc3339(item.start) || !validRfc3339(item.end)
        || Date.parse(item.end) <= Date.parse(item.start)
        || !(item.linked_to === null || validId(item.linked_to)) || typeof item.fixed !== 'boolean') {
      throw Object.assign(new Error('Invalid plan item.'), { kind: 'response' });
    }
    // Titles remain plain strings. The view must render these fields via textContent.
    return Object.freeze({
      id: item.id,
      title: item.title.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''),
      kind: item.kind,
      start: item.start,
      end: item.end,
      linked_to: item.linked_to,
      fixed: item.fixed,
      outfit_snapshot: item.outfit_snapshot == null ? null : normalizeOutfitSnapshot(item.outfit_snapshot),
      meal_snapshot: item.meal_snapshot == null ? null : normalizeMealSnapshot(item.meal_snapshot),
    });
  });
  return Object.freeze({ plan_id: plan.plan_id, revision: plan.revision, items: Object.freeze(items) });
}

function normalizeMealSnapshot(snapshot) {
  if (!isRecord(snapshot) || Object.keys(snapshot).sort().join('|') !==
      'cuisine|dietary_tags|ingredients|name|recipe_id|recipe_revision|recipe_source_revision' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(snapshot.recipe_id) ||
      !Number.isSafeInteger(snapshot.recipe_revision) || snapshot.recipe_revision < 0 ||
      !Number.isSafeInteger(snapshot.recipe_source_revision) || snapshot.recipe_source_revision < 0 ||
      typeof snapshot.name !== 'string' || !snapshot.name.trim() || snapshot.name !== snapshot.name.trim() || snapshot.name.length > 120 || /[\u0000-\u001f\u007f-\u009f]/.test(snapshot.name) ||
      !(snapshot.cuisine === null || (typeof snapshot.cuisine === 'string' && snapshot.cuisine.length > 0 &&
        snapshot.cuisine === snapshot.cuisine.trim() && snapshot.cuisine.length <= 80 && !/[\u0000-\u001f\u007f-\u009f]/.test(snapshot.cuisine))) ||
      !Array.isArray(snapshot.ingredients) || snapshot.ingredients.length < 1 || snapshot.ingredients.length > 50 ||
      !Array.isArray(snapshot.dietary_tags) || snapshot.dietary_tags.length > 50) {
    throw Object.assign(new Error('Invalid recorded meal.'), { kind: 'response' });
  }
  const ids = new Set();
  const ingredients = snapshot.ingredients.map(ingredient => {
    if (!isRecord(ingredient) || Object.keys(ingredient).sort().join('|') !== 'id|name' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(ingredient.id) || ids.has(ingredient.id) ||
        typeof ingredient.name !== 'string' || !ingredient.name.trim() || ingredient.name !== ingredient.name.trim() ||
        ingredient.name.length > 100 || /[\u0000-\u001f\u007f-\u009f]/.test(ingredient.name)) throw Object.assign(new Error('Invalid recorded meal.'), { kind: 'response' });
    ids.add(ingredient.id);
    return Object.freeze({ id: ingredient.id, name: ingredient.name });
  });
  const tags = snapshot.dietary_tags.map(tag => {
    if (typeof tag !== 'string' || !tag.trim() || tag !== tag.trim() || tag.length > 100 || /[\u0000-\u001f\u007f-\u009f]/.test(tag)) {
      throw Object.assign(new Error('Invalid recorded meal.'), { kind: 'response' });
    }
    return tag;
  });
  return Object.freeze({ recipe_id: snapshot.recipe_id, recipe_revision: snapshot.recipe_revision,
    recipe_source_revision: snapshot.recipe_source_revision, name: snapshot.name,
    ingredients: Object.freeze(ingredients), cuisine: snapshot.cuisine, dietary_tags: Object.freeze(tags) });
}

function normalizeMealCandidates(value, revisions) {
  if (!isRecord(value) || !Number.isSafeInteger(value.pantry_revision) ||
      value.pantry_revision !== revisions.pantryRevision || !Number.isSafeInteger(value.preferences_revision) ||
      value.preferences_revision !== revisions.preferencesRevision || !Number.isSafeInteger(value.recipe_revision) ||
      value.recipe_revision !== revisions.recipeRevision || !Number.isSafeInteger(value.recipe_source_revision) ||
      value.recipe_source_revision !== revisions.recipeRevision || !Array.isArray(value.candidates)) {
    throw Object.assign(new Error('Invalid meal-candidate response.'), { kind: 'response' });
  }
  if (value.type === 'clarification') {
    if (typeof value.question !== 'string' || !value.question.trim() || value.question.length > 500 || value.candidates.length !== 0) {
      throw Object.assign(new Error('Invalid meal-candidate clarification.'), { kind: 'response' });
    }
    return Object.freeze({ type: 'clarification', question: value.question,
      pantry_revision: value.pantry_revision, preferences_revision: value.preferences_revision,
      recipe_revision: value.recipe_revision, recipe_source_revision: value.recipe_source_revision,
      candidates: Object.freeze([]) });
  }
  if (value.type !== 'recommendations' || value.candidates.length < 1 || value.candidates.length > 3) {
    throw Object.assign(new Error('Invalid meal-candidate response.'), { kind: 'response' });
  }
  const seen = new Set();
  const candidates = value.candidates.map(candidate => {
    const snapshot = normalizeMealSnapshot({ recipe_id: candidate.id, recipe_revision: candidate.recipe_revision,
      recipe_source_revision: value.recipe_source_revision, name: candidate.name,
      ingredients: candidate.ingredients, cuisine: candidate.cuisine, dietary_tags: candidate.dietary_tags });
    if (candidate.recipe_revision !== value.recipe_revision || seen.has(candidate.id)) {
      throw Object.assign(new Error('Meal candidates do not match the loaded recipe revision.'), { kind: 'response' });
    }
    seen.add(candidate.id);
    return snapshot;
  });
  return Object.freeze({ type: 'recommendations', pantry_revision: value.pantry_revision,
    preferences_revision: value.preferences_revision, recipe_revision: value.recipe_revision,
    recipe_source_revision: value.recipe_source_revision, candidates: Object.freeze(candidates) });
}

const WARDROBE_CATEGORIES = Object.freeze({ top: 'top', bottom: 'bottom', onePiece: 'one-piece', shoes: 'shoes', layer: 'layer' });
function normalizeOutfitSnapshot(snapshot) {
  if (!isRecord(snapshot) || !Number.isSafeInteger(snapshot.wardrobe_revision) || snapshot.wardrobe_revision < 0 ||
      !['casual', 'work', 'workout'].includes(snapshot.occasion) || !validWardrobeId(snapshot.outfit_id) ||
      typeof snapshot.name !== 'string' || !snapshot.name.trim() || snapshot.name !== snapshot.name.trim() || snapshot.name.length > 80 ||
      !Array.isArray(snapshot.items) || snapshot.items.length < 1 || snapshot.items.length > 5) {
    throw Object.assign(new Error('Invalid recorded outfit.'), { kind: 'response' });
  }
  const slots = new Set(), ids = new Set();
  const items = snapshot.items.map(piece => {
    if (!isRecord(piece) || !Object.hasOwn(WARDROBE_CATEGORIES, piece.slot) || slots.has(piece.slot) ||
        !validWardrobeId(piece.garment_id) || ids.has(piece.garment_id) ||
        piece.category !== WARDROBE_CATEGORIES[piece.slot] || typeof piece.name !== 'string' || !piece.name.trim() ||
        piece.name !== piece.name.trim() || piece.name.length > 80 || typeof piece.color !== 'string' ||
        !piece.color.trim() || piece.color !== piece.color.trim() || piece.color.length > 40) {
      throw Object.assign(new Error('Invalid recorded outfit.'), { kind: 'response' });
    }
    slots.add(piece.slot); ids.add(piece.garment_id);
    return Object.freeze({ slot: piece.slot, garment_id: piece.garment_id, name: piece.name, category: piece.category, color: piece.color });
  });
  const complete = slots.has('shoes') && (slots.has('onePiece')
    ? !slots.has('top') && !slots.has('bottom')
    : slots.has('top') && slots.has('bottom'));
  if (!complete) throw Object.assign(new Error('Invalid recorded outfit.'), { kind: 'response' });
  return Object.freeze({ wardrobe_revision: snapshot.wardrobe_revision, occasion: snapshot.occasion,
    outfit_id: snapshot.outfit_id, name: snapshot.name, items: Object.freeze(items) });
}
function validWardrobeId(value) { return typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value); }
function normalizeWardrobe(wardrobe) {
  if (!isRecord(wardrobe) || wardrobe.version !== 1 || !Number.isSafeInteger(wardrobe.revision) || wardrobe.revision < 0 ||
      !Array.isArray(wardrobe.garments) || wardrobe.garments.length > 200 || !Array.isArray(wardrobe.outfits) || wardrobe.outfits.length > 100) {
    throw Object.assign(new Error('Invalid account wardrobe.'), { kind: 'response' });
  }
  const garments = new Map();
  for (const item of wardrobe.garments) {
    if (!isRecord(item) || !validWardrobeId(item.id) || typeof item.name !== 'string' || !item.name.trim() ||
        item.name !== item.name.trim() || item.name.length > 80 || typeof item.color !== 'string' || !item.color.trim() ||
        item.color !== item.color.trim() || item.color.length > 40 || !Object.values(WARDROBE_CATEGORIES).includes(item.category) ||
        !['casual', 'work', 'workout', 'any'].includes(item.occasion) || typeof item.available !== 'boolean' || garments.has(item.id)) {
      throw Object.assign(new Error('Invalid account wardrobe.'), { kind: 'response' });
    }
    garments.set(item.id, Object.freeze({ id: item.id, name: item.name, category: item.category, color: item.color, occasion: item.occasion, available: item.available }));
  }
  const outfits = new Map();
  for (const outfit of wardrobe.outfits) {
    if (!isRecord(outfit) || !validWardrobeId(outfit.id) || typeof outfit.name !== 'string' || !outfit.name.trim() ||
        outfit.name !== outfit.name.trim() || outfit.name.length > 80 || !isRecord(outfit.items) || outfits.has(outfit.id)) {
      throw Object.assign(new Error('Invalid account wardrobe.'), { kind: 'response' });
    }
    const keys = Object.keys(outfit.items);
    if (keys.some(slot => !Object.hasOwn(WARDROBE_CATEGORIES, slot)) ||
        (outfit.items.onePiece ? ('top' in outfit.items || 'bottom' in outfit.items) : (!outfit.items.top || !outfit.items.bottom)) || !outfit.items.shoes ||
        new Set(Object.values(outfit.items)).size !== keys.length) throw Object.assign(new Error('Invalid account wardrobe.'), { kind: 'response' });
    for (const [slot, id] of Object.entries(outfit.items)) {
      const garment = garments.get(id);
      if (!validWardrobeId(id) || !garment || !garment.available || garment.category !== WARDROBE_CATEGORIES[slot]) {
        throw Object.assign(new Error('Invalid account wardrobe.'), { kind: 'response' });
      }
    }
    outfits.set(outfit.id, Object.freeze({ id: outfit.id, name: outfit.name, items: Object.freeze({ ...outfit.items }) }));
  }
  return Object.freeze({ version: 1, revision: wardrobe.revision, garments: Object.freeze([...garments.values()]),
    outfits: Object.freeze([...outfits.values()]) });
}
function snapshotFromWardrobe(wardrobe, outfitId, occasion) {
  const outfit = wardrobe.outfits.find(candidate => candidate.id === outfitId);
  if (!outfit || !['casual', 'work', 'workout'].includes(occasion)) return null;
  const garments = new Map(wardrobe.garments.map(item => [item.id, item]));
  const pieces = Object.entries(outfit.items).map(([slot, id]) => {
    const garment = garments.get(id);
    if (!garment || !garment.available || (garment.occasion !== 'any' && garment.occasion !== occasion)) return null;
    return { slot, garment_id: id, name: garment.name, category: garment.category, color: garment.color };
  });
  if (pieces.some(piece => piece === null)) return null;
  return normalizeOutfitSnapshot({ wardrobe_revision: wardrobe.revision, occasion, outfit_id: outfit.id, name: outfit.name, items: pieces });
}

function normalizeProposal(proposal, plan, itemId, newStart) {
  if (!isRecord(proposal) || proposal.plan_id !== plan.plan_id || proposal.base_revision !== plan.revision
      || !validId(proposal.proposal_id) || !Array.isArray(proposal.changes) || proposal.changes.length < 1
      || proposal.changes.length > 500 || typeof proposal.explanation !== 'string'
      || proposal.explanation.length < 1 || proposal.explanation.length > 1000) {
    throw Object.assign(new Error('Invalid move preview.'), { kind: 'response' });
  }
  const seen = new Set();
  const changes = proposal.changes.map(change => {
    if (!isRecord(change) || !isRecord(change.before) || !isRecord(change.after)) {
      throw Object.assign(new Error('Invalid move preview.'), { kind: 'response' });
    }
    const before = normalizePlan({ plan_id: plan.plan_id, revision: plan.revision, items: [change.before] }, plan.plan_id).items[0];
    const after = normalizePlan({ plan_id: plan.plan_id, revision: plan.revision, items: [change.after] }, plan.plan_id).items[0];
    if (before.id !== after.id || seen.has(before.id)) {
      throw Object.assign(new Error('Invalid move preview.'), { kind: 'response' });
    }
    const beforeDuration = Date.parse(before.end) - Date.parse(before.start);
    const afterDuration = Date.parse(after.end) - Date.parse(after.start);
    if (before.title !== after.title || before.kind !== after.kind || before.linked_to !== after.linked_to
        || before.fixed !== after.fixed || beforeDuration !== afterDuration) {
      throw Object.assign(new Error('Invalid move preview.'), { kind: 'response' });
    }
    seen.add(before.id);
    const current = plan.items.find(item => item.id === before.id);
    // The requested root must be part of the selected window and must match the
    // exact before-image the user reviewed. Other dependent changes can be
    // outside that seven-day read window, so the server remains authoritative.
    if (before.id === itemId && (!current || JSON.stringify(current) !== JSON.stringify(before)
        || after.start !== newStart || before.fixed || before.linked_to !== null)) {
      throw Object.assign(new Error('The selected plan changed before it could be previewed.'), { kind: 'conflict' });
    }
    if (before.id !== itemId && current && JSON.stringify(current) !== JSON.stringify(before)) {
      throw Object.assign(new Error('The selected plan changed before it could be previewed.'), { kind: 'conflict' });
    }
    return Object.freeze({ before, after });
  });
  if (!seen.has(itemId)) throw Object.assign(new Error('Invalid move preview.'), { kind: 'response' });
  return Object.freeze({
    plan_id: proposal.plan_id,
    proposal_id: proposal.proposal_id,
    base_revision: proposal.base_revision,
    changes: Object.freeze(changes),
    explanation: proposal.explanation.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''),
  });
}

function normalizeAddItemProposal(proposal, plan, requestedItem) {
  if (!isRecord(proposal) || Object.keys(proposal).sort().join('|') !== 'base_revision|changes|explanation|plan_id|proposal_id' ||
      proposal.plan_id !== plan.plan_id || proposal.base_revision !== plan.revision || !validId(proposal.proposal_id) ||
      !Array.isArray(proposal.changes) || proposal.changes.length !== 1 || typeof proposal.explanation !== 'string' ||
      !proposal.explanation.trim() || proposal.explanation.length > 1000) {
    throw Object.assign(new Error('Invalid add-event preview.'), { kind: 'response' });
  }
  const change = proposal.changes[0];
  if (!isRecord(change) || Object.keys(change).sort().join('|') !== 'after|before' || change.before !== null ||
      !isRecord(change.after) || Object.keys(change.after).sort().join('|') !== 'end|fixed|id|kind|linked_to|meal_snapshot|outfit_snapshot|start|title' ||
      change.after.meal_snapshot !== null || change.after.outfit_snapshot !== null) {
    throw Object.assign(new Error('Invalid add-event preview.'), { kind: 'response' });
  }
  const added = normalizePlan({ plan_id: plan.plan_id, revision: plan.revision, items: [change.after] }, plan.plan_id).items[0];
  const expected = normalizePlan({ plan_id: plan.plan_id, revision: plan.revision, items: [requestedItem] }, plan.plan_id).items[0];
  if (added.linked_to !== null || JSON.stringify(added) !== JSON.stringify(expected) ||
      plan.items.some(item => item.id === added.id)) {
    throw Object.assign(new Error('The selected plan changed before the event could be previewed.'), { kind: 'conflict' });
  }
  return Object.freeze({ plan_id: proposal.plan_id, proposal_id: proposal.proposal_id,
    base_revision: proposal.base_revision, changes: Object.freeze([Object.freeze({ before: null, after: added })]),
    explanation: proposal.explanation.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') });
}

function normalizeUndoProposal(proposal, plan) {
  if (!isRecord(proposal) || Object.keys(proposal).sort().join('|') !== 'base_revision|changes|explanation|plan_id|proposal_id' ||
      proposal.plan_id !== plan.plan_id || proposal.base_revision !== plan.revision || !validId(proposal.proposal_id) ||
      !Array.isArray(proposal.changes) || proposal.changes.length < 1 || proposal.changes.length > 500 ||
      typeof proposal.explanation !== 'string' || proposal.explanation.length < 1 || proposal.explanation.length > 1000) {
    throw Object.assign(new Error('Invalid undo preview.'), { kind: 'response' });
  }
  const seen = new Set();
  const changes = proposal.changes.map(change => {
    if (!isRecord(change) || Object.keys(change).sort().join('|') !== 'after|before' ||
        !isRecord(change.before) || !isRecord(change.after)) {
      throw Object.assign(new Error('Invalid undo preview.'), { kind: 'response' });
    }
    for (const item of [change.before, change.after]) {
      const allowed = ['end', 'fixed', 'id', 'kind', 'linked_to', 'meal_snapshot', 'outfit_snapshot', 'start', 'title'];
      if (Object.keys(item).some(key => !allowed.includes(key)) ||
          ['id', 'title', 'kind', 'start', 'end', 'linked_to', 'fixed'].some(key => !Object.hasOwn(item, key))) {
        throw Object.assign(new Error('Invalid undo preview.'), { kind: 'response' });
      }
    }
    const before = normalizePlan({ plan_id: plan.plan_id, revision: plan.revision, items: [change.before] }, plan.plan_id).items[0];
    const after = normalizePlan({ plan_id: plan.plan_id, revision: plan.revision, items: [change.after] }, plan.plan_id).items[0];
    if (before.id !== after.id || seen.has(before.id) || JSON.stringify(before) === JSON.stringify(after)) {
      throw Object.assign(new Error('Invalid undo preview.'), { kind: 'response' });
    }
    if (before.title !== after.title || before.kind !== after.kind || before.linked_to !== after.linked_to ||
        before.fixed !== after.fixed) {
      throw Object.assign(new Error('Invalid undo preview.'), { kind: 'response' });
    }
    const current = plan.items.find(item => item.id === before.id);
    if (current && JSON.stringify(current) !== JSON.stringify(before)) {
      throw Object.assign(new Error('The selected plan changed before it could be previewed.'), { kind: 'conflict' });
    }
    seen.add(before.id);
    return Object.freeze({ before, after });
  });
  return Object.freeze({ plan_id: proposal.plan_id, proposal_id: proposal.proposal_id,
    base_revision: proposal.base_revision, changes: Object.freeze(changes),
    explanation: proposal.explanation.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') });
}

function makeConfirmationKey(createKey) {
  let key;
  try { key = createKey(); } catch { key = null; }
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) {
    throw Object.assign(new Error('Secure confirmation is unavailable in this browser.'), { kind: 'request' });
  }
  return key;
}

function createController({ apiClient, getRange, onState, createIdempotencyKey, getAccessToken } = {}) {
  if (apiClient != null && (!isRecord(apiClient) || typeof apiClient.listPlans !== 'function' || typeof apiClient.readPlan !== 'function')) {
    throw new TypeError('apiClient must be an already-constructed read-capable API client.');
  }
  if (getRange !== undefined && typeof getRange !== 'function') throw new TypeError('getRange must be a function.');
  if (onState !== undefined && typeof onState !== 'function') throw new TypeError('onState must be a function.');
  if (createIdempotencyKey !== undefined && typeof createIdempotencyKey !== 'function') throw new TypeError('createIdempotencyKey must be a function.');
  if (getAccessToken !== undefined && typeof getAccessToken !== 'function') throw new TypeError('getAccessToken must be a function.');
  const newKey = createIdempotencyKey || (() => {
    if (typeof globalThis.crypto?.randomUUID !== 'function') throw new Error('Secure random identifiers are unavailable.');
    return globalThis.crypto.randomUUID();
  });

  let destroyed = false;
  let generation = 0;
  let activeController = null;
  let pendingApplyKey = null;
  let applyOutcomeUncertain = false;
  let pendingUndoKey = null;
  let undoOutcomeUncertain = false;
  let pendingOutfitKey = null;
  let outfitOutcomeUncertain = false;
  let pendingMealKey = null;
  let mealOutcomeUncertain = false;
  let state = Object.freeze({
    status: apiClient ? 'idle' : 'unconfigured',
    plans: Object.freeze([]),
    nextAfter: null,
    selectedPlan: null,
    historyEntries: Object.freeze([]),
    historyRevision: null,
    historyNextBefore: null,
    historyLoading: false,
    historyLoadingMore: false,
    historyError: null,
    undoSourceId: null,
    undoPreview: null,
    undoPreviewing: false,
    undoApplying: false,
    undoOutcomeUncertain: false,
    wardrobe: null,
    wardrobeStale: false,
    error: null,
    loadingMore: false,
    selecting: false,
    moveDraft: null,
    previewProposal: null,
    previewing: false,
    applying: false,
    applyOutcomeUncertain: false,
    createPreview: null,
    addItemDraft: null,
    creating: false,
    createOutcomeUncertain: false,
    createSaved: null,
    notice: null,
    outfitPreview: null,
    outfitLoading: false,
    attachingOutfit: false,
    outfitOutcomeUncertain: false,
    mealCandidates: null,
    mealPreview: null,
    mealLoading: false,
    attachingMeal: false,
    mealOutcomeUncertain: false,
  });

  function publish(next) {
    state = Object.freeze({
      ...next,
      plans: Object.freeze((next.plans || []).slice()),
    });
    if (!destroyed && onState) {
      try { onState(state); } catch { /* A view callback must not break request handling. */ }
    }
    return state;
  }

  function startOperation() {
    if (destroyed) return null;
    if (activeController) activeController.abort();
    activeController = new AbortController();
    const controller = activeController;
    const id = ++generation;
    return { controller, id, signal: controller.signal };
  }

  function current(operation) {
    return !destroyed && operation && operation.id === generation && !operation.signal.aborted;
  }

  function finish(operation) {
    if (operation && activeController === operation.controller) activeController = null;
  }

  function publishFailure(operation, error, prior) {
    if (!current(operation)) return false;
    const normalized = safeError(error);
    if (normalized.kind === 'auth') {
      pendingApplyKey = null;
      applyOutcomeUncertain = false;
      pendingUndoKey = null;
      undoOutcomeUncertain = false;
      pendingOutfitKey = null;
      outfitOutcomeUncertain = false;
      pendingMealKey = null;
      mealOutcomeUncertain = false;
      publish({
        status: 'unauthenticated', plans: [], nextAfter: null, selectedPlan: null,
        historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
        historyLoading: false, historyLoadingMore: false, historyError: null,
        undoSourceId: null, undoPreview: null, undoPreviewing: false, undoApplying: false,
        undoOutcomeUncertain: false,
        wardrobe: null, wardrobeStale: false, outfitPreview: null, outfitLoading: false,
        attachingOutfit: false, outfitOutcomeUncertain: false,
        mealCandidates: null, mealPreview: null, mealLoading: false, attachingMeal: false, mealOutcomeUncertain: false,
        moveDraft: null, previewProposal: null, previewing: false, applying: false,
        applyOutcomeUncertain: false, addItemDraft: null, createPreview: null, creating: false,
        createOutcomeUncertain: false, createSaved: null,
        error: normalized, loadingMore: false, selecting: false,
      });
      return false;
    }
    publish({
      ...prior,
      status: normalized.kind === 'auth' ? 'unauthenticated' : 'error',
      selectedPlan: null,
      historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
      historyLoading: false, historyLoadingMore: false, historyError: null,
      undoSourceId: null, undoPreview: null, undoPreviewing: false, undoApplying: false, undoOutcomeUncertain: false,
      error: normalized,
      loadingMore: false,
      selecting: false,
      previewing: false,
      applying: false,
    });
    return false;
  }

  function freshPlanState(plan, { error = null, notice = null } = {}) {
    return {
      ...state,
      status: 'selection',
      selectedPlan: plan,
      historyEntries: Object.freeze([]),
      historyRevision: null,
      historyNextBefore: null,
      historyLoading: false,
      historyLoadingMore: false,
      historyError: null,
      undoSourceId: null,
      undoPreview: null,
      undoPreviewing: false,
      undoApplying: false,
      undoOutcomeUncertain: false,
      error,
      notice,
      selecting: false,
      loadingMore: false,
      previewing: false,
      applying: false,
      applyOutcomeUncertain: false,
      moveDraft: null,
      previewProposal: null,
      addItemDraft: null,
      mealCandidates: null,
      mealPreview: null,
      mealLoading: false,
      attachingMeal: false,
      mealOutcomeUncertain: false,
    };
  }

  async function requestHistory(operation, planId, revision, { before, append = false } = {}) {
    if (typeof apiClient.readHistory !== 'function') {
      if (current(operation)) publish({ ...state, historyLoading: false, historyLoadingMore: false,
        historyError: Object.freeze({ kind: 'response', message: SAFE_ERRORS.response }),
        historyEntries: Object.freeze([]), historyNextBefore: null, historyRevision: null });
      return false;
    }
    try {
      const page = normalizeHistoryPage(await apiClient.readHistory(planId, { limit: 20, before, signal: operation.signal }), planId, 20);
      if (!current(operation) || state.selectedPlan?.plan_id !== planId) return false;
      if (page.revision !== revision) {
        publish({ ...state, historyLoading: false, historyLoadingMore: false,
          historyEntries: Object.freeze([]), historyNextBefore: null, historyRevision: null,
          historyError: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        return false;
      }
      const previous = append && state.historyRevision === revision ? state.historyEntries : [];
      const seen = new Set(previous.map(entry => entry.proposal_id));
      const entries = [...previous, ...page.entries.filter(entry => !seen.has(entry.proposal_id))].slice(0, 100);
      publish({ ...state, historyEntries: Object.freeze(entries), historyRevision: revision,
        historyNextBefore: entries.length >= 100 ? null : page.next_before,
        historyLoading: false, historyLoadingMore: false, historyError: null });
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      if (safeError(error).kind === 'auth') return publishFailure(operation, error, { plans: [], nextAfter: null });
      publish({ ...state, historyLoading: false, historyLoadingMore: false,
        historyError: safeError(error), historyNextBefore: null });
      return false;
    }
  }

  async function refresh() {
    if (!apiClient || destroyed || state.applying || state.undoApplying || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.previewing || state.previewProposal || state.undoPreview || state.outfitPreview || state.mealPreview || state.createPreview || state.creating || state.createOutcomeUncertain || applyOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain || mealOutcomeUncertain) return false;
    const operation = startOperation();
    pendingApplyKey = null;
    applyOutcomeUncertain = false;
    pendingUndoKey = null;
    undoOutcomeUncertain = false;
    pendingOutfitKey = null;
    outfitOutcomeUncertain = false;
    pendingMealKey = null;
    mealOutcomeUncertain = false;
    publish({ ...state, status: 'loading', plans: [], nextAfter: null, selectedPlan: null,
      historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
      historyLoading: false, historyLoadingMore: false, historyError: null,
      undoSourceId: null, undoPreview: null, undoPreviewing: false, undoApplying: false, undoOutcomeUncertain: false,
      error: null, loadingMore: false, selecting: false,
      moveDraft: null, previewProposal: null, previewing: false, applying: false, applyOutcomeUncertain: false,
      addItemDraft: null,
      mealCandidates: null, mealPreview: null, mealLoading: false, attachingMeal: false, mealOutcomeUncertain: false });
    try {
      const page = normalizePage(await apiClient.listPlans({ limit: PAGE_SIZE, after: undefined, signal: operation.signal }));
      if (!current(operation)) return false;
      publish({ ...state, status: page.plans.length ? 'ready' : 'empty', plans: page.plans, nextAfter: page.nextAfter, selectedPlan: null, error: null, loadingMore: false, selecting: false });
      return true;
    } catch (error) {
      return publishFailure(operation, error, { plans: [], nextAfter: null });
    } finally { finish(operation); }
  }

  async function createSessionAvailable(operation) {
    if (typeof getAccessToken !== 'function') {
      publishFailure(operation, { kind: 'auth' }, state);
      return false;
    }
    let token;
    try { token = await getAccessToken(); }
    catch (error) {
      if (current(operation)) publishFailure(operation, { kind: 'auth', cause: error }, state);
      return false;
    }
    if (!current(operation)) return false;
    if (typeof token !== 'string' || token.trim().length === 0) {
      publishFailure(operation, { kind: 'auth' }, state);
      return false;
    }
    return true;
  }

  function createConflict() {
    pendingApplyKey = null;
    applyOutcomeUncertain = false;
    pendingOutfitKey = null;
    outfitOutcomeUncertain = false;
    publish({ ...state, createPreview: null, creating: false, createOutcomeUncertain: false,
      createSaved: null, error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.createConflict }),
      notice: SAFE_ERRORS.createConflict });
    return false;
  }

  function completeCreate(planValue, preview) {
    if (!createPayloadMatches(planValue, preview.planId, preview, preview.itemId)) {
      publish({ ...state, creating: false, createOutcomeUncertain: true,
        error: Object.freeze({ kind: 'response', message: SAFE_ERRORS.createUncertain }),
        notice: SAFE_ERRORS.createUncertain });
      return false;
    }
    const plan = normalizePlan(planValue, preview.planId);
    const plansById = new Map(state.plans.map(summary => [summary.plan_id, summary]));
    plansById.set(preview.planId, { plan_id: preview.planId, revision: plan.revision });
    publish({ ...state, status: 'selection', plans: Array.from(plansById.values()),
      selectedPlan: plan, createPreview: null, creating: false, createOutcomeUncertain: false,
      createSaved: Object.freeze({ plan_id: plan.plan_id, revision: plan.revision }),
      error: null, notice: 'The plan and its first event were saved to your account.' });
    return true;
  }

  function notFound(error) {
    return Boolean(error && (error.status === 404 || error.code === 'not_found'));
  }

  async function reconcileCreate(operation, preview) {
    let existing;
    try {
      existing = await apiClient.readPlan(preview.planId,
        { from: preview.start, to: preview.end, signal: operation.signal });
    } catch (error) {
      if (!current(operation)) return 'stale';
      if (safeError(error).kind === 'auth') {
        publishFailure(operation, error, { plans: [], nextAfter: null });
        return 'stale';
      }
      if (notFound(error)) return 'absent';
      publish({ ...state, creating: false, createOutcomeUncertain: true,
        error: safeError(error), notice: SAFE_ERRORS.createUncertain });
      return 'uncertain';
    }
    if (!current(operation)) return 'stale';
    if (createPayloadMatches(existing, preview.planId, preview, preview.itemId)) {
      completeCreate(existing, preview);
      return 'saved';
    }
    createConflict();
    return 'conflict';
  }

  async function previewCreate(draft) {
    if (!apiClient || typeof apiClient.createPlan !== 'function' || typeof apiClient.readPlan !== 'function' ||
        destroyed || state.creating || state.createPreview || state.createOutcomeUncertain || state.addItemDraft || state.applying || state.undoApplying || state.undoPreview || state.undoOutcomeUncertain ||
        state.attachingOutfit || state.previewing || state.previewProposal || state.outfitPreview ||
        applyOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain) return false;
    let validated;
    try { validated = validatedCreateDraft(draft); }
    catch {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: SAFE_ERRORS.request }) });
      return false;
    }
    const operation = startOperation();
    publish({ ...state, error: null, createSaved: null });
    if (!await createSessionAvailable(operation)) { finish(operation); return false; }
    let planId, itemId;
    try {
      planId = newKey();
      itemId = newKey();
      if (!validId(planId) || !validId(itemId) || planId === itemId) throw new Error('Invalid generated ID');
    } catch {
      if (current(operation)) publish({ ...state, error: Object.freeze({ kind: 'request', message: SAFE_ERRORS.request }) });
      return false;
    } finally { finish(operation); }
    publish({ ...state, createPreview: Object.freeze({ planId, itemId, ...validated }),
      createOutcomeUncertain: false, createSaved: null, error: null,
      notice: 'Review this first event before creating the account plan.' });
    return true;
  }

  function cancelCreate() {
    if (destroyed || state.creating || state.createOutcomeUncertain || !state.createPreview) return false;
    publish({ ...state, createPreview: null, createSaved: null, error: null,
      notice: 'Plan creation canceled. No account plan was changed.' });
    return true;
  }

  async function confirmCreate({ confirmed } = {}) {
    if (confirmed !== true) {
      publish({ ...state, error: Object.freeze({ kind: 'consent', message: 'Confirm the first-event preview before creating the account plan.' }) });
      return false;
    }
    const preview = state.createPreview;
    if (!apiClient || typeof apiClient.createPlan !== 'function' || typeof apiClient.readPlan !== 'function' ||
        destroyed || !preview || state.creating || state.applying || state.undoApplying || state.undoPreview || state.undoOutcomeUncertain || state.attachingOutfit ||
        state.previewing || !createPayloadMatches({ plan_id: preview.planId, revision: 0,
          items: [{ id: preview.itemId, title: preview.title, kind: preview.kind, start: preview.start,
            end: preview.end, linked_to: null, fixed: preview.fixed }] }, preview.planId, preview, preview.itemId)) return false;
    const operation = startOperation();
    const wasUncertain = state.createOutcomeUncertain;
    publish({ ...state, error: null, creating: true });
    if (!await createSessionAvailable(operation)) { finish(operation); return false; }
    if (wasUncertain) {
      const reconciled = await reconcileCreate(operation, preview);
      if (reconciled !== 'absent') { finish(operation); return reconciled === 'saved'; }
      if (!current(operation)) { finish(operation); return false; }
      publish({ ...state, creating: true, createOutcomeUncertain: false, error: null });
    }
    const payload = { items: [{ id: preview.itemId, title: preview.title, kind: preview.kind,
      start: preview.start, end: preview.end, linked_to: null, fixed: preview.fixed }] };
    try {
      const created = await apiClient.createPlan(preview.planId, payload, { signal: operation.signal });
      if (!current(operation)) return false;
      return completeCreate(created, preview);
    } catch (error) {
      if (!current(operation)) return false;
      if (safeError(error).kind === 'auth') {
        publishFailure(operation, error, { plans: [], nextAfter: null });
        return false;
      }
      if (error && (error.status === 409 || error.code === 'plan_exists' || error.kind === 'conflict')) {
        const reconciled = await reconcileCreate(operation, preview);
        if (reconciled === 'saved') return true;
        if (reconciled === 'conflict') return false;
        if (reconciled === 'absent') return createConflict();
      }
      publish({ ...state, creating: false, createOutcomeUncertain: true,
        error: safeError(error), notice: SAFE_ERRORS.createUncertain });
      return false;
    } finally { finish(operation); }
  }

  async function loadMore() {
    if (!apiClient || destroyed || state.applying || state.undoApplying || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.mealPreview || mealOutcomeUncertain || state.previewing || state.previewProposal || state.undoPreview || state.outfitPreview || state.createPreview || state.creating || state.createOutcomeUncertain || applyOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain || !state.nextAfter || (state.status !== 'ready' && state.status !== 'empty' && state.status !== 'selection')) return false;
    const after = state.nextAfter;
    const priorPlans = state.plans;
    const selectedPlan = state.selectedPlan;
    const operation = startOperation();
    publish({ ...state, status: selectedPlan ? 'selection' : 'ready', error: null, loadingMore: true, selecting: false });
    try {
      const page = normalizePage(await apiClient.listPlans({ limit: PAGE_SIZE, after, signal: operation.signal }));
      if (!current(operation)) return false;
      const merged = new Map(priorPlans.map(plan => [plan.plan_id, plan]));
      for (const plan of page.plans) if (!merged.has(plan.plan_id)) merged.set(plan.plan_id, plan);
      const plans = Array.from(merged.values());
      publish({ status: selectedPlan ? 'selection' : (plans.length ? 'ready' : 'empty'), plans, nextAfter: page.nextAfter, selectedPlan, error: null, loadingMore: false, selecting: false });
      return true;
    } catch (error) {
      return publishFailure(operation, error, { plans: priorPlans, nextAfter: after, selectedPlan });
    } finally { finish(operation); }
  }

  async function loadHistoryMore() {
    const plan = state.selectedPlan;
    const before = state.historyNextBefore;
    if (!apiClient || typeof apiClient.readHistory !== 'function' || destroyed || !plan || before === null ||
        state.historyLoading || state.historyLoadingMore || state.selecting || state.applying || state.undoApplying ||
        state.previewing || state.previewProposal || state.undoPreview || state.outfitPreview || state.mealPreview ||
        state.mealLoading || state.attachingMeal || mealOutcomeUncertain || state.creating ||
        state.createPreview || state.createOutcomeUncertain || applyOutcomeUncertain || undoOutcomeUncertain) return false;
    const operation = startOperation();
    publish({ ...state, historyLoadingMore: true, historyError: null });
    const loaded = await requestHistory(operation, plan.plan_id, plan.revision, { before, append: true });
    finish(operation);
    return loaded;
  }

  async function selectPlan(planId, suppliedRange) {
    if (!apiClient || destroyed || state.applying || state.undoApplying || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.previewing || state.previewProposal || state.outfitPreview || state.mealPreview || state.createPreview || state.creating || state.createOutcomeUncertain || applyOutcomeUncertain || outfitOutcomeUncertain || mealOutcomeUncertain) return false;
    if (!validId(planId) || !state.plans.some(plan => plan.plan_id === planId)) return false;
    let range;
    try {
      const candidate = suppliedRange === undefined ? (getRange && getRange()) : suppliedRange;
      range = validatedRange(candidate);
    } catch (error) {
      publish({ ...state, status: 'error', error: Object.freeze({ kind: 'request', message: SAFE_ERRORS.request }), selecting: false, loadingMore: false });
      return false;
    }
    const operation = startOperation();
    pendingApplyKey = null;
    applyOutcomeUncertain = false;
    pendingUndoKey = null;
    undoOutcomeUncertain = false;
    pendingOutfitKey = null;
    outfitOutcomeUncertain = false;
    pendingMealKey = null;
    mealOutcomeUncertain = false;
    publish({ ...state, status: 'selection', selectedPlan: null, error: null, selecting: true, loadingMore: false,
      historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
      historyLoading: false, historyLoadingMore: false, historyError: null,
      undoSourceId: null, undoPreview: null, undoPreviewing: false, undoApplying: false,
      undoOutcomeUncertain: false,
      moveDraft: null, previewProposal: null, previewing: false, applying: false, applyOutcomeUncertain: false,
      addItemDraft: null,
      mealCandidates: null, mealPreview: null, mealLoading: false, attachingMeal: false, mealOutcomeUncertain: false });
    try {
      const plan = normalizePlan(await apiClient.readPlan(planId, { from: range.from, to: range.to, signal: operation.signal }), planId);
      if (!current(operation)) return false;
      publish({ ...state, status: 'selection', selectedPlan: plan, error: null, selecting: false, loadingMore: false,
        historyLoading: true, historyError: null });
      await requestHistory(operation, planId, plan.revision);
      return true;
    } catch (error) {
      return publishFailure(operation, error, { plans: state.plans, nextAfter: state.nextAfter });
    } finally { finish(operation); }
  }

  async function loadWardrobe() {
    if (!apiClient || typeof apiClient.getWardrobe !== 'function' || destroyed || state.applying || state.undoApplying || state.undoPreview || state.undoOutcomeUncertain || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.mealPreview || mealOutcomeUncertain || state.previewing || state.outfitLoading || state.outfitPreview || state.createPreview || state.creating || state.createOutcomeUncertain || applyOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain) return false;
    const operation = startOperation();
    pendingOutfitKey = null;
    outfitOutcomeUncertain = false;
    publish({ ...state, error: null, wardrobeStale: true, outfitLoading: true, outfitPreview: null });
    try {
      const wardrobe = normalizeWardrobe(await apiClient.getWardrobe({ signal: operation.signal }));
      if (!current(operation)) return false;
      publish({ ...state, wardrobe, wardrobeStale: false, outfitLoading: false, error: null,
        notice: `Loaded account wardrobe revision ${wardrobe.revision}.` });
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      if (safeError(error).kind === 'auth') return publishFailure(operation, error, { plans: [], nextAfter: null, wardrobe: null });
      const normalized = safeError(error);
      publish({ ...state, wardrobeStale: true, outfitLoading: false, error: normalized });
      return false;
    } finally { finish(operation); }
  }

  async function previewOutfit(itemId, outfitId, occasion) {
    const plan = state.selectedPlan, wardrobe = state.wardrobe;
    if (!apiClient || typeof apiClient.attachOutfit !== 'function' || destroyed || !plan || !wardrobe || state.wardrobeStale ||
        state.selecting || state.addItemDraft || state.previewing || state.applying || state.undoApplying || state.undoPreview || state.undoOutcomeUncertain || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.mealPreview || mealOutcomeUncertain || state.outfitLoading || state.outfitPreview || state.createPreview || state.creating || state.createOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain) return false;
    const item = plan.items.find(candidate => candidate.id === itemId);
    if (!item || !validId(itemId)) {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: 'Choose an event in the selected account plan.' }) });
      return false;
    }
    const snapshot = snapshotFromWardrobe(wardrobe, outfitId, occasion);
    if (!snapshot) {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: 'Choose an available outfit from the loaded account wardrobe for this occasion.' }) });
      return false;
    }
    try { pendingOutfitKey = makeConfirmationKey(newKey); }
    catch (error) {
      publish({ ...state, error: safeError(error) });
      return false;
    }
    outfitOutcomeUncertain = false;
    publish({ ...state, error: null, outfitPreview: Object.freeze({ itemId, planRevision: plan.revision,
      wardrobeRevision: wardrobe.revision, snapshot }), notice: null });
    return true;
  }

  function cancelOutfitPreview() {
    if (destroyed || state.attachingOutfit || outfitOutcomeUncertain || !state.outfitPreview) return false;
    pendingOutfitKey = null;
    publish({ ...state, outfitPreview: null, error: null, notice: 'Outfit preview canceled. The account plan was not changed.' });
    return true;
  }

  async function confirmOutfit({ confirmed } = {}) {
    if (confirmed !== true) {
      publish({ ...state, error: Object.freeze({ kind: 'consent', message: 'Confirm the outfit preview before saving it to the account plan.' }) });
      return false;
    }
    const preview = state.outfitPreview, plan = state.selectedPlan, wardrobe = state.wardrobe;
    if (!apiClient || typeof apiClient.attachOutfit !== 'function' || destroyed || !preview || !plan || !wardrobe || !pendingOutfitKey ||
        state.attachingOutfit || state.attachingMeal || state.mealLoading || state.mealPreview || mealOutcomeUncertain || state.outfitLoading || state.wardrobeStale || preview.planRevision !== plan.revision || preview.wardrobeRevision !== wardrobe.revision) return false;
    const operation = startOperation();
    const key = pendingOutfitKey;
    publish({ ...state, error: null, attachingOutfit: true, outfitOutcomeUncertain: false });
    try {
      const result = await apiClient.attachOutfit(plan.plan_id, preview.itemId,
        { outfit_id: preview.snapshot.outfit_id, occasion: preview.snapshot.occasion }, {
          confirmed: true, expectedPlanRevision: preview.planRevision,
          expectedWardrobeRevision: preview.wardrobeRevision, idempotencyKey: key, signal: operation.signal,
        });
      if (!current(operation)) return false;
      if (!isRecord(result) || result.plan_id !== plan.plan_id || result.item_id !== preview.itemId ||
          !Number.isSafeInteger(result.applied_revision) || result.applied_revision <= preview.planRevision ||
          JSON.stringify(normalizeOutfitSnapshot(result.snapshot)) !== JSON.stringify(preview.snapshot)) {
        throw Object.assign(new Error('Invalid outfit attachment result.'), { kind: 'response' });
      }
      pendingOutfitKey = null;
      outfitOutcomeUncertain = false;
      publish({ ...state, selectedPlan: null, outfitPreview: null, attachingOutfit: false,
        outfitOutcomeUncertain: false, selecting: true, outfitLoading: true, status: 'selection' });
      // Re-read both account-owned resources after the confirmed write.
      try {
        const range = validatedRange(getRange && getRange());
        const [freshPlan, freshWardrobe] = await Promise.all([
          apiClient.readPlan(plan.plan_id, { from: range.from, to: range.to, signal: operation.signal }),
          apiClient.getWardrobe({ signal: operation.signal }),
        ]);
        if (!current(operation)) return true;
        publish({ ...state, status: 'selection', selectedPlan: normalizePlan(freshPlan, plan.plan_id),
          wardrobe: normalizeWardrobe(freshWardrobe), wardrobeStale: false, selecting: false, outfitLoading: false,
          notice: 'Outfit attached to the account plan. The latest plan and wardrobe were reloaded.', error: null });
      } catch (readError) {
        if (!current(operation)) return true;
        const normalized = safeError(readError);
        if (normalized.kind === 'auth') publishFailure(operation, readError, { plans: [], nextAfter: null });
        else publish({ ...state, status: 'error', selectedPlan: null, wardrobeStale: true,
          selecting: false, outfitLoading: false, error: Object.freeze({ kind: 'response', message: SAFE_ERRORS.outfitSavedReload }),
          notice: SAFE_ERRORS.outfitSavedReload });
      }
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      const normalized = safeError(error);
      if (normalized.kind === 'conflict') {
        pendingOutfitKey = null;
        outfitOutcomeUncertain = false;
        publish({ ...state, selectedPlan: null, outfitPreview: null, attachingOutfit: false,
          selecting: true, outfitLoading: true, wardrobeStale: true,
          error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        // A conflict is a changed-before-confirmation outcome: reload current data,
        // but discard the reviewed snapshot/key and require another preview.
        try {
          const range = validatedRange(getRange && getRange());
          const [freshPlan, freshWardrobe] = await Promise.all([
            apiClient.readPlan(plan.plan_id, { from: range.from, to: range.to, signal: operation.signal }),
            apiClient.getWardrobe({ signal: operation.signal }),
          ]);
          if (current(operation)) publish({ ...state, status: 'selection', selectedPlan: normalizePlan(freshPlan, plan.plan_id),
            wardrobe: normalizeWardrobe(freshWardrobe), wardrobeStale: false, selecting: false, outfitLoading: false,
            error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        } catch (readError) { if (current(operation)) publishFailure(operation, readError, { plans: state.plans, nextAfter: state.nextAfter }); }
        return false;
      }
      if (normalized.kind === 'auth') {
        pendingOutfitKey = null; outfitOutcomeUncertain = false;
        return publishFailure(operation, error, { plans: [], nextAfter: null, wardrobe: null });
      }
      outfitOutcomeUncertain = true;
      publish({ ...state, attachingOutfit: false, outfitOutcomeUncertain: true, error: normalized,
        notice: 'The save result is uncertain. Retry the same confirmation to safely learn its outcome.' });
      return false;
    } finally { finish(operation); }
  }

  async function loadMealCandidates(itemId) {
    const plan = state.selectedPlan;
    if (!apiClient || typeof apiClient.getPantry !== 'function' || typeof apiClient.getPreferences !== 'function' ||
        typeof apiClient.getRecipes !== 'function' || typeof apiClient.getMealCandidates !== 'function' ||
        destroyed || !plan || state.addItemDraft || state.selecting || state.previewing || state.previewProposal || state.applying ||
        state.undoApplying || state.undoPreview || state.attachingOutfit || state.outfitPreview ||
        state.attachingMeal || state.mealLoading || state.mealPreview || state.createPreview || state.creating ||
        state.createOutcomeUncertain || applyOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain || mealOutcomeUncertain) return false;
    const item = plan.items.find(candidate => candidate.id === itemId);
    if (!item || item.kind !== 'meal' || !validId(itemId)) {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: 'Choose a meal event in the selected account plan.' }) });
      return false;
    }
    const operation = startOperation();
    pendingMealKey = null;
    mealOutcomeUncertain = false;
    publish({ ...state, error: null, mealLoading: true, mealCandidates: null, mealPreview: null, notice: null });
    try {
      const [pantry, preferences, recipes] = await Promise.all([
        apiClient.getPantry({ signal: operation.signal }),
        apiClient.getPreferences({ signal: operation.signal }),
        apiClient.getRecipes({ signal: operation.signal }),
      ]);
      if (!current(operation) || state.selectedPlan?.plan_id !== plan.plan_id || state.selectedPlan?.revision !== plan.revision) return false;
      if (!isRecord(pantry) || !Number.isSafeInteger(pantry.revision) || pantry.revision < 0 || !Array.isArray(pantry.ingredients) ||
          !isRecord(preferences) || !Number.isSafeInteger(preferences.revision) || preferences.revision < 0 ||
          !isRecord(recipes) || !Number.isSafeInteger(recipes.revision) || recipes.revision < 0 || !Array.isArray(recipes.recipes)) {
        throw Object.assign(new Error('Invalid loaded meal context.'), { kind: 'response' });
      }
      const revisions = Object.freeze({ pantryRevision: pantry.revision, preferencesRevision: preferences.revision,
        recipeRevision: recipes.revision });
      const result = normalizeMealCandidates(await apiClient.getMealCandidates({ ...revisions, signal: operation.signal }), revisions);
      if (!current(operation) || state.selectedPlan?.plan_id !== plan.plan_id || state.selectedPlan?.revision !== plan.revision) return false;
      const mealCandidates = Object.freeze({ itemId, planId: plan.plan_id, planRevision: plan.revision,
        ...revisions, recipeSourceRevision: result.recipe_source_revision,
        type: result.type, question: result.question || null, candidates: result.candidates });
      publish({ ...state, mealLoading: false, mealCandidates, error: null,
        notice: result.type === 'clarification' ? 'No eligible recipe was returned. Review the account meal details before trying again.' : 'Choose one eligible recipe to review its account-plan preview.' });
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      if (safeError(error).kind === 'auth') return publishFailure(operation, error, { plans: [], nextAfter: null });
      const normalized = safeError(error);
      publish({ ...state, mealLoading: false, mealCandidates: null, mealPreview: null,
        error: normalized, notice: null });
      return false;
    } finally { finish(operation); }
  }

  function previewMeal(itemId, recipeId) {
    const plan = state.selectedPlan, candidates = state.mealCandidates;
    if (!apiClient || typeof apiClient.attachMeal !== 'function' || destroyed || !plan || !candidates ||
        candidates.type !== 'recommendations' || candidates.itemId !== itemId || candidates.planId !== plan.plan_id ||
        candidates.planRevision !== plan.revision || state.addItemDraft || state.selecting || state.previewing || state.previewProposal ||
        state.applying || state.undoApplying || state.undoPreview || state.attachingOutfit || state.outfitPreview ||
        state.attachingMeal || state.mealLoading || state.mealPreview || state.createPreview || state.creating ||
        state.createOutcomeUncertain || applyOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain || mealOutcomeUncertain) return false;
    const item = plan.items.find(candidate => candidate.id === itemId);
    const snapshot = candidates.candidates.find(candidate => candidate.recipe_id === recipeId);
    if (!item || item.kind !== 'meal' || !snapshot) {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: 'Choose one of the eligible recipes shown for this meal event.' }) });
      return false;
    }
    try { pendingMealKey = makeConfirmationKey(newKey); }
    catch (error) {
      publish({ ...state, error: safeError(error) });
      return false;
    }
    mealOutcomeUncertain = false;
    publish({ ...state, mealPreview: Object.freeze({ itemId, planId: plan.plan_id, planRevision: plan.revision,
      pantryRevision: candidates.pantryRevision, preferencesRevision: candidates.preferencesRevision,
      recipeRevision: candidates.recipeRevision, recipeSourceRevision: candidates.recipeSourceRevision,
      snapshot }), error: null, notice: 'Review this exact recipe snapshot. Nothing is saved until you confirm.' });
    return true;
  }

  function cancelMealPreview() {
    if (destroyed || state.attachingMeal || mealOutcomeUncertain || !state.mealPreview) return false;
    pendingMealKey = null;
    publish({ ...state, mealPreview: null, error: null,
      notice: 'Meal preview canceled. The account plan was not changed.' });
    return true;
  }

  async function confirmMeal({ confirmed } = {}) {
    if (confirmed !== true) {
      publish({ ...state, error: Object.freeze({ kind: 'consent', message: 'Confirm the meal preview before saving it to the account plan.' }) });
      return false;
    }
    const preview = state.mealPreview, plan = state.selectedPlan;
    if (!apiClient || typeof apiClient.attachMeal !== 'function' || destroyed || !preview || !plan || !pendingMealKey ||
        state.attachingMeal || state.mealLoading || state.selecting || preview.planId !== plan.plan_id ||
        preview.planRevision !== plan.revision || !state.mealCandidates || state.mealCandidates.itemId !== preview.itemId ||
        state.mealCandidates.planRevision !== preview.planRevision || state.mealCandidates.pantryRevision !== preview.pantryRevision ||
        state.mealCandidates.preferencesRevision !== preview.preferencesRevision || state.mealCandidates.recipeRevision !== preview.recipeRevision) return false;
    const item = plan.items.find(candidate => candidate.id === preview.itemId);
    if (!item || item.kind !== 'meal' || !state.mealCandidates.candidates.some(candidate =>
      JSON.stringify(candidate) === JSON.stringify(preview.snapshot))) return false;
    const operation = startOperation();
    const key = pendingMealKey;
    publish({ ...state, error: null, attachingMeal: true, mealOutcomeUncertain: false });
    try {
      const result = await apiClient.attachMeal(plan.plan_id, preview.itemId, {
        recipeId: preview.snapshot.recipe_id, expectedPlanRevision: preview.planRevision,
        pantryRevision: preview.pantryRevision, preferencesRevision: preview.preferencesRevision,
        recipeRevision: preview.recipeRevision, confirmed: true, idempotencyKey: key, signal: operation.signal,
      });
      if (!current(operation)) return false;
      const snapshot = normalizeMealSnapshot(result?.snapshot);
      if (!isRecord(result) || result.plan_id !== plan.plan_id || result.item_id !== preview.itemId ||
          !Number.isSafeInteger(result.applied_revision) || result.applied_revision <= preview.planRevision ||
          JSON.stringify(snapshot) !== JSON.stringify(preview.snapshot)) {
        throw Object.assign(new Error('Invalid meal attachment result.'), { kind: 'response' });
      }
      pendingMealKey = null;
      mealOutcomeUncertain = false;
      publish({ ...state, selectedPlan: null, mealCandidates: null, mealPreview: null,
        attachingMeal: false, mealLoading: false, mealOutcomeUncertain: false,
        selecting: true, status: 'selection', error: null, notice: null });
      try {
        const range = validatedRange(getRange && getRange());
        const freshPlan = normalizePlan(await apiClient.readPlan(plan.plan_id,
          { from: range.from, to: range.to, signal: operation.signal }), plan.plan_id);
        const freshItem = freshPlan.items.find(candidate => candidate.id === preview.itemId);
        if (freshPlan.revision !== result.applied_revision || !freshItem ||
            JSON.stringify(freshItem.meal_snapshot) !== JSON.stringify(snapshot)) {
          throw Object.assign(new Error('The saved meal could not be verified in the reloaded plan.'), { kind: 'response' });
        }
        const plans = state.plans.map(summary => summary.plan_id === freshPlan.plan_id
          ? Object.freeze({ plan_id: summary.plan_id, revision: freshPlan.revision }) : summary);
        publish({ ...freshPlanState(freshPlan, { notice: 'Meal attached to the account plan. The exact saved snapshot and latest history were reloaded.' }),
          plans, historyLoading: true });
        await requestHistory(operation, freshPlan.plan_id, freshPlan.revision);
      } catch (readError) {
        if (!current(operation)) return true;
        if (safeError(readError).kind === 'auth') publishFailure(operation, readError, { plans: [], nextAfter: null });
        else publish({ ...state, status: 'error', selectedPlan: null, mealCandidates: null, mealPreview: null,
          selecting: false, error: Object.freeze({ kind: 'response', message: SAFE_ERRORS.mealSavedReload }),
          notice: SAFE_ERRORS.mealSavedReload });
      }
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      const normalized = safeError(error);
      if (normalized.kind === 'conflict') {
        pendingMealKey = null;
        mealOutcomeUncertain = false;
        publish({ ...state, selectedPlan: null, mealCandidates: null, mealPreview: null,
          attachingMeal: false, mealOutcomeUncertain: false, selecting: true,
          error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        await refreshSelected(operation, plan.plan_id, { error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }),
          notice: 'Meal context changed. The plan was reloaded; reload meal context and review a fresh candidate.' });
        return false;
      }
      if (normalized.kind === 'auth') {
        pendingMealKey = null;
        mealOutcomeUncertain = false;
        return publishFailure(operation, error, { plans: [], nextAfter: null });
      }
      mealOutcomeUncertain = true;
      publish({ ...state, attachingMeal: false, mealOutcomeUncertain: true, error: normalized,
        notice: 'The save result is uncertain. Retry this same confirmation to safely check its outcome.' });
      return false;
    } finally { finish(operation); }
  }

  async function previewMove(itemId, newStart) {
    const plan = state.selectedPlan;
    if (!apiClient || destroyed || state.selecting || state.addItemDraft || state.previewing || state.applying || state.undoApplying || state.undoPreview || state.undoOutcomeUncertain || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.mealPreview || mealOutcomeUncertain || !plan || state.previewProposal || state.outfitPreview || state.createPreview || state.creating || state.createOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain) return false;
    if (!validId(itemId) || !validRfc3339(newStart)) {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: SAFE_ERRORS.request }) });
      return false;
    }
    const item = plan.items.find(candidate => candidate.id === itemId);
    if (!item || item.fixed || item.linked_to !== null) {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: 'Choose an available plan item that can be moved on its own.' }) });
      return false;
    }
    const operation = startOperation();
    const moveDraft = Object.freeze({ itemId, newStart });
    publish({ ...state, status: 'selection', error: null, moveDraft, previewProposal: null, previewing: true,
      applying: false, applyOutcomeUncertain: false, selecting: false, loadingMore: false });
    try {
      const proposal = normalizeProposal(await apiClient.previewMove(plan.plan_id, {
        type: 'move_item', item_id: itemId, new_start: newStart,
      }, { signal: operation.signal }), plan, itemId, newStart);
      if (!current(operation)) return false;
      pendingApplyKey = makeConfirmationKey(newKey);
      applyOutcomeUncertain = false;
      publish({ ...state, previewing: false, previewProposal: proposal, error: null, applyOutcomeUncertain: false });
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      if (safeError(error).kind === 'conflict') {
        pendingApplyKey = null;
        applyOutcomeUncertain = false;
        await refreshSelected(operation, plan.plan_id, { error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        return false;
      }
      publish({ ...state, previewing: false, error: safeError(error) });
      return false;
    } finally { finish(operation); }
  }

  async function previewAddItem(draft) {
    const plan = state.selectedPlan;
    if (!apiClient || typeof apiClient.previewAddItem !== 'function' || destroyed || !plan ||
        state.selecting || state.previewing || state.applying || state.undoApplying || state.undoPreview ||
        state.attachingOutfit || state.attachingMeal || state.mealLoading || state.mealPreview ||
        state.previewProposal || state.outfitPreview || state.createPreview || state.creating ||
        state.createOutcomeUncertain || state.historyLoading || state.historyLoadingMore ||
        applyOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain || mealOutcomeUncertain) return false;
    let validated, range;
    try {
      validated = validatedCreateDraft(draft);
      range = validatedRange(getRange && getRange());
      if (Date.parse(validated.start) < Date.parse(range.from) || Date.parse(validated.end) > Date.parse(range.to)) {
        throw new TypeError('Keep the new event inside the currently displayed week.');
      }
    } catch (error) {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: error?.message || SAFE_ERRORS.request }) });
      return false;
    }
    const previous = state.addItemDraft;
    let itemId;
    try {
      const matches = previous && previous.title === validated.title && previous.kind === validated.kind &&
        previous.start === validated.start && previous.end === validated.end && previous.fixed === validated.fixed;
      itemId = matches ? previous.id : newKey();
      if (!validId(itemId)) throw new Error('Invalid event identifier');
    } catch {
      publish({ ...state, error: Object.freeze({ kind: 'request', message: 'A secure event identifier could not be created.' }) });
      return false;
    }
    const item = Object.freeze({ id: itemId, ...validated, linked_to: null });
    const operation = startOperation();
    publish({ ...state, status: 'selection', error: null, notice: null, addItemDraft: item,
      moveDraft: null, previewProposal: null, previewing: true, applying: false, applyOutcomeUncertain: false });
    try {
      const response = await apiClient.previewAddItem(plan.plan_id, plan.revision, item, { signal: operation.signal });
      if (!current(operation)) return false;
      const proposal = normalizeAddItemProposal(response, plan, item);
      pendingApplyKey = makeConfirmationKey(newKey);
      applyOutcomeUncertain = false;
      publish({ ...state, previewing: false, addItemDraft: item, previewProposal: proposal,
        error: null, notice: 'Review the server-validated event. Nothing is saved until you confirm.' });
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      if (safeError(error).kind === 'conflict') {
        pendingApplyKey = null;
        applyOutcomeUncertain = false;
        publish({ ...state, addItemDraft: null, previewProposal: null, previewing: false,
          error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.addItemConflict }) });
        await refreshSelected(operation, plan.plan_id, { error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.addItemConflict }),
          notice: 'The plan changed; its latest version was reloaded. Review it before adding the event again.' });
        return false;
      }
      publish({ ...state, previewing: false, addItemDraft: item, previewProposal: null, error: safeError(error) });
      return false;
    } finally { finish(operation); }
  }

  async function refreshSelected(operation, planId, { error = null, notice = null } = {}) {
    if (!validId(planId)) return false;
    let range;
    try {
      const candidate = getRange && getRange();
      range = validatedRange(candidate);
    } catch {
      if (current(operation)) publish({ ...state, status: 'error', selectedPlan: null, error: Object.freeze({ kind: 'request', message: SAFE_ERRORS.request }), selecting: false, previewing: false, applying: false });
      return false;
    }
    pendingMealKey = null;
    mealOutcomeUncertain = false;
    if (current(operation)) publish({ ...state, status: 'selection', selectedPlan: null, selecting: true, previewing: false, applying: false,
      addItemDraft: null, mealCandidates: null, mealPreview: null, mealLoading: false, attachingMeal: false, mealOutcomeUncertain: false });
    try {
      const plan = normalizePlan(await apiClient.readPlan(planId, { from: range.from, to: range.to, signal: operation.signal }), planId);
      if (!current(operation)) return false;
      pendingApplyKey = null;
      applyOutcomeUncertain = false;
      pendingUndoKey = null;
      undoOutcomeUncertain = false;
      publish(freshPlanState(plan, { error, notice }));
      publish({ ...state, historyLoading: true });
      await requestHistory(operation, planId, plan.revision);
      return true;
    } catch (readError) {
      if (!current(operation)) return false;
      if (notice) {
        pendingApplyKey = null;
        applyOutcomeUncertain = false;
        pendingUndoKey = null;
        undoOutcomeUncertain = false;
        const normalized = safeError(readError);
        const undoReload = /^Undo saved/.test(notice || '');
        const addItemReload = /^Event added/.test(notice || '');
        const message = normalized.kind === 'auth'
          ? (undoReload ? 'Undo was saved to your account, but sign-in ended before the latest plan and history could be reloaded. Sign in again to verify; the undo will not be applied again.'
            : addItemReload ? 'The event was added to your account plan, but sign-in ended before the latest plan could be reloaded. Sign in again to verify; it will not be added again.'
              : SAFE_ERRORS.savedReloadAuth)
          : (undoReload ? SAFE_ERRORS.undoSavedReload : addItemReload ? SAFE_ERRORS.addItemSavedReload : SAFE_ERRORS.savedReload);
        if (normalized.kind === 'auth') {
          publish({
            status: 'unauthenticated', plans: [], nextAfter: null, selectedPlan: null,
            historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
            historyLoading: false, historyLoadingMore: false, historyError: null,
            undoSourceId: null, undoPreview: null, undoPreviewing: false, undoApplying: false, undoOutcomeUncertain: false,
            moveDraft: null, previewProposal: null, previewing: false, applying: false,
            applyOutcomeUncertain: false, addItemDraft: null, error: Object.freeze({ kind: 'auth', message }), notice: message,
            loadingMore: false, selecting: false,
          });
        } else {
          publish({
            ...state, status: 'error', selectedPlan: null, moveDraft: null, previewProposal: null,
            addItemDraft: null,
            historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
            historyLoading: false, historyLoadingMore: false, historyError: null,
            undoSourceId: null, undoPreview: null, undoPreviewing: false, undoApplying: false, undoOutcomeUncertain: false,
            previewing: false, applying: false, applyOutcomeUncertain: false,
            error: Object.freeze({ kind: 'response', message }), notice: message,
            loadingMore: false, selecting: false,
          });
        }
        return false;
      }
      return publishFailure(operation, readError, { ...state, plans: state.plans, nextAfter: state.nextAfter });
    }
  }

  async function previewUndo(sourceProposalId) {
    const plan = state.selectedPlan;
    const latest = state.historyEntries[0];
    if (!apiClient || typeof apiClient.previewUndo !== 'function' || destroyed || !plan || !latest ||
        !validId(sourceProposalId) || latest.proposal_id !== sourceProposalId || latest.undoable !== true ||
        state.historyRevision !== plan.revision || state.historyLoading || state.historyLoadingMore ||
        state.selecting || state.applying || state.undoApplying || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.mealPreview || state.previewing ||
        state.previewProposal || state.undoPreview || state.outfitPreview || state.createPreview || state.creating ||
        applyOutcomeUncertain || undoOutcomeUncertain || outfitOutcomeUncertain || mealOutcomeUncertain) return false;
    const operation = startOperation();
    publish({ ...state, undoSourceId: sourceProposalId, undoPreview: null, undoPreviewing: true, error: null, notice: null });
    try {
      const proposal = normalizeUndoProposal(await apiClient.previewUndo(plan.plan_id, { signal: operation.signal }), plan);
      if (!current(operation)) return false;
      // The endpoint always derives the inverse of the latest committed change.
      // Bind its returned proposal to the exact history row and revision that
      // the user selected; never trust a client-provided inverse as authority.
      if (state.historyRevision !== plan.revision || state.historyEntries[0]?.proposal_id !== sourceProposalId ||
          !state.historyEntries[0]?.undoable || proposal.base_revision !== plan.revision) {
        throw Object.assign(new Error('The selected plan changed before it could be previewed.'), { kind: 'conflict' });
      }
      pendingUndoKey = makeConfirmationKey(newKey);
      undoOutcomeUncertain = false;
      publish({ ...state, undoPreviewing: false, undoPreview: proposal, undoOutcomeUncertain: false, error: null });
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      const normalized = safeError(error);
      if (normalized.kind === 'conflict') {
        pendingUndoKey = null;
        undoOutcomeUncertain = false;
        publish({ ...state, undoSourceId: null, undoPreview: null, undoPreviewing: false,
          historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
          historyLoading: false, historyLoadingMore: false, historyError: null,
          error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        await refreshSelected(operation, plan.plan_id, { error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        return false;
      }
      publish({ ...state, undoPreviewing: false, undoPreview: null, error: normalized });
      return false;
    } finally { finish(operation); }
  }

  function cancelUndoPreview() {
    if (destroyed || state.undoApplying || state.undoPreviewing || undoOutcomeUncertain || !state.undoPreview) return false;
    pendingUndoKey = null;
    publish({ ...state, undoSourceId: null, undoPreview: null, error: null,
      notice: 'Undo preview canceled. The saved account plan was not changed.' });
    return true;
  }

  async function confirmUndo({ confirmed } = {}) {
    if (confirmed !== true) {
      publish({ ...state, error: Object.freeze({ kind: 'consent', message: 'Confirm the undo preview before applying it.' }) });
      return false;
    }
    const proposal = state.undoPreview;
    const plan = state.selectedPlan;
    if (!apiClient || typeof apiClient.applyProposal !== 'function' || destroyed || state.undoApplying ||
        state.undoPreviewing || state.attachingMeal || state.mealLoading || state.mealPreview || mealOutcomeUncertain || !proposal || !plan || !pendingUndoKey) return false;
    const latest = state.historyEntries[0];
    if (proposal.plan_id !== plan.plan_id || proposal.base_revision !== plan.revision ||
        state.historyRevision !== plan.revision || latest?.proposal_id !== state.undoSourceId || !latest?.undoable) {
      const operation = startOperation();
      pendingUndoKey = null;
      undoOutcomeUncertain = false;
      publish({ ...state, undoSourceId: null, undoPreview: null, undoApplying: false,
        undoOutcomeUncertain: false, historyEntries: Object.freeze([]), historyRevision: null,
        historyNextBefore: null, error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
      await refreshSelected(operation, plan.plan_id, { error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
      finish(operation);
      return false;
    }
    const operation = startOperation();
    const key = pendingUndoKey;
    publish({ ...state, error: null, undoApplying: true, undoOutcomeUncertain: false });
    try {
      const applied = await apiClient.applyProposal(plan.plan_id, proposal.proposal_id, {
        confirmed: true, idempotencyKey: key, signal: operation.signal,
      });
      if (!current(operation)) return false;
      if (!isRecord(applied) || applied.plan_id !== plan.plan_id || applied.proposal_id !== proposal.proposal_id ||
          !Number.isSafeInteger(applied.applied_revision) || applied.applied_revision <= proposal.base_revision) {
        throw Object.assign(new Error('Invalid undo apply response.'), { kind: 'response' });
      }
      pendingUndoKey = null;
      undoOutcomeUncertain = false;
      publish({ ...state, selectedPlan: null, undoSourceId: null, undoPreview: null, undoApplying: false,
        selecting: true, status: 'selection', error: null, undoOutcomeUncertain: false });
      await refreshSelected(operation, plan.plan_id, { notice: 'Undo saved to your account and the latest plan and history were reloaded.' });
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      const normalized = safeError(error);
      if (normalized.kind === 'conflict') {
        pendingUndoKey = null;
        undoOutcomeUncertain = false;
        publish({ ...state, selectedPlan: null, undoSourceId: null, undoPreview: null,
          undoApplying: false, undoOutcomeUncertain: false,
          historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
          error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        await refreshSelected(operation, plan.plan_id, { error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        return false;
      }
      if (normalized.kind === 'auth') {
        pendingUndoKey = null;
        undoOutcomeUncertain = false;
        return publishFailure(operation, error, { plans: [], nextAfter: null });
      }
      undoOutcomeUncertain = true;
      publish({ ...state, undoApplying: false, undoOutcomeUncertain: true, error: normalized,
        notice: 'The undo result is uncertain. Retry the same confirmation to safely check its outcome.' });
      return false;
    } finally { finish(operation); }
  }

  function cancelProposal() {
    if (destroyed || state.applying || state.undoApplying || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.previewing || mealOutcomeUncertain) return false;
    // After an uncertain apply the same proposal/key must be replayed to learn
    // the original result. Do not discard that recovery handle accidentally.
    if (applyOutcomeUncertain) return false;
    pendingApplyKey = null;
    applyOutcomeUncertain = false;
    const adding = !!state.addItemDraft;
    publish({ ...state, previewProposal: null, moveDraft: null, addItemDraft: null, error: null,
      applyOutcomeUncertain: false,
      notice: adding ? 'Event addition canceled. The saved account plan was not changed.' : state.notice });
    return true;
  }

  async function confirmProposal({ confirmed } = {}) {
    if (confirmed !== true) {
      publish({ ...state, error: Object.freeze({ kind: 'consent', message: SAFE_ERRORS.consent }) });
      return false;
    }
    if (!apiClient || destroyed || state.applying || state.undoApplying || state.undoPreview || state.undoOutcomeUncertain || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.mealPreview || mealOutcomeUncertain || state.previewing || state.outfitPreview || !state.previewProposal
        || !state.selectedPlan || !pendingApplyKey) return false;
    const proposal = state.previewProposal;
    const planId = state.selectedPlan.plan_id;
    const addItemDraft = state.addItemDraft;
    if (proposal.plan_id !== planId || proposal.base_revision !== state.selectedPlan.revision) {
      pendingApplyKey = null;
      applyOutcomeUncertain = false;
      publish({ ...state, previewProposal: null, moveDraft: null, addItemDraft: null,
        error: Object.freeze({ kind: 'conflict', message: addItemDraft ? SAFE_ERRORS.addItemConflict : SAFE_ERRORS.conflict }) });
      return false;
    }
    const operation = startOperation();
    const key = pendingApplyKey;
    const wasUncertain = applyOutcomeUncertain;
    publish({ ...state, error: null, applying: true, applyOutcomeUncertain: false });
    try {
      if (addItemDraft && wasUncertain) {
        const range = validatedRange(getRange && getRange());
        const latest = normalizePlan(await apiClient.readPlan(planId,
          { from: range.from, to: range.to, signal: operation.signal }), planId);
        if (!current(operation)) return false;
        const expected = normalizePlan({ plan_id: planId, revision: proposal.base_revision,
          items: [addItemDraft] }, planId).items[0];
        const observed = latest.items.find(item => item.id === addItemDraft.id);
        if (observed) {
          if (latest.revision <= proposal.base_revision || JSON.stringify(observed) !== JSON.stringify(expected)) {
            throw Object.assign(new Error('The plan changed before the event save could be reconciled.'), { kind: 'conflict' });
          }
          pendingApplyKey = null;
          applyOutcomeUncertain = false;
          publish({ ...state, selectedPlan: null, previewProposal: null, moveDraft: null, addItemDraft: null,
            applying: false, selecting: true, status: 'selection', error: null });
          await refreshSelected(operation, planId, { notice: 'Event added to your account plan and the latest plan and history were reloaded.' });
          return true;
        }
        if (latest.revision !== proposal.base_revision) {
          throw Object.assign(new Error('The plan changed before the event save could be retried.'), { kind: 'conflict' });
        }
      }
      const applied = await apiClient.applyProposal(planId, proposal.proposal_id, {
        confirmed: true, idempotencyKey: key, signal: operation.signal,
      });
      if (!current(operation)) return false;
      if (!isRecord(applied) || applied.plan_id !== planId || applied.proposal_id !== proposal.proposal_id
          || !Number.isSafeInteger(applied.applied_revision) || applied.applied_revision <= proposal.base_revision) {
        throw Object.assign(new Error('Invalid apply response.'), { kind: 'response' });
      }
      // A successful idempotent apply consumes this in-memory recovery key. The
      // selected plan is cleared while the post-apply read is in flight so stale
      // before-images cannot be mistaken for the saved account state.
      pendingApplyKey = null;
      applyOutcomeUncertain = false;
      publish({ ...state, selectedPlan: null, previewProposal: null, moveDraft: null, addItemDraft: null, applying: false,
        selecting: true, status: 'selection', error: null, applyOutcomeUncertain: false });
      await refreshSelected(operation, planId, { notice: addItemDraft
        ? 'Event added to your account plan and the latest plan and history were reloaded.'
        : 'Move saved to your account and the latest plan was reloaded.' });
      // The apply response is authoritative even if the follow-up view refresh
      // fails; callers must not retry the mutation as though it were unsaved.
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      const normalized = safeError(error);
      if (normalized.kind === 'conflict') {
        pendingApplyKey = null;
        applyOutcomeUncertain = false;
        const message = addItemDraft ? SAFE_ERRORS.addItemConflict : SAFE_ERRORS.conflict;
        publish({ ...state, selectedPlan: null, previewProposal: null, moveDraft: null, addItemDraft: null, applying: false,
          selecting: true, error: Object.freeze({ kind: 'conflict', message }) });
        await refreshSelected(operation, planId, { error: Object.freeze({ kind: 'conflict', message }),
          notice: addItemDraft ? 'The plan changed; its latest version was reloaded. Review it before adding the event again.' : null });
        return false;
      }
      if (normalized.kind === 'auth') {
        pendingApplyKey = null;
        applyOutcomeUncertain = false;
        return publishFailure(operation, error, { plans: [], nextAfter: null });
      }
      // Network/response failures can happen after the server committed. Keep
      // the same proposal and idempotency key so a retry returns its outcome.
      applyOutcomeUncertain = true;
      publish({ ...state, applying: false, applyOutcomeUncertain: true, error: normalized,
        notice: addItemDraft ? SAFE_ERRORS.addItemUncertain : state.notice });
      return false;
    } finally { finish(operation); }
  }

  function clearSelection() {
    if (destroyed || state.applying || state.undoApplying || state.attachingOutfit || state.attachingMeal || state.mealLoading || state.previewing || state.creating || state.createOutcomeUncertain || applyOutcomeUncertain || outfitOutcomeUncertain || mealOutcomeUncertain) return false;
    if (activeController) activeController.abort();
    activeController = null;
    generation++;
    pendingApplyKey = null;
    pendingUndoKey = null;
    pendingOutfitKey = null;
    undoOutcomeUncertain = false;
    pendingMealKey = null;
    mealOutcomeUncertain = false;
    publish({ ...state, status: state.plans.length ? 'ready' : 'empty', selectedPlan: null, error: null, selecting: false, loadingMore: false,
      historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
      historyLoading: false, historyLoadingMore: false, historyError: null,
      undoSourceId: null, undoPreview: null, undoPreviewing: false, undoApplying: false, undoOutcomeUncertain: false,
      moveDraft: null, previewProposal: null, previewing: false, applying: false,
      addItemDraft: null,
      mealCandidates: null, mealPreview: null, mealLoading: false, attachingMeal: false, mealOutcomeUncertain: false,
      outfitPreview: null, outfitLoading: false, attachingOutfit: false, outfitOutcomeUncertain: false,
      applyOutcomeUncertain: false, createPreview: null, createOutcomeUncertain: false, createSaved: null });
    return true;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    pendingApplyKey = null;
    applyOutcomeUncertain = false;
    pendingUndoKey = null;
    undoOutcomeUncertain = false;
    pendingOutfitKey = null;
    outfitOutcomeUncertain = false;
    pendingMealKey = null;
    mealOutcomeUncertain = false;
    generation++;
    if (activeController) activeController.abort();
    activeController = null;
    state = Object.freeze({
      status: 'unauthenticated', plans: Object.freeze([]), nextAfter: null, selectedPlan: null,
      historyEntries: Object.freeze([]), historyRevision: null, historyNextBefore: null,
      historyLoading: false, historyLoadingMore: false, historyError: null,
      undoSourceId: null, undoPreview: null, undoPreviewing: false, undoApplying: false, undoOutcomeUncertain: false,
      wardrobe: null, wardrobeStale: false, error: Object.freeze({ kind: 'auth', message: SAFE_ERRORS.auth }),
      loadingMore: false, selecting: false, moveDraft: null, previewProposal: null, previewing: false,
      applying: false, applyOutcomeUncertain: false, addItemDraft: null, createPreview: null, creating: false,
      createOutcomeUncertain: false, createSaved: null, notice: null, outfitPreview: null,
      outfitLoading: false, attachingOutfit: false, outfitOutcomeUncertain: false,
      mealCandidates: null, mealPreview: null, mealLoading: false, attachingMeal: false, mealOutcomeUncertain: false,
    });
  }

  if (!apiClient) {
    state = Object.freeze({ ...state, status: 'unconfigured' });
    if (onState) { try { onState(state); } catch { /* Ignore view errors. */ } }
  } else if (onState) {
    try { onState(state); } catch { /* Ignore view errors. */ }
  }

  return Object.freeze({ getState: () => state, refresh, loadMore, loadHistoryMore, selectPlan, previewCreate, cancelCreate, confirmCreate, previewMove, previewAddItem, cancelProposal, confirmProposal,
    previewUndo, cancelUndoPreview, confirmUndo,
    loadWardrobe, previewOutfit, cancelOutfitPreview, confirmOutfit,
    loadMealCandidates, previewMeal, cancelMealPreview, confirmMeal, clearSelection, destroy });
}

const OwnedPlanBrowser = Object.freeze({ createController });
if (typeof module !== 'undefined' && module.exports) module.exports = OwnedPlanBrowser;
if (typeof globalThis !== 'undefined') globalThis.LifePlannerOwnedPlanBrowser = OwnedPlanBrowser;
})();
