(function () {
  'use strict';

  function localDateValue(date) {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function localDateTimeValue(date) {
    const pad = value => String(value).padStart(2, '0');
    return `${localDateValue(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function rangeForDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Choose a valid date to open a saved plan.');
    const [year, month, day] = value.split('-').map(Number);
    const start = new Date(year, month - 1, day, 0, 0, 0, 0);
    if (!Number.isFinite(start.getTime()) || start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day || year < 2000 || year > 2100) {
      throw new Error('Choose a date between 2000 and 2100.');
    }
    const end = new Date(year, month - 1, day + 7, 0, 0, 0, 0);
    if (end.getFullYear() > 2100) end.setTime(Date.parse('2100-12-31T23:59:59.999Z'));
    return { from: start.toISOString(), to: end.toISOString() };
  }

  function formatTime(value) {
    return new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
  }

  function initialize() {
    const root = document.getElementById('owned-plans');
    if (!root) return;
    const availability = document.getElementById('owned-plans-availability');
    const controls = document.getElementById('owned-plans-controls');
    const loadButton = document.getElementById('owned-plans-load');
    const wardrobeButton = document.getElementById('owned-plans-load-wardrobe');
    const moreButton = document.getElementById('owned-plans-more');
    const status = document.getElementById('owned-plans-status');
    const list = document.getElementById('owned-plans-list');
    const dateInput = document.getElementById('owned-plan-week');
    const detail = document.getElementById('owned-plan-detail');
    const createSection = document.getElementById('owned-plan-create');
    const createForm = document.getElementById('owned-plan-create-form');
    const createTitle = document.getElementById('owned-plan-create-name');
    const createKind = document.getElementById('owned-plan-create-kind');
    const createStart = document.getElementById('owned-plan-create-start');
    const createEnd = document.getElementById('owned-plan-create-end');
    const createFixed = document.getElementById('owned-plan-create-fixed');
    const createButton = document.getElementById('owned-plan-create-preview-button');
    const createPreview = document.getElementById('owned-plan-create-preview');
    dateInput.value = localDateValue(new Date());
    resetCreateForm();
    let controller = null;
    let hadConnectedSession = false;
    let focusedCreatedPlan = null;

    function resetCreateForm() {
      const start = new Date();
      start.setHours(start.getHours() + 1, 0, 0, 0);
      const end = new Date(start.getTime() + 60 * 60 * 1000);
      createTitle.value = '';
      createKind.value = 'personal';
      createStart.value = localDateTimeValue(start);
      createEnd.value = localDateTimeValue(end);
      createFixed.checked = false;
      createPreview.replaceChildren();
    }

    function el(tag, text, className) {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (className) node.className = className;
      return node;
    }

    function eventTime(value) {
      try { return window.CalendarDomain.isoToLocal(value); }
      catch { return ''; }
    }

    function eventRow(event, state) {
      const row = el('li');
      row.append(el('strong', event.title));
      row.append(el('span', `${event.kind} · ${formatTime(event.start)}–${formatTime(event.end)}`));
      if (event.outfit_snapshot) {
        row.append(el('span', `Recorded outfit: ${event.outfit_snapshot.name} · ${event.outfit_snapshot.items.map(piece => piece.name).join(' · ')}`));
      }
      if (state.wardrobe && !state.wardrobeStale) {
        const form = el('form', undefined, 'owned-plan-outfit-form');
        const occasionLabel = el('label', 'Occasion');
        const occasion = el('select');
        occasion.id = `owned-plan-outfit-occasion-${event.id}`;
        for (const value of ['casual', 'work', 'workout']) {
          const option = el('option', value[0].toUpperCase() + value.slice(1)); option.value = value; occasion.append(option);
        }
        occasionLabel.htmlFor = occasion.id;
        const outfitLabel = el('label', 'Choose from the loaded account wardrobe');
        const outfit = el('select'); outfit.id = `owned-plan-outfit-choice-${event.id}`;
        const placeholder = el('option', state.wardrobe.outfits.length ? 'Choose an outfit' : 'No saved account outfits');
        placeholder.value = ''; outfit.append(placeholder);
        for (const candidate of state.wardrobe.outfits) {
          const garments = new Map(state.wardrobe.garments.map(garment => [garment.id, garment]));
          const names = Object.values(candidate.items).map(id => garments.get(id)?.name).filter(Boolean);
          const option = el('option', `${candidate.name} · ${names.join(' / ')}`); option.value = candidate.id; outfit.append(option);
        }
        outfitLabel.htmlFor = outfit.id;
        const submit = el('button', state.outfitPreview?.itemId === event.id ? 'Preview ready' : 'Review outfit for this event', 'secondary-button');
        submit.type = 'submit';
        const locked = state.outfitPreview || state.attachingOutfit || state.outfitLoading || state.selecting || state.applying || state.previewProposal || state.previewing || state.applyOutcomeUncertain || state.outfitOutcomeUncertain;
        occasion.disabled = outfit.disabled = submit.disabled = !!locked || !state.wardrobe.outfits.length;
        form.append(occasionLabel, occasion, outfitLabel, outfit, submit);
        form.addEventListener('submit', submitEvent => {
          submitEvent.preventDefault();
          controller?.previewOutfit(event.id, outfit.value, occasion.value).catch(() => {});
        });
        row.append(form);
      } else if (state.selectedPlan) {
        row.append(el('p', 'Load the account wardrobe to select an outfit for this event.', 'calendar-caption'));
      }
      if (event.fixed) row.append(el('span', 'Fixed time cannot be moved.'));
      else if (event.linked_to !== null) row.append(el('span', 'This plan is linked to another item and cannot be moved by itself.'));
      else {
        const form = el('form', undefined, 'owned-plan-move-form');
        const label = el('label', 'Move this plan to a new start time');
        const input = el('input');
        input.id = `owned-plan-move-time-${event.id}`;
        label.htmlFor = input.id;
        input.type = 'datetime-local';
        input.required = true;
        input.min = '2000-01-01T00:00';
        input.max = '2100-12-31T23:59';
        input.value = state.moveDraft?.itemId === event.id ? eventTime(state.moveDraft.newStart) : eventTime(event.start);
        input.disabled = state.previewing || state.applying || !!state.previewProposal || state.selecting;
        label.append(input);
        const button = el('button', state.previewing && state.moveDraft?.itemId === event.id ? 'Requesting preview…' : 'Preview this move', 'secondary-button');
        button.type = 'submit';
        button.disabled = input.disabled;
        form.addEventListener('submit', eventSubmit => {
          eventSubmit.preventDefault();
          try {
            const start = window.CalendarDomain.localToISO(input.value);
            controller?.previewMove(event.id, start).catch(() => {});
          } catch (error) {
            status.textContent = error?.message || 'Choose a valid local time for this move.';
            status.setAttribute('role', 'alert');
          }
        });
        form.append(label, button);
        row.append(form);
      }
      return row;
    }

    function renderMovePreview(state) {
      const proposal = state.previewProposal;
      if (!proposal) return null;
      const section = el('section', undefined, 'owned-plan-preview');
      section.setAttribute('aria-labelledby', 'owned-plan-preview-title');
      section.append(el('h4', 'Review this account-plan change', undefined));
      section.lastChild.id = 'owned-plan-preview-title';
      section.append(el('p', 'Nothing changes until you confirm this preview. The move is saved to your account plan only.', 'calendar-caption'));
      const changes = el('ol', undefined, 'owned-plan-preview-changes');
      for (const change of proposal.changes) {
        const li = el('li');
        li.append(el('strong', change.before.title));
        li.append(el('span', `Before: ${formatTime(change.before.start)}–${formatTime(change.before.end)}`));
        li.append(el('span', `After: ${formatTime(change.after.start)}–${formatTime(change.after.end)}`));
        changes.append(li);
      }
      section.append(changes, el('p', proposal.explanation, 'calendar-caption'));
      const actions = el('div', undefined, 'owned-plan-preview-actions');
      const confirm = el('button', state.applyOutcomeUncertain ? 'Retry confirmation safely' : 'Confirm and save account plan', 'primary-button');
      confirm.type = 'button';
      confirm.disabled = state.applying || state.selecting;
      confirm.addEventListener('click', () => controller?.confirmProposal({ confirmed: true }).catch(() => {}));
      const cancel = el('button', 'Cancel preview', 'cancel-button');
      cancel.type = 'button';
      cancel.disabled = state.applying || state.applyOutcomeUncertain;
      cancel.addEventListener('click', () => {
        const canceled = controller?.cancelProposal();
        if (!canceled) status.textContent = 'This preview could not be canceled while its request is pending.';
        else {
          section.remove();
          status.textContent = 'Preview canceled. The account plan was not changed.';
        }
      });
      actions.append(confirm, cancel);
      if (state.applyOutcomeUncertain) {
        section.append(el('p', 'We could not confirm whether the server saved this move. Retry the same confirmation to safely check its result.', 'calendar-caption'));
      }
      section.append(actions);
      return section;
    }

    function renderOutfitPreview(state) {
      const preview = state.outfitPreview;
      if (!preview) return null;
      const section = el('section', undefined, 'owned-plan-preview');
      section.setAttribute('aria-labelledby', 'owned-plan-outfit-preview-title');
      const event = state.selectedPlan?.items.find(candidate => candidate.id === preview.itemId);
      section.append(el('h4', 'Review account outfit attachment'));
      section.lastChild.id = 'owned-plan-outfit-preview-title';
      section.append(el('p', 'Nothing changes until you confirm. This preview copies only the selected outfit and garments from the loaded account wardrobe.', 'calendar-caption'));
      section.append(el('p', `Plan revision ${preview.planRevision} · wardrobe revision ${preview.wardrobeRevision}`, 'calendar-caption'));
      section.append(el('strong', event?.title || 'Selected event'));
      section.append(el('p', preview.snapshot.name, 'calendar-caption'));
      const pieces = el('ul');
      for (const piece of preview.snapshot.items) pieces.append(el('li', `${piece.slot}: ${piece.name} · ${piece.color}`));
      section.append(pieces);
      const actions = el('div', undefined, 'owned-plan-preview-actions');
      const confirm = el('button', state.outfitOutcomeUncertain ? 'Retry confirmation safely' : 'Confirm and attach outfit', 'primary-button');
      confirm.type = 'button'; confirm.disabled = state.attachingOutfit || state.selecting;
      confirm.addEventListener('click', () => controller?.confirmOutfit({ confirmed: true }).catch(() => {}));
      const cancel = el('button', 'Cancel outfit preview', 'cancel-button'); cancel.type = 'button';
      cancel.disabled = state.attachingOutfit || state.outfitOutcomeUncertain;
      cancel.addEventListener('click', () => {
        if (controller?.cancelOutfitPreview()) status.textContent = 'Outfit preview canceled. The account plan was not changed.';
      });
      actions.append(confirm, cancel); section.append(actions);
      if (state.outfitOutcomeUncertain) section.append(el('p', 'The save result is uncertain. Retry the same confirmation to safely check the original request.', 'calendar-caption'));
      return section;
    }

    function renderCreatePreview(state) {
      const preview = state.createPreview;
      createPreview.replaceChildren();
      if (!preview) return;
      const section = el('section', undefined, 'owned-plan-preview');
      section.setAttribute('aria-labelledby', 'owned-plan-create-preview-title');
      const heading = el('h4', state.createOutcomeUncertain ? 'Check your account-plan save' : 'Review this new account plan');
      heading.id = 'owned-plan-create-preview-title';
      section.append(heading);
      section.append(el('p', 'This preview contains one event. Confirming sends it to your account. The separate calendar on this device is untouched.', 'calendar-caption'));
      section.append(el('strong', preview.title));
      section.append(el('span', `${preview.kind} · ${formatTime(preview.start)}–${formatTime(preview.end)}`));
      section.append(el('p', preview.fixed ? 'Fixed-time event.' : 'Event time may be changed later.', 'calendar-caption'));
      if (state.createOutcomeUncertain) {
        section.append(el('p', 'The save result is uncertain. Confirm again to check this same account plan before retrying the save.', 'calendar-caption'));
      }
      const actions = el('div', undefined, 'owned-plan-preview-actions');
      const confirm = el('button', state.creating ? 'Saving account plan…' : state.createOutcomeUncertain ? 'Check and retry this save' : 'Confirm and save account plan', 'primary-button');
      confirm.type = 'button';
      confirm.disabled = !!state.creating;
      confirm.addEventListener('click', () => controller?.confirmCreate({ confirmed: true }).catch(() => {}));
      const cancel = el('button', 'Cancel preview', 'cancel-button');
      cancel.type = 'button';
      cancel.disabled = !!state.creating || !!state.createOutcomeUncertain;
      cancel.addEventListener('click', () => {
        if (controller?.cancelCreate()) {
          status.textContent = 'Preview canceled. No account plan was saved.';
          createTitle.focus();
        }
      });
      actions.append(confirm, cancel);
      section.append(actions);
      createPreview.append(section);
    }

    function render(state) {
      list.replaceChildren();
      detail.replaceChildren();
      if (state.status === 'unauthenticated') {
        createPreview.replaceChildren();
        resetCreateForm();
        hideAndClearAccountPlans(state.error?.message || 'Sign in again to view account plans.');
        return;
      }
      const messages = {
        unconfigured: 'Account sign-in is not configured here. No account request has been made.',
        idle: 'Choose Load account plans to request the list for this sign-in.',
        loading: 'Loading account plans…',
        ready: `Loaded ${state.plans.length} account plan${state.plans.length === 1 ? '' : 's'}. Choose one to open it.`,
        empty: 'No saved account plans were found for this sign-in.',
        error: state.notice || state.error?.message || 'Saved account plans could not be loaded. Try again.',
        unauthenticated: state.error?.message || 'Sign in again to view account plans.',
        selection: state.applying ? 'Saving this confirmed account-plan move…'
          : state.attachingOutfit ? 'Saving the confirmed outfit to the account plan…'
            : state.outfitLoading ? 'Loading or refreshing the account wardrobe…'
              : state.selecting ? 'Opening or refreshing the selected account plan…'
              : state.previewing ? 'Requesting a move preview from the account service…'
                : state.applyOutcomeUncertain ? 'The apply result is uncertain; retry the same confirmation.'
                  : state.outfitOutcomeUncertain ? 'The outfit attachment result is uncertain; retry the same confirmation.'
                : state.error?.message || state.notice || 'Choose a plan to see its events.'
      };
      status.textContent = messages[state.status] || 'Account plans are read-only here.';
      if (state.status === 'error' || state.status === 'unauthenticated' || state.error) status.setAttribute('role', 'alert');
      else status.setAttribute('role', 'status');
      const createLocked = !!state.createPreview || !!state.creating || !!state.createOutcomeUncertain;
      loadButton.disabled = state.status === 'loading' || state.previewing || state.applying || !!state.previewProposal || state.applyOutcomeUncertain || createLocked;
      wardrobeButton.disabled = state.outfitLoading || state.attachingOutfit || state.previewing || state.applying || !!state.previewProposal || !!state.outfitPreview || state.applyOutcomeUncertain || state.outfitOutcomeUncertain || createLocked;
      wardrobeButton.textContent = state.wardrobe
        ? `Refresh account wardrobe${state.wardrobeStale ? ' (out of date)' : ` · revision ${state.wardrobe.revision}`}`
        : state.outfitLoading ? 'Loading account wardrobe…' : 'Load account wardrobe';
      moreButton.hidden = !state.nextAfter;
      moreButton.disabled = !!state.loadingMore || state.previewing || state.applying || !!state.previewProposal || state.applyOutcomeUncertain || createLocked;
      if (state.loadingMore) moreButton.textContent = 'Loading…';
      else moreButton.textContent = 'Load more plans';
      dateInput.disabled = state.selecting || state.previewing || state.applying || !!state.previewProposal || state.applyOutcomeUncertain || createLocked;
      const hasPlans = (state.plans || []).length > 0;
      const accountListLoaded = state.status === 'empty' || state.status === 'ready' || state.status === 'selection';
      createSection.hidden = !accountListLoaded && !state.createPreview;
      document.getElementById('owned-plan-create-title').textContent = hasPlans
        ? 'Create another account plan'
        : 'Create your first account plan';
      const formLocked = createLocked || !!state.selecting || !!state.previewing || !!state.applying;
      for (const field of [createTitle, createKind, createStart, createEnd, createFixed]) field.disabled = formLocked;
      createButton.disabled = formLocked;
      createButton.textContent = state.creating ? 'Preparing account-plan preview…' : 'Preview new account plan';
      renderCreatePreview(state);

      for (const plan of state.plans || []) {
        const item = el('li');
        const button = el('button', `Plan ${plan.plan_id} · revision ${plan.revision}`);
        button.type = 'button';
        button.className = 'owned-plan-choice';
        button.setAttribute('aria-pressed', String(state.selectedPlan?.plan_id === plan.plan_id));
        button.disabled = !!state.selecting || !!state.previewing || !!state.applying || !!state.previewProposal || state.applyOutcomeUncertain || createLocked;
        button.addEventListener('click', () => controller.selectPlan(plan.plan_id).catch(() => {}));
        item.append(button);
        list.append(item);
      }

      if (state.status === 'selection' && state.selecting) {
        detail.append(el('p', 'Loading selected plan…', 'calendar-caption'));
      } else if (state.selectedPlan) {
        const plan = state.selectedPlan;
        detail.append(el('h3', `Plan ${plan.plan_id} · revision ${plan.revision}`));
        if (!plan.items.length) detail.append(el('p', 'No events in this seven-day window.', 'calendar-caption'));
        else {
          const events = el('ul', undefined, 'owned-plan-events');
          for (const event of plan.items) events.append(eventRow(event, state));
          detail.append(events);
        }
        if (state.previewing) detail.append(el('p', 'Preparing a server-validated preview. The account plan has not changed.', 'calendar-caption'));
        const preview = renderMovePreview(state);
        if (preview) detail.append(preview);
        const outfitPreview = renderOutfitPreview(state);
        if (outfitPreview) detail.append(outfitPreview);
      }

      if (state.createSaved && state.createSaved.plan_id !== focusedCreatedPlan && state.selectedPlan?.plan_id === state.createSaved.plan_id) {
        focusedCreatedPlan = state.createSaved.plan_id;
        const heading = detail.querySelector('h3');
        if (heading) {
          heading.tabIndex = -1;
          heading.focus();
        }
      }
    }

    function hideAndClearAccountPlans(message) {
      list.replaceChildren();
      detail.replaceChildren();
      createPreview.replaceChildren();
      resetCreateForm();
      status.textContent = '';
      moreButton.hidden = true;
      controls.hidden = true;
      availability.hidden = false;
      availability.textContent = message;
    }

    function connectSession() {
      controller?.destroy();
      controller = null;
      resetCreateForm();
      const session = window.LifePlannerSessionProvider;
      if (!session || typeof session.getAccessToken !== 'function' || !window.LifePlannerApiClient || !window.LifePlannerOwnedPlanBrowser) {
        hideAndClearAccountPlans(hadConnectedSession
          ? 'Sign-in is not available; account plans are hidden.'
          : 'Account sign-in is not configured here. No account request has been made.');
        return;
      }
      let apiClient;
      try {
        apiClient = window.LifePlannerApiClient.createApiClient({
          getAccessToken: () => session.getAccessToken(),
          baseUrl: typeof session.apiBaseUrl === 'string' ? session.apiBaseUrl : '/'
        });
      } catch {
        hideAndClearAccountPlans(hadConnectedSession
          ? 'Sign-in could not be connected; account plans are hidden.'
          : 'Account sign-in could not be connected. No account request has been made.');
        return;
      }
      controller = window.LifePlannerOwnedPlanBrowser.createController({
        apiClient,
        getAccessToken: () => session.getAccessToken(),
        getRange: () => rangeForDate(dateInput.value),
        onState: render
      });
      hadConnectedSession = true;
      controls.hidden = false;
      availability.hidden = true;
      loadButton.disabled = false;
    }

    loadButton.addEventListener('click', () => controller?.refresh().catch(() => {}));
    wardrobeButton.addEventListener('click', () => controller?.loadWardrobe().catch(() => {}));
    moreButton.addEventListener('click', () => controller?.loadMore().catch(() => {}));
    createForm.addEventListener('submit', event => {
      event.preventDefault();
      try {
        const start = window.CalendarDomain.localToISO(createStart.value);
        const end = window.CalendarDomain.localToISO(createEnd.value);
        if (Date.parse(end) <= Date.parse(start)) throw new Error('Choose an end time after the start time.');
        controller?.previewCreate({
          title: createTitle.value.trim(),
          kind: createKind.value,
          start,
          end,
          fixed: createFixed.checked
        }).catch(() => {});
      } catch (error) {
        status.textContent = error?.message || 'Choose valid local start and end times.';
        status.setAttribute('role', 'alert');
      }
    });
    dateInput.addEventListener('change', () => {
      const selectedPlanId = controller?.getState().selectedPlan?.plan_id;
      if (selectedPlanId) controller.selectPlan(selectedPlanId).catch(() => {});
    });
    window.addEventListener('lifeplanner:session-changed', connectSession);
    connectSession();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
  else initialize();
})();
