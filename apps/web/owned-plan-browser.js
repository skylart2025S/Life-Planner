(function () {
'use strict';

// Browser/controller for plans already owned by the signed-in account, including
// server-backed previews and explicitly confirmed moves. Authentication and token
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

function safeError(error) {
  if (error && error.kind === 'auth') return Object.freeze({ kind: 'auth', message: SAFE_ERRORS.auth });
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
    });
  });
  return Object.freeze({ plan_id: plan.plan_id, revision: plan.revision, items: Object.freeze(items) });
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

function makeConfirmationKey(createKey) {
  let key;
  try { key = createKey(); } catch { key = null; }
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) {
    throw Object.assign(new Error('Secure confirmation is unavailable in this browser.'), { kind: 'request' });
  }
  return key;
}

function createController({ apiClient, getRange, onState, createIdempotencyKey } = {}) {
  if (apiClient != null && (!isRecord(apiClient) || typeof apiClient.listPlans !== 'function' || typeof apiClient.readPlan !== 'function')) {
    throw new TypeError('apiClient must be an already-constructed read-capable API client.');
  }
  if (getRange !== undefined && typeof getRange !== 'function') throw new TypeError('getRange must be a function.');
  if (onState !== undefined && typeof onState !== 'function') throw new TypeError('onState must be a function.');
  if (createIdempotencyKey !== undefined && typeof createIdempotencyKey !== 'function') throw new TypeError('createIdempotencyKey must be a function.');
  const newKey = createIdempotencyKey || (() => {
    if (typeof globalThis.crypto?.randomUUID !== 'function') throw new Error('Secure random identifiers are unavailable.');
    return globalThis.crypto.randomUUID();
  });

  let destroyed = false;
  let generation = 0;
  let activeController = null;
  let pendingApplyKey = null;
  let applyOutcomeUncertain = false;
  let state = Object.freeze({
    status: apiClient ? 'idle' : 'unconfigured',
    plans: Object.freeze([]),
    nextAfter: null,
    selectedPlan: null,
    error: null,
    loadingMore: false,
    selecting: false,
    moveDraft: null,
    previewProposal: null,
    previewing: false,
    applying: false,
    applyOutcomeUncertain: false,
    notice: null,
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
      publish({
        status: 'unauthenticated', plans: [], nextAfter: null, selectedPlan: null,
        moveDraft: null, previewProposal: null, previewing: false, applying: false,
        applyOutcomeUncertain: false, error: normalized, loadingMore: false, selecting: false,
      });
      return false;
    }
    publish({
      ...prior,
      status: normalized.kind === 'auth' ? 'unauthenticated' : 'error',
      selectedPlan: null,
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
      error,
      notice,
      selecting: false,
      loadingMore: false,
      previewing: false,
      applying: false,
      applyOutcomeUncertain: false,
      moveDraft: null,
      previewProposal: null,
    };
  }

  async function refresh() {
    if (!apiClient || destroyed || state.applying || state.previewing || state.previewProposal || applyOutcomeUncertain) return false;
    const operation = startOperation();
    pendingApplyKey = null;
    applyOutcomeUncertain = false;
    publish({ ...state, status: 'loading', plans: [], nextAfter: null, selectedPlan: null, error: null, loadingMore: false, selecting: false,
      moveDraft: null, previewProposal: null, previewing: false, applying: false, applyOutcomeUncertain: false });
    try {
      const page = normalizePage(await apiClient.listPlans({ limit: PAGE_SIZE, after: undefined, signal: operation.signal }));
      if (!current(operation)) return false;
      publish({ status: page.plans.length ? 'ready' : 'empty', plans: page.plans, nextAfter: page.nextAfter, selectedPlan: null, error: null, loadingMore: false, selecting: false });
      return true;
    } catch (error) {
      return publishFailure(operation, error, { plans: [], nextAfter: null });
    } finally { finish(operation); }
  }

  async function loadMore() {
    if (!apiClient || destroyed || state.applying || state.previewing || state.previewProposal || !state.nextAfter || (state.status !== 'ready' && state.status !== 'empty' && state.status !== 'selection')) return false;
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

  async function selectPlan(planId, suppliedRange) {
    if (!apiClient || destroyed || state.applying || state.previewing || state.previewProposal || applyOutcomeUncertain) return false;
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
    publish({ ...state, status: 'selection', selectedPlan: null, error: null, selecting: true, loadingMore: false,
      moveDraft: null, previewProposal: null, previewing: false, applying: false, applyOutcomeUncertain: false });
    try {
      const plan = normalizePlan(await apiClient.readPlan(planId, { from: range.from, to: range.to, signal: operation.signal }), planId);
      if (!current(operation)) return false;
      publish({ ...state, status: 'selection', selectedPlan: plan, error: null, selecting: false, loadingMore: false });
      return true;
    } catch (error) {
      return publishFailure(operation, error, { plans: state.plans, nextAfter: state.nextAfter });
    } finally { finish(operation); }
  }

  async function previewMove(itemId, newStart) {
    const plan = state.selectedPlan;
    if (!apiClient || destroyed || state.selecting || state.previewing || state.applying || !plan || state.previewProposal) return false;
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
    if (current(operation)) publish({ ...state, status: 'selection', selectedPlan: null, selecting: true, previewing: false, applying: false });
    try {
      const plan = normalizePlan(await apiClient.readPlan(planId, { from: range.from, to: range.to, signal: operation.signal }), planId);
      if (!current(operation)) return false;
      pendingApplyKey = null;
      applyOutcomeUncertain = false;
      publish(freshPlanState(plan, { error, notice }));
      return true;
    } catch (readError) {
      if (!current(operation)) return false;
      if (notice) {
        pendingApplyKey = null;
        applyOutcomeUncertain = false;
        const normalized = safeError(readError);
        const message = normalized.kind === 'auth' ? SAFE_ERRORS.savedReloadAuth : SAFE_ERRORS.savedReload;
        if (normalized.kind === 'auth') {
          publish({
            status: 'unauthenticated', plans: [], nextAfter: null, selectedPlan: null,
            moveDraft: null, previewProposal: null, previewing: false, applying: false,
            applyOutcomeUncertain: false, error: Object.freeze({ kind: 'auth', message }), notice: message,
            loadingMore: false, selecting: false,
          });
        } else {
          publish({
            ...state, status: 'error', selectedPlan: null, moveDraft: null, previewProposal: null,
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

  function cancelProposal() {
    if (destroyed || state.applying || state.previewing) return false;
    // After an uncertain apply the same proposal/key must be replayed to learn
    // the original result. Do not discard that recovery handle accidentally.
    if (applyOutcomeUncertain) return false;
    pendingApplyKey = null;
    applyOutcomeUncertain = false;
    publish({ ...state, previewProposal: null, moveDraft: null, error: null, applyOutcomeUncertain: false });
    return true;
  }

  async function confirmProposal({ confirmed } = {}) {
    if (confirmed !== true) {
      publish({ ...state, error: Object.freeze({ kind: 'consent', message: SAFE_ERRORS.consent }) });
      return false;
    }
    if (!apiClient || destroyed || state.applying || state.previewing || !state.previewProposal
        || !state.selectedPlan || !pendingApplyKey) return false;
    const proposal = state.previewProposal;
    const planId = state.selectedPlan.plan_id;
    if (proposal.plan_id !== planId || proposal.base_revision !== state.selectedPlan.revision) {
      pendingApplyKey = null;
      applyOutcomeUncertain = false;
      publish({ ...state, previewProposal: null, moveDraft: null, error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
      return false;
    }
    const operation = startOperation();
    const key = pendingApplyKey;
    publish({ ...state, error: null, applying: true, applyOutcomeUncertain: false });
    try {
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
      publish({ ...state, selectedPlan: null, previewProposal: null, moveDraft: null, applying: false,
        selecting: true, status: 'selection', error: null, applyOutcomeUncertain: false });
      await refreshSelected(operation, planId, { notice: 'Move saved to your account and the latest plan was reloaded.' });
      // The apply response is authoritative even if the follow-up view refresh
      // fails; callers must not retry the mutation as though it were unsaved.
      return true;
    } catch (error) {
      if (!current(operation)) return false;
      const normalized = safeError(error);
      if (normalized.kind === 'conflict') {
        pendingApplyKey = null;
        applyOutcomeUncertain = false;
        publish({ ...state, selectedPlan: null, previewProposal: null, moveDraft: null, applying: false,
          selecting: true, error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
        await refreshSelected(operation, planId, { error: Object.freeze({ kind: 'conflict', message: SAFE_ERRORS.conflict }) });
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
      publish({ ...state, applying: false, applyOutcomeUncertain: true, error: normalized });
      return false;
    } finally { finish(operation); }
  }

  function clearSelection() {
    if (destroyed || state.applying || state.previewing || applyOutcomeUncertain) return false;
    if (activeController) activeController.abort();
    activeController = null;
    generation++;
    if (!applyOutcomeUncertain) pendingApplyKey = null;
    publish({ ...state, status: state.plans.length ? 'ready' : 'empty', selectedPlan: null, error: null, selecting: false, loadingMore: false,
      moveDraft: null, previewProposal: applyOutcomeUncertain ? state.previewProposal : null, previewing: false, applying: false,
      applyOutcomeUncertain });
    return true;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    pendingApplyKey = null;
    applyOutcomeUncertain = false;
    generation++;
    if (activeController) activeController.abort();
    activeController = null;
  }

  if (!apiClient) {
    state = Object.freeze({ ...state, status: 'unconfigured' });
    if (onState) { try { onState(state); } catch { /* Ignore view errors. */ } }
  } else if (onState) {
    try { onState(state); } catch { /* Ignore view errors. */ }
  }

  return Object.freeze({ getState: () => state, refresh, loadMore, selectPlan, previewMove, cancelProposal, confirmProposal, clearSelection, destroy });
}

const OwnedPlanBrowser = Object.freeze({ createController });
if (typeof module !== 'undefined' && module.exports) module.exports = OwnedPlanBrowser;
if (typeof globalThis !== 'undefined') globalThis.LifePlannerOwnedPlanBrowser = OwnedPlanBrowser;
})();
