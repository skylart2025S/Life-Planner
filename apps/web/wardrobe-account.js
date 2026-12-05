(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LifePlannerAccountWardrobe = api;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => api.initialize(), { once: true });
    else api.initialize();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function copyState(value) {
    return { version: 1, revision: value.revision, garments: value.garments.map(g => ({ ...g })),
      outfits: value.outfits.map(o => ({ ...o, items: { ...o.items } })) };
  }
  function mergeWardrobes(account, device, idFactory = () => globalThis.crypto.randomUUID()) {
    const D = globalThis.Wardrobe;
    if (!D) throw new Error('Wardrobe validation is unavailable.');
    D.validate(account); D.validate(device);
    if (account.garments.length + device.garments.length > 200 || account.outfits.length + device.outfits.length > 100) {
      throw new Error('This import exceeds the account limit of 200 clothes and 100 outfits. Nothing was changed.');
    }
    const garmentIds = new Map(device.garments.map(g => [g.id, idFactory()]));
    const outfitIds = new Map(device.outfits.map(o => [o.id, idFactory()]));
    const garments = [...account.garments.map(g => ({ ...g })), ...device.garments.map(g => ({ ...g, id: garmentIds.get(g.id) }))];
    const outfits = [...account.outfits.map(o => ({ ...o, items: { ...o.items } })), ...device.outfits.map(o => ({
      ...o, id: outfitIds.get(o.id), items: Object.fromEntries(Object.entries(o.items).map(([slot, id]) => [slot, garmentIds.get(id)])),
    }))];
    return D.validate({ version: 1, revision: account.revision, garments, outfits });
  }

  function createController({ apiClient = null, deviceStore, locks = globalThis.navigator?.locks,
    onState = () => {}, idFactory, storageKey = globalThis.Wardrobe?.KEY } = {}) {
    let dead = false, generation = 0, activeAbort = null;
    const connected = !!apiClient;
    let state = { connected, busy: false, account: null, preview: null, stale: false, error: null,
      notice: connected ? 'Account wardrobe is separate from this device.' : 'Account sign-in is not configured here. No account request has been made.' };
    function publish(next) { if (dead) return; state = next; onState(state); }
    function begin() { activeAbort?.abort(); activeAbort = new AbortController(); return { generation: ++generation, signal: activeAbort.signal }; }
    function current(op) { return !dead && op.generation === generation && !op.signal.aborted; }
    function fail(op, error) {
      if (!current(op)) return false;
      const conflict = error?.status === 409 || error?.code === 'wardrobe_conflict';
      const unauthorized = error?.status === 401 || error?.kind === 'auth';
      const sourceChanged = error?.kind === 'source_changed';
      publish({ ...state, busy: false, account: unauthorized ? null : state.account,
        preview: conflict || unauthorized || sourceChanged ? null : state.preview, stale: conflict || state.stale,
        error: error?.message || 'The account wardrobe could not be loaded.',
        notice: conflict ? 'The account wardrobe changed. Reload it before importing.' :
          sourceChanged ? 'Device data changed. Preview the copy again before confirming.' : null });
      return false;
    }
    async function load() {
      if (dead || !apiClient || state.busy) return false;
      const op = begin(); publish({ ...state, busy: true, error: null, notice: null });
      try {
        const account = await apiClient.getWardrobe({ signal: op.signal });
        if (!current(op)) return false;
        publish({ ...state, busy: false, account: copyState(account), preview: null, stale: false,
          error: null, notice: `Account wardrobe loaded · revision ${account.revision}. This is separate from this device.` });
        return true;
      } catch (error) { return fail(op, error); }
    }
    async function prepareImport() {
      if (dead || !apiClient || !state.account || state.busy || state.stale || !deviceStore || !locks || !storageKey) return false;
      try {
        const source = await locks.request(storageKey, () => deviceStore.read());
        const merged = mergeWardrobes(state.account, source.state, idFactory);
        publish({ ...state, preview: { sourceToken: source.token, sourceRevision: source.state.revision,
          accountRevision: state.account.revision, device: copyState(source.state), merged },
          error: null, notice: 'Review the merge below. Neither wardrobe has been changed.' });
        return true;
      } catch (error) {
        publish({ ...state, preview: null, error: error?.message || 'The device wardrobe could not be previewed.', notice: null });
        return false;
      }
    }
    function cancelImport() {
      if (dead || state.busy) return;
      publish({ ...state, preview: null, error: null, notice: 'Import canceled. Both wardrobes are unchanged.' });
    }
    async function confirmImport() {
      const candidate = state.preview;
      if (dead || !apiClient || !candidate || state.busy || !locks || !storageKey ||
          state.account?.revision !== candidate.accountRevision) return false;
      const op = begin(); publish({ ...state, busy: true, error: null, notice: 'Saving the confirmed merge to the account wardrobe…' });
      try {
        let account;
        await locks.request(storageKey, async () => {
          const source = deviceStore.read();
          if (source.token !== candidate.sourceToken || source.state.revision !== candidate.sourceRevision) {
            throw Object.assign(new Error('The device wardrobe changed after this preview. Reload the device wardrobe and review a new merge. Nothing was imported.'), { kind: 'source_changed' });
          }
          if (!current(op)) throw Object.assign(new Error('Sign-in changed. The account wardrobe was not updated.'), { kind: 'auth' });
          account = await apiClient.putWardrobe(candidate.merged, {
            expectedRevision: candidate.accountRevision, signal: op.signal,
          });
        });
        if (!current(op)) return false;
        publish({ ...state, busy: false, account: copyState(account), preview: null, stale: false,
          error: null, notice: 'Import saved to the account wardrobe. The device wardrobe is unchanged.' });
        return true;
      } catch (error) { return fail(op, error); }
    }
    function destroy() {
      if (dead) return;
      dead = true; generation++; activeAbort?.abort();
      state = { connected: false, busy: false, account: null, preview: null, stale: false, error: null,
        notice: 'Sign-in is unavailable; account wardrobe data was cleared.' };
      onState(state);
    }
    return Object.freeze({ getState: () => state, load, prepareImport, cancelImport, confirmImport, destroy });
  }

  function initialize() {
    const root = document.getElementById('account-wardrobe');
    if (!root || root.dataset.initialized) return;
    root.dataset.initialized = 'true';
    const $ = id => document.getElementById(id);
    const status = $('account-wardrobe-status'), availability = $('account-wardrobe-availability');
    const controls = $('account-wardrobe-controls'), list = $('account-wardrobe-list'), preview = $('account-wardrobe-preview');
    const load = $('account-wardrobe-load'), importButton = $('account-wardrobe-import');
    const confirm = $('account-wardrobe-confirm'), cancel = $('account-wardrobe-cancel'), reload = $('account-wardrobe-reload');
    const safe = (tag, text) => { const node = document.createElement(tag); node.textContent = text; return node; };
    let controller = null, everConnected = false;
    function render(s) {
      status.textContent = s.error || s.notice || '';
      if (s.account && !navigator.locks) status.textContent = 'Account wardrobe loaded. Copying from this device requires safe browser storage locking, which is unavailable here.';
      status.dataset.error = String(!!s.error);
      availability.hidden = s.connected;
      controls.hidden = !s.connected;
      list.replaceChildren(); preview.replaceChildren();
      if (s.account) {
        list.append(safe('h3', `Account wardrobe · revision ${s.account.revision}`));
        list.append(safe('p', `${s.account.garments.length} clothes · ${s.account.outfits.length} outfits`));
        const ul = document.createElement('ul');
        for (const garment of s.account.garments) ul.append(safe('li', `${garment.name} · ${garment.color} · ${garment.category}`));
        for (const outfit of s.account.outfits) ul.append(safe('li', `Outfit: ${outfit.name}`));
        list.append(ul);
      } else if (s.connected && !s.busy) list.append(safe('p', 'No account wardrobe has been loaded yet.'));
      const p = s.preview;
      if (p) {
        const garmentLabel = count => `${count} clothing item${count === 1 ? '' : 's'}`;
        const outfitLabel = count => `${count} outfit${count === 1 ? '' : 's'}`;
        preview.append(safe('h3', 'Review this import'));
        preview.append(safe('p', `Account currently has ${p.accountRevision} revision. This-device clothes and outfits will be added; both collections remain separate.`));
        preview.append(safe('p', `After import: ${garmentLabel(p.merged.garments.length)} and ${outfitLabel(p.merged.outfits.length)}.`));
        preview.append(safe('p', 'New account IDs are assigned to imported clothes and outfits. Outfit references are remapped to those imported clothes.'));
      }
      load.disabled = s.busy; importButton.disabled = s.busy || !s.account || s.stale || !navigator.locks;
      confirm.hidden = !p; cancel.hidden = !p; confirm.disabled = s.busy; cancel.disabled = s.busy;
      reload.hidden = !s.stale; reload.disabled = s.busy;
    }
    function disconnect() {
      controller?.destroy(); controller = null;
      const session = window.LifePlannerSessionProvider;
      if (!session || typeof session.getAccessToken !== 'function' || !window.LifePlannerApiClient) {
        render({ connected: false, busy: false, account: null, preview: null, stale: false, error: null,
          notice: everConnected ? 'Sign-in is unavailable; account wardrobe data was cleared.' : '' });
        availability.textContent = everConnected ? 'Sign-in is unavailable. No account wardrobe is shown.' : 'Account sign-in is not configured here. No account request has been made.';
        return;
      }
      try {
        const api = window.LifePlannerApiClient.createApiClient({
          getAccessToken: () => session.getAccessToken(),
          baseUrl: typeof session.apiBaseUrl === 'string' ? session.apiBaseUrl : '/',
        });
        const D = window.Wardrobe;
        controller = createController({ apiClient: api, deviceStore: D?.createStore(window.localStorage),
          locks: navigator.locks, onState: render });
        everConnected = true;
        render(controller.getState());
      } catch {
        render({ connected: false, busy: false, account: null, preview: null, stale: false, error: null,
          notice: 'Sign-in could not be connected. No account request has been made.' });
        availability.textContent = 'Sign-in could not be connected. No account request has been made.';
      }
    }
    load.addEventListener('click', () => controller?.load().catch(() => {}));
    importButton.addEventListener('click', () => controller?.prepareImport().catch(() => {}));
    cancel.addEventListener('click', () => controller?.cancelImport());
    confirm.addEventListener('click', () => $('account-wardrobe-dialog').showModal());
    $('account-wardrobe-dialog-cancel').addEventListener('click', () => $('account-wardrobe-dialog').close());
    $('account-wardrobe-dialog-confirm').addEventListener('click', async () => {
      $('account-wardrobe-dialog').close();
      await controller?.confirmImport();
    });
    reload.addEventListener('click', () => controller?.load().catch(() => {}));
    window.addEventListener('lifeplanner:session-changed', disconnect);
    window.addEventListener('storage', event => {
      if (event.key === window.Wardrobe?.KEY || event.key === null) {
        const s = controller?.getState();
        if (s?.preview) render({ ...s, notice: 'The device wardrobe changed. Confirm will recheck it before writing.' });
      }
    });
    disconnect();
  }

  return Object.freeze({ createController, mergeWardrobes, initialize });
});
