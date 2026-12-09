(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LifePlannerPantry = api;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => api.initialize(), { once: true });
    else api.initialize();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_INGREDIENTS = 50;
  const MAX_NAME_LENGTH = 100;
  const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

  function copyIngredients(value) {
    if (!Array.isArray(value) || value.length > MAX_INGREDIENTS) {
      throw new Error('The account pantry response is not valid. Reload it before continuing.');
    }
    const ids = new Set();
    return value.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          Object.keys(item).sort().join('|') !== 'id|name' ||
          typeof item.id !== 'string' || !ID_PATTERN.test(item.id) || ids.has(item.id) ||
          typeof item.name !== 'string' || !validName(item.name)) {
        throw new Error('The account pantry response is not valid. Reload it before continuing.');
      }
      ids.add(item.id);
      return { id: item.id, name: item.name };
    });
  }

  function validName(value) {
    if (typeof value !== 'string' || value.length < 1 || value.length > MAX_NAME_LENGTH || value !== value.trim() ||
        /[\u0000-\u001f\u007f-\u009f]/.test(value) || !value.trim()) return false;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
        index++;
      } else if (code >= 0xdc00 && code <= 0xdfff) return false;
    }
    return true;
  }

  function validateSnapshot(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join('|') !== 'ingredients|revision' ||
        !Number.isSafeInteger(value.revision) || value.revision < 0 || value.revision >= Number.MAX_SAFE_INTEGER) {
      throw new Error('The account pantry response is not valid. Reload it before continuing.');
    }
    return { revision: value.revision, ingredients: copyIngredients(value.ingredients) };
  }

  function makeId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function createController({ apiClient = null, getAccessToken = null, idFactory = makeId, onState = () => {} } = {}) {
    let dead = false;
    let generation = 0;
    let activeAbort = null;
    let state = {
      connected: !!apiClient && typeof getAccessToken === 'function',
      busy: false,
      snapshot: null,
      draft: [],
      preview: null,
      stale: false,
      error: null,
      notice: apiClient && typeof getAccessToken === 'function'
        ? 'Account pantry is separate from this device. Choose Load to retrieve it.'
        : 'Sign-in is not configured here. No account request has been made.',
    };

    function publish(next) {
      if (dead) return;
      state = next;
      onState(state);
    }

    function begin() {
      activeAbort?.abort();
      activeAbort = new AbortController();
      return { generation: ++generation, signal: activeAbort.signal };
    }

    function current(operation) {
      return !dead && operation.generation === generation && !operation.signal.aborted;
    }

    function clearPrivate({ connected = state.connected, notice, error = null } = {}) {
      publish({ connected, busy: false, snapshot: null, draft: [], preview: null, stale: false, error,
        notice: notice || 'Account pantry data was cleared from this page.' });
    }

    async function freshSession(operation) {
      let token;
      try { token = await getAccessToken(); }
      catch { throw Object.assign(new Error('Sign in again to use the account pantry.'), { kind: 'auth' }); }
      if (!current(operation)) return false;
      // The value is checked and immediately discarded; only the API client may use it for a request.
      if (typeof token !== 'string' || !token.trim()) {
        throw Object.assign(new Error('Sign in again to use the account pantry.'), { kind: 'auth' });
      }
      return true;
    }

    function fail(operation, error, action) {
      if (!current(operation)) return false;
      if (error?.status === 401 || error?.kind === 'auth') {
        generation++;
        activeAbort?.abort();
        clearPrivate({ connected: false, notice: 'Your sign-in session ended. Account pantry data was cleared from this page.' });
        return false;
      }
      if (error?.status === 409 || error?.code === 'pantry_conflict') {
        publish({ ...state, busy: false, stale: true, preview: null, error: null,
          notice: 'The account pantry changed elsewhere. Reload it before editing or saving again.' });
        return false;
      }
      if (error instanceof Error && /response is not valid/.test(error.message)) {
        publish({ ...state, busy: false, stale: true, preview: null, error: 'The account pantry response was invalid. Reload it before continuing.',
          notice: 'Saving is paused until a fresh account pantry is loaded.' });
        return false;
      }
      const message = action === 'load'
        ? 'The account pantry could not be loaded. Try again.'
        : 'The account pantry could not be saved. Your confirmed preview remains available to retry or cancel.';
      publish({ ...state, busy: false, error: message, notice: null });
      return false;
    }

    async function load() {
      if (dead || !state.connected || !apiClient || state.busy) return false;
      const operation = begin();
      publish({ ...state, busy: true, error: null, notice: 'Loading the account pantry…' });
      try {
        if (!await freshSession(operation)) return false;
        const response = await apiClient.getPantry({ signal: operation.signal });
        if (!current(operation)) return false;
        const snapshot = validateSnapshot(response);
        publish({ ...state, busy: false, snapshot, draft: copyIngredients(snapshot.ingredients), preview: null,
          stale: false, error: null, notice: `Account pantry loaded · revision ${snapshot.revision}.` });
        return true;
      } catch (error) {
        return fail(operation, error, 'load');
      }
    }

    function setDraft(ingredients) {
      if (dead || !state.connected || !state.snapshot || state.busy || state.stale) return false;
      try {
        const draft = copyIngredients(ingredients);
        const names = new Set();
        for (const ingredient of draft) {
          const key = ingredient.name.normalize('NFKC').replace(/\s+/g, ' ').toLocaleLowerCase('und');
          if (names.has(key)) throw new Error('Use a different name for each pantry item.');
          names.add(key);
        }
        publish({ ...state, draft, preview: null, error: null, notice: 'Draft updated. Review it before saving.' });
        return true;
      } catch (error) {
        publish({ ...state, error: error.message || 'Check the pantry item names and try again.', preview: null, notice: null });
        return false;
      }
    }

    function addIngredient(name) {
      if (state.draft.length >= MAX_INGREDIENTS) {
        publish({ ...state, error: `The account pantry limit is ${MAX_INGREDIENTS} items.`, preview: null, notice: null });
        return false;
      }
      if (!validName(name)) {
        publish({ ...state, error: 'Enter a name of 1–100 characters without leading/trailing spaces or control characters.', preview: null, notice: null });
        return false;
      }
      return setDraft([...state.draft, { id: idFactory(), name }]);
    }

    function preview() {
      if (dead || !state.connected || !state.snapshot || state.busy || state.stale) return false;
      try {
        const ingredients = copyIngredients(state.draft);
        const names = new Set();
        for (const ingredient of ingredients) {
          const key = ingredient.name.normalize('NFKC').replace(/\s+/g, ' ').toLocaleLowerCase('und');
          if (names.has(key)) throw new Error('Use a different name for each pantry item.');
          names.add(key);
        }
        const frozenItems = ingredients.map(item => Object.freeze({ ...item }));
        const candidate = Object.freeze({ expectedRevision: state.snapshot.revision, ingredients: Object.freeze(frozenItems) });
        publish({ ...state, preview: candidate, error: null, notice: 'Review every account pantry item before confirming the save.' });
        return true;
      } catch (error) {
        publish({ ...state, preview: null, error: error.message || 'Check the pantry items and try again.', notice: null });
        return false;
      }
    }

    function cancelPreview() {
      if (dead || state.busy || !state.preview) return false;
      publish({ ...state, preview: null, error: null, notice: 'Preview canceled. The account pantry was not changed.' });
      return true;
    }

    async function confirmSave({ confirmed } = {}) {
      if (dead || confirmed !== true || !state.connected || !state.snapshot || !state.preview || state.busy || state.stale) return false;
      const candidate = state.preview;
      if (candidate.expectedRevision !== state.snapshot.revision) return false;
      const operation = begin();
      publish({ ...state, busy: true, error: null, notice: 'Saving the confirmed account pantry…' });
      try {
        if (!await freshSession(operation)) return false;
        const response = await apiClient.putPantry(candidate.expectedRevision,
          candidate.ingredients.map(item => ({ ...item })), { signal: operation.signal });
        if (!current(operation)) return false;
        const saved = validateSnapshot(response);
        if (saved.revision <= candidate.expectedRevision || JSON.stringify(saved.ingredients) !== JSON.stringify(candidate.ingredients)) {
          throw new Error('The saved account pantry response is not valid.');
        }
        publish({ ...state, busy: false, snapshot: saved, draft: copyIngredients(saved.ingredients), preview: null,
          stale: false, error: null, notice: `Account pantry saved · revision ${saved.revision}.` });
        return true;
      } catch (error) {
        return fail(operation, error, 'save');
      }
    }

    function destroy() {
      if (dead) return;
      dead = true;
      generation++;
      activeAbort?.abort();
      state = { connected: false, busy: false, snapshot: null, draft: [], preview: null, stale: false,
        error: null, notice: 'Sign-in is unavailable. Account pantry data was cleared from this page.' };
      onState(state);
    }

    return Object.freeze({ getState: () => state, load, setDraft, addIngredient, preview, cancelPreview, confirmSave, destroy });
  }

  function initialize() {
    const panel = document.getElementById('account-panel');
    if (!panel || panel.dataset.initialized) return;
    panel.dataset.initialized = 'true';
    const $ = id => document.getElementById(id);
    const availability = $('availability');
    const loadButton = $('load');
    const reloadButton = $('reload');
    const editor = $('editor');
    const status = $('status');
    const error = $('error');
    const validation = $('validation');
    const list = $('ingredient-list');
    const dialog = $('review-dialog');
    const reviewList = $('review-list');
    let controller = null;
    let renderedSnapshot = null;

    function clearForm() {
      $('ingredient-name').value = '';
      list.replaceChildren();
      reviewList.replaceChildren();
      validation.textContent = '';
      if (dialog.open) dialog.close();
      renderedSnapshot = null;
    }

    function renderIngredients(state) {
      list.replaceChildren();
      if (!state.snapshot) return;
      for (const [index, ingredient] of state.draft.entries()) {
        const row = document.createElement('li');
        const label = document.createElement('label');
        const input = document.createElement('input');
        const remove = document.createElement('button');
        const inputId = `ingredient-${index}`;
        label.htmlFor = inputId;
        label.textContent = `Pantry item ${index + 1}`;
        input.id = inputId;
        input.type = 'text';
        input.maxLength = MAX_NAME_LENGTH;
        input.value = ingredient.name;
        input.autocomplete = 'off';
        input.disabled = state.busy || state.stale || !!state.preview;
        input.addEventListener('change', () => {
          const next = controller.getState().draft.map(item => ({ ...item }));
          next[index] = { ...next[index], name: input.value.trim() };
          controller.setDraft(next);
        });
        remove.type = 'button';
        remove.textContent = `Remove ${ingredient.name}`;
        remove.disabled = state.busy || state.stale || !!state.preview;
        remove.addEventListener('click', () => {
          const next = controller.getState().draft.filter((_, itemIndex) => itemIndex !== index);
          controller.setDraft(next);
        });
        row.append(label, input, remove);
        list.append(row);
      }
    }

    function render(state) {
      availability.hidden = state.connected;
      if (!state.connected) availability.textContent = state.notice || 'Sign-in is not configured here. No account request has been made.';
      panel.hidden = !state.connected;
      status.textContent = state.notice || '';
      error.hidden = !state.error;
      error.textContent = state.error || '';
      if (!state.snapshot && renderedSnapshot !== null) clearForm();
      loadButton.hidden = !!state.snapshot;
      loadButton.disabled = state.busy || !state.connected;
      reloadButton.hidden = !state.stale;
      reloadButton.disabled = state.busy || !state.connected;
      editor.hidden = !state.snapshot;
      const locked = state.busy || state.stale || !state.connected || !!state.preview;
      editor.querySelectorAll('input, button').forEach(control => { control.disabled = locked; });
      $('review').disabled = state.busy || state.stale || !state.connected || !state.snapshot;
      $('ingredient-name').disabled = state.busy || state.stale || !!state.preview || !state.connected || !state.snapshot || state.draft.length >= MAX_INGREDIENTS;
      if (state.snapshot && state.snapshot !== renderedSnapshot) renderedSnapshot = state.snapshot;
      renderIngredients(state);
      if (state.preview) {
        reviewList.replaceChildren();
        const heading = document.createElement('li');
        heading.textContent = `Expected account revision: ${state.preview.expectedRevision}`;
        reviewList.append(heading);
        if (state.preview.ingredients.length === 0) {
          const empty = document.createElement('li');
          empty.textContent = 'Pantry will be empty.';
          reviewList.append(empty);
        }
        for (const item of state.preview.ingredients) {
          const li = document.createElement('li');
          li.textContent = item.name;
          reviewList.append(li);
        }
      } else reviewList.replaceChildren();
      $('add-ingredient').disabled = locked;
      $('review').disabled = locked;
      $('confirm-save').disabled = state.busy || state.stale || !state.preview || !state.connected;
      $('cancel-review').disabled = state.busy;
      if (!state.preview && dialog.open) dialog.close();
    }

    function connect() {
      controller?.destroy();
      controller = null;
      clearForm();
      status.textContent = '';
      error.hidden = true;
      error.textContent = '';
      editor.hidden = true;
      panel.hidden = true;
      const session = window.LifePlannerSessionProvider;
      const api = window.LifePlannerApiClient;
      if (!session || typeof session.getAccessToken !== 'function' || !api || typeof api.createApiClient !== 'function') {
        availability.hidden = false;
        availability.textContent = 'Sign-in is not configured here. No account request has been made.';
        return;
      }
      try {
        const client = api.createApiClient({ getAccessToken: () => session.getAccessToken(),
          baseUrl: typeof session.apiBaseUrl === 'string' ? session.apiBaseUrl : '/' });
        controller = createController({ apiClient: client, getAccessToken: () => session.getAccessToken(), onState: render });
        render(controller.getState());
      } catch {
        availability.hidden = false;
        availability.textContent = 'Sign-in could not be connected. No account request has been made.';
      }
    }

    loadButton.addEventListener('click', () => controller?.load().catch(() => {}));
    reloadButton.addEventListener('click', () => controller?.load().catch(() => {}));
    $('add-ingredient').addEventListener('click', () => {
      validation.textContent = '';
      const name = $('ingredient-name').value.trim();
      if (controller?.addIngredient(name)) $('ingredient-name').value = '';
    });
    $('ingredient-name').addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        $('add-ingredient').click();
      }
    });
    editor.addEventListener('submit', event => {
      event.preventDefault();
      validation.textContent = '';
      if (controller?.preview()) dialog.showModal();
    });
    $('cancel-review').addEventListener('click', () => {
      controller?.cancelPreview();
      dialog.close();
    });
    dialog.addEventListener('close', () => {
      if (controller?.getState().preview && !dialog.open) controller.cancelPreview();
    });
    $('confirm-save').addEventListener('click', async () => {
      if (!controller) return;
      const ok = await controller.confirmSave({ confirmed: true });
      if (ok && dialog.open) dialog.close();
    });
    window.addEventListener('lifeplanner:session-changed', connect);
    connect();
  }

  return Object.freeze({ MAX_INGREDIENTS, MAX_NAME_LENGTH, createController, initialize, copyIngredients, validateSnapshot });
});
