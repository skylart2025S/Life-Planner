(function () {
  'use strict';
  const D = window.CalendarDomain;
  const W = window.Wardrobe;
  const R = window.RecurrenceDomain;
  const RU = window.RecurrenceUI;
  const $ = id => document.getElementById(id);
  const KEEP_EXISTING_SNAPSHOT = '__keep_existing_outfit_snapshot__';
  const kinds = { workout: 'Workout', study: 'Focus', meal: 'Meal', clothing: 'Clothing', personal: 'Personal' };
  const icons = {
    workout: 'M6 6v12m-3-9v6m15-9v12m3-9v6M6 12h12',
    study: 'M12 5v15M3 4h5a4 4 0 0 1 4 2 4 4 0 0 1 4-2h5v15h-5a5 5 0 0 0-4 1 5 5 0 0 0-4-1H3Z',
    meal: 'M4 3v7a3 3 0 0 0 6 0V3M7 3v18m12-18c-4 3-4 8 0 9V3Zm0 9v9',
    clothing: 'm8 3-5 3-2 5 5 2v8h12v-8l5-2-2-5-5-3a4 4 0 0 1-8 0Z',
    personal: 'm4 19 5-6 4 3 7-10m-6 0h6v6'
  };
  let state = null, token, store, stale = false, busy = false, editing = null, review = null;
  let routineState = null, routineToken, routineStore, routineStale = false, routineEditing = null, routinePreview = null, routineItems = [];
  let wardrobeState = null, wardrobeToken, wardrobeError = 'Wardrobe has not been loaded.';
  const today = new Date(); today.setHours(12, 0, 0, 0);
  let selected = bounded(today), month = new Date(selected.getFullYear(), selected.getMonth(), 1, 12);
  function bounded(date) { return new Date(Math.max(new Date(2000, 0, 1, 12).getTime(), Math.min(new Date(2100, 11, 31, 12).getTime(), date.getTime()))); }
  function el(tag, text, className) { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
  function key(date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; }
  function dateLabel(date) { return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' }).format(date); }
  function instantLabel(value) { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value)); }
  function icon(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', icons[kind]); svg.append(path); return svg;
  }
  function message(text) { $('calendar-error').hidden = true; $('calendar-status').textContent = text; }
  function error(text) {
    $('calendar-status').textContent = ''; $('calendar-error').replaceChildren(el('span', text)); $('calendar-error').hidden = false;
    const reload = el('button', 'Reload saved plans'); reload.type = 'button'; reload.addEventListener('click', reviewReload); $('calendar-error').append(reload);
  }
  function controls() {
    const locked = !state || stale || busy || !!review || !navigator.locks;
    document.querySelectorAll('#plan-form input, #plan-form select, #plan-form button, #agenda-list button, #add-plan').forEach(node => { node.disabled = locked; });
    $('reload-plans').disabled = busy || !!review;
    $('review-confirm').disabled = busy; $('review-cancel').disabled = busy;
    $('undo-calendar-change').disabled = busy || stale || !!review || !navigator.locks;
    $('undo-calendar-change').hidden = !state?.undo || stale || !navigator.locks;
    document.querySelectorAll('#calendar-error button').forEach(node => { node.disabled = busy || !!review; });
    const routineLocked = !state || !routineState || stale || routineStale || busy || !!review || !navigator.locks;
    document.querySelectorAll('#routine-form input, #routine-form select, #routine-form button, #routine-list button, #routine-confirm, #routine-preview-cancel').forEach(node => { node.disabled = routineLocked; });
    document.querySelectorAll('#routine-preview-list input, #routine-preview-list select, #routine-preview-list button, #routine-preview button').forEach(node => { node.disabled = routineLocked; });
    $('routine-confirm').disabled = routineLocked || !routinePreview?.ready;
    if (!navigator.locks) $('routine-storage-help').textContent = 'This browser cannot safely coordinate device saving. Routines are read-only here; use a current browser over localhost or HTTPS.';
    else if (routineStale || stale) $('routine-storage-help').textContent = 'Saved plans or routines changed in another tab. Reload the changed data before continuing.';
    $('previous-month').disabled = month.getFullYear() === 2000 && month.getMonth() === 0;
    $('next-month').disabled = month.getFullYear() === 2100 && month.getMonth() === 11;
    // A fixed event must first be unlocked with its existing interval unchanged.
    const fixed = state?.events.find(item => item.id === editing)?.fixed;
    $('plan-start').readOnly = !!fixed; $('plan-end').readOnly = !!fixed;
  }
  function eventsOn(date) {
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
    return [...(state?.events || []), ...routineItems].filter(item => Date.parse(item.start) < end && Date.parse(item.end) > start).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  }
  function chooseDate(date, focus = false) {
    selected = bounded(date); month = new Date(selected.getFullYear(), selected.getMonth(), 1, 12); render();
    if (focus) $(`date-${key(selected)}`)?.focus();
  }
  function shiftMonth(delta, focus = false) {
    const target = new Date(month.getFullYear(), month.getMonth() + delta, 1, 12);
    target.setDate(Math.min(selected.getDate(), new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate())); chooseDate(target, focus);
  }
  function render() {
    refreshRoutineOccurrences();
    const grid = $('days-grid'); grid.replaceChildren();
    const heading = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(month);
    $('week-title').textContent = heading; grid.setAttribute('aria-label', `${heading} dates`);
    const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    const offset = new Date(month.getFullYear(), month.getMonth(), 1).getDay();
    for (let cell = 0; cell < Math.ceil((days + offset) / 7) * 7; cell++) {
      const day = cell - offset + 1;
      if (day < 1 || day > days) { const blank = el('div', undefined, 'empty-cell'); blank.setAttribute('aria-hidden', 'true'); grid.append(blank); continue; }
      const date = new Date(month.getFullYear(), month.getMonth(), day, 12), items = eventsOn(date);
      const button = el('button', undefined, 'calendar-day'); button.type = 'button'; button.id = `date-${key(date)}`;
      button.tabIndex = key(date) === key(selected) ? 0 : -1; button.setAttribute('aria-pressed', String(key(date) === key(selected)));
      if (key(date) === key(today)) button.setAttribute('aria-current', 'date');
      button.setAttribute('aria-label', `${dateLabel(date)}. ${state ? `${items.length} ${items.length === 1 ? 'plan' : 'plans'}` : 'Saved plans unavailable'}`);
      const tiles = el('span', undefined, 'date-tiles'); tiles.setAttribute('aria-hidden', 'true');
      for (const item of items.slice(0, items.length > 2 ? 1 : 2)) { const tile = el('span', undefined, `mini-tile ${item.kind}`); tile.append(icon(item.kind)); tiles.append(tile); }
      if (items.length > 2) tiles.append(el('span', `+${items.length - 1}`, 'tile-overflow'));
      button.append(el('span', String(day), 'day-number'), tiles); button.addEventListener('click', () => chooseDate(date, true));
      button.addEventListener('keydown', event => {
        const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -date.getDay(), End: 6 - date.getDay() }[event.key];
        if (delta !== undefined) { event.preventDefault(); chooseDate(new Date(date.getFullYear(), date.getMonth(), day + delta, 12), true); }
        else if (event.key === 'PageUp' || event.key === 'PageDown') { event.preventDefault(); shiftMonth(event.key === 'PageUp' ? -1 : 1, true); }
      }); grid.append(button);
    }
    renderAgenda(); $('event-count').textContent = state ? `${state.events.length} one-off plans · ${routineItems.length} weekly occurrences` : 'Saved plans unavailable'; controls();
  }
  function action(text, handler, label) { const button = el('button', text); button.type = 'button'; button.addEventListener('click', handler); button.setAttribute('aria-label', label); return button; }
  function renderAgenda() {
    const items = eventsOn(selected), list = $('agenda-list'); list.replaceChildren(); $('day-title').textContent = dateLabel(selected);
    $('day-count').textContent = state ? `${items.length} ${items.length === 1 ? 'plan' : 'plans'}` : '';
    if (!items.length) list.append(el('p', state ? 'Nothing planned. Add a plan to make this day yours.' : 'Your saved plans could not be loaded. See the storage message above.', 'empty-agenda'));
    for (const item of items) {
      const row = el('article', undefined, 'agenda-item'), tile = el('div', undefined, `agenda-icon ${item.kind}`); tile.append(icon(item.kind));
      const details = el('div', undefined, 'agenda-details'); details.append(el('h3', item.title), el('p', `${instantLabel(item.start)} – ${instantLabel(item.end)}`));
      if (item.fixed) details.append(el('span', 'Fixed time', 'fixed-tag'));
      const outfit = D.outfitStatus(item, wardrobeState);
      if (outfit.status !== 'none') {
        const linked = el('div', undefined, `event-outfit ${outfit.status}`);
        linked.append(el('strong', `Outfit: ${outfit.link.name}`), el('span', outfit.link.garments.map(garment => garment.name).join(' · ')));
        if (outfit.status === 'unavailable') linked.append(el('span', 'Unavailable in the saved wardrobe. These recorded details remain with this plan.', 'outfit-unavailable'));
        else if (outfit.status === 'changed') linked.append(el('span', 'Changed in the saved wardrobe. This plan keeps the outfit and garment details recorded when it was linked.', 'outfit-changed'));
        else linked.append(el('span', 'Available in the saved wardrobe.'));
        details.append(linked);
      }
      const actions = el('div', undefined, 'event-actions');
      if (item.routineGenerated) {
        details.append(el('span', `Weekly · ${item.timeZone}`, 'fixed-tag'));
        actions.append(action('Edit routine', () => editRoutine(item.routineId), `Edit routine ${item.title}`));
        actions.append(action('Skip this date', () => previewRoutineDateOperation('skip-date', item.routineId, item.recurrenceDate), `Skip ${item.recurrenceDate} for ${item.title}`));
      } else actions.append(action('Edit / move', () => editEvent(item), `Edit or move ${item.title}`), action('Delete', () => reviewOperation({ type: 'delete', id: item.id }), `Delete ${item.title}`));
      row.append(tile, details, actions); list.append(row);
    }
  }
  const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function routineError(text) {
    const box = $('routine-error'); box.replaceChildren(el('span', text)); box.hidden = false;
    const reload = el('button', 'Reload routines'); reload.type = 'button'; reload.addEventListener('click', () => {
      if (!window.confirm('Discard unsaved routine edits and reload the routines saved on this device?')) return;
      loadRoutines(); resetRoutineForm(); render();
    }); box.append(reload);
  }
  function loadRoutines() {
    routineStale = false; routineState = null; routineToken = undefined; routineItems = [];
    try { routineStore ||= RU.createStore(window.localStorage); const saved = routineStore.load(); routineState = saved.state; routineToken = saved.token; $('routine-error').hidden = true; }
    catch (e) { routineError(e.message); }
    if (routineState) renderRoutineList();
    controls();
  }
  function refreshRoutineOccurrences() {
    if (!routineState) { routineItems = []; return; }
    try {
      const report = RU.conflictReport(state?.events || [], routineState.routines);
      routineItems = RU.calendarEvents(routineState.routines);
      const unresolved = report.unresolved.length;
      if (unresolved) $('routine-storage-help').textContent = `${unresolved} occurrence${unresolved === 1 ? ' needs' : 's need'} a daylight-saving choice. Edit the affected routine before changing overlapping plans.`;
    } catch (e) { routineItems = []; routineError(e.message); }
  }
  function renderRoutineList() {
    const list = $('routine-list'); list.replaceChildren();
    if (!routineState?.routines.length) { list.append(el('p', 'No weekly routines yet.', 'empty-agenda')); return; }
    for (const item of routineState.routines) {
      const rule = item.rule, card = el('article', undefined, 'agenda-item'), details = el('div', undefined, 'agenda-details');
      const expanded = RU.expanded(item);
      details.append(el('h3', rule.title), el('p', `${weekdayNamesFor(rule.weekdays)} · ${rule.localStartTime} · ${rule.timeZone}`));
      details.append(el('p', `${rule.startDate} through ${rule.endDate} · ${item.paused ? 'Paused' : 'Repeats weekly on this device'}`));
      if (item.outfit) {
        const outfit = D.outfitStatus(item, wardrobeState), linked = el('div', undefined, `event-outfit ${outfit.status}`);
        linked.append(el('strong', `Outfit: ${outfit.link.name}`), el('span', outfit.link.garments.map(garment => garment.name).join(' · ')));
        if (outfit.status === 'unavailable') linked.append(el('span', 'Unavailable in the saved wardrobe. This routine and its generated dates keep the recorded outfit details.', 'outfit-unavailable'));
        else if (outfit.status === 'changed') linked.append(el('span', 'Changed in the saved wardrobe. This routine keeps the recorded outfit details.', 'outfit-changed'));
        else linked.append(el('span', 'Available in the saved wardrobe.'));
        details.append(linked);
      }
      if (expanded.unresolved.length) details.append(el('span', `${expanded.unresolved.length} occurrence${expanded.unresolved.length === 1 ? '' : 's'} need a daylight-saving choice before overlapping plans can change.`, 'outfit-unavailable'));
      if (item.skippedDates.length) {
        const skipped = el('div', undefined, 'event-actions'); skipped.append(el('span', `Skipped dates: ${item.skippedDates.join(', ')}`));
        for (const date of item.skippedDates) skipped.append(action(`Restore ${date}`, () => previewRoutineDateOperation('restore-date', rule.id, date), `Restore ${date} for ${rule.title}`));
        details.append(skipped);
      }
      if (!item.paused) for (const occurrence of expanded.unresolved) {
        const row = el('div', undefined, 'event-actions'); row.append(el('span', `${occurrence.date} · daylight-saving ${occurrence.reason}`));
        row.append(action('Skip this date', () => previewRoutineDateOperation('skip-date', rule.id, occurrence.date), `Skip ${occurrence.date} for ${rule.title}`)); details.append(row);
      }
      const actions = el('div', undefined, 'event-actions');
      actions.append(action('Edit routine', () => editRoutine(rule.id), `Edit routine ${rule.title}`));
      actions.append(action(item.paused ? 'Resume' : 'Pause', () => previewRoutineOperation(item.paused ? 'resume' : 'pause', rule.id), `${item.paused ? 'Resume' : 'Pause'} ${rule.title}`));
      actions.append(action('Delete routine', () => previewRoutineOperation('delete', rule.id), `Delete routine ${rule.title}`));
      card.append(details, actions); list.append(card);
    }
  }
  function weekdayNamesFor(days) { return days.map(day => weekdayNames[day]).join(', '); }
  function resetRoutineForm() {
    routineEditing = null; routinePreview = null; $('routine-form').reset(); $('routine-id').value = '';
    $('routine-zone').value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    $('routine-start-date').value = key(selected); const end = new Date(selected); end.setDate(end.getDate() + 27); if (end.getFullYear() > 2100) end.setFullYear(2100, 11, 31); $('routine-end-date').value = key(end);
    $('routine-time').value = '09:00'; $('routine-duration').value = '60';
    renderRoutineOutfitOptions(null);
    $('routine-preview').hidden = true; $('routine-cancel-edit').hidden = true; $('routine-preview-button').textContent = 'Preview routine'; controls();
  }
  function editRoutine(id) {
    if (!routineState || routineStale || stale || busy || review || !navigator.locks) return;
    const item = routineState.routines.find(value => value.rule.id === id); if (!item) return;
    routineEditing = id; const rule = item.rule;
    $('routine-id').value = id; $('routine-name').value = rule.title; $('routine-kind').value = rule.kind;
    $('routine-zone').value = rule.timeZone; $('routine-start-date').value = rule.startDate; $('routine-end-date').value = rule.endDate;
    $('routine-time').value = rule.localStartTime; $('routine-duration').value = String(rule.durationMinutes); $('routine-paused').checked = item.paused;
    renderRoutineOutfitOptions(item);
    document.querySelectorAll('[name="routine-weekday"]').forEach(box => { box.checked = rule.weekdays.includes(Number(box.value)); });
    $('routine-cancel-edit').hidden = false; $('routine-preview-button').textContent = 'Preview routine changes'; $('routine-preview').hidden = true;
    $('routine-name').focus(); controls();
  }
  function renderRoutineOutfitOptions(original) {
    const select = $('routine-outfit'); select.replaceChildren();
    const none = el('option', wardrobeState?.outfits.length ? 'No linked outfit' : 'No saved outfits on this device'); none.value = ''; select.append(none);
    if (wardrobeState) for (const outfit of wardrobeState.outfits) {
      const link = D.linkedOutfit(outfit.id, wardrobeState);
      const option = el('option', `${link.name} · ${link.garments.map(garment => garment.name).join(' / ')}`); option.value = outfit.id; select.append(option);
    }
    const current = original?.outfit;
    const currentStatus = current ? D.outfitStatus(original, wardrobeState).status : 'none';
    if (current && currentStatus !== 'available') {
      const option = el('option', `Keep recorded outfit: ${current.name} (${currentStatus === 'changed' ? 'saved outfit changed' : 'outfit unavailable'})`);
      option.value = KEEP_EXISTING_SNAPSHOT; select.append(option); select.value = KEEP_EXISTING_SNAPSHOT;
    } else if (current) select.value = current.id;
    $('routine-outfit-help').textContent = wardrobeError
      ? 'The saved wardrobe cannot be read. Existing outfit details stay attached; new links are disabled.'
      : currentStatus === 'changed'
        ? 'The saved outfit has changed. This routine keeps the recorded details unless you choose a current outfit or remove the link.'
        : currentStatus === 'unavailable'
          ? 'This outfit is no longer available. Its recorded details stay attached unless you choose a current outfit or remove the link.'
          : 'Optional. Only currently saved outfits can be linked. The routine stores a snapshot in this browser only.';
  }
  function routineFromForm() {
    const previous = routineState.routines.find(item => item.rule.id === routineEditing);
    const rule = RU.validateRule({
      id: routineEditing || crypto.randomUUID(), title: $('routine-name').value.trim(), kind: $('routine-kind').value,
      timeZone: $('routine-zone').value.trim(), startDate: $('routine-start-date').value, endDate: $('routine-end-date').value,
      localStartTime: $('routine-time').value, durationMinutes: Number($('routine-duration').value),
      weekdays: [...document.querySelectorAll('[name="routine-weekday"]:checked')].map(box => Number(box.value))
    });
    const weekdays = RU.validateRule(rule).weekdays;
    const skippedDates = (previous?.skippedDates || []).filter(date => date >= rule.startDate && date <= rule.endDate && weekdays.includes(new Date(`${date}T00:00:00Z`).getUTCDay()));
    const choice = $('routine-outfit').value;
    const outfit = choice === KEEP_EXISTING_SNAPSHOT ? previous?.outfit : choice ? D.linkedOutfit(choice, wardrobeState) : undefined;
    const routine = { rule, paused: $('routine-paused').checked, choices: (previous?.choices || []).filter(choice => choice.date >= rule.startDate && choice.date <= rule.endDate), skippedDates };
    if (outfit) routine.outfit = outfit;
    return routine;
  }
  function routineOutfitChange(preview) {
    const previous = routineState.routines.find(item => item.rule.id === preview.id)?.outfit;
    const next = preview.candidate.outfit;
    if (!previous && !next) return 'No outfit is linked to this routine.';
    const same = previous && next && JSON.stringify(previous) === JSON.stringify(next);
    const verb = !previous ? 'Attach outfit' : !next ? 'Remove outfit link' : same ? 'Keep linked outfit' : 'Replace outfit';
    const link = next || previous;
    const state = next ? D.outfitStatus(preview.candidate, wardrobeState).status : 'none';
    const suffix = state === 'unavailable' ? ' · unavailable in saved wardrobe' : state === 'changed' ? ' · changed in saved wardrobe' : ' · available in saved wardrobe';
    return `${verb}: ${link.name} · ${link.garments.map(garment => garment.name).join(' / ')}${suffix}.`;
  }
  function routineOptionLabel(occurrence, option) {
    const instant = instantLabel(option.instant), offset = option.offsetMinutes >= 0 ? `UTC+${(option.offsetMinutes / 60).toString()}` : `UTC${(option.offsetMinutes / 60).toString()}`;
    const adjustment = option.choice ? `${option.choice === 'shift-forward' ? 'Shift forward' : 'Shift backward'} ${Math.abs(option.adjustmentMinutes)} minutes` : 'Choose this repeated time';
    return `${adjustment}: ${option.localDateTime || occurrence.date} (${offset}; ${instant})`;
  }
  function renderRoutinePreview() {
    const preview = routinePreview; const list = $('routine-preview-list'); list.replaceChildren(); preview.error = null;
    $('routine-preview').hidden = false; $('routine-preview-error').hidden = true;
    if (preview.operation === 'delete') {
      $('routine-preview-title').textContent = `Delete “${preview.title}”?`;
      $('routine-preview-note').textContent = 'This removes the device-only weekly rule and its generated calendar occurrences after you confirm.';
      list.append(el('p', 'No one-off plans are deleted.'));
    } else if (preview.operation === 'skip-date' || preview.operation === 'restore-date') {
      $('routine-preview-title').textContent = `${preview.operation === 'skip-date' ? 'Skip' : 'Restore'} ${preview.date} for “${preview.title}”?`;
      $('routine-preview-note').textContent = preview.operation === 'skip-date' ? 'Only this scheduled local date will be skipped. The weekly rule remains unchanged.' : 'This date will return to the weekly schedule after confirmation. It must not conflict with another plan.';
      preview.unresolved = preview.generated.filter(occurrence => occurrence.status !== 'resolved').length;
      const saved = routineState.routines.find(item => item.rule.id === preview.id);
      const before = saved && RU.previewOccurrences(saved).find(occurrence => occurrence.date === preview.date);
      const affected = preview.generated.find(occurrence => occurrence.date === preview.date);
      const beforeLabel = before ? `Before: ${before.status === 'resolved' ? `${instantLabel(before.start)} – ${instantLabel(before.end)}` : `daylight-saving ${before.reason} needs a choice`}. ` : '';
      const afterLabel = affected ? `After: ${affected.status === 'resolved' ? `${instantLabel(affected.start)} – ${instantLabel(affected.end)}` : `daylight-saving ${affected.reason} needs a choice`}.` : 'After: this date is omitted from the generated calendar.';
      list.append(el('p', `${beforeLabel}${afterLabel}`));
      if (preview.operation === 'restore-date' && affected?.status === 'unresolved' && affected.options.length) {
        const label = el('label', `Choose the time for ${preview.date}`), select = document.createElement('select'); select.required = true;
        const placeholder = el('option', 'Choose one'); placeholder.value = ''; select.append(placeholder);
        for (const option of affected.options) { const node = el('option', routineOptionLabel(affected, option)); node.value = option.instant; select.append(node); }
        const selectedChoice = preview.candidate.choices.find(choice => choice.date === preview.date);
        select.value = selectedChoice?.instant || '';
        select.addEventListener('change', () => updateRoutineChoice(preview.date, select.value)); label.append(select); list.append(label);
      }
    } else if (preview.paused) {
      $('routine-preview-title').textContent = `${preview.operation === 'pause' ? 'Pause' : preview.operation === 'resume' ? 'Resume' : 'Save'} “${preview.title}”`;
      $('routine-preview-note').textContent = preview.operation === 'pause' ? 'Generated weekly occurrences will disappear from the calendar after confirmation. The routine definition stays saved on this device.' : preview.operation === 'resume' ? 'Occurrences will return to the calendar after confirmation if none conflict.' : 'This routine will be saved paused and will not generate calendar occurrences.';
      list.append(el('p', 'No occurrences will be generated while this routine is paused.'));
    } else {
      $('routine-preview-title').textContent = `Review “${preview.title}”`;
      $('routine-preview-note').textContent = `${preview.generated.length} occurrence${preview.generated.length === 1 ? '' : 's'} in ${preview.rule.timeZone}. Each appears in your calendar only after you confirm. No events are shifted to resolve conflicts.`;
      const selectedByDate = new Map(preview.candidate.choices.map(choice => [choice.date, choice.instant]));
      let unresolved = 0;
      for (const occurrence of preview.generated) {
        const row = el('div', undefined, 'routine-preview-occurrence');
        if (occurrence.status === 'resolved') row.append(el('strong', `${occurrence.date} · ${occurrence.localStartTime} ${occurrence.timeZone}`), el('span', `${instantLabel(occurrence.start)} – ${instantLabel(occurrence.end)}`));
        else {
          unresolved++;
          row.append(el('strong', `${occurrence.date} · daylight-saving ${occurrence.reason === 'gap' ? 'time does not exist' : occurrence.reason === 'fold' ? 'time repeats' : 'range issue'}`));
          if (occurrence.options.length) {
            const label = el('label', `Choose the time for ${occurrence.date}`), select = document.createElement('select'); select.dataset.routineDate = occurrence.date; select.required = true;
            const placeholder = el('option', 'Choose one'); placeholder.value = ''; select.append(placeholder);
            for (const option of occurrence.options) { const optionNode = el('option', routineOptionLabel(occurrence, option)); optionNode.value = option.instant; select.append(optionNode); }
            select.value = selectedByDate.get(occurrence.date) || '';
            select.addEventListener('change', () => updateRoutineChoice(occurrence.date, select.value)); label.append(select); row.append(label);
          } else row.append(el('span', 'This date cannot be safely scheduled in the supported UTC range. Choose different routine dates or times.', 'outfit-unavailable'));
        }
        list.append(row);
      }
      preview.unresolved = unresolved;
    }
    if (preview.operation === 'save') list.append(el('p', `${routineOutfitChange(preview)} This exact outfit and garment snapshot will be saved only after you confirm; cancel leaves the routine unchanged.`));
    try {
      preview.nextState = applyRoutineOperation(routineState, preview);
      const conflict = RU.conflictReport(state.events, preview.nextState.routines);
      preview.conflicts = conflict.unresolved.length;
      if (conflict.unresolved.length && preview.operation !== 'delete' && !preview.paused) list.append(el('p', 'Every missing or repeated daylight-saving time needs a choice before this routine can be saved.', 'outfit-unavailable'));
    } catch (e) { preview.error = e.message; preview.nextState = null; }
    if (preview.error) { $('routine-preview-error').textContent = preview.error; $('routine-preview-error').hidden = false; }
    const canRemoveOrPause = preview.operation === 'delete' || preview.operation === 'pause';
    preview.ready = !preview.error && (!preview.unresolved || preview.unresolved === 0) && (canRemoveOrPause || !preview.conflicts);
    $('routine-confirm').disabled = !preview.ready || !navigator.locks || stale || routineStale || busy;
    controls();
  }
  function applyRoutineOperation(current, preview) {
    if (preview.operation === 'delete') return RU.removeRoutine(current, preview.id);
    if (preview.operation === 'pause' || preview.operation === 'resume' || preview.operation === 'save' || preview.operation === 'skip-date' || preview.operation === 'restore-date') return RU.replaceRoutine(current, preview.candidate);
    throw new Error('Unsupported routine operation.');
  }
  function updateRoutineChoice(date, instant) {
    const preview = routinePreview; if (!preview || !preview.candidate) return;
    const choices = preview.candidate.choices.filter(choice => choice.date !== date);
    if (instant) choices.push({ date, instant });
    preview.candidate = { ...preview.candidate, choices: choices.sort((a, b) => a.date.localeCompare(b.date)) };
    preview.generated = RU.previewOccurrences(preview.candidate);
    renderRoutinePreview();
  }
  function previewRoutineOperation(operation, id) {
    if (!routineState || stale || routineStale || busy || review || !navigator.locks) return;
    const item = routineState.routines.find(value => value.rule.id === id); if (!item) return;
    const candidate = { ...item, paused: operation === 'pause' ? true : operation === 'resume' ? false : item.paused };
    routinePreview = { operation, id, title: item.rule.title, rule: item.rule, paused: candidate.paused, candidate, generated: RU.previewOccurrences(candidate), unresolved: 0 };
    renderRoutinePreview(); $('routine-preview-title').focus();
  }
  function previewRoutineDateOperation(operation, id, date) {
    if (!routineState || stale || routineStale || busy || review || !navigator.locks) return;
    const item = routineState.routines.find(value => value.rule.id === id); if (!item) return;
    const skippedDates = new Set(item.skippedDates || []);
    if (operation === 'skip-date') skippedDates.add(date);
    else skippedDates.delete(date);
    const candidate = { ...item, skippedDates: [...skippedDates].sort() };
    try {
      candidate.skippedDates = RU.validateSkippedDates(item.rule, candidate.skippedDates);
      const generated = RU.previewOccurrences(candidate);
      routinePreview = { operation, id, date, title: item.rule.title, rule: item.rule, paused: candidate.paused, candidate, generated, unresolved: generated.filter(value => value.status !== 'resolved').length };
      renderRoutinePreview(); $('routine-preview-title').focus();
    } catch (e) { routineError(e.message); }
  }
  const snapshotRoutineConfirmation = preview => ({ ...preview, candidate: RU.snapshotRoutine(preview.candidate) });
  function saveRoutinePreview() {
    if (!routinePreview || !routinePreview.ready || stale || routineStale || busy || !navigator.locks) return;
    let pending;
    try { pending = snapshotRoutineConfirmation(routinePreview); }
    catch (e) { $('routine-preview-error').textContent = e.message; $('routine-preview-error').hidden = false; return; }
    const oldRoutineToken = routineToken, oldCalendarToken = token;
    const needsWardrobeValidation = pending.operation === 'save' && pending.requiresCurrentWardrobe;
    const saveWithRoutineLocks = () => navigator.locks.request(RU.KEY, () => navigator.locks.request(D.KEY, async () => {
      const latestCalendar = D.createStore(window.localStorage).load();
      const latestRoutines = RU.createStore(window.localStorage).load();
      if (latestCalendar.token !== oldCalendarToken) { stale = true; throw new Error('Saved plans changed in another tab. Reload your calendar and preview the routine again.'); }
      if (latestRoutines.token !== oldRoutineToken) { routineStale = true; throw new Error('Routines changed in another tab. Reload routines and preview the change again.'); }
      const next = applyRoutineOperation(latestRoutines.state, pending);
      const conflict = RU.conflictReport(latestCalendar.state.events, next.routines);
      if (!['delete', 'pause'].includes(pending.operation) && RU.expanded(pending.candidate).unresolved.length) throw new Error('Choose a daylight-saving time for every generated occurrence before saving. No changes were made.');
      if (conflict.unresolved.length && !['delete', 'pause'].includes(pending.operation)) throw new Error('A daylight-saving occurrence still needs a user choice. No changes were saved.');
      const saved = routineStore.save(next, oldRoutineToken);
      routineState = saved.state; routineToken = saved.token; routinePreview = null; busy = false; $('routine-preview').hidden = true;
      $('routine-error').hidden = true; resetRoutineForm(); renderRoutineList(); render();
      message(pending.operation === 'delete' ? 'Weekly routine deleted from this device.' : pending.operation === 'pause' ? 'Weekly routine paused on this device.' : pending.operation === 'resume' ? 'Weekly routine resumed on this device.' : pending.operation === 'skip-date' ? `${pending.date} skipped on this device.` : pending.operation === 'restore-date' ? `${pending.date} restored on this device.` : 'Weekly routine saved on this device.');
    }));
    busy = true; controls();
    const save = needsWardrobeValidation ? navigator.locks.request(W.KEY, () => {
      const latest = W.createStore(window.localStorage).read();
      if (latest.token !== routinePreview.wardrobeToken) throw new Error('Your saved wardrobe changed in another tab. Cancel, refresh the wardrobe, and preview this routine again.');
      if (D.outfitStatus(pending.candidate, latest.state).status !== 'available') throw new Error('This outfit is no longer valid in the saved wardrobe. Your routine was not changed.');
      return saveWithRoutineLocks();
    }) : saveWithRoutineLocks();
    save.catch(e => { routineError(e.message); $('routine-preview-error').textContent = e.message; $('routine-preview-error').hidden = false; }).finally(() => { busy = false; controls(); });
  }
  $('routine-form').addEventListener('submit', event => {
    event.preventDefault(); if (!routineState || routineStale || stale || busy || !navigator.locks) return;
    try {
      const candidate = routineFromForm();
      const outfitChoice = $('routine-outfit').value;
      routinePreview = { operation: 'save', id: candidate.rule.id, title: candidate.rule.title, rule: candidate.rule, paused: candidate.paused, candidate, generated: RU.previewOccurrences(candidate), unresolved: 0, wardrobeToken, requiresCurrentWardrobe: !!outfitChoice && outfitChoice !== KEEP_EXISTING_SNAPSHOT };
      $('routine-preview').scrollIntoView({ block: 'nearest' }); renderRoutinePreview();
    } catch (e) { $('routine-preview-error').textContent = e.message; $('routine-preview-error').hidden = false; $('routine-preview').hidden = false; }
  });
  $('routine-confirm').addEventListener('click', saveRoutinePreview);
  $('routine-preview-cancel').addEventListener('click', () => { routinePreview = null; $('routine-preview').hidden = true; controls(); });
  $('routine-cancel-edit').addEventListener('click', resetRoutineForm);
  function resetForm(focus = false) {
    editing = null; $('plan-form').reset(); $('editor-title').textContent = 'Add a plan'; $('preview-plan').textContent = 'Review new plan'; $('cancel-edit').hidden = true;
    renderOutfitOptions(null);
    $('plan-start').value = `${key(selected)}T09:00`; $('plan-end').value = `${key(selected)}T10:00`; controls();
    if (focus) $('plan-title').focus();
  }
  function editEvent(item) {
    if (!state || stale || busy || review) return;
    editing = item.id; $('plan-title').value = item.title; $('plan-kind').value = item.kind; $('plan-start').value = D.isoToLocal(item.start); $('plan-end').value = D.isoToLocal(item.end); $('plan-fixed').checked = item.fixed;
    refreshWardrobe(); renderOutfitOptions(item);
    $('editor-title').textContent = 'Edit or move plan'; $('preview-plan').textContent = 'Review changes'; $('cancel-edit').hidden = false; controls(); $('plan-title').focus();
  }
  function version(label, item) {
    const section = el('section', undefined, 'review-version'); section.append(el('h3', label));
    if (!item) {
      const emptyCopy = label === 'Before' ? 'No plan yet' : label === 'Current plan' ? 'This plan is currently deleted. Undo will restore its saved details.' : 'Plan will be removed';
      section.append(el('p', emptyCopy));
    }
    else {
      section.append(el('strong', item.title), el('p', `${instantLabel(item.start)} – ${instantLabel(item.end)}`), el('p', `${kinds[item.kind]} · ${item.fixed ? 'Fixed time' : 'Flexible time'}`));
      if (item.outfit) {
        const linked = el('div', undefined, 'event-outfit');
        linked.append(el('strong', `Outfit: ${item.outfit.name}`), el('span', item.outfit.garments.map(garment => garment.name).join(' · ')));
        const status = D.outfitStatus(item, wardrobeState).status;
        if (status === 'unavailable') linked.append(el('span', 'Unavailable in the saved wardrobe; the recorded link will be preserved.', 'outfit-unavailable'));
        else if (status === 'changed') linked.append(el('span', 'The saved outfit has changed; this preview keeps the recorded details.', 'outfit-changed'));
        section.append(linked);
      } else section.append(el('p', 'No linked outfit'));
    }
    return section;
  }
  function openReview(details, title, note, label) {
    review = { ...details, token, snapshot: state, wasStale: stale, trigger: document.activeElement };
    $('review-title').textContent = title; $('review-note').textContent = note; $('review-confirm').textContent = label; $('review-error').hidden = true;
    controls(); $('review-dialog').showModal(); $('review-cancel').focus();
  }
  function reviewOperation(operation) {
    if (!state || stale || busy || review || !navigator.locks) return;
    try {
      const existing = state.events.find(item => item.id === (operation.id || operation.event.id));
      if (operation.type !== 'delete') D.validateNewOutfitReference(existing, operation.event, wardrobeState);
      const proposal = D.propose(state, operation, wardrobeState);
      if (routineState) {
        const routineReport = RU.conflictReport(proposal.after.events, routineState.routines);
        if (routineReport.unresolved.length) throw new Error('A weekly routine still needs a daylight-saving choice. Resolve it before changing calendar plans.');
      }
      const before = state.events.find(item => item.id === (operation.id || operation.event.id));
      $('review-diff').replaceChildren(version('Before', before), version('After', operation.type === 'delete' ? null : operation.event));
      const outfitNote = operation.event?.outfit ? ' The outfit and garment names are saved only in this browser on this device.' : '';
      openReview({ proposal, operation }, operation.type === 'delete' ? 'Delete this plan?' : operation.type === 'create' ? 'Add this plan?' : 'Save these changes?', `Nothing changes until you confirm. All times use your browser’s timezone.${outfitNote}`, operation.type === 'delete' ? 'Confirm deletion' : 'Confirm and save');
    } catch (e) { error(e.message); }
  }
  function hasNewOutfitLink(previous, next) {
    return !!next?.outfit && JSON.stringify(previous?.outfit || null) !== JSON.stringify(next.outfit);
  }
  async function saveCalendarChange(pending) {
    const save = () => navigator.locks.request(D.KEY, () => {
      const currentRoutines = RU.createStore(window.localStorage).load();
      if (currentRoutines.token !== routineToken) { routineStale = true; throw new Error('Routines changed in another tab. Reload routines before changing overlapping plans.'); }
      const next = D.apply(state, pending.proposal, wardrobeState);
      const report = RU.conflictReport(next.events, currentRoutines.state.routines);
      if (report.unresolved.length) throw new Error('A weekly routine still needs a daylight-saving choice. Resolve it before changing calendar plans.');
      return store.save(next, pending.token);
    });
    if (pending.operation.type === 'undo') return save();
    const previous = pending.operation.type === 'delete' ? null : state.events.find(item => item.id === pending.operation.event.id);
    if (!hasNewOutfitLink(previous, pending.operation.event)) return save();
    // Lock wardrobe first, then calendar, matching the one-way dependency. This
    // prevents another tab invalidating the selected outfit between its final
    // validation and the calendar write.
    return navigator.locks.request(W.KEY, async () => {
      refreshWardrobe();
      return save();
    });
  }
  function closeReview() {
    if (!review || busy) return;
    const trigger = review.trigger; review = null; $('review-dialog').close(); controls();
    if (trigger?.isConnected && !trigger.disabled) trigger.focus(); else $('reload-plans').focus();
  }
  function reviewReload() {
    if (busy || review) return;
    $('review-diff').replaceChildren(); openReview({ reload: true }, 'Reload saved plans?', 'Unsaved form changes will be discarded. Saved plans will not be deleted.', 'Reload saved plans');
  }
  function reviewUndo() {
    if (!state || stale || busy || review || !state.undo || !navigator.locks) return;
    try {
      const proposal = D.proposeUndo(state);
      const eventId = proposal.operation.eventId;
      const before = state.events.find(item => item.id === eventId) || null;
      const after = proposal.after.events.find(item => item.id === eventId) || null;
      $('review-diff').replaceChildren(version('Current plan', before), version('After undo', after));
      openReview({ proposal, operation: proposal.operation }, 'Undo the latest plan change?', 'Review the restored plan. Nothing changes until you confirm. Undo is stored only on this device and creates a new calendar revision.', 'Confirm undo');
    } catch (e) { error(e.message); }
  }
  function load() {
    refreshWardrobe();
    stale = false; state = null; token = undefined;
    try { store ||= D.createStore(window.localStorage); const saved = store.load(); state = saved.state; token = saved.token; message('Your plans are saved on this device.'); }
    catch (e) { error(e.message); }
    if (!navigator.locks && state) error('This browser cannot safely coordinate device saving. Use a current browser over localhost or HTTPS. Your saved plans remain readable.');
    loadRoutines(); resetForm(); resetRoutineForm(); render();
  }
  function refreshWardrobe() {
    try {
      const saved = W.createStore(window.localStorage).read();
      wardrobeState = saved.state; wardrobeToken = saved.token; wardrobeError = '';
    } catch (e) { wardrobeState = null; wardrobeToken = undefined; wardrobeError = e.message; }
  }
  function renderOutfitOptions(original) {
    const select = $('plan-outfit'); select.replaceChildren();
    const none = el('option', wardrobeState?.outfits.length ? 'No linked outfit' : 'No saved outfits on this device'); none.value = ''; select.append(none);
    if (wardrobeState) for (const outfit of wardrobeState.outfits) {
      const link = D.linkedOutfit(outfit.id, wardrobeState);
      const option = el('option', `${link.name} · ${link.garments.map(garment => garment.name).join(' / ')}`); option.value = outfit.id; select.append(option);
    }
    const current = original?.outfit;
    const currentStatus = original?.outfit ? D.outfitStatus(original, wardrobeState).status : 'none';
    if (current && currentStatus !== 'available') {
      const label = currentStatus === 'changed' ? `Keep recorded outfit: ${current.name} (saved outfit changed)` : `Keep unavailable outfit: ${current.name}`;
      const option = el('option', label); option.value = KEEP_EXISTING_SNAPSHOT; select.append(option);
      select.value = KEEP_EXISTING_SNAPSHOT;
    } else if (current) select.value = current.id;
    $('remove-outfit-link').hidden = !current;
    $('outfit-choice-help').textContent = wardrobeError
      ? 'The saved wardrobe cannot be read. Existing outfit details stay attached; new links are disabled.'
      : currentStatus === 'changed'
        ? 'The saved outfit has changed. This plan keeps the recorded outfit details unless you choose a current outfit or remove the link.'
        : currentStatus === 'unavailable'
          ? 'This outfit is no longer available. Its recorded details stay with the plan unless you choose a current outfit or remove the link.'
          : 'Optional. Only currently saved outfits can be linked. This link and its garment names stay in this browser only.';
  }
  $('plan-form').addEventListener('submit', event => {
    event.preventDefault(); if (!state || stale || busy || review) return;
    try {
      // Preserve exact instants of fixed events while explicitly unlocking them.
      const existing = state.events.find(item => item.id === editing);
      const choice = $('plan-outfit').value;
      const outfit = choice === KEEP_EXISTING_SNAPSHOT ? existing?.outfit : choice ? D.linkedOutfit(choice, wardrobeState) : undefined;
      const next = { id: editing || crypto.randomUUID(), title: $('plan-title').value.trim(), kind: $('plan-kind').value, start: existing?.fixed ? existing.start : D.localToISO($('plan-start').value), end: existing?.fixed ? existing.end : D.localToISO($('plan-end').value), fixed: $('plan-fixed').checked };
      if (outfit) next.outfit = outfit;
      reviewOperation({ type: editing ? 'update' : 'create', event: next });
    } catch (e) { error(e.message); }
  });
  $('review-confirm').addEventListener('click', async () => {
    if (!review || busy) return;
    const pending = review;
    if (pending.token !== token || pending.snapshot !== state || pending.wasStale !== stale) { closeReview(); error('Your saved plans changed. Reload them and review a fresh change.'); return; }
    if (pending.reload) { closeReview(); load(); $('plan-title').focus(); return; }
    if (!state || stale || !navigator.locks) return;
    busy = true; controls();
    try {
      const saved = await saveCalendarChange(pending);
      state = saved.state; token = saved.token; busy = false; closeReview();
      if (pending.operation.type !== 'delete' && pending.operation.type !== 'undo') { const start = new Date(pending.operation.event.start); selected = bounded(new Date(start.getFullYear(), start.getMonth(), start.getDate(), 12)); month = new Date(selected.getFullYear(), selected.getMonth(), 1, 12); }
      resetForm(); render();
      message(pending.operation.type === 'undo' ? 'Undid the latest plan change on this device.' : pending.operation.type === 'delete' ? 'Plan deleted from this device.' : 'Plan saved on this device.'); $('plan-title').focus();
    } catch (e) { $('review-error').textContent = `${e.message} Cancel to return to your calendar.`; $('review-error').hidden = false; }
    finally { busy = false; controls(); }
  });
  $('review-cancel').addEventListener('click', closeReview);
  $('undo-calendar-change').addEventListener('click', reviewUndo);
  $('review-dialog').addEventListener('cancel', event => { event.preventDefault(); closeReview(); });
  $('review-dialog').addEventListener('close', () => { if (!$('review-dialog').open && review && !busy) closeReview(); });
  $('add-plan').addEventListener('click', () => resetForm(true)); $('cancel-edit').addEventListener('click', () => resetForm(true));
  $('plan-outfit').addEventListener('change', () => {
    const original = state?.events.find(item => item.id === editing);
    $('remove-outfit-link').hidden = !$('plan-outfit').value;
    if (!$('plan-outfit').value && original?.outfit) $('outfit-choice-help').textContent = 'The outfit link will be removed when you confirm this calendar change.';
  });
  $('remove-outfit-link').addEventListener('click', () => {
    $('plan-outfit').value = ''; $('remove-outfit-link').hidden = true;
    $('outfit-choice-help').textContent = 'The outfit link will be removed when you confirm this calendar change.';
    $('plan-outfit').focus();
  });
  $('previous-month').addEventListener('click', () => shiftMonth(-1)); $('next-month').addEventListener('click', () => shiftMonth(1)); $('today').addEventListener('click', () => chooseDate(today, true)); $('reload-plans').addEventListener('click', reviewReload);
  window.addEventListener('storage', event => {
    if (event.key === RU.KEY || event.key === null) {
      routineStale = true; routinePreview = null;
      if (!busy) { $('routine-preview').hidden = true; routineError('Routines changed in another tab or site data was cleared. Reload routines before continuing; this tab will not overwrite the saved copy.'); }
      controls(); if (event.key === RU.KEY) return;
    }
    if (event.key === W.KEY || event.key === null) {
      refreshWardrobe(); renderAgenda();
      renderRoutineList();
      if (editing) renderOutfitOptions(state?.events.find(item => item.id === editing));
      if (routineEditing) renderRoutineOutfitOptions(routineState?.routines.find(item => item.rule.id === routineEditing));
      message('Wardrobe updated. Existing calendar links stay attached; unavailable outfits are shown with their recorded details.');
      if (event.key === W.KEY) return;
    }
    if (event.key !== D.KEY && event.key !== null) return;
    stale = true; if (!busy) closeReview(); error('Your calendar changed in another tab. Reload saved plans to continue. Your unsaved form stays here until you choose to reload.'); controls();
  });
  $('timezone-label').textContent = `Times shown in ${D.localTimeZone()}. Supported dates: 2000–2100.`;
  load();
})();
