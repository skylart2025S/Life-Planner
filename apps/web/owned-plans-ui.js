(function () {
  'use strict';

  function localDateValue(date) {
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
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
    const moreButton = document.getElementById('owned-plans-more');
    const status = document.getElementById('owned-plans-status');
    const list = document.getElementById('owned-plans-list');
    const dateInput = document.getElementById('owned-plan-week');
    const detail = document.getElementById('owned-plan-detail');
    dateInput.value = localDateValue(new Date());
    let controller = null;
    let hadConnectedSession = false;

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

    function render(state) {
      list.replaceChildren();
      detail.replaceChildren();
      const messages = {
        unconfigured: 'Account sign-in is not configured here. No account request has been made.',
        idle: 'Choose Load account plans to request the list for this sign-in.',
        loading: 'Loading account plans…',
        ready: `Loaded ${state.plans.length} account plan${state.plans.length === 1 ? '' : 's'}. Choose one to open it.`,
        empty: 'No saved account plans were found for this sign-in.',
        error: state.notice || state.error?.message || 'Saved account plans could not be loaded. Try again.',
        unauthenticated: state.error?.message || 'Sign in again to view account plans.',
        selection: state.applying ? 'Saving this confirmed account-plan move…'
          : state.selecting ? 'Opening or refreshing the selected account plan…'
            : state.previewing ? 'Requesting a move preview from the account service…'
              : state.applyOutcomeUncertain ? 'The apply result is uncertain; retry the same confirmation.'
                : state.error?.message || state.notice || 'Choose a plan to see its events.'
      };
      status.textContent = messages[state.status] || 'Account plans are read-only here.';
      if (state.status === 'error' || state.status === 'unauthenticated' || state.error) status.setAttribute('role', 'alert');
      else status.setAttribute('role', 'status');
      loadButton.disabled = state.status === 'loading' || state.previewing || state.applying || !!state.previewProposal || state.applyOutcomeUncertain;
      moreButton.hidden = !state.nextAfter;
      moreButton.disabled = !!state.loadingMore || state.previewing || state.applying || !!state.previewProposal || state.applyOutcomeUncertain;
      if (state.loadingMore) moreButton.textContent = 'Loading…';
      else moreButton.textContent = 'Load more plans';
      dateInput.disabled = state.selecting || state.previewing || state.applying || !!state.previewProposal || state.applyOutcomeUncertain;

      for (const plan of state.plans || []) {
        const item = el('li');
        const button = el('button', `Plan ${plan.plan_id} · revision ${plan.revision}`);
        button.type = 'button';
        button.className = 'owned-plan-choice';
        button.setAttribute('aria-pressed', String(state.selectedPlan?.plan_id === plan.plan_id));
        button.disabled = !!state.selecting || !!state.previewing || !!state.applying || !!state.previewProposal || state.applyOutcomeUncertain;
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
      }
    }

    function hideAndClearAccountPlans(message) {
      list.replaceChildren();
      detail.replaceChildren();
      status.textContent = '';
      moreButton.hidden = true;
      controls.hidden = true;
      availability.hidden = false;
      availability.textContent = message;
    }

    function connectSession() {
      controller?.destroy();
      controller = null;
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
        getRange: () => rangeForDate(dateInput.value),
        onState: render
      });
      hadConnectedSession = true;
      controls.hidden = false;
      availability.hidden = true;
      loadButton.disabled = false;
    }

    loadButton.addEventListener('click', () => controller?.refresh().catch(() => {}));
    moreButton.addEventListener('click', () => controller?.loadMore().catch(() => {}));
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
