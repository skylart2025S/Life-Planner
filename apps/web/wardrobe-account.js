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
    return { version: 1, revision: value.revision, garments: value.garments.map(g => ({ ...g,
      style_tags: Array.isArray(g.style_tags) ? [...g.style_tags] : [] })),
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
    const garments = [...account.garments.map(g => ({ ...g, style_tags: Array.isArray(g.style_tags) ? [...g.style_tags] : [] })),
      ...device.garments.map(g => ({ ...g, style_tags: Array.isArray(g.style_tags) ? [...g.style_tags] : [], id: garmentIds.get(g.id) }))];
    const outfits = [...account.outfits.map(o => ({ ...o, items: { ...o.items } })), ...device.outfits.map(o => ({
      ...o, id: outfitIds.get(o.id), items: Object.fromEntries(Object.entries(o.items).map(([slot, id]) => [slot, garmentIds.get(id)])),
    }))];
    return D.validate({ version: 1, revision: account.revision, garments, outfits });
  }
  function recommendationMatchesWardrobe(candidate, account, occasion) {
    const outfit = account.outfits.find(saved => saved.id === candidate.id);
    if (!outfit || outfit.name !== candidate.name || candidate.items.length !== Object.keys(outfit.items).length) return false;
    const garments = new Map(account.garments.map(garment => [garment.id, garment]));
    const categoryForSlot = { top: 'top', bottom: 'bottom', onePiece: 'one-piece', shoes: 'shoes', layer: 'layer' };
    return candidate.items.every(piece => {
      if (outfit.items[piece.slot] !== piece.garment_id) return false;
      const garment = garments.get(piece.garment_id);
      return !!garment && garment.available === true && garment.category === categoryForSlot[piece.slot] &&
        (garment.occasion === 'any' || garment.occasion === occasion) &&
        garment.name === piece.name && garment.color === piece.color;
    });
  }

  function createController({ apiClient = null, deviceStore, locks = globalThis.navigator?.locks,
    onState = () => {}, idFactory, storageKey = globalThis.Wardrobe?.KEY } = {}) {
    let dead = false, generation = 0, activeAbort = null, recommendationGeneration = 0, recommendationAbort = null;
    const connected = !!apiClient;
    let state = { connected, busy: false, account: null, preview: null, stale: false, error: null,
      preferences: null, recommendationBusy: false, recommendation: null, clarification: null,
      recommendationError: null, recommendationNotice: null,
      notice: connected ? 'Account wardrobe is separate from this device.' : 'Account sign-in is not configured here. No account request has been made.' };
    function publish(next) { if (dead) return; state = next; onState(state); }
    function begin() { activeAbort?.abort(); activeAbort = new AbortController(); return { generation: ++generation, signal: activeAbort.signal }; }
    function current(op) { return !dead && op.generation === generation && !op.signal.aborted; }
    function clearRecommendation() {
      recommendationGeneration++;
      recommendationAbort?.abort(); recommendationAbort = null;
      return { recommendationBusy: false, recommendation: null, clarification: null,
        recommendationError: null, recommendationNotice: null };
    }
    function fail(op, error, action = 'importing') {
      if (!current(op)) return false;
      const conflict = error?.status === 409 || error?.code === 'wardrobe_conflict';
      const unauthorized = error?.status === 401 || error?.kind === 'auth';
      const sourceChanged = error?.kind === 'source_changed';
      publish({ ...state, ...clearRecommendation(), connected: unauthorized ? false : state.connected,
        busy: false, account: unauthorized ? null : state.account,
        preferences: unauthorized ? null : state.preferences,
        preview: conflict || unauthorized || sourceChanged ? null : state.preview,
        stale: conflict || (!unauthorized && !sourceChanged && state.busy && !!state.account) || state.stale,
        error: conflict ? null : error?.message || 'The account wardrobe could not be loaded.',
        notice: unauthorized ? 'Your sign-in session ended. Sign in again to view account data.' : conflict ? `The account wardrobe changed. Reload it before ${action}.` :
          sourceChanged ? 'Device data changed. Preview the copy again before confirming.' : null });
      return false;
    }
    async function load() {
      if (dead || !apiClient || !state.connected || state.busy) return false;
      const op = begin(); publish({ ...state, ...clearRecommendation(), busy: true, error: null, notice: null,
        recommendationNotice: null });
      try {
        const [account, preferences] = await Promise.all([
          apiClient.getWardrobe({ signal: op.signal }), apiClient.getPreferences({ signal: op.signal }),
        ]);
        if (!current(op)) return false;
        publish({ ...state, ...clearRecommendation(), busy: false, account: copyState(account), preferences,
          preview: null, stale: false, error: null,
          notice: `Account wardrobe and saved preferences loaded · wardrobe revision ${account.revision}. These remain separate from this device.` });
        return true;
      } catch (error) { return fail(op, error); }
    }
    async function saveGarment(draft) {
      if (dead || !apiClient || !state.connected || !state.account || state.busy || state.recommendationBusy || state.stale) return false;
      const D = globalThis.Wardrobe;
      if (!D) return false;
      let garment;
      try {
        const rawTags = Array.isArray(draft?.style_tags) ? draft.style_tags.join(',') : (draft?.style_tags || '');
        garment = { ...draft, style_tags: D.parseStyleTags(rawTags) };
        if (!garment.id) garment.id = typeof idFactory === 'function' ? idFactory() : globalThis.crypto.randomUUID();
        D.validateGarment(garment);
        const exists = state.account.garments.some(item => item.id === garment.id);
        if (!exists && state.account.garments.length >= 200) throw new Error('The account wardrobe already has 200 clothes. Nothing was saved.');
        const garments = exists
          ? state.account.garments.map(item => item.id === garment.id ? garment : item)
          : [...state.account.garments, garment];
        var candidate = D.validate({ ...copyState(state.account), garments });
      } catch (error) {
        publish({ ...state, error: error?.message || 'Check the clothing details and try again.', notice: null });
        return false;
      }
      const base = state.account;
      const op = begin(); publish({ ...state, busy: true, error: null, notice: 'Saving this clothing item to the account wardrobe…' });
      try {
        const saved = await apiClient.putWardrobe({ garments: candidate.garments, outfits: candidate.outfits }, {
          expectedRevision: base.revision, signal: op.signal,
        });
        if (!current(op)) return false;
        publish({ ...state, busy: false, account: copyState(saved), preview: null, stale: false,
          error: null, notice: 'Account clothing item saved. Your device wardrobe is unchanged.' });
        return true;
      } catch (error) { return fail(op, error, 'saving'); }
    }
    async function requestOutfitRecommendations(occasion, shareWardrobeWithAI) {
      if (dead || !apiClient || !state.connected || !state.account || !state.preferences || state.busy || state.stale ||
          state.recommendationBusy) return false;
      if (shareWardrobeWithAI !== true) {
        publish({ ...state, ...clearRecommendation(), recommendationError: 'Check the sharing box before requesting a recommendation.' });
        return false;
      }
      if (!['casual', 'work', 'workout'].includes(occasion)) {
        publish({ ...state, ...clearRecommendation(), recommendationError: 'Choose an occasion first.' });
        return false;
      }
      recommendationAbort?.abort();
      recommendationAbort = new AbortController();
      const generation = ++recommendationGeneration;
      const signal = recommendationAbort.signal;
      const currentRecommendation = () => !dead && generation === recommendationGeneration && !signal.aborted;
      publish({ ...state, recommendationBusy: true, recommendation: null, clarification: null,
        recommendationError: null, recommendationNotice: 'Requesting outfit recommendations from the service…' });
      try {
        const result = await apiClient.recommendOutfits({ occasion, shareWardrobeWithAI: true, signal });
        if (!currentRecommendation()) return false;
        if (result.type === 'clarification') {
          if (result.wardrobe_revision !== state.account.revision ||
              result.preference_revision !== state.preferences.revision) {
            publish({ ...state, recommendationBusy: false, recommendation: null, clarification: null,
              stale: true, recommendationError: null,
              recommendationNotice: 'The account wardrobe or saved color preferences changed while this request was running. Reload them before trying again.' });
            return false;
          }
          publish({ ...state, recommendationBusy: false, recommendation: null, clarification: result,
            recommendationError: null, recommendationNotice: null });
          return true;
        }
        if (result.wardrobe_revision !== state.account.revision || result.preference_revision !== state.preferences.revision) {
          publish({ ...state, recommendationBusy: false, recommendation: null, clarification: null,
            stale: true, recommendationError: null,
            recommendationNotice: 'The account wardrobe or saved color preferences changed while this request was running. Reload them before trying again.' });
          return false;
        }
        if (!result.candidates.every(candidate => recommendationMatchesWardrobe(candidate, state.account, occasion))) {
          publish({ ...state, recommendationBusy: false, recommendation: null, clarification: null, stale: true,
            recommendationError: null,
            recommendationNotice: 'The service returned an outfit that no longer matches your saved wardrobe. Reload it before trying again.' });
          return false;
        }
        publish({ ...state, recommendationBusy: false, recommendation: result, clarification: null,
          recommendationError: null, recommendationNotice: 'Recommendations are ready to review. Nothing was changed or added.' });
        return true;
      } catch (error) {
        if (!currentRecommendation()) return false;
        const unauthorized = error?.status === 401 || error?.kind === 'auth';
        const contextChanged = error?.status === 409 || error?.code === 'outfit_context_changed';
        publish({ ...state, ...clearRecommendation(), connected: unauthorized ? false : state.connected,
          account: unauthorized ? null : state.account, preferences: unauthorized ? null : state.preferences,
          preview: unauthorized ? null : state.preview, stale: contextChanged ? true : unauthorized ? false : state.stale,
          recommendationError: unauthorized || contextChanged ? null :
            error?.message || 'Outfit recommendations could not be loaded. Try again.',
          recommendationNotice: contextChanged ? 'The account wardrobe or saved color preferences changed while this request was running. Reload them before trying again.' : null,
          notice: unauthorized ? 'Your sign-in session ended. Sign in again to view account data.' : state.notice });
        return false;
      }
    }
    function cancelRecommendations() {
      if (dead || !state.recommendationBusy) return;
      recommendationGeneration++;
      recommendationAbort?.abort(); recommendationAbort = null;
      publish({ ...state, recommendationBusy: false, recommendation: null, clarification: null,
        recommendationError: null, recommendationNotice: 'Request canceled. Your wardrobe and saved outfits were not changed.' });
    }
    async function prepareImport() {
      if (dead || !apiClient || !state.account || state.busy || state.recommendationBusy || state.stale || !deviceStore || !locks || !storageKey) return false;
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
      if (dead || !apiClient || !candidate || state.busy || state.recommendationBusy || !locks || !storageKey ||
          state.account?.revision !== candidate.accountRevision) return false;
      const op = begin(); publish({ ...state, ...clearRecommendation(), busy: true, error: null, notice: 'Saving the confirmed merge to the account wardrobe…' });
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
      dead = true; generation++; activeAbort?.abort(); recommendationGeneration++; recommendationAbort?.abort();
      state = { connected: false, busy: false, account: null, preview: null, stale: false, error: null,
        preferences: null, recommendationBusy: false, recommendation: null, clarification: null,
        recommendationError: null, recommendationNotice: null,
        notice: 'Sign-in is unavailable; account wardrobe data was cleared.' };
      onState(state);
    }
    return Object.freeze({ getState: () => state, load, saveGarment, prepareImport, cancelImport, confirmImport,
      requestOutfitRecommendations, cancelRecommendations, destroy });
  }

  function initialize() {
    const root = document.getElementById('account-wardrobe');
    if (!root || root.dataset.initialized) return;
    root.dataset.initialized = 'true';
    const $ = id => document.getElementById(id);
    const status = $('account-wardrobe-status'), availability = $('account-wardrobe-availability');
    const controls = $('account-wardrobe-controls'), list = $('account-wardrobe-list'), preview = $('account-wardrobe-preview');
    const garmentEditor = $('account-garment-editor'), garmentForm = $('account-garment-form');
    const garmentFields = $('account-garment-fields'), garmentId = $('account-garment-id');
    const garmentName = $('account-garment-name'), garmentCategory = $('account-garment-category');
    const garmentColor = $('account-garment-color'), garmentOccasion = $('account-garment-occasion');
    const garmentStyleTags = $('account-garment-style-tags'), garmentAvailable = $('account-garment-available');
    const garmentTitle = $('account-garment-editor-title'), garmentSave = $('account-garment-save');
    const garmentCancel = $('account-garment-cancel');
    const load = $('account-wardrobe-load'), importButton = $('account-wardrobe-import');
    const confirm = $('account-wardrobe-confirm'), cancel = $('account-wardrobe-cancel'), reload = $('account-wardrobe-reload');
    const recommendationPanel = $('account-outfit-recommendations'), recommendationForm = $('account-ai-form');
    const occasion = $('account-ai-occasion'), consent = $('account-ai-consent'), recommendationDisclosure = $('account-ai-disclosure');
    const recommendationSubmit = $('account-ai-submit'), recommendationCancel = $('account-ai-cancel');
    const recommendationStatus = $('account-ai-status'), recommendationResults = $('account-ai-results');
    const safe = (tag, text) => { const node = document.createElement(tag); node.textContent = text; return node; };
    let controller = null, everConnected = false;
    function render(s) {
      status.textContent = s.error || s.notice || '';
      if (s.account && !navigator.locks) status.textContent = 'Account wardrobe loaded. Copying from this device requires safe browser storage locking, which is unavailable here.';
      status.dataset.error = String(!!s.error);
      availability.hidden = s.connected;
      if (!s.connected) availability.textContent = s.notice || 'Sign-in is unavailable. No account wardrobe is shown.';
      controls.hidden = !s.connected;
      garmentEditor.hidden = !s.account;
      garmentFields.disabled = !s.account || s.busy || s.recommendationBusy || s.stale;
      garmentCancel.hidden = !garmentId.value;
      garmentSave.disabled = !s.account || s.busy || s.recommendationBusy || s.stale;
      garmentTitle.textContent = garmentId.value ? 'Edit account clothing' : 'Add account clothing';
      garmentSave.textContent = garmentId.value ? 'Save clothing changes' : 'Add clothing';
      list.replaceChildren(); preview.replaceChildren();
      recommendationDisclosure.replaceChildren(); recommendationResults.replaceChildren();
      recommendationPanel.hidden = !s.connected || !s.account || s.stale || s.busy;
      recommendationStatus.textContent = s.recommendationError || s.recommendationNotice || '';
      recommendationStatus.dataset.error = String(!!s.recommendationError);
      if (s.account) {
        list.append(safe('h3', `Account wardrobe · revision ${s.account.revision}`));
        list.append(safe('p', `${s.account.garments.length} clothes · ${s.account.outfits.length} outfits`));
        const ul = document.createElement('ul');
        for (const garment of s.account.garments) {
          const row = document.createElement('li');
          const tags = garment.style_tags?.length ? ` · Style: ${garment.style_tags.join(', ')}` : ' · No style tags';
          row.append(safe('span', `${garment.name} · ${garment.color} · ${garment.category}${tags}`));
          const edit = safe('button', 'Edit'); edit.type = 'button'; edit.className = 'account-garment-edit'; edit.dataset.garmentId = garment.id;
          edit.disabled = s.busy || s.recommendationBusy || s.stale;
          row.append(edit); ul.append(row);
        }
        for (const outfit of s.account.outfits) ul.append(safe('li', `Outfit: ${outfit.name}`));
        list.append(ul);
      } else if (s.connected && !s.busy) list.append(safe('p', 'No account wardrobe has been loaded yet.'));
      if (s.account && s.preferences) {
        const selectedOccasion = occasion.value;
        recommendationDisclosure.append(safe('p', selectedOccasion
          ? `Selected occasion: ${selectedOccasion}. Eligible saved account outfits and their garment details:`
          : 'Choose an occasion to see which saved account outfits and garment details would be shared.'));
        if (selectedOccasion) {
          const garments = new Map(s.account.garments.map(garment => [garment.id, garment]));
          const eligible = s.account.outfits.filter(outfit => Object.values(outfit.items).every(id => {
            const garment = garments.get(id);
            return garment?.available && (garment.occasion === 'any' || garment.occasion === selectedOccasion);
          }));
          if (!eligible.length) recommendationDisclosure.append(safe('p', 'No saved outfits currently match this occasion. The service may ask for different items or an updated wardrobe.'));
          for (const outfit of eligible) {
            const group = document.createElement('section');
            group.append(safe('h4', outfit.name));
            const items = document.createElement('ul');
            for (const [slot, id] of Object.entries(outfit.items)) {
              const garment = garments.get(id);
              if (garment) items.append(safe('li', `${garment.name} · ${garment.category} · ${garment.color} (saved as ${slot})`));
            }
            group.append(items); recommendationDisclosure.append(group);
          }
        }
        const colors = s.preferences.wardrobe.preferred_colors;
        recommendationDisclosure.append(safe('p', colors.length
          ? `Saved preferred colors that may be shared: ${colors.join(', ')}.`
          : 'Saved preferred colors that may be shared: none are saved.'));
      }
      if (s.clarification) {
        const clarification = document.createElement('section');
        clarification.append(safe('h4', 'More information needed'));
        clarification.append(safe('p', s.clarification.question));
        recommendationResults.append(clarification);
      } else if (s.recommendation) {
        recommendationResults.append(safe('p', s.recommendation.provenance));
        for (const candidate of s.recommendation.candidates) {
          const group = document.createElement('article');
          group.className = 'account-ai-candidate';
          group.append(safe('h4', candidate.name));
          const items = document.createElement('ul');
          for (const item of candidate.items) items.append(safe('li', `${item.name} · ${item.color} · ${item.slot}`));
          group.append(items); recommendationResults.append(group);
        }
      }
      const p = s.preview;
      if (p) {
        const garmentLabel = count => `${count} clothing item${count === 1 ? '' : 's'}`;
        const outfitLabel = count => `${count} outfit${count === 1 ? '' : 's'}`;
        preview.append(safe('h3', 'Review this import'));
        preview.append(safe('p', `Account currently has ${p.accountRevision} revision. This-device clothes and outfits will be added; both collections remain separate.`));
        preview.append(safe('p', `After import: ${garmentLabel(p.merged.garments.length)} and ${outfitLabel(p.merged.outfits.length)}.`));
        preview.append(safe('p', 'New account IDs are assigned to imported clothes and outfits. Outfit references are remapped to those imported clothes.'));
      }
      load.disabled = s.busy || s.recommendationBusy; importButton.disabled = s.busy || s.recommendationBusy || !s.account || s.stale || !navigator.locks;
      confirm.hidden = !p; cancel.hidden = !p; confirm.disabled = s.busy; cancel.disabled = s.busy;
      reload.hidden = !s.stale; reload.disabled = s.busy;
      recommendationSubmit.disabled = !s.account || !s.preferences || s.stale || s.busy || s.recommendationBusy ||
        !occasion.value || !consent.checked;
      recommendationCancel.hidden = !s.recommendationBusy;
      recommendationCancel.disabled = !s.recommendationBusy;
      occasion.disabled = s.recommendationBusy;
      consent.disabled = s.recommendationBusy;
    }
    function disconnect() {
      resetGarmentForm();
      controller?.destroy(); controller = null;
      consent.checked = false; occasion.value = '';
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
    load.addEventListener('click', () => { consent.checked = false; controller?.load().catch(() => {}); });
    function resetGarmentForm() {
      garmentForm.reset(); garmentId.value = ''; garmentAvailable.checked = true;
      garmentCategory.value = 'top'; garmentOccasion.value = 'any';
      garmentCancel.hidden = true; garmentTitle.textContent = 'Add account clothing'; garmentSave.textContent = 'Add clothing';
    }
    function editGarment(garment) {
      garmentId.value = garment.id; garmentName.value = garment.name; garmentCategory.value = garment.category;
      garmentColor.value = garment.color; garmentOccasion.value = garment.occasion;
      garmentStyleTags.value = (garment.style_tags || []).join(', '); garmentAvailable.checked = garment.available;
      garmentCancel.hidden = false; garmentTitle.textContent = 'Edit account clothing'; garmentSave.textContent = 'Save clothing changes';
      garmentName.focus();
    }
    list.addEventListener('click', event => {
      const button = event.target.closest('button.account-garment-edit');
      if (!button || !controller) return;
      const garment = controller.getState().account?.garments.find(item => item.id === button.dataset.garmentId);
      if (garment) editGarment(garment);
    });
    garmentForm.addEventListener('submit', async event => {
      event.preventDefault();
      if (!controller) return;
      const D = window.Wardrobe;
      let styleTags;
      try { styleTags = D.parseStyleTags(garmentStyleTags.value); }
      catch (error) {
        status.textContent = error.message; status.dataset.error = 'true'; return;
      }
      const draft = { id: garmentId.value || undefined, name: garmentName.value.trim(),
        category: garmentCategory.value, color: garmentColor.value.trim(), occasion: garmentOccasion.value,
        available: garmentAvailable.checked, style_tags: styleTags };
      if (await controller.saveGarment(draft)) resetGarmentForm();
    });
    garmentCancel.addEventListener('click', () => { resetGarmentForm(); status.textContent = 'Edit canceled. The account wardrobe is unchanged.'; status.dataset.error = 'false'; });
    importButton.addEventListener('click', () => controller?.prepareImport().catch(() => {}));
    cancel.addEventListener('click', () => controller?.cancelImport());
    confirm.addEventListener('click', () => $('account-wardrobe-dialog').showModal());
    $('account-wardrobe-dialog-cancel').addEventListener('click', () => $('account-wardrobe-dialog').close());
    $('account-wardrobe-dialog-confirm').addEventListener('click', async () => {
      $('account-wardrobe-dialog').close();
      await controller?.confirmImport();
    });
    reload.addEventListener('click', () => { resetGarmentForm(); consent.checked = false; controller?.load().catch(() => {}); });
    occasion.addEventListener('change', () => controller && render(controller.getState()));
    consent.addEventListener('change', () => controller && render(controller.getState()));
    recommendationForm.addEventListener('submit', async event => {
      event.preventDefault();
      const current = controller;
      if (!current) return;
      const selectedOccasion = occasion.value;
      const explicitlyConsented = consent.checked;
      const pending = current.requestOutfitRecommendations(selectedOccasion, explicitlyConsented);
      consent.checked = false;
      render(current.getState());
      await pending;
    });
    recommendationCancel.addEventListener('click', () => controller?.cancelRecommendations());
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
