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

    function render(state) {
      list.replaceChildren();
      detail.replaceChildren();
      const messages = {
        unconfigured: 'Account sign-in is not configured here. No account request has been made.',
        idle: 'Choose Load account plans to request the list for this sign-in.',
        loading: 'Loading account plans…',
        ready: `Loaded ${state.plans.length} account plan${state.plans.length === 1 ? '' : 's'}. Choose one to open it.`,
        empty: 'No saved account plans were found for this sign-in.',
        error: state.error?.message || 'Saved account plans could not be loaded. Try again.',
        unauthenticated: state.error?.message || 'Sign in again to view account plans.',
        selection: state.selecting ? 'Opening the selected account plan…' : 'Choose a plan to see its events.'
      };
      status.textContent = messages[state.status] || 'Account plans are read-only here.';
      if (state.status === 'error' || state.status === 'unauthenticated') status.setAttribute('role', 'alert');
      else status.setAttribute('role', 'status');
      loadButton.disabled = state.status === 'loading';
      moreButton.hidden = !state.nextAfter;
      moreButton.disabled = !!state.loadingMore;
      if (state.loadingMore) moreButton.textContent = 'Loading…';
      else moreButton.textContent = 'Load more plans';

      for (const plan of state.plans || []) {
        const item = el('li');
        const button = el('button', `Plan ${plan.plan_id} · revision ${plan.revision}`);
        button.type = 'button';
        button.className = 'owned-plan-choice';
        button.setAttribute('aria-pressed', String(state.selectedPlan?.plan_id === plan.plan_id));
        button.disabled = !!state.selecting;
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
          for (const event of plan.items) {
            const row = el('li');
            row.append(el('strong', event.title));
            row.append(el('span', `${event.kind} · ${formatTime(event.start)}–${formatTime(event.end)}`));
            events.append(row);
          }
          detail.append(events);
        }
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
