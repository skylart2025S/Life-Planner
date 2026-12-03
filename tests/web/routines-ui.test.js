'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const U = require('../../apps/web/recurrence-ui.js');

function memory() {
  const values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, value); },
    raw(key) { return values.get(key); }
  };
}
function rule(changes = {}) {
  return { id: 'gym-mwf', title: 'Gym', kind: 'workout', timeZone: 'America/New_York', startDate: '2026-01-05', endDate: '2026-01-16', localStartTime: '08:30', durationMinutes: 60, weekdays: [1, 3, 5], ...changes };
}
function routine(changes = {}) { return { rule: rule(), paused: false, choices: [], ...changes }; }

test('weekly routines persist, refresh with stable calendar agenda entries, and pause or delete without touching one-off plans', () => {
  const storage = memory(), store = U.createStore(storage);
  const before = store.load();
  const saved = store.save(U.replaceRoutine(before.state, routine()), before.token);
  const reloaded = U.createStore(storage).load();
  assert.deepEqual(reloaded.state, saved.state);
  assert.equal(U.calendarEvents(reloaded.state.routines).length, 6);
  assert.equal(U.calendarEvents(reloaded.state.routines)[0].id, U.calendarEvents(saved.state.routines)[0].id);
  assert.equal(U.calendarEvents(U.replaceRoutine(reloaded.state, routine({ paused: true })).routines).length, 0);
  assert.deepEqual(U.removeRoutine(reloaded.state, 'gym-mwf').routines, []);
});

test('DST gaps and folds stay unresolved until the preview has an explicit saved choice', () => {
  const gapRule = rule({ startDate: '2026-03-08', endDate: '2026-03-08', weekdays: [0], localStartTime: '02:30' });
  const gap = routine({ rule: gapRule });
  const preview = U.expanded(gap);
  assert.equal(preview.occurrences.length, 0);
  assert.equal(preview.unresolved[0].reason, 'gap');
  const option = preview.unresolved[0].options.find(item => item.choice === 'shift-forward');
  const resolved = U.expanded({ ...gap, choices: [{ date: '2026-03-08', instant: option.instant }] });
  assert.equal(resolved.unresolved.length, 0);
  assert.equal(resolved.occurrences[0].start, option.instant);
  assert.equal(resolved.occurrences[0].end, new Date(Date.parse(option.instant) + 3600000).toISOString());

  const foldRule = rule({ startDate: '2026-11-01', endDate: '2026-11-01', weekdays: [0], localStartTime: '01:30' });
  const fold = U.expanded(routine({ rule: foldRule }));
  assert.equal(fold.unresolved[0].reason, 'fold');
  assert.equal(fold.unresolved[0].options.length, 2);
});

test('resuming a paused DST-sensitive routine previews its retained valid choice without asking again', () => {
  const gapRule = rule({ id: 'spring-routine', startDate: '2026-03-08', endDate: '2026-03-08', weekdays: [0], localStartTime: '02:30' });
  const unresolved = U.expanded(routine({ rule: gapRule })).unresolved[0];
  const retained = unresolved.options.find(item => item.choice === 'shift-forward');
  const storage = memory(), store = U.createStore(storage), initial = store.load();
  const paused = routine({ rule: gapRule, paused: true, choices: [{ date: gapRule.startDate, instant: retained.instant }] });
  const saved = store.save(U.replaceRoutine(initial.state, paused), initial.token);

  // The app's Resume operation changes only `paused`; its preview must use
  // this same helper so saved, still-valid choices remain applied.
  const resumeCandidate = { ...saved.state.routines[0], paused: false };
  const preview = U.previewOccurrences(resumeCandidate);
  assert.equal(preview.length, 1);
  assert.equal(preview[0].status, 'resolved');
  assert.equal(preview[0].selectedChoice, retained.instant);
  assert.equal(preview[0].start, retained.instant);
  assert.equal(U.expanded(resumeCandidate).unresolved.length, 0);
  assert.equal(U.conflictReport([], [resumeCandidate]).unresolved.length, 0);
});

test('routine previews reject fixed and flexible one-off conflicts and overlapping weekly routines', () => {
  const candidate = routine({ rule: rule({ startDate: '2026-01-05', endDate: '2026-01-05', weekdays: [1] }) });
  const occurrence = U.expanded(candidate).occurrences[0];
  const fixed = [{ id: 'fixed-1', title: 'Appointment', fixed: true, start: occurrence.start, end: occurrence.end }];
  assert.throws(() => U.conflictReport(fixed, [candidate]), /overlaps a fixed plan/);
  assert.throws(() => U.conflictReport([{ ...fixed[0], fixed: false }], [candidate]), /overlaps an existing plan/);
  const second = routine({ rule: rule({ id: 'study-mwf', title: 'Study', kind: 'study', startDate: '2026-01-05', endDate: '2026-01-05', weekdays: [1] }) });
  assert.throws(() => U.conflictReport([], [candidate, second]), /routines .* overlap/);
});

test('stale tabs, corrupt data, unavailable storage and quota failures preserve prior routines', () => {
  const storage = memory(), first = U.createStore(storage), second = U.createStore(storage);
  const snapshot = first.load(), stale = second.load();
  first.save(U.replaceRoutine(snapshot.state, routine()), snapshot.token);
  const written = storage.raw(U.KEY);
  assert.throws(() => second.save(U.replaceRoutine(stale.state, routine({ rule: rule({ id: 'other' }) })), stale.token), /changed in another tab/);
  assert.equal(storage.raw(U.KEY), written);
  assert.throws(() => U.createStore({ getItem() { throw new Error('disabled'); } }).load(), /Device storage is unavailable/);
  const corrupt = memory(); corrupt.setItem(U.KEY, '{broken');
  assert.throws(() => U.createStore(corrupt).load(), /unreadable or unsupported/);
  const quota = { getItem: storage.getItem, setItem() { throw new Error('quota'); } };
  const current = U.createStore(storage).load();
  assert.throws(() => U.createStore(quota).save(U.replaceRoutine(current.state, routine({ rule: rule({ id: 'next' }) })), current.token), /may be full/);
  assert.equal(storage.raw(U.KEY), written);
});

test('calendar screen wires routine editor and generated agenda entries to confirmation and stale-tab protection', () => {
  const base = path.resolve(__dirname, '../../apps/web');
  const html = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(base, 'app.js'), 'utf8');
  assert.match(html, /recurrence-domain\.js/);
  assert.match(html, /recurrence-ui\.js/);
  for (const id of ['routine-panel', 'routine-list', 'routine-form', 'routine-preview', 'routine-confirm', 'routine-storage-help']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /Routines are saved only in this browser on this device/);
  assert.match(app, /routineGenerated/);
  assert.match(app, /routineItems/);
  assert.match(app, /generated: RU\.previewOccurrences\(candidate\)/);
  assert.match(html, /Confirm and save routine on this device/);
  assert.match(app, /routineStale = true/);
  assert.match(app, /navigator\.locks\.request\(RU\.KEY/);
  assert.match(app, /navigator\.locks\.request\(D\.KEY/);
  assert.match(app, /conflictReport\(next\.events/);
});
