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
    const historyStatus = document.getElementById('owned-plan-history-status');
    const historyList = document.getElementById('owned-plan-history-list');
    const historyMoreButton = document.getElementById('owned-plan-history-more');
    const undoPreviewContainer = document.getElementById('owned-plan-undo-preview');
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
    let previousUndoUi = { preview: null, previewing: false, applying: false, sourceId: null, planId: null };
    let previousMealUi = { preview: null, itemId: null, planId: null };
    historyStatus.tabIndex = -1;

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
      if (event.meal_snapshot) {
        row.append(el('span', `Recorded meal: ${event.meal_snapshot.name} · ${event.meal_snapshot.ingredients.map(ingredient => ingredient.name).join(' · ')}`));
        row.append(el('span', 'Owner-entered recipe facts are unverified and are not allergy-safety guidance.', 'calendar-caption'));
      }
      if (event.outfit_snapshot) {
        row.append(el('span', `Recorded outfit: ${event.outfit_snapshot.name} · ${event.outfit_snapshot.items.map(piece => piece.name).join(' · ')}`));
      }
      if (event.kind === 'meal') {
        const candidates = state.mealCandidates?.itemId === event.id ? state.mealCandidates : null;
        const form = el('form', undefined, 'owned-plan-meal-form');
        const locked = !!state.mealLoading || !!state.attachingMeal || !!state.mealPreview || !!state.mealOutcomeUncertain ||
          !!state.selecting || !!state.previewing || !!state.applying || !!state.undoApplying || !!state.undoPreview ||
          !!state.previewProposal || !!state.outfitPreview || !!state.attachingOutfit;
        if (candidates?.type === 'recommendations') {
          const recipeLabel = el('label', 'Choose an eligible account recipe to review');
          const recipe = el('select'); recipe.id = `owned-plan-meal-choice-${event.id}`;
          const placeholder = el('option', 'Choose a recipe'); placeholder.value = ''; recipe.append(placeholder);
          for (const candidate of candidates.candidates) {
            const option = el('option', candidate.name); option.value = candidate.recipe_id; recipe.append(option);
          }
          recipeLabel.htmlFor = recipe.id;
          const submit = el('button', state.mealPreview?.itemId === event.id ? 'Preview ready' : 'Review this recipe', 'secondary-button');
          submit.type = 'submit';
          submit.id = `owned-plan-meal-review-${event.id}`;
          recipe.disabled = submit.disabled = locked;
          form.append(recipeLabel, recipe, submit);
          form.addEventListener('submit', submitEvent => {
            submitEvent.preventDefault();
            controller?.previewMeal(event.id, recipe.value);
          });
        } else {
          const button = el('button', state.mealLoading && !candidates ? 'Checking account meal context…' : 'Find eligible account recipes', 'secondary-button');
          button.type = 'button'; button.disabled = locked;
          button.addEventListener('click', () => controller?.loadMealCandidates(event.id).catch(() => {}));
          form.append(button);
          if (candidates?.type === 'clarification') form.append(el('p', candidates.question, 'calendar-caption'));
        }
        form.append(el('p', 'Candidate matching uses the signed-in account’s saved pantry, meal preferences, and recipe catalog. Recipe notes are user-entered and unverified; this does not check package labels, cross-contact, or allergy safety.', 'calendar-caption'));
        row.append(form);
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
        const locked = state.outfitPreview || state.attachingOutfit || state.outfitLoading || state.selecting || state.applying || state.undoApplying || state.undoPreview || state.undoOutcomeUncertain || state.previewProposal || state.previewing || state.applyOutcomeUncertain || state.outfitOutcomeUncertain;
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

    function renderMealPreview(state) {
      const preview = state.mealPreview;
      if (!preview) return null;
      const section = el('section', undefined, 'owned-plan-preview owned-plan-meal-preview');
      section.setAttribute('aria-labelledby', 'owned-plan-meal-preview-title');
      const event = state.selectedPlan?.items.find(candidate => candidate.id === preview.itemId);
      const heading = el('h4', 'Review account meal attachment');
      heading.id = 'owned-plan-meal-preview-title';
      heading.tabIndex = -1;
      section.append(heading);
      section.append(el('p', 'This exact recipe snapshot will be saved to the selected meal event only after you confirm. Canceling performs no account write; the device calendar is untouched.', 'calendar-caption'));
      section.append(el('p', `Plan revision ${preview.planRevision} · pantry revision ${preview.pantryRevision} · meal preferences revision ${preview.preferencesRevision} · recipe catalog revision ${preview.recipeRevision}`, 'calendar-caption'));
      section.append(el('strong', event?.title || 'Selected meal event'));
      section.append(el('h5', preview.snapshot.name));
      if (preview.snapshot.cuisine) section.append(el('p', `Cuisine: ${preview.snapshot.cuisine}`, 'calendar-caption'));
      const ingredients = el('ul');
      for (const ingredient of preview.snapshot.ingredients) ingredients.append(el('li', ingredient.name));
      section.append(el('strong', 'Recorded ingredients'), ingredients);
      if (preview.snapshot.dietary_tags.length) section.append(el('p', `Recipe tags: ${preview.snapshot.dietary_tags.join(' · ')}`, 'calendar-caption'));
      section.append(el('p', 'These are owner-entered, unverified recipe facts. They do not establish that a meal is safe for allergies or dietary needs. Verify ingredients and labels independently.', 'calendar-caption'));
      const actions = el('div', undefined, 'owned-plan-preview-actions');
      const confirm = el('button', state.mealOutcomeUncertain ? 'Retry same save safely' : 'Confirm and save meal to account plan', 'primary-button');
      confirm.type = 'button'; confirm.disabled = !!state.attachingMeal || !!state.selecting;
      confirm.addEventListener('click', () => controller?.confirmMeal({ confirmed: true }).catch(() => {}));
      const cancel = el('button', 'Cancel meal preview', 'cancel-button'); cancel.type = 'button';
      cancel.disabled = !!state.attachingMeal || !!state.mealOutcomeUncertain;
      cancel.addEventListener('click', () => {
        if (controller?.cancelMealPreview()) status.textContent = 'Meal preview canceled. The account plan was not changed.';
      });
      actions.append(confirm, cancel); section.append(actions);
      if (state.mealOutcomeUncertain) section.append(el('p', 'The save result is uncertain. Retry the same confirmation; it reuses the original idempotency key.', 'calendar-caption'));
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

    function renderUndoPreview(state) {
      const proposal = state.undoPreview;
      if (!proposal) return;
      const section = el('section', undefined, 'owned-plan-preview owned-plan-undo-preview');
      section.setAttribute('aria-labelledby', 'owned-plan-undo-title');
      const heading = el('h4', 'Review account-plan undo');
      heading.id = 'owned-plan-undo-title';
      heading.tabIndex = -1;
      section.append(heading);
      section.append(el('p', 'This server-derived preview restores the prior account-plan snapshot. Nothing changes until you confirm. The calendar on this device is not changed.', 'calendar-caption'));
      section.append(el('p', `Plan revision ${proposal.base_revision}`, 'calendar-caption'));
      const changes = el('ol', undefined, 'owned-plan-preview-changes');
      for (const change of proposal.changes) {
        const row = el('li');
        row.append(el('strong', change.before.title));
        row.append(el('span', `Current account snapshot: ${formatTime(change.before.start)}–${formatTime(change.before.end)}${change.before.outfit_snapshot ? ` · ${change.before.outfit_snapshot.name}` : ''}`));
        row.append(el('span', `Restored snapshot: ${formatTime(change.after.start)}–${formatTime(change.after.end)}${change.after.outfit_snapshot ? ` · ${change.after.outfit_snapshot.name}` : ''}`));
        changes.append(row);
      }
      section.append(changes, el('p', proposal.explanation, 'calendar-caption'));
      const actions = el('div', undefined, 'owned-plan-preview-actions');
      const confirm = el('button', state.undoOutcomeUncertain ? 'Retry same undo confirmation safely' : 'Confirm and save this undo', 'primary-button');
      confirm.type = 'button';
      confirm.disabled = state.undoApplying || state.selecting;
      confirm.addEventListener('click', () => controller?.confirmUndo({ confirmed: true }).catch(() => {}));
      const cancel = el('button', 'Cancel undo preview', 'cancel-button');
      cancel.type = 'button';
      cancel.disabled = state.undoApplying || state.undoOutcomeUncertain;
      cancel.addEventListener('click', () => {
        if (controller?.cancelUndoPreview()) historyStatus.textContent = 'Undo preview canceled. The account plan was not changed.';
      });
      actions.append(confirm, cancel);
      section.append(actions);
      if (state.undoOutcomeUncertain) section.append(el('p', 'The save result is uncertain. Retry this same confirmation to safely check its original outcome; do not create a new undo preview.', 'calendar-caption'));
      section.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        if (controller?.cancelUndoPreview()) {
          event.preventDefault();
          event.stopPropagation();
        }
      });
      undoPreviewContainer.replaceChildren(section);
    }

    function focusUndoTrigger(sourceId) {
      if (typeof sourceId !== 'string') return false;
      const trigger = Array.from(historyList.querySelectorAll('[data-undo-source]'))
        .find(button => button.getAttribute('data-undo-source') === sourceId);
      if (!trigger || trigger.disabled) return false;
      trigger.focus({ preventScroll: true });
      return true;
    }

    function renderHistory(state) {
      historyList.replaceChildren();
      undoPreviewContainer.replaceChildren();
      if (!state.selectedPlan) {
        historyStatus.textContent = '';
        historyMoreButton.hidden = true;
        return;
      }
      historyMoreButton.hidden = !state.historyNextBefore;
      historyMoreButton.disabled = !!state.historyLoadingMore || !!state.historyLoading || !!state.undoPreview || !!state.undoPreviewing || !!state.undoApplying || !!state.undoOutcomeUncertain;
      historyMoreButton.textContent = state.historyLoadingMore ? 'Loading older changes…' : 'Load older changes';
      if (state.historyLoading) historyStatus.textContent = 'Loading recent account-plan changes…';
      else if (state.historyError) historyStatus.textContent = state.historyError.message;
      else if (!state.historyEntries.length) historyStatus.textContent = 'No confirmed account-plan changes are available to review.';
      else historyStatus.textContent = `Showing ${state.historyEntries.length} recent account change${state.historyEntries.length === 1 ? '' : 's'}.`;
      historyStatus.setAttribute('role', state.historyError ? 'alert' : 'status');
      const typeLabel = { move: 'Move', outfit_attachment: 'Outfit attached', meal_attachment: 'Meal attached', undo: 'Undo' };
      state.historyEntries.forEach((entry, index) => {
        const row = el('li', undefined, 'owned-plan-history-entry');
        const metadata = el('p', `${typeLabel[entry.proposal_type]} · revision ${entry.applied_revision} · ${entry.change_count} changed item${entry.change_count === 1 ? '' : 's'} · ${formatTime(entry.created_at)}`, 'calendar-caption');
        row.append(metadata);
        if (entry.undoable && index === 0 && state.historyRevision === state.selectedPlan.revision) {
          const button = el('button', state.undoPreviewing ? 'Preparing undo preview…' : 'Preview undo of latest change', 'secondary-button');
          button.type = 'button';
          button.disabled = !!state.undoPreviewing || !!state.undoApplying || !!state.undoPreview || !!state.undoOutcomeUncertain || !!state.selecting;
          button.setAttribute('aria-label', `Preview undo of latest change at revision ${entry.applied_revision}`);
          button.setAttribute('data-undo-source', entry.proposal_id);
          button.addEventListener('click', () => controller?.previewUndo(entry.proposal_id).catch(() => {}));
          row.append(button);
        } else if (entry.proposal_type === 'undo') {
          row.append(el('span', 'Undo entries cannot themselves be undone.', 'calendar-caption'));
        }
        historyList.append(row);
      });
      if (state.undoPreviewing) historyStatus.textContent = 'Preparing a read-only undo preview. Nothing has been applied.';
      if (state.undoApplying) historyStatus.textContent = 'Saving the explicitly confirmed undo to your account…';
      if (state.notice && /undo/i.test(state.notice)) historyStatus.textContent = state.notice;
      renderUndoPreview(state);
    }

    function render(state) {
      const priorUndoUi = previousUndoUi;
      const priorMealUi = previousMealUi;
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
        selection: state.undoApplying ? 'Saving the explicitly confirmed account-plan undo…'
          : state.applying ? 'Saving this confirmed account-plan move…'
        : state.attachingOutfit ? 'Saving the confirmed outfit to the account plan…'
          : state.attachingMeal ? 'Saving the explicitly confirmed meal to your account plan…'
            : state.mealLoading ? 'Loading your account meal context and eligible recipes…'
              : state.outfitLoading ? 'Loading or refreshing the account wardrobe…'
              : state.selecting ? 'Opening or refreshing the selected account plan…'
              : state.previewing ? 'Requesting a move preview from the account service…'
                : state.applyOutcomeUncertain ? 'The apply result is uncertain; retry the same confirmation.'
                  : state.outfitOutcomeUncertain ? 'The outfit attachment result is uncertain; retry the same confirmation.'
                    : state.mealOutcomeUncertain ? 'The meal save result is uncertain; retry the same confirmation.'
                : state.error?.message || state.notice || 'Choose a plan to see its events.'
      };
      status.textContent = messages[state.status] || 'Account plans are read-only here.';
      if (state.status === 'error' || state.status === 'unauthenticated' || state.error) status.setAttribute('role', 'alert');
      else status.setAttribute('role', 'status');
      const createLocked = !!state.createPreview || !!state.creating || !!state.createOutcomeUncertain;
      loadButton.disabled = state.status === 'loading' || state.previewing || state.applying || state.undoApplying || !!state.previewProposal || !!state.undoPreview || state.applyOutcomeUncertain || state.undoOutcomeUncertain || createLocked;
      wardrobeButton.disabled = state.outfitLoading || state.attachingOutfit || state.previewing || state.applying || state.undoApplying || !!state.previewProposal || !!state.undoPreview || state.undoOutcomeUncertain || !!state.outfitPreview || state.applyOutcomeUncertain || state.outfitOutcomeUncertain || createLocked;
      wardrobeButton.textContent = state.wardrobe
        ? `Refresh account wardrobe${state.wardrobeStale ? ' (out of date)' : ` · revision ${state.wardrobe.revision}`}`
        : state.outfitLoading ? 'Loading account wardrobe…' : 'Load account wardrobe';
      moreButton.hidden = !state.nextAfter;
      moreButton.disabled = !!state.loadingMore || state.previewing || state.applying || state.undoApplying || !!state.previewProposal || !!state.undoPreview || state.undoOutcomeUncertain || state.applyOutcomeUncertain || createLocked;
      if (state.loadingMore) moreButton.textContent = 'Loading…';
      else moreButton.textContent = 'Load more plans';
      dateInput.disabled = state.selecting || state.previewing || state.applying || state.undoApplying || !!state.previewProposal || state.applyOutcomeUncertain || createLocked;
      const hasPlans = (state.plans || []).length > 0;
      const accountListLoaded = state.status === 'empty' || state.status === 'ready' || state.status === 'selection';
      createSection.hidden = !accountListLoaded && !state.createPreview;
      document.getElementById('owned-plan-create-title').textContent = hasPlans
        ? 'Create another account plan'
        : 'Create your first account plan';
      const formLocked = createLocked || !!state.selecting || !!state.previewing || !!state.applying || !!state.undoPreview || !!state.undoApplying || !!state.undoOutcomeUncertain;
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
        button.disabled = !!state.selecting || !!state.previewing || !!state.applying || !!state.undoApplying || !!state.previewProposal || state.applyOutcomeUncertain || createLocked;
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
        const mealPreview = renderMealPreview(state);
        if (mealPreview) detail.append(mealPreview);
      }

      renderHistory(state);

      // The history list is rebuilt on every state update. Preserve a clear
      // keyboard focus path while the trigger is replaced, then move focus into
      // the new preview. Escape/cancel returns focus to the same history entry.
      if (state.undoPreviewing && !priorUndoUi.previewing) historyStatus.focus({ preventScroll: true });
      else if (state.undoPreview && !priorUndoUi.preview) {
        const heading = undoPreviewContainer.querySelector('#owned-plan-undo-title');
        heading?.focus({ preventScroll: true });
      } else if (priorUndoUi.previewing && !state.undoPreviewing && !state.undoPreview) {
        historyStatus.focus({ preventScroll: true });
      } else if (priorUndoUi.applying && !state.undoApplying && state.undoOutcomeUncertain) {
        historyStatus.focus({ preventScroll: true });
      } else if (priorUndoUi.preview && !state.undoPreview && priorUndoUi.planId === state.selectedPlan?.plan_id) {
        if (/undo preview canceled/i.test(state.notice || '')) focusUndoTrigger(priorUndoUi.sourceId);
        else historyStatus.focus({ preventScroll: true });
      }
      if (state.mealPreview && !priorMealUi.preview) {
        detail.querySelector('#owned-plan-meal-preview-title')?.focus({ preventScroll: true });
      } else if (priorMealUi.preview && !state.mealPreview &&
          priorMealUi.planId === state.selectedPlan?.plan_id && /meal preview canceled/i.test(state.notice || '')) {
        document.getElementById(`owned-plan-meal-review-${priorMealUi.itemId}`)?.focus({ preventScroll: true });
      }
      previousUndoUi = {
        preview: state.undoPreview,
        previewing: !!state.undoPreviewing,
        applying: !!state.undoApplying,
        sourceId: state.undoSourceId || priorUndoUi.sourceId,
        planId: state.selectedPlan?.plan_id || priorUndoUi.planId,
      };
      previousMealUi = {
        preview: state.mealPreview,
        itemId: state.mealPreview?.itemId || priorMealUi.itemId,
        planId: state.selectedPlan?.plan_id || priorMealUi.planId,
      };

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
      historyList.replaceChildren();
      undoPreviewContainer.replaceChildren();
      historyStatus.textContent = '';
      historyMoreButton.hidden = true;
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
    historyMoreButton.addEventListener('click', () => controller?.loadHistoryMore().catch(() => {}));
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
    window.addEventListener('lifeplanner:session-changed', () => {
      // A replacement session must never inherit the previous session's
      // rendered plan, history, or undo recovery details, even briefly while
      // the new API client is being constructed.
      controller?.destroy();
      controller = null;
      focusedCreatedPlan = null;
      previousUndoUi = { preview: null, previewing: false, applying: false, sourceId: null, planId: null };
      previousMealUi = { preview: null, itemId: null, planId: null };
      hideAndClearAccountPlans('Sign-in changed; account plans are hidden until this session reloads them.');
      connectSession();
    });
    connectSession();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
  else initialize();
})();
