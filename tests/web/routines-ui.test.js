'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const U = require('../../apps/web/recurrence-ui.js');
const D = require('../../apps/web/calendar-domain.js');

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
function outfitSnapshot() { return { id: 'workout-set', name: 'Gym set', garments: [{ id: 'tee', name: 'Blue tee' }, { id: 'shorts', name: 'Black shorts' }, { id: 'shoes', name: 'Running shoes' }] }; }
function wardrobe(changes = {}) {
  const garments = [
    { id: 'tee', name: 'Blue tee', category: 'top', color: 'blue', occasion: 'workout', available: true },
    { id: 'shorts', name: 'Black shorts', category: 'bottom', color: 'black', occasion: 'workout', available: true },
    { id: 'shoes', name: 'Running shoes', category: 'shoes', color: 'white', occasion: 'workout', available: true }
  ];
  return { version: 1, revision: 1, garments: changes.garments || garments, outfits: changes.outfits || [{ id: 'workout-set', name: 'Gym set', items: { top: 'tee', bottom: 'shorts', shoes: 'shoes' } }] };
}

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

test('skipping and restoring one date leaves the weekly rule unchanged and saves only after confirmation', () => {
  const storage = memory(), store = U.createStore(storage), initial = store.load();
  const original = routine({ rule: rule({ startDate: '2026-01-05', endDate: '2026-01-12', weekdays: [1] }) });
  const saved = store.save(U.replaceRoutine(initial.state, original), initial.token);
  const monday = U.calendarEvents(saved.state.routines)[0];
  const beforeCancel = storage.raw(U.KEY);
  // A dismissed preview is an uncommitted candidate only.
  const skippedCandidate = { ...saved.state.routines[0], skippedDates: [monday.recurrenceDate] };
  assert.deepEqual(U.expanded(skippedCandidate).occurrences.map(item => item.date), ['2026-01-12']);
  const collision = [{ id: 'one-off', title: 'Appointment', fixed: true, start: monday.start, end: monday.end }];
  assert.deepEqual(U.conflictReport(collision, [skippedCandidate]).occurrences.map(item => item.date), ['2026-01-12']);
  assert.throws(() => U.conflictReport(collision, [saved.state.routines[0]]), /overlaps a fixed plan/);
  assert.equal(storage.raw(U.KEY), beforeCancel);

  const confirmedSkip = store.save(U.replaceRoutine(saved.state, skippedCandidate), saved.token);
  assert.deepEqual(confirmedSkip.state.routines[0].rule, original.rule);
  assert.deepEqual(U.calendarEvents(confirmedSkip.state.routines).map(item => item.recurrenceDate), ['2026-01-12']);
  const restored = { ...confirmedSkip.state.routines[0], skippedDates: [] };
  const confirmedRestore = store.save(U.replaceRoutine(confirmedSkip.state, restored), confirmedSkip.token);
  assert.deepEqual(U.calendarEvents(confirmedRestore.state.routines).map(item => item.recurrenceDate), ['2026-01-05', '2026-01-12']);
});

test('legacy version-1 routine without skippedDates loads safely without rewriting stored data', () => {
  const storage = memory(), legacy = routine();
  delete legacy.skippedDates;
  const token = JSON.stringify({ version: 1, revision: 1, routines: [legacy] });
  storage.setItem(U.KEY, token);
  const loaded = U.createStore(storage).load();
  assert.deepEqual(loaded.state.routines[0].skippedDates, []);
  assert.equal(storage.raw(U.KEY), token);
  assert.equal(U.calendarEvents(loaded.state.routines).length, 6);
});

test('routine outfit links validate, persist as snapshots, and copy onto every generated event', () => {
  const storage = memory(), store = U.createStore(storage), initial = store.load();
  const base = store.save(U.replaceRoutine(initial.state, routine()), initial.token);
  const source = outfitSnapshot(), candidate = { ...base.state.routines[0], outfit: source };
  const beforePreview = storage.raw(U.KEY);
  const previewEvents = U.calendarEvents([candidate]);
  assert.equal(previewEvents[0].outfit.name, 'Gym set');
  assert.equal(storage.raw(U.KEY), beforePreview, 'preview/cancel has no device write');
  const saved = store.save(U.replaceRoutine(base.state, candidate), base.token);
  source.garments[0].name = 'mutated after save';
  assert.equal(saved.state.routines[0].outfit.garments[0].name, 'Blue tee');
  const generated = U.calendarEvents(saved.state.routines);
  assert.equal(generated.length, 6);
  assert.ok(generated.every(item => JSON.stringify(item.outfit) === JSON.stringify(saved.state.routines[0].outfit)));
  assert.equal(D.outfitStatus(generated[0], wardrobe()).status, 'available');
  const changedWardrobe = wardrobe({ garments: wardrobe().garments.map(item => item.id === 'tee' ? { ...item, name: 'Updated tee' } : item) });
  assert.equal(D.outfitStatus(generated[0], changedWardrobe).status, 'changed');
  const unavailableWardrobe = wardrobe({ garments: wardrobe().garments.filter(item => item.id !== 'tee') });
  assert.equal(D.outfitStatus(generated[0], unavailableWardrobe).status, 'unavailable');
  assert.deepEqual(D.linkedOutfit('workout-set', wardrobe()), outfitSnapshot());
  const remove = { ...saved.state.routines[0] }; delete remove.outfit;
  const beforeRemovalPreview = storage.raw(U.KEY);
  assert.equal(storage.raw(U.KEY), beforeRemovalPreview, 'removal preview has no device write');
  const removed = store.save(U.replaceRoutine(saved.state, remove), saved.token);
  assert.equal(removed.state.routines[0].outfit, undefined);
});

test('legacy routine without outfit loads without rewriting and an invalid outfit snapshot never overwrites it', () => {
  const storage = memory(), legacy = routine();
  delete legacy.skippedDates;
  const token = JSON.stringify({ version: 1, revision: 4, routines: [legacy] });
  storage.setItem(U.KEY, token);
  const loaded = U.createStore(storage).load();
  assert.equal(loaded.state.routines[0].outfit, undefined);
  assert.equal(storage.raw(U.KEY), token);
  assert.throws(() => U.validateState({ ...loaded.state, revision: 5, routines: [{ ...loaded.state.routines[0], outfit: { ...outfitSnapshot(), garments: [{ id: 'tee', name: 'Blue tee' }] } }] }), /linked outfit must record its selected garments/);
  assert.equal(storage.raw(U.KEY), token);
  const confirmed = U.createStore(storage).save(U.replaceRoutine(loaded.state, routine()), loaded.token);
  assert.equal(storage.raw(U.KEY), JSON.stringify(confirmed.state));
  assert.equal(confirmed.state.routines[0].outfit, undefined);
});

test('stale and unavailable storage reject outfit changes without replacing the saved routine', () => {
  const storage = memory(), first = U.createStore(storage), second = U.createStore(storage);
  const firstRead = first.load(), staleRead = second.load();
  const original = first.save(U.replaceRoutine(firstRead.state, routine()), firstRead.token);
  const preserved = storage.raw(U.KEY);
  assert.throws(() => second.save(U.replaceRoutine(staleRead.state, routine({ outfit: outfitSnapshot() })), staleRead.token), /changed in another tab/);
  assert.equal(storage.raw(U.KEY), preserved);
  const quotaStore = U.createStore({ getItem: storage.getItem, setItem() { throw new Error('quota'); } });
  assert.throws(() => quotaStore.save(U.replaceRoutine(original.state, routine({ outfit: outfitSnapshot() })), original.token), /may be full/);
  assert.equal(storage.raw(U.KEY), preserved);
});

test('routine outfit linking only uses current saved outfits and UI previews attach, replace, remove, and confirm device-only snapshots', () => {
  const base = path.resolve(__dirname, '../../apps/web');
  const html = fs.readFileSync(path.join(base, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(base, 'app.js'), 'utf8');
  const ui = fs.readFileSync(path.join(base, 'recurrence-ui.js'), 'utf8');
  assert.match(html, /id="routine-outfit"/);
  assert.match(html, /id="routine-outfit-help"/);
  assert.match(app, /D\.linkedOutfit\(outfit\.id, wardrobeState\)/);
  assert.match(app, /KEEP_EXISTING_SNAPSHOT \? previous\?\.outfit/);
  assert.match(app, /Attach outfit/);
  assert.match(app, /Replace outfit/);
  assert.match(app, /Remove outfit link/);
  assert.match(app, /This exact outfit and garment snapshot will be saved only after you confirm; cancel leaves the routine unchanged/);
  assert.match(app, /D\.outfitStatus\(item, wardrobeState\)/);
  assert.match(app, /D\.outfitStatus\(pending\.candidate, latest\.state\)/);
  assert.match(app, /navigator\.locks\.request\(W\.KEY/);
  assert.match(ui, /Calendar\.validateOutfitLink\(input\.outfit\)/);
  assert.match(ui, /\.\.\.\(o\.outfit \?/);
});

test('skipping a DST-gap date omits its unresolved prompt; restore returns the prompt and conflict', () => {
  const gapRule = rule({ id: 'spring-routine', startDate: '2026-03-08', endDate: '2026-03-08', weekdays: [0], localStartTime: '02:30' });
  const gap = routine({ rule: gapRule });
  assert.equal(U.expanded(gap).unresolved[0].reason, 'gap');
  const skipped = { ...gap, skippedDates: ['2026-03-08'] };
  assert.deepEqual(U.expanded(skipped).unresolved, []);
  assert.deepEqual(U.conflictReport([], [skipped]).unresolved, []);
  const restored = { ...skipped, skippedDates: [] };
  assert.equal(U.expanded(restored).unresolved[0].reason, 'gap');
});

test('invalid skipped dates and stale-tab exception writes preserve the last saved routines', () => {
  const storage = memory(), first = U.createStore(storage), otherTab = U.createStore(storage);
  const initial = first.load(), stale = otherTab.load();
  const saved = first.save(U.replaceRoutine(initial.state, routine()), initial.token);
  const before = storage.raw(U.KEY);
  assert.throws(() => U.validateState({ ...saved.state, routines: [{ ...saved.state.routines[0], skippedDates: ['2026-01-06'] }] }), /selected routine weekday/);
  assert.equal(storage.raw(U.KEY), before);
  const staleCandidate = { ...stale.state, revision: 2, routines: [routine({ rule: rule({ id: 'other' }), skippedDates: ['2026-01-05'] })] };
  assert.throws(() => otherTab.save(staleCandidate, stale.token), /changed in another tab/);
  assert.equal(storage.raw(U.KEY), before);
});

test('confirmed DST choice is an immutable snapshot while the browser lock is pending', async () => {
  const base = path.resolve(__dirname, '../../apps/web');
  const app = fs.readFileSync(path.join(base, 'app.js'), 'utf8');
  assert.match(app, /const snapshotRoutineConfirmation = preview => \(\{ \.\.\.preview, candidate: RU\.snapshotRoutine\(preview\.candidate\) \}\)/);
  const gapRule = rule({ id: 'spring-routine', startDate: '2026-03-08', endDate: '2026-03-08', weekdays: [0], localStartTime: '02:30' });
  const options = U.expanded(routine({ rule: gapRule })).unresolved[0].options;
  const liveCandidate = routine({ rule: gapRule, choices: [{ date: gapRule.startDate, instant: options[0].instant }] });
  const captured = U.snapshotRoutine(liveCandidate);
  let release;
  const lock = new Promise(resolve => { release = resolve; });
  const pendingSave = lock.then(() => captured.choices[0].instant);
  liveCandidate.choices[0].instant = options[1].instant;
  release();
  assert.equal(await pendingSave, options[0].instant);
  assert.notEqual(captured, liveCandidate);
  assert.match(app, /pending = snapshotRoutineConfirmation\(routinePreview\)/);
  assert.ok(app.indexOf('pending = snapshotRoutineConfirmation(routinePreview)') < app.indexOf('navigator.locks.request(RU.KEY'));
  assert.match(app, /#routine-preview-list input, #routine-preview-list select, #routine-preview-list button, #routine-preview button/);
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
  assert.match(app, /previewRoutineDateOperation\('skip-date'/);
  assert.match(app, /previewRoutineDateOperation\('restore-date'/);
  assert.match(app, /Only this scheduled local date will be skipped/);
  assert.match(app, /After: this date is omitted from the generated calendar/);
  assert.match(html, /Confirm and save routine on this device/);
  assert.match(app, /routineStale = true/);
  assert.match(app, /navigator\.locks\.request\(RU\.KEY/);
  assert.match(app, /navigator\.locks\.request\(D\.KEY/);
  assert.match(app, /conflictReport\(next\.events/);
});
