(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RecurrenceDomain = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // This module only validates and expands a preview. It does not persist or
  // mutate calendar plans. Weekdays use JavaScript's convention: Sunday = 0.
  const KINDS = Object.freeze(['workout', 'study', 'meal', 'clothing', 'personal']);
  const MAX_RANGE_DAYS = 366;
  const MAX_OCCURRENCES = 256;
  const MAX_SKIPPED_DATES = 366;
  const MIN_YEAR = 2000;
  const MAX_YEAR = 2100;
  const RULE_KEYS = Object.freeze(['id', 'title', 'kind', 'timeZone', 'startDate', 'endDate', 'localStartTime', 'durationMinutes', 'weekdays']);

  function fail(message) { throw new Error(message); }
  function exact(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join('|') !== keys.slice().sort().join('|')) fail('Invalid weekly recurrence fields.');
  }
  function validId(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(value)) fail('Invalid recurrence ID.');
  }
  function parseDate(value, label) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(`${label} must use YYYY-MM-DD.`);
    const date = new Date(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) fail(`${label} is not a valid calendar date.`);
    const year = date.getUTCFullYear();
    if (year < MIN_YEAR || year > MAX_YEAR) fail(`${label} must be between ${MIN_YEAR} and ${MAX_YEAR}.`);
    return date;
  }
  function zoneFormatter(timeZone) {
    if (typeof timeZone !== 'string' || !(timeZone === 'UTC' || timeZone.includes('/'))) fail('Use an IANA timezone name such as America/New_York.');
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
      });
    } catch (_) { fail('The recurrence timezone is not supported by this browser.'); }
  }
  function localParts(formatter, epoch) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(epoch)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
    return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
  }
  function partsDateTime(parts) {
    return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}T${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
  }
  function localEqual(parts, date, hour, minute) {
    return parts.year === date.getUTCFullYear() && parts.month === date.getUTCMonth() + 1 &&
      parts.day === date.getUTCDate() && parts.hour === hour && parts.minute === minute && parts.second === 0;
  }
  function offsetAt(formatter, epoch) {
    const parts = localParts(formatter, epoch);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    return Math.round((asUtc - epoch) / 60000);
  }
  function wallTimeCandidates(date, hour, minute, formatter) {
    // Collect both sides of nearby offset transitions. Sampling UTC instants,
    // rather than assuming a one-hour DST change, handles Lord Howe and other
    // fractional-hour transitions. A matching round trip is a real instant.
    const wallEpoch = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute);
    const offsets = new Set();
    for (let delta = -72 * 60; delta <= 72 * 60; delta += 180) offsets.add(offsetAt(formatter, wallEpoch + delta * 60000));
    const candidates = [];
    const alternatives = [];
    for (const offsetMinutes of offsets) {
      const epoch = wallEpoch - offsetMinutes * 60000;
      const parts = localParts(formatter, epoch);
      if (localEqual(parts, date, hour, minute)) {
        candidates.push({ epoch, offsetMinutes });
      } else {
        // For a gap, offsets on either side yield explicit requested-wall-time
        // adjustments (shift forward/backward by the transition amount). The
        // metadata below reports the actual offset at each proposed instant;
        // neither adjustment is auto-selected.
        const actualWallEpoch = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
        const adjustmentMinutes = Math.round((actualWallEpoch - wallEpoch) / 60000);
        if (adjustmentMinutes !== 0) alternatives.push({
          instant: new Date(epoch).toISOString(),
          offsetMinutes: offsetAt(formatter, epoch),
          localDateTime: partsDateTime(parts),
          adjustmentMinutes,
          choice: adjustmentMinutes > 0 ? 'shift-forward' : 'shift-backward'
        });
      }
    }
    const byInstant = (a, b) => a.epoch - b.epoch;
    candidates.sort(byInstant);
    const uniqueCandidates = candidates.filter((candidate, i) => i === 0 || candidate.epoch !== candidates[i - 1].epoch);
    alternatives.sort((a, b) => Math.abs(a.adjustmentMinutes) - Math.abs(b.adjustmentMinutes) || a.adjustmentMinutes - b.adjustmentMinutes);
    const uniqueAlternatives = alternatives.filter((option, i) => i === 0 || option.instant !== alternatives[i - 1].instant);
    return { candidates: uniqueCandidates, alternatives: uniqueAlternatives };
  }
  function validateRule(rule) {
    exact(rule, RULE_KEYS);
    validId(rule.id);
    if (typeof rule.title !== 'string' || !rule.title.trim() || rule.title !== rule.title.trim() || rule.title.length > 200 || /[\u0000-\u001f\u007f]/.test(rule.title)) fail('Title must contain 1–200 characters without control characters.');
    if (!KINDS.includes(rule.kind)) fail('Choose a valid calendar kind.');
    zoneFormatter(rule.timeZone);
    const startDate = parseDate(rule.startDate, 'Start date');
    const endDate = parseDate(rule.endDate, 'End date');
    if (endDate < startDate) fail('End date must be on or after start date.');
    if (typeof rule.localStartTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.localStartTime)) fail('Local start time must use 24-hour HH:MM.');
    if (!Number.isSafeInteger(rule.durationMinutes) || rule.durationMinutes < 1 || rule.durationMinutes > 1440) fail('Duration must be a whole number from 1 to 1440 minutes.');
    if (!Array.isArray(rule.weekdays) || rule.weekdays.length < 1 || rule.weekdays.length > 7 || rule.weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) fail('Select one or more weekdays from 0 (Sunday) through 6 (Saturday).');
    if (new Set(rule.weekdays).size !== rule.weekdays.length) fail('A weekday cannot be selected more than once.');
    return {
      id: rule.id, title: rule.title, kind: rule.kind, timeZone: rule.timeZone,
      startDate: rule.startDate, endDate: rule.endDate, localStartTime: rule.localStartTime,
      durationMinutes: rule.durationMinutes, weekdays: [...rule.weekdays].sort((a, b) => a - b),
      _start: startDate.getTime(), _end: endDate.getTime()
    };
  }
  function validateSkippedDates(ruleInput, input) {
    const rule = validateRule(ruleInput);
    if (!Array.isArray(input) || input.length > MAX_SKIPPED_DATES) fail(`A routine can have no more than ${MAX_SKIPPED_DATES} skipped dates.`);
    const weekdays = new Set(rule.weekdays), seen = new Set();
    const skippedDates = input.map(value => {
      const date = parseDate(value, 'Skipped date');
      if (value < rule.startDate || value > rule.endDate) fail('A skipped date must be within the routine dates.');
      if (!weekdays.has(date.getUTCDay())) fail('A skipped date must fall on a selected routine weekday.');
      if (seen.has(value)) fail('A skipped date cannot be repeated.');
      seen.add(value);
      return value;
    });
    return skippedDates.sort();
  }
  function validateRange(rangeStart, rangeEnd) {
    const start = parseDate(rangeStart, 'Range start');
    const end = parseDate(rangeEnd, 'Range end');
    if (end < start) fail('Range end must be on or after range start.');
    const inclusiveDays = Math.floor((end.getTime() - start.getTime()) / 86400000) + 1;
    if (inclusiveDays > MAX_RANGE_DAYS) fail(`Expansion range cannot exceed ${MAX_RANGE_DAYS} days.`);
    return { start, end, inclusiveDays };
  }
  function occurrenceBase(rule, date) {
    return {
      id: `occ:${rule.id}:${date}`,
      ruleId: rule.id,
      title: rule.title,
      kind: rule.kind,
      date,
      timeZone: rule.timeZone,
      localStartTime: rule.localStartTime,
      durationMinutes: rule.durationMinutes
    };
  }
  function expandWeekly(ruleInput, rangeStart, rangeEnd, skippedDatesInput = []) {
    const rule = validateRule(ruleInput);
    const skippedDates = new Set(validateSkippedDates(ruleInput, skippedDatesInput));
    const range = validateRange(rangeStart, rangeEnd);
    const formatter = zoneFormatter(rule.timeZone);
    const [hour, minute] = rule.localStartTime.split(':').map(Number);
    const from = Math.max(range.start.getTime(), rule._start);
    const through = Math.min(range.end.getTime(), rule._end);
    const occurrences = [];
    if (through < from) return occurrences;
    const weekdays = new Set(rule.weekdays);
    for (let day = from, count = 0; day <= through; day += 86400000, count++) {
      if (count >= MAX_RANGE_DAYS) fail(`Expansion range cannot exceed ${MAX_RANGE_DAYS} days.`);
      const date = new Date(day).toISOString().slice(0, 10);
      const utcDate = new Date(day);
      if (!weekdays.has(utcDate.getUTCDay())) continue;
      if (skippedDates.has(date)) continue;
      const base = occurrenceBase(rule, date);
      const resolved = wallTimeCandidates(utcDate, hour, minute, formatter);
      const inUtcBounds = epoch => {
        const year = new Date(epoch).getUTCFullYear();
        return Number.isFinite(epoch) && year >= MIN_YEAR && year <= MAX_YEAR;
      };
      const outOfRange = () => occurrences.push({ ...base, status: 'unresolved', reason: 'out_of_range', options: [] });
      if (resolved.candidates.length === 1) {
        const candidate = resolved.candidates[0];
        const endEpoch = candidate.epoch + rule.durationMinutes * 60000;
        if (!inUtcBounds(candidate.epoch) || !inUtcBounds(endEpoch)) outOfRange();
        else occurrences.push({ ...base, status: 'resolved', start: new Date(candidate.epoch).toISOString(), end: new Date(endEpoch).toISOString(), offsetMinutes: candidate.offsetMinutes });
      } else if (resolved.candidates.length > 1) {
        if (resolved.candidates.some(candidate => !inUtcBounds(candidate.epoch) || !inUtcBounds(candidate.epoch + rule.durationMinutes * 60000))) outOfRange();
        else occurrences.push({ ...base, status: 'unresolved', reason: 'fold', options: resolved.candidates.map(candidate => ({
            instant: new Date(candidate.epoch).toISOString(),
            offsetMinutes: candidate.offsetMinutes
          })) });
      } else {
        if (resolved.alternatives.some(option => {
          const epoch = new Date(option.instant).getTime();
          return !inUtcBounds(epoch) || !inUtcBounds(epoch + rule.durationMinutes * 60000);
        })) outOfRange();
        else occurrences.push({ ...base, status: 'unresolved', reason: 'gap', options: resolved.alternatives });
      }
      if (occurrences.length > MAX_OCCURRENCES) fail(`Expansion cannot produce more than ${MAX_OCCURRENCES} occurrences.`);
    }
    return occurrences;
  }

  return Object.freeze({
    MAX_RANGE_DAYS, MAX_OCCURRENCES, MAX_SKIPPED_DATES,
    validateRule,
    validateSkippedDates,
    expandWeekly
  });
});
