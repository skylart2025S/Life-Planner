(function () {
'use strict';

// Read-only controller for browsing plans already owned by the signed-in account.
// Authentication and token refresh belong to the injected API client and caller.
const PAGE_SIZE = 20;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const SAFE_ERRORS = Object.freeze({
  auth: 'Sign in to view your saved plans.',
  network: 'Could not reach the saved-plans service. Try again.',
  http: 'Could not load that saved plan. Try again.',
  response: 'The saved-plans service returned an unexpected response.',
  request: 'The saved-plan request was not valid.',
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

function createController({ apiClient, getRange, onState } = {}) {
  if (apiClient != null && (!isRecord(apiClient) || typeof apiClient.listPlans !== 'function' || typeof apiClient.readPlan !== 'function')) {
    throw new TypeError('apiClient must be an already-constructed read-capable API client.');
  }
  if (getRange !== undefined && typeof getRange !== 'function') throw new TypeError('getRange must be a function.');
  if (onState !== undefined && typeof onState !== 'function') throw new TypeError('onState must be a function.');

  let destroyed = false;
  let generation = 0;
  let activeController = null;
  let state = Object.freeze({
    status: apiClient ? 'idle' : 'unconfigured',
    plans: Object.freeze([]),
    nextAfter: null,
    selectedPlan: null,
    error: null,
    loadingMore: false,
    selecting: false,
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
    publish({
      ...prior,
      status: normalized.kind === 'auth' ? 'unauthenticated' : 'error',
      selectedPlan: null,
      error: normalized,
      loadingMore: false,
      selecting: false,
    });
    return false;
  }

  async function refresh() {
    if (!apiClient || destroyed) return false;
    const operation = startOperation();
    publish({ ...state, status: 'loading', plans: [], nextAfter: null, selectedPlan: null, error: null, loadingMore: false, selecting: false });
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
    if (!apiClient || destroyed || !state.nextAfter || (state.status !== 'ready' && state.status !== 'empty' && state.status !== 'selection')) return false;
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
    if (!apiClient || destroyed) return false;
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
    publish({ ...state, status: 'selection', selectedPlan: null, error: null, selecting: true, loadingMore: false });
    try {
      const plan = normalizePlan(await apiClient.readPlan(planId, { from: range.from, to: range.to, signal: operation.signal }), planId);
      if (!current(operation)) return false;
      publish({ ...state, status: 'selection', selectedPlan: plan, error: null, selecting: false, loadingMore: false });
      return true;
    } catch (error) {
      return publishFailure(operation, error, { plans: state.plans, nextAfter: state.nextAfter });
    } finally { finish(operation); }
  }

  function clearSelection() {
    if (destroyed) return;
    if (activeController) activeController.abort();
    activeController = null;
    generation++;
    publish({ ...state, status: state.plans.length ? 'ready' : 'empty', selectedPlan: null, error: null, selecting: false, loadingMore: false });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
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

  return Object.freeze({ getState: () => state, refresh, loadMore, selectPlan, clearSelection, destroy });
}

const OwnedPlanBrowser = Object.freeze({ createController });
if (typeof module !== 'undefined' && module.exports) module.exports = OwnedPlanBrowser;
if (typeof globalThis !== 'undefined') globalThis.LifePlannerOwnedPlanBrowser = OwnedPlanBrowser;
})();
