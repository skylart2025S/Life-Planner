(function (root, factory) {
  const api = factory(typeof module === 'object' && module.exports ? require('./recurrence-domain.js') : root.RecurrenceDomain,
    typeof module === 'object' && module.exports ? require('./calendar-domain.js') : root.CalendarDomain);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RecurrenceUI = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Domain, Calendar) {
  'use strict';
  const KEY = 'life-planner.routines.v1';
  const MAX_RULES = 100;
  const MAX_TOTAL_OCCURRENCES = 500;
  const RULE_KEYS = ['id', 'title', 'kind', 'timeZone', 'startDate', 'endDate', 'localStartTime', 'durationMinutes', 'weekdays'];
  const KINDS = ['workout', 'study', 'meal', 'clothing', 'personal'];
  const fail = message => { throw new Error(message); };
  const exact = (value, keys) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join('|') !== keys.slice().sort().join('|')) fail('Saved routine data has unsupported fields. It was not changed.');
  };
  function validateRule(rule) {
    exact(rule, RULE_KEYS);
    const normalized = Domain.validateRule(rule);
    const days = (Date.parse(`${rule.endDate}T00:00:00Z`) - Date.parse(`${rule.startDate}T00:00:00Z`)) / 86400000 + 1;
    if (days > 366) fail('A routine can cover no more than 366 days.');
    return { ...rule, weekdays: normalized.weekdays };
  }
  function validateRoutine(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Saved routine data has unsupported fields. It was not changed.');
    const keys = Object.keys(input).sort().join('|');
    const allowed = [
      ['choices', 'paused', 'rule'],
      ['choices', 'paused', 'rule', 'skippedDates'],
      ['choices', 'outfit', 'paused', 'rule'],
      ['choices', 'outfit', 'paused', 'rule', 'skippedDates']
    ].map(fields => fields.sort().join('|'));
    if (!allowed.includes(keys)) fail('Saved routine data has unsupported fields. It was not changed.');
    const rule = validateRule(input.rule);
    if (typeof input.paused !== 'boolean') fail('Invalid routine pause setting.');
    if (!Array.isArray(input.choices) || input.choices.length > 366) fail('Invalid daylight-saving choices.');
    const seen = new Set();
    const choices = input.choices.map(choice => {
      exact(choice, ['date', 'instant']);
      if (typeof choice.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(choice.date) || choice.date < rule.startDate || choice.date > rule.endDate || seen.has(choice.date)) fail('Invalid or duplicate daylight-saving choice.');
      if (typeof choice.instant !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(choice.instant) || !Number.isFinite(Date.parse(choice.instant))) fail('Invalid daylight-saving choice instant.');
      seen.add(choice.date); return { date: choice.date, instant: choice.instant };
    });
    // Version-1 routines created before per-date exceptions did not have this
    // field. Normalize them in memory; storage is only rewritten on confirm.
    const skippedDates = Domain.validateSkippedDates(rule, input.skippedDates === undefined ? [] : input.skippedDates);
    const routine = { rule, paused: input.paused, choices, skippedDates };
    if (Object.hasOwn(input, 'outfit')) {
      Calendar.validateOutfitLink(input.outfit);
      routine.outfit = { id: input.outfit.id, name: input.outfit.name, garments: input.outfit.garments.map(garment => ({ id: garment.id, name: garment.name })) };
    }
    return routine;
  }
  function snapshotRoutine(input) {
    // Routines are plain serialized data. Clone before validating so code
    // waiting on a Web Lock cannot observe later edits to the preview object.
    return validateRoutine(JSON.parse(JSON.stringify(input)));
  }
  function empty() { return { version: 1, revision: 0, routines: [] }; }
  function validateState(state) {
    exact(state, ['version', 'revision', 'routines']);
    if (state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.routines) || state.routines.length > MAX_RULES) fail('Saved routines are unreadable or unsupported. They have not been changed.');
    const routines = state.routines.map(validateRoutine);
    if (new Set(routines.map(item => item.rule.id)).size !== routines.length) fail('Saved routines contain duplicate IDs. They have not been changed.');
    let count = 0;
    for (const item of routines) if (!item.paused) {
      count += expanded(item).occurrences.length;
      if (count > MAX_TOTAL_OCCURRENCES) fail('The device routine limit is 500 active weekly occurrences.');
    }
    return { version: 1, revision: state.revision, routines };
  }
  function createStore(storage) {
    function raw() {
      try { return storage.getItem(KEY); }
      catch (_) { fail('Device storage is unavailable. Enable storage to use routines. Existing saved data was not changed.'); }
    }
    function load() {
      const token = raw();
      try {
        if (token !== null && token.length > 500000) fail('Saved data is too large.');
        return { state: token === null ? empty() : validateState(JSON.parse(token)), token };
      } catch (_) {
        const error = new Error('Saved routine data is unreadable or unsupported. It has not been changed.');
        error.token = token; throw error;
      }
    }
    function save(next, expectedToken) {
      const current = raw();
      if (current !== expectedToken) fail('Saved routines changed in another tab. Reload them before saving; existing data was preserved.');
      const state = validateState(next);
      if (state.revision !== (expectedToken === null ? 0 : load().state.revision) + 1) fail('Routine revision is stale. Reload routines before saving.');
      const token = JSON.stringify(state);
      if (token.length > 500000) fail('Saved routine data is too large. Existing data was preserved.');
      try { storage.setItem(KEY, token); }
      catch (_) { fail('Device storage could not save this routine (it may be full). Existing saved data was preserved.'); }
      return { state, token };
    }
    return Object.freeze({ load, save });
  }
  // Apply choices stored with the routine to every preview path, including
  // resume and edit previews. A choice only counts if it still matches one of
  // the domain's currently valid options for that date.
  function previewOccurrences(item) {
    const rule = item.rule;
    const generated = Domain.expandWeekly(rule, rule.startDate, rule.endDate, item.skippedDates || []);
    const choices = new Map(item.choices.map(choice => [choice.date, choice.instant]));
    return generated.map(occurrence => {
      if (occurrence.status !== 'unresolved' || !['gap', 'fold'].includes(occurrence.reason)) return occurrence;
      const option = occurrence.options.find(candidate => candidate.instant === choices.get(occurrence.date));
      if (!option) return occurrence;
      const start = option.instant;
      const end = new Date(Date.parse(start) + rule.durationMinutes * 60000).toISOString();
      return { ...occurrence, status: 'resolved', start, end, offsetMinutes: option.offsetMinutes, selectedChoice: option.instant };
    }).map(occurrence => item.outfit ? { ...occurrence, outfit: { id: item.outfit.id, name: item.outfit.name, garments: item.outfit.garments.map(garment => ({ id: garment.id, name: garment.name })) } } : occurrence);
  }
  function expanded(item) {
    const generated = previewOccurrences(item);
    return {
      occurrences: generated.filter(occurrence => occurrence.status === 'resolved'),
      unresolved: generated.filter(occurrence => occurrence.status !== 'resolved')
    };
  }
  function conflictReport(events, routines) {
    const generated = [];
    const unresolved = [];
    for (const item of routines.filter(r => !r.paused)) {
      const result = expanded(item);
      generated.push(...result.occurrences.map(o => ({ ...o, routineId: item.rule.id })));
      unresolved.push(...result.unresolved.map(o => ({ ...o, routineId: item.rule.id })));
    }
    for (const occurrence of generated) {
      const collision = events.find(event => event.id !== occurrence.id && Date.parse(event.start) < Date.parse(occurrence.end) && Date.parse(event.end) > Date.parse(occurrence.start));
      if (collision) fail(`Routine “${occurrence.title}” on ${occurrence.date} overlaps ${collision.fixed ? 'a fixed plan' : 'an existing plan'} (“${collision.title}”). Change the routine time or plan time; fixed plans are never moved.`);
    }
    const ordered = generated.slice().sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < ordered.length; i++) if (Date.parse(ordered[i].start) < Date.parse(ordered[i - 1].end)) fail(`Weekly routines “${ordered[i - 1].title}” and “${ordered[i].title}” overlap on ${ordered[i].date}. Change their times before saving.`);
    return { occurrences: generated, unresolved };
  }
  function calendarEvents(routines) {
    return conflictReport([], routines).occurrences.map(o => ({
      id: `r-${hash(`${o.ruleId}|${o.date}`)}`, routineId: o.ruleId, routineGenerated: true,
      title: o.title, kind: o.kind, start: o.start, end: o.end, fixed: false,
      recurrenceDate: o.date, timeZone: o.timeZone,
      ...(o.outfit ? { outfit: { id: o.outfit.id, name: o.outfit.name, garments: o.outfit.garments.map(g => ({ id: g.id, name: g.name })) } } : {})
    }));
  }
  function hash(value) {
    let a = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) { a ^= value.charCodeAt(i); a = Math.imul(a, 0x01000193); }
    return (a >>> 0).toString(36);
  }
  function replaceRoutine(state, item) {
    const routines = state.routines.filter(old => old.rule.id !== item.rule.id).concat(item);
    return { version: 1, revision: state.revision + 1, routines };
  }
  function removeRoutine(state, id) { return { version: 1, revision: state.revision + 1, routines: state.routines.filter(item => item.rule.id !== id) }; }
  return Object.freeze({ KEY, MAX_RULES, MAX_TOTAL_OCCURRENCES, empty, validateState, validateRule, validateSkippedDates: Domain.validateSkippedDates, snapshotRoutine, createStore, previewOccurrences, expanded, conflictReport, calendarEvents, replaceRoutine, removeRoutine });
});
