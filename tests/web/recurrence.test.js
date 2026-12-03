'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../../apps/web/recurrence-domain.js');

function rule(changes = {}) {
  return {
    id: 'gym-mwf', title: 'Gym', kind: 'workout', timeZone: 'America/New_York',
    startDate: '2026-01-01', endDate: '2026-12-31', localStartTime: '08:30',
    durationMinutes: 60, weekdays: [1, 3, 5], ...changes
  };
}
function expand(r, start, end, skipped = []) { return R.expandWeekly(r, start, end, skipped); }

test('expansion follows selected local weekdays, inclusive rule bounds and an independent requested range', () => {
  const r = rule({ startDate: '2026-01-07', endDate: '2026-01-14', weekdays: [1, 3, 5] });
  assert.deepEqual(expand(r, '2026-01-01', '2026-01-31').map(x => x.date), ['2026-01-07', '2026-01-09', '2026-01-12', '2026-01-14']);
  assert.deepEqual(expand(r, '2026-01-08', '2026-01-13').map(x => x.date), ['2026-01-09', '2026-01-12']);
  assert.deepEqual(expand(r, '2025-12-01', '2026-01-06'), []);
  assert.deepEqual(expand(r, '2026-01-15', '2026-02-01'), []);
});

test('per-date exceptions are sorted, bounded weekly dates and omit resolved and DST-unresolved occurrences', () => {
  const weekly = rule({ startDate: '2026-03-02', endDate: '2026-03-13', weekdays: [1, 3, 5] });
  const skipped = ['2026-03-09', '2026-03-04'];
  assert.deepEqual(R.validateSkippedDates(weekly, skipped), ['2026-03-04', '2026-03-09']);
  assert.deepEqual(expand(weekly, weekly.startDate, weekly.endDate, skipped).map(item => item.date), ['2026-03-02', '2026-03-06', '2026-03-11', '2026-03-13']);

  const gap = rule({ startDate: '2026-03-08', endDate: '2026-03-08', weekdays: [0], localStartTime: '02:30' });
  assert.equal(expand(gap, gap.startDate, gap.endDate)[0].reason, 'gap');
  assert.deepEqual(expand(gap, gap.startDate, gap.endDate, ['2026-03-08']), []);
});

test('per-date exceptions reject invalid, duplicate, out-of-range, and unselected weekdays', () => {
  const weekly = rule({ startDate: '2026-03-02', endDate: '2026-03-13', weekdays: [1, 3, 5] });
  for (const dates of [
    ['2026-02-30'], ['2026-03-04', '2026-03-04'], ['2026-03-16'], ['2026-03-03'], Array(367).fill('2026-03-04')
  ]) assert.throws(() => R.validateSkippedDates(weekly, dates));
  assert.throws(() => expand(weekly, weekly.startDate, weekly.endDate, ['2026-03-03']));
});

test('date expansion handles month/year edges and leap day without host-local date arithmetic', () => {
  const month = rule({ startDate: '2024-02-28', endDate: '2024-03-02', weekdays: [4, 5, 6] });
  assert.deepEqual(expand(month, '2024-02-28', '2024-03-02').map(x => x.date), ['2024-02-29', '2024-03-01', '2024-03-02']);
  const year = rule({ startDate: '2024-12-30', endDate: '2025-01-05', weekdays: [0, 1] });
  assert.deepEqual(expand(year, '2024-12-30', '2025-01-05').map(x => x.date), ['2024-12-30', '2025-01-05']);
});

test('each unique wall time maps to a UTC start and elapsed-duration end', () => {
  const item = expand(rule({ startDate: '2026-01-05', endDate: '2026-01-05', weekdays: [1] }), '2026-01-05', '2026-01-05')[0];
  assert.equal(item.status, 'resolved');
  assert.equal(item.start, '2026-01-05T13:30:00.000Z');
  assert.equal(item.end, '2026-01-05T14:30:00.000Z');
  assert.equal(item.offsetMinutes, -300);
});

test('New York spring gap is explicit and offers forward/backward choices without auto-resolution', () => {
  const items = expand(rule({ localStartTime: '02:30', weekdays: [0], startDate: '2026-03-08', endDate: '2026-03-08' }), '2026-03-08', '2026-03-08');
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'unresolved');
  assert.equal(items[0].reason, 'gap');
  assert.equal('start' in items[0], false);
  assert.deepEqual(items[0].options.map(option => [option.choice, option.adjustmentMinutes, option.localDateTime]), [
    ['shift-backward', -60, '2026-03-08T01:30'],
    ['shift-forward', 60, '2026-03-08T03:30']
  ]);
  assert.deepEqual(items[0].options.map(option => option.offsetMinutes), [-300, -240]);
});

test('New York repeated fall wall time lists both instants and leaves the fold unresolved', () => {
  const item = expand(rule({ localStartTime: '01:30', weekdays: [0], startDate: '2026-11-01', endDate: '2026-11-01' }), '2026-11-01', '2026-11-01')[0];
  assert.equal(item.status, 'unresolved');
  assert.equal(item.reason, 'fold');
  assert.equal('start' in item, false);
  assert.deepEqual(item.options, [
    { instant: '2026-11-01T05:30:00.000Z', offsetMinutes: -240 },
    { instant: '2026-11-01T06:30:00.000Z', offsetMinutes: -300 }
  ]);
});

test('Lord Howe half-hour spring gap and fall fold preserve their actual 30-minute transition', () => {
  const gap = expand(rule({ timeZone: 'Australia/Lord_Howe', localStartTime: '02:15', weekdays: [0], startDate: '2026-10-04', endDate: '2026-10-04' }), '2026-10-04', '2026-10-04')[0];
  assert.equal(gap.reason, 'gap');
  assert.deepEqual(gap.options.map(option => [option.choice, option.adjustmentMinutes, option.localDateTime]), [
    ['shift-backward', -30, '2026-10-04T01:45'],
    ['shift-forward', 30, '2026-10-04T02:45']
  ]);
  assert.deepEqual(gap.options.map(option => option.offsetMinutes), [630, 660]);
  const fold = expand(rule({ timeZone: 'Australia/Lord_Howe', localStartTime: '01:45', weekdays: [0], startDate: '2026-04-05', endDate: '2026-04-05' }), '2026-04-05', '2026-04-05')[0];
  assert.equal(fold.reason, 'fold');
  assert.deepEqual(fold.options, [
    { instant: '2026-04-04T14:45:00.000Z', offsetMinutes: 660 },
    { instant: '2026-04-04T15:15:00.000Z', offsetMinutes: 630 }
  ]);
});

test('IDs and output are deterministic regardless of weekday input order or later mutation', () => {
  const first = expand(rule({ weekdays: [5, 1, 3] }), '2026-02-02', '2026-02-06');
  const second = expand(rule({ weekdays: [3, 5, 1] }), '2026-02-02', '2026-02-06');
  assert.deepEqual(first, second);
  assert.deepEqual(first.map(x => x.id), ['occ:gym-mwf:2026-02-02', 'occ:gym-mwf:2026-02-04', 'occ:gym-mwf:2026-02-06']);
  const input = rule(); input.weekdays.push(0);
  const normalized = R.validateRule(input);
  input.weekdays.push(2);
  assert.deepEqual(normalized.weekdays, [0, 1, 3, 5]);
});

test('rejects malformed, invalid and unsupported rule fields', () => {
  const invalid = [
    null, {}, { ...rule(), surprise: true },
    { ...rule(), id: '../id' }, { ...rule(), id: '' },
    { ...rule(), title: '' }, { ...rule(), title: ' Gym' }, { ...rule(), title: 'x'.repeat(201) }, { ...rule(), title: 'bad\nname' },
    { ...rule(), kind: 'unknown' }, { ...rule(), timeZone: 'Not/A_Zone' }, { ...rule(), timeZone: '-05:00' },
    { ...rule(), startDate: '2026-02-30' }, { ...rule(), endDate: '2025-01-01' },
    { ...rule(), startDate: '1999-12-31' }, { ...rule(), endDate: '2101-01-01' }, { ...rule(), startDate: '2026-1-01' },
    { ...rule(), localStartTime: '24:00' }, { ...rule(), localStartTime: '8:30' }, { ...rule(), localStartTime: '12:60' },
    { ...rule(), durationMinutes: 0 }, { ...rule(), durationMinutes: 1441 }, { ...rule(), durationMinutes: 1.5 },
    { ...rule(), weekdays: [] }, { ...rule(), weekdays: [1, 1] }, { ...rule(), weekdays: [-1] }, { ...rule(), weekdays: [7] }, { ...rule(), weekdays: ['1'] }, { ...rule(), weekdays: [0, 1, 2, 3, 4, 5, 6, 0] }
  ];
  for (const value of invalid) assert.throws(() => R.validateRule(value), undefined, JSON.stringify(value));
});

test('rejects malformed or oversized requested ranges before expansion', () => {
  const r = rule();
  for (const [start, end] of [
    ['2026-02-30', '2026-03-01'], ['2026-03-02', '2026-03-01'], ['2026-01-01', '2027-01-02'], ['2026-01-01', 'not-a-date']
  ]) assert.throws(() => expand(r, start, end));
  assert.deepEqual(expand(r, '2026-01-01', '2026-12-31'), expand(r, '2026-01-01', '2026-12-31'));
});

test('UTC year boundaries fail closed without publishing out-of-range instants or ends', () => {
  const kiritimati = expand(rule({ timeZone: 'Pacific/Kiritimati', localStartTime: '00:00', weekdays: [6], startDate: '2000-01-01', endDate: '2000-01-01' }), '2000-01-01', '2000-01-01')[0];
  assert.deepEqual(kiritimati, {
    id: 'occ:gym-mwf:2000-01-01', ruleId: 'gym-mwf', title: 'Gym', kind: 'workout', date: '2000-01-01',
    timeZone: 'Pacific/Kiritimati', localStartTime: '00:00', durationMinutes: 60,
    status: 'unresolved', reason: 'out_of_range', options: []
  });
  const newYork = expand(rule({ localStartTime: '23:30', weekdays: [5], startDate: '2100-12-31', endDate: '2100-12-31' }), '2100-12-31', '2100-12-31')[0];
  assert.equal(newYork.status, 'unresolved');
  assert.equal(newYork.reason, 'out_of_range');
  assert.deepEqual(newYork.options, []);
  const durationOverrun = expand(rule({ timeZone: 'UTC', localStartTime: '23:30', weekdays: [5], startDate: '2100-12-31', endDate: '2100-12-31' }), '2100-12-31', '2100-12-31')[0];
  assert.equal(durationOverrun.reason, 'out_of_range');
  assert.equal('start' in durationOverrun, false);
  assert.equal('end' in durationOverrun, false);
});

test('caps the number of generated results even for a dense multi-weekday rule', () => {
  const daily = rule({ startDate: '2024-01-01', endDate: '2024-12-31', timeZone: 'UTC', weekdays: [0, 1, 2, 3, 4, 5, 6] });
  assert.throws(() => expand(daily, '2024-01-01', '2024-12-31'), /more than 256 occurrences/);
  assert.throws(() => expand(daily, '2024-01-01', '2025-01-01'), /cannot exceed 366 days/);
});
