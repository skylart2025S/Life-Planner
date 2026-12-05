(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LifePlannerPreferences = api;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => api.initialize(), { once: true });
    else api.initialize();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FIELDS = Object.freeze({ meal: ['allergies', 'dietary_restrictions', 'avoided_ingredients', 'preferred_cuisines'],
    wardrobe: ['preferred_colors', 'preferred_styles'] });
  function emptyPreferences() {
    return { revision: 0, meal: Object.fromEntries(FIELDS.meal.map(field => [field, []])),
      wardrobe: Object.fromEntries(FIELDS.wardrobe.map(field => [field, []])) };
  }
  function copyPreferences(value) {
    return { revision: value.revision, meal: Object.fromEntries(FIELDS.meal.map(field => [field, [...value.meal[field]]])),
      wardrobe: Object.fromEntries(FIELDS.wardrobe.map(field => [field, [...value.wardrobe[field]]])) };
  }
  function createController({ apiClient = null, onState = () => {} } = {}) {
    let dead = false, generation = 0, activeAbort = null;
    let state = { connected: !!apiClient, busy: false, preferences: null, stale: false, error: null, notice: apiClient ? '' : 'Sign-in is not configured here. No account request has been made.' };
    function publish(next) { if (!dead) { state = next; onState(state); } }
    function begin() { activeAbort?.abort(); activeAbort = new AbortController(); return { generation: ++generation, signal: activeAbort.signal }; }
    function current(op) { return !dead && op.generation === generation && !op.signal.aborted; }
    function fail(op, error) {
      if (!current(op)) return false;
      const unauthorized = error?.status === 401 || error?.kind === 'auth';
      const conflict = error?.status === 409 || error?.code === 'preferences_conflict';
      publish({ ...state, connected: unauthorized ? false : state.connected, busy: false,
        preferences: unauthorized ? null : state.preferences, stale: unauthorized || conflict || state.stale,
        error: error?.message || 'Account preferences could not be loaded.',
        notice: conflict ? 'Account preferences changed. Reload them before saving again.' :
          unauthorized ? 'Sign-in is unavailable. Account preferences were cleared from this page.' : null });
      return false;
    }
    async function load() {
      if (dead || !apiClient || state.busy) return false;
      const op = begin(); publish({ ...state, busy: true, error: null, notice: 'Loading account preferences…' });
      try {
        const preferences = await apiClient.getPreferences({ signal: op.signal });
        if (!current(op)) return false;
        publish({ ...state, busy: false, preferences: copyPreferences(preferences), stale: false, error: null,
          notice: `Account preferences loaded · revision ${preferences.revision}.` });
        return true;
      } catch (error) { return fail(op, error); }
    }
    async function save(candidate) {
      const currentPreferences = state.preferences;
      if (dead || !apiClient || !currentPreferences || state.busy || state.stale) return false;
      const op = begin(); publish({ ...state, busy: true, error: null, notice: 'Saving confirmed account preferences…' });
      try {
        const saved = await apiClient.putPreferences(candidate, { expectedRevision: currentPreferences.revision, signal: op.signal });
        if (!current(op)) return false;
        publish({ ...state, busy: false, preferences: copyPreferences(saved), stale: false, error: null,
          notice: `Account preferences saved · revision ${saved.revision}.` });
        return true;
      } catch (error) { return fail(op, error); }
    }
    function destroy() {
      if (dead) return;
      dead = true; generation++; activeAbort?.abort();
      state = { connected: false, busy: false, preferences: null, stale: false, error: null,
        notice: 'Sign-in is unavailable. Account preferences were cleared from this page.' };
      onState(state);
    }
    return Object.freeze({ getState: () => state, load, save, destroy });
  }

  function initialize() {
    const panel = document.getElementById('account-panel');
    if (!panel || panel.dataset.initialized) return;
    panel.dataset.initialized = 'true';
    const $ = id => document.getElementById(id);
    const availability = $('availability'), loadButton = $('load'), reloadButton = $('reload');
    const editor = $('editor'), status = $('status'), error = $('error'), validation = $('validation');
    const dialog = $('review-dialog'), reviewList = $('review-list');
    const keys = [...FIELDS.meal, ...FIELDS.wardrobe];
    let controller = null, renderedPreferences = null, pendingCandidate = null;
    const emptyDraft = () => Object.fromEntries(keys.map(key => [key, []]));
    function clearDraft() { for (const key of keys) $({ allergies: 'allergies', dietary_restrictions: 'dietary-restrictions',
      avoided_ingredients: 'avoided-ingredients', preferred_cuisines: 'preferred-cuisines', preferred_colors: 'preferred-colors',
      preferred_styles: 'preferred-styles' }[key]).value = ''; }
    function setDraft(preferences) {
      const ids = { allergies: 'allergies', dietary_restrictions: 'dietary-restrictions', avoided_ingredients: 'avoided-ingredients',
        preferred_cuisines: 'preferred-cuisines', preferred_colors: 'preferred-colors', preferred_styles: 'preferred-styles' };
      for (const key of keys) $(ids[key]).value = preferences[key === 'preferred_colors' || key === 'preferred_styles' ? 'wardrobe' : 'meal'][key].join('\n');
    }
    function draftFromForm() {
      const draft = emptyDraft();
      const ids = { allergies: 'allergies', dietary_restrictions: 'dietary-restrictions', avoided_ingredients: 'avoided-ingredients',
        preferred_cuisines: 'preferred-cuisines', preferred_colors: 'preferred-colors', preferred_styles: 'preferred-styles' };
      for (const key of keys) {
        const values = $(ids[key]).value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
        if (values.length > 50 || values.some(value => value.length > 100 || value.includes('\0'))) {
          throw new Error('Each preference must be 1–100 characters, with no more than 50 entries in a list.');
        }
        draft[key] = values;
      }
      return { meal: Object.fromEntries(FIELDS.meal.map(key => [key, draft[key]])),
        wardrobe: Object.fromEntries(FIELDS.wardrobe.map(key => [key, draft[key]])) };
    }
    function render(state) {
      availability.hidden = state.connected;
      if (!state.connected) availability.textContent = state.notice || 'Sign-in is unavailable. Account preferences were cleared from this page.';
      panel.hidden = !state.connected;
      status.textContent = state.notice || '';
      error.hidden = !state.error; error.textContent = state.error || '';
      if (!state.preferences && renderedPreferences !== null) { clearDraft(); renderedPreferences = null; }
      loadButton.disabled = state.busy;
      loadButton.hidden = !!state.preferences;
      reloadButton.hidden = !state.stale;
      reloadButton.disabled = state.busy;
      editor.hidden = !state.preferences;
      editor.querySelectorAll('textarea, #review').forEach(control => { control.disabled = state.busy || state.stale; });
      if (state.preferences && state.preferences !== renderedPreferences) {
        setDraft(state.preferences); renderedPreferences = state.preferences;
      }
    }
    function connect() {
      controller?.destroy(); controller = null; renderedPreferences = null; clearDraft(); editor.hidden = true; status.textContent = ''; error.hidden = true; validation.textContent = '';
      pendingCandidate = null;
      if (dialog.open) dialog.close();
      const session = window.LifePlannerSessionProvider;
      const api = window.LifePlannerApiClient;
      if (!session || typeof session.getAccessToken !== 'function' || !api || typeof api.createApiClient !== 'function') {
        availability.hidden = false; availability.textContent = 'Sign-in is not configured here. No account request has been made.';
        panel.hidden = true;
        return;
      }
      try {
        const client = api.createApiClient({ getAccessToken: () => session.getAccessToken(),
          baseUrl: typeof session.apiBaseUrl === 'string' ? session.apiBaseUrl : '/' });
        controller = createController({ apiClient: client, onState: render });
        render(controller.getState());
      } catch {
        availability.hidden = false; availability.textContent = 'Sign-in could not be connected. No account request has been made.';
        panel.hidden = true;
      }
    }
    loadButton.addEventListener('click', () => controller?.load().catch(() => {}));
    reloadButton.addEventListener('click', () => controller?.load().then(ok => { if (ok) setDraft(controller.getState().preferences); }).catch(() => {}));
    editor.addEventListener('submit', event => {
      event.preventDefault(); validation.textContent = '';
      if (!controller?.getState().preferences || controller.getState().stale) return;
      let candidate;
      try { candidate = draftFromForm(); }
      catch (failure) { validation.textContent = failure.message; return; }
      reviewList.replaceChildren();
      const labels = { allergies: 'Allergies', dietary_restrictions: 'Dietary restrictions', avoided_ingredients: 'Ingredients to avoid',
        preferred_cuisines: 'Preferred cuisines', preferred_colors: 'Preferred colors', preferred_styles: 'Preferred styles' };
      for (const key of keys) {
        const li = document.createElement('li');
        const values = candidate.meal[key] || candidate.wardrobe[key];
        li.textContent = `${labels[key]}: ${values.length ? values.join(', ') : 'None'}`;
        reviewList.append(li);
      }
      pendingCandidate = candidate;
      dialog.showModal();
    });
    $('cancel-review').addEventListener('click', () => { pendingCandidate = null; dialog.close(); });
    dialog.addEventListener('close', () => {
      // A close event can be queued until after a fast reopen. Never let that
      // earlier event discard the candidate from the currently open review.
      if (!dialog.open) pendingCandidate = null;
    });
    $('confirm-save').addEventListener('click', async () => {
      const candidate = pendingCandidate;
      pendingCandidate = null;
      dialog.close();
      if (candidate) await controller?.save(candidate);
    });
    window.addEventListener('lifeplanner:session-changed', connect);
    connect();
  }

  return Object.freeze({ createController, initialize, copyPreferences });
});
