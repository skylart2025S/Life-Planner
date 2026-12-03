'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const D = require('../../apps/web/calendar-domain.js');
const W = require('../../apps/web/wardrobe-domain.js');
const event = (id = 'gym', changes = {}) => ({ id, title: 'Gym', kind: 'workout', start: '2026-11-25T10:00:00.000Z', end: '2026-11-25T11:00:00.000Z', fixed: false, ...changes });
function create(state = D.empty(), e = event(), wardrobe) { return D.apply(state, D.propose(state, { type: 'create', event: e }, wardrobe), wardrobe); }
function memory() {
  const values = new Map();
  return { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
}
function inZone(zone, source) {
  execFileSync(process.execPath, ['-e', `const assert=require('node:assert/strict'); const D=require(${JSON.stringify(path.resolve(__dirname, '../../apps/web/calendar-domain.js'))}); ${source}`], { env: { ...process.env, TZ: zone }, stdio: 'pipe' });
}
test('preview is deeply immutable, isolated from caller data, and has no effect until apply', () => {
  const state = D.empty(), e = event();
  const proposal = D.propose(state, { type: 'create', event: e });
  assert.deepEqual(state, D.empty());
  assert.equal(proposal.baseRevision, 0);
  assert.deepEqual(proposal.before, state);
  assert.equal(proposal.after.revision, 1);
  assert.equal(proposal.after.events.length, 1);
  e.title = 'Unrelated edit';
  assert.equal(proposal.after.events[0].title, 'Gym');
  assert.throws(() => { proposal.after.events[0].title = 'Modified'; }, TypeError);
  const saved = D.apply(state, proposal);
  assert.equal(saved.events[0].title, 'Gym');
  assert.equal(saved.revision, 1);
  assert.deepEqual(state, D.empty());
});
test('create, update, and delete preserve unrelated events and advance revisions once', () => {
  let state = create();
  state = create(state, event('study', { title: 'Study', kind: 'study', start: '2026-11-25T11:00:00.000Z', end: '2026-11-25T12:00:00.000Z' }));
  const old = JSON.stringify(state);
  const next = D.apply(state, D.propose(state, { type: 'update', event: event('gym', { title: 'Morning gym', start: '2026-11-26T10:00:00.000Z', end: '2026-11-26T11:00:00.000Z' }) }));
  assert.equal(JSON.stringify(state), old);
  assert.deepEqual(next.events[1], state.events[1]);
  assert.equal(next.revision, 3);
  const removed = D.apply(next, D.propose(next, { type: 'delete', id: 'gym' }));
  assert.deepEqual(removed.events, [state.events[1]]);
  assert.equal(removed.revision, 4);
});
test('rejects all overlap forms but permits adjacent blocks and other days', () => {
  const state = create();
  for (const [start, end] of [['09:30', '10:30'], ['10:30', '11:30'], ['10:10', '10:50'], ['09:00', '12:00'], ['10:00', '11:00']]) {
    assert.throws(() => D.propose(state, { type: 'create', event: event('other', { start: `2026-11-25T${start}:00.000Z`, end: `2026-11-25T${end}:00.000Z` }) }), /overlaps/);
  }
  assert.equal(create(state, event('before', { start: '2026-11-25T09:00:00.000Z', end: '2026-11-25T10:00:00.000Z' })).events.length, 2);
  assert.equal(create(state, event('after', { start: '2026-11-25T11:00:00.000Z', end: '2026-11-25T12:00:00.000Z' })).events.length, 2);
  assert.equal(create(state, event('later', { start: '2026-11-26T10:00:00.000Z', end: '2026-11-26T11:00:00.000Z' })).events.length, 2);
});
test('fixed events require a separate unlock before moving or deleting', () => {
  const fixed = event('gym', { fixed: true }), state = create(D.empty(), fixed);
  assert.throws(() => D.propose(state, { type: 'delete', id: 'gym' }), /fixed/);
  for (const fixedValue of [true, false]) assert.throws(() => D.propose(state, { type: 'update', event: { ...fixed, fixed: fixedValue, end: '2026-11-25T12:00:00.000Z' } }), /fixed/);
  const renamed = D.apply(state, D.propose(state, { type: 'update', event: { ...fixed, title: 'Appointment' } }));
  assert.equal(renamed.events[0].fixed, true);
  const unlocked = D.apply(state, D.propose(state, { type: 'update', event: { ...fixed, fixed: false } }));
  assert.equal(D.apply(unlocked, D.propose(unlocked, { type: 'delete', id: 'gym' })).events.length, 0);
});
test('stale, repeated, modified and forged proposals cannot apply', () => {
  const state = create(), proposal = D.propose(state, { type: 'delete', id: 'gym' });
  const applied = D.apply(state, proposal);
  assert.throws(() => D.apply(applied, proposal), /changed/);
  assert.throws(() => D.apply({ ...state, events: [event('gym', { title: 'Different same revision' })] }, proposal), /changed|snapshot/);
  const modified = JSON.parse(JSON.stringify(proposal)); modified.after.events.push(event('surprise'));
  assert.throws(() => D.apply(state, modified), /preview has changed/);
  const forged = JSON.parse(JSON.stringify(proposal)); forged.before.events[0].fixed = true;
  const fixedState = { ...state, events: [event('gym', { fixed: true })] };
  assert.throws(() => D.apply(fixedState, forged), /fixed|snapshot/);
});
test('requires existing IDs for changes and rejects duplicate IDs or unknown operations', () => {
  const state = create();
  assert.throws(() => D.propose(state, { type: 'create', event: event() }), /already exists/);
  assert.throws(() => D.propose(state, { type: 'update', event: event('missing') }), /no longer exists/);
  assert.throws(() => D.propose(state, { type: 'delete', id: 'missing' }), /no longer exists/);
  for (const operation of [null, {}, { type: 'reset' }, { type: 'delete', id: '../bad' }, { type: 'delete', id: 'gym', bypass: true }]) assert.throws(() => D.propose(state, operation));
});
test('strictly validates dates, event fields, state shapes and bounded revisions', () => {
  for (const changes of [{ title: '' }, { title: ' x ' }, { title: '\u0000' }, { title: 'x'.repeat(201) }, { id: 'a/b' }, { kind: 'unknown' }, { fixed: 'false' }, { extra: true }, { start: '2026-11-25T10:00:00Z' }, { start: '2026-02-30T10:00:00.000Z' }, { start: '1999-11-25T10:00:00.000Z' }, { end: '2101-01-01T00:00:00.000Z' }, { end: event().start }, { end: '2026-11-25T09:00:00.000Z' }]) assert.throws(() => create(D.empty(), event('gym', changes)));
  for (const state of [null, [], {}, { ...D.empty(), version: 4 }, { ...D.empty(), revision: -1 }, { ...D.empty(), revision: 1.5 }, { ...D.empty(), revision: Number.MAX_SAFE_INTEGER + 1 }, { ...D.empty(), surprise: true }, { ...D.empty(), events: [event(), event()] }]) assert.throws(() => D.validate(state));
  assert.throws(() => D.propose({ ...D.empty(), revision: Number.MAX_SAFE_INTEGER }, { type: 'create', event: event() }), /limit/);
});
test('enforces the 500 event limit without mutating the saved calendar', () => {
  const events = Array.from({ length: 500 }, (_, i) => event(`event-${i}`, { start: new Date(Date.UTC(2026, 0, 1, i)).toISOString(), end: new Date(Date.UTC(2026, 0, 1, i + 1)).toISOString() }));
  const state = { ...D.empty(), events };
  assert.equal(D.validate(state).events.length, 500);
  assert.throws(() => create(state), /500/);
  assert.equal(state.events.length, 500);
});
test('saved events survive reload; stale tokens and wrong revisions cannot overwrite changes', () => {
  const storage = memory(), a = D.createStore(storage), b = D.createStore(storage);
  assert.deepEqual(a.load(), { state: D.empty(), token: null });
  const first = a.load(), saved = a.save(create(), first.token);
  assert.deepEqual(b.load(), saved);
  assert.throws(() => b.save(create(), first.token), /another tab/);
  assert.throws(() => b.clear(first.token), /another tab/);
  assert.throws(() => b.save(saved.state, saved.token), /revision changed/);
  const next = D.apply(saved.state, D.propose(saved.state, { type: 'delete', id: 'gym' }));
  assert.equal(b.save(next, saved.token).state.revision, 2);
  assert.throws(() => a.save(next, saved.token), /another tab/);
});
test('corrupt, oversized and unsupported storage is preserved until explicit clear of only its key', () => {
  const storage = memory(), store = D.createStore(storage);
  storage.setItem('wardrobe', 'keep');
  for (const raw of ['bad json', '{"version":2}', 'x'.repeat(500001), JSON.stringify({ ...D.empty(), events: [event(), event()] })]) {
    storage.setItem(D.KEY, raw);
    let token;
    assert.throws(() => { try { store.load(); } catch (error) { token = error.token; throw error; } }, /unreadable/);
    assert.throws(() => store.save(create(), raw), /unreadable/);
    assert.equal(storage.getItem(D.KEY), raw);
    assert.deepEqual(store.clear(token).state, D.empty());
    assert.equal(storage.getItem('wardrobe'), 'keep');
  }
});
test('storage failures report errors and preserve already saved data', () => {
  assert.throws(() => D.createStore({ getItem() { throw Error('disabled'); } }).load(), /unavailable/);
  const storage = memory(), store = D.createStore(storage), saved = store.save(create(), null);
  storage.setItem = () => { throw Error('quota'); };
  const next = D.apply(saved.state, D.propose(saved.state, { type: 'delete', id: 'gym' }));
  assert.throws(() => store.save(next, saved.token), /Could not save/);
  assert.equal(storage.getItem(D.KEY), saved.token);
  storage.removeItem = () => { throw Error('disabled'); };
  assert.throws(() => store.clear(saved.token), /Could not clear/);
});
test('oversized serialized state is rejected before it can overwrite readable saved data', () => {
  const storage = memory(), store = D.createStore(storage), saved = store.save(create(), null);
  const events = Array.from({ length: 500 }, (_, i) => event(`event-${i}`, {
    title: '\ud800'.repeat(200),
    start: new Date(Date.UTC(2026, 0, 1, i)).toISOString(),
    end: new Date(Date.UTC(2026, 0, 1, i + 1)).toISOString()
  }));
  const next = { version: 2, revision: saved.state.revision + 1, events };
  assert.equal(D.validate(next), next);
  assert.ok(JSON.stringify(next).length > 500000);
  assert.throws(() => store.save(next, saved.token), /too large to save/);
  assert.equal(storage.getItem(D.KEY), saved.token);
  assert.deepEqual(store.load(), saved);
});
test('New York local conversion rejects DST gaps/folds and impossible dates', () => {
  inZone('America/New_York', `
    assert.equal(D.localTimeZone(), 'America/New_York');
    assert.equal(D.localToISO('2026-11-25T10:30'), '2026-11-25T15:30:00.000Z');
    assert.equal(D.isoToLocal('2026-11-25T15:30:00.000Z'), '2026-11-25T10:30');
    assert.throws(() => D.localToISO('2026-03-08T02:30'), /does not exist/);
    assert.throws(() => D.localToISO('2026-11-01T01:30'), /occurs twice/);
    assert.equal(D.localToISO('2026-11-01T02:30'), '2026-11-01T07:30:00.000Z');
    for (const value of ['2026-02-30T10:00', '2026-13-01T10:00', '2026-11-25T24:00', '2026-11-25T10:60', '2026-1-1T10:00', '1999-12-31T23:00', '2026-11-25']) assert.throws(() => D.localToISO(value));
  `);
});
test('local conversion also rejects half-hour DST folds and supports ordinary UTC leap days', () => {
  inZone('Australia/Lord_Howe', `assert.throws(() => D.localToISO('2026-04-05T01:45'), /occurs twice/); assert.throws(() => D.localToISO('2026-10-04T02:15'), /does not exist/);`);
  inZone('UTC', `assert.equal(D.localToISO('2028-02-29T12:45'), '2028-02-29T12:45:00.000Z'); assert.throws(() => D.localToISO('2027-02-29T12:45'), /invalid/);`);
});

function sampleWardrobe() {
  const garments = [
    { id: 'top-1', name: 'Linen shirt', category: 'top', color: 'Cream', occasion: 'casual', available: true },
    { id: 'bottom-1', name: 'Wide-leg trousers', category: 'bottom', color: 'Brown', occasion: 'casual', available: true },
    { id: 'shoes-1', name: 'Loafers', category: 'shoes', color: 'Tan', occasion: 'casual', available: true }
  ];
  const outfit = { id: 'outfit-1', name: 'Weekend neutral', items: { top: 'top-1', bottom: 'bottom-1', shoes: 'shoes-1' } };
  return { version: 1, revision: 1, garments, outfits: [outfit] };
}

test('legacy v1 calendar remains readable and upgrades losslessly with a one-step journal on confirmed write', () => {
  const storage = memory(), store = D.createStore(storage), oldEvent = event('old', { title: 'Old appointment' });
  const legacy = { version: 1, revision: 4, events: [oldEvent] };
  storage.setItem(D.KEY, JSON.stringify(legacy));
  assert.deepEqual(store.load().state, legacy);
  const proposal = D.propose(legacy, { type: 'update', event: { ...oldEvent, title: 'Renamed appointment' } });
  assert.equal(proposal.after.version, 3);
  assert.equal(proposal.after.events[0].start, oldEvent.start);
  assert.equal(proposal.after.events[0].kind, oldEvent.kind);
  assert.equal(proposal.after.events[0].fixed, oldEvent.fixed);
  const saved = store.save(D.apply(legacy, proposal), JSON.stringify(legacy));
  assert.equal(saved.state.version, 3);
  assert.equal(saved.state.revision, 5);
  assert.equal(saved.state.events[0].title, 'Renamed appointment');
});

test('v2 calendar stays readable without a journal and upgrades atomically on its first confirmed write', () => {
  const storage = memory(), store = D.createStore(storage), oldEvent = event('old', { title: 'Old v2 plan' });
  const legacy = { version: 2, revision: 8, events: [oldEvent] }, raw = JSON.stringify(legacy);
  storage.setItem(D.KEY, raw);
  const loaded = store.load();
  assert.deepEqual(loaded.state, legacy);
  assert.equal(loaded.token, raw);
  assert.throws(() => D.proposeUndo(loaded.state), /no recent calendar change/);
  assert.equal(storage.getItem(D.KEY), raw);
  const proposal = D.propose(loaded.state, { type: 'update', event: { ...oldEvent, title: 'Edited v2 plan' } });
  assert.equal(proposal.after.version, 3);
  assert.equal(proposal.after.undo.baseRevision, 8);
  assert.equal(proposal.after.undo.committedRevision, 9);
  assert.equal(storage.getItem(D.KEY), raw); // preview is no-write
  const saved = store.save(D.apply(loaded.state, proposal), loaded.token);
  assert.equal(saved.state.revision, 9);
  assert.deepEqual(store.load(), saved);
  assert.deepEqual(D.apply(saved.state, D.proposeUndo(saved.state)).events, [oldEvent]);
});

test('one-step undo reverses create, edit/move, and delete while preserving unrelated plans', () => {
  const original = event('gym', { title: 'Original gym' });
  const unrelated = event('study', { title: 'Study', kind: 'study', start: '2026-11-25T11:00:00.000Z', end: '2026-11-25T12:00:00.000Z' });
  const baseline = create(create(D.empty(), original), unrelated);
  const move = { ...original, title: 'New gym', start: '2026-11-26T10:00:00.000Z', end: '2026-11-26T11:00:00.000Z' };
  const edited = D.apply(baseline, D.propose(baseline, { type: 'update', event: move }));
  const preview = D.proposeUndo(edited);
  assert.equal(preview.after.revision, edited.revision + 1);
  assert.deepEqual(preview.after.events.find(item => item.id === 'gym'), original);
  assert.deepEqual(preview.after.events.find(item => item.id === 'study'), unrelated);
  assert.deepEqual(edited.events.find(item => item.id === 'gym'), move); // preview does not mutate
  const restored = D.apply(edited, preview);
  assert.deepEqual(restored.events, baseline.events);
  assert.deepEqual(restored.events.find(item => item.id === 'gym'), original);
  assert.deepEqual(restored.events.find(item => item.id === 'study'), unrelated);
  assert.equal(restored.undo, null);
  assert.throws(() => D.proposeUndo(restored), /no recent calendar change/);

  const deleted = D.apply(baseline, D.propose(baseline, { type: 'delete', id: 'gym' }));
  const undelete = D.apply(deleted, D.proposeUndo(deleted));
  assert.deepEqual(undelete.events, baseline.events);
  assert.deepEqual(undelete.events.find(item => item.id === 'gym'), original);
  assert.deepEqual(undelete.events.find(item => item.id === 'study'), unrelated);

  const created = D.apply(D.empty(), D.propose(D.empty(), { type: 'create', event: original }));
  const removeCreated = D.apply(created, D.proposeUndo(created));
  assert.deepEqual(removeCreated.events, []);
  assert.equal(removeCreated.revision, 2);
});

test('undo restores exact linked outfit snapshots and leaves no write until its preview is confirmed', () => {
  const wardrobe = sampleWardrobe(), link = D.linkedOutfit('outfit-1', wardrobe);
  const linked = event('gym', { outfit: link });
  const prior = create(D.empty(), linked, wardrobe), storage = memory(), store = D.createStore(storage);
  const first = store.save(prior, null), moved = { ...linked, title: 'Moved workout', start: '2026-11-26T10:00:00.000Z', end: '2026-11-26T11:00:00.000Z' };
  const movedState = D.apply(first.state, D.propose(first.state, { type: 'update', event: moved }));
  const committedMove = store.save(movedState, first.token), rawBeforeUndo = committedMove.token;
  const preview = D.proposeUndo(committedMove.state);
  assert.deepEqual(preview.after.events[0], linked);
  assert.equal(storage.getItem(D.KEY), rawBeforeUndo); // cancel leaves storage exactly as-is
  assert.deepEqual(store.load(), committedMove);
  const confirmed = store.save(D.apply(committedMove.state, preview), rawBeforeUndo);
  assert.deepEqual(confirmed.state.events[0].outfit, link);
  assert.deepEqual(confirmed.state.events[0], linked);
});

test('undo rejects stale previews and storage tokens and repeat undo without overwriting newer data', () => {
  const storage = memory(), firstTab = D.createStore(storage), secondTab = D.createStore(storage);
  const staleSecondTab = secondTab.load();
  const created = firstTab.save(create(), null);
  const undoPreview = D.proposeUndo(created.state);
  assert.throws(() => D.apply(D.apply(created.state, D.propose(created.state, { type: 'update', event: event('gym', { title: 'Changed again' }) })), undoPreview), /changed/);
  const undone = D.apply(created.state, undoPreview);
  assert.throws(() => secondTab.save(undone, staleSecondTab.token), /another tab/);
  assert.deepEqual(firstTab.load(), created);
  const confirmedUndo = firstTab.save(undone, created.token);
  assert.throws(() => D.proposeUndo(confirmedUndo.state), /no recent calendar change/);
  assert.throws(() => D.apply(confirmedUndo.state, undoPreview), /changed since this preview|no recent calendar change/);
  assert.deepEqual(firstTab.load(), confirmedUndo);
});

test('invalid or corrupt undo journal and quota failures fail closed without changing saved data', () => {
  const storage = memory(), store = D.createStore(storage), saved = store.save(create(), null), original = saved.token;
  const malformed = JSON.parse(original); malformed.undo.afterEvent.title = 'different from saved event';
  storage.setItem(D.KEY, JSON.stringify(malformed));
  assert.throws(() => store.load(), /unreadable/);
  assert.equal(storage.getItem(D.KEY), JSON.stringify(malformed));
  storage.setItem(D.KEY, original);
  const proposal = D.proposeUndo(store.load().state), next = D.apply(store.load().state, proposal);
  storage.setItem = () => { throw new Error('quota'); };
  assert.throws(() => store.save(next, original), /Could not save/);
  assert.equal(storage.getItem(D.KEY), original);
});

test('outfit preview is device-local and no calendar write occurs until explicit confirmation', () => {
  const calendarStorage = memory(), calendar = D.createStore(calendarStorage), wardrobe = sampleWardrobe();
  const savedLink = D.linkedOutfit('outfit-1', wardrobe);
  const draft = event('gym', { outfit: savedLink });
  const inputSnapshot = JSON.parse(JSON.stringify(draft));
  const proposal = D.propose(D.empty(), { type: 'create', event: draft }, wardrobe);
  assert.deepEqual(draft, inputSnapshot);
  assert.equal(Object.isFrozen(draft), false);
  assert.equal(Object.isFrozen(draft.outfit), false);
  assert.equal(Object.isFrozen(draft.outfit.garments), false);
  assert.equal(Object.isFrozen(draft.outfit.garments[0]), false);
  assert.equal(calendarStorage.getItem(D.KEY), null); // cancel leaves calendar storage unchanged
  assert.deepEqual(proposal.after.events[0].outfit, savedLink);
  assert.equal(D.outfitStatus(proposal.after.events[0], wardrobe).status, 'available');
  const applied = D.apply(D.empty(), proposal, wardrobe);
  assert.deepEqual(draft, inputSnapshot);
  assert.equal(Object.isFrozen(draft.outfit.garments[0]), false);
  const persisted = calendar.save(applied, null);
  assert.deepEqual(calendar.load(), persisted);
  assert.equal(persisted.state.events[0].outfit.garments.map(g => g.name).join(' · '), 'Linen shirt · Wide-leg trousers · Loafers');
});

test('linked outfit survives event edit and move, and can be explicitly removed', () => {
  const wardrobe = sampleWardrobe(), original = event('gym', { outfit: D.linkedOutfit('outfit-1', wardrobe) });
  const state = create(D.empty(), original, wardrobe);
  const storage = memory(), store = D.createStore(storage), saved = store.save(state, null);
  const moved = { ...original, title: 'Gym moved', start: '2026-11-26T10:00:00.000Z', end: '2026-11-26T11:00:00.000Z' };
  const moveProposal = D.propose(saved.state, { type: 'update', event: moved });
  assert.deepEqual(moveProposal.after.events[0].outfit, original.outfit);
  const movedState = store.save(D.apply(saved.state, moveProposal), saved.token);
  assert.deepEqual(store.load().state.events[0].outfit, original.outfit);
  const removed = { ...moved }; delete removed.outfit;
  const removeProposal = D.propose(movedState.state, { type: 'update', event: removed });
  assert.equal(Object.hasOwn(removeProposal.after.events[0], 'outfit'), false);
  const removeSave = store.save(D.apply(movedState.state, removeProposal), movedState.token);
  assert.equal(removeSave.state.events[0].title, 'Gym moved');
  assert.equal(Object.hasOwn(store.load().state.events[0], 'outfit'), false);
});

test('deleted or invalidated wardrobe outfit remains a truthful unavailable calendar snapshot', () => {
  const wardrobe = sampleWardrobe(), linkedEvent = event('gym', { outfit: D.linkedOutfit('outfit-1', wardrobe) });
  const state = create(D.empty(), linkedEvent, wardrobe);
  const noOutfits = { ...wardrobe, revision: wardrobe.revision + 1, outfits: [] };
  assert.deepEqual(D.outfitStatus(state.events[0], noOutfits), { status: 'unavailable', link: linkedEvent.outfit });
  assert.match(state.events[0].outfit.garments.map(g => g.name).join(', '), /Linen shirt.*Loafers/);
  const unavailableGarment = W.updateGarment(wardrobe, { ...wardrobe.garments[0], available: false });
  assert.equal(unavailableGarment.outfits.length, 0);
  assert.equal(D.outfitStatus(state.events[0], unavailableGarment).status, 'unavailable');
  // A legacy assignment remains attached when moving, even if its live outfit was later deleted.
  const moved = { ...state.events[0], start: '2026-11-26T10:00:00.000Z', end: '2026-11-26T11:00:00.000Z' };
  D.validateNewOutfitReference(state.events[0], moved, unavailableGarment);
  assert.deepEqual(D.apply(state, D.propose(state, { type: 'update', event: moved })).events[0].outfit, linkedEvent.outfit);
});

test('renamed outfit, renamed garment, and changed composition report a changed snapshot instead of unavailable', () => {
  const wardrobe = sampleWardrobe(), linkedEvent = event('gym', { outfit: D.linkedOutfit('outfit-1', wardrobe) });
  const state = create(D.empty(), linkedEvent, wardrobe);
  const renamedOutfit = { ...wardrobe, outfits: [{ ...wardrobe.outfits[0], name: 'Updated weekend look' }] };
  assert.equal(D.outfitStatus(state.events[0], renamedOutfit).status, 'changed');
  const renamedGarment = W.updateGarment(wardrobe, { ...wardrobe.garments[0], name: 'Cotton shirt' });
  assert.equal(D.outfitStatus(state.events[0], renamedGarment).status, 'changed');
  const alternateTop = { id: 'top-2', name: 'Another shirt', category: 'top', color: 'White', occasion: 'casual', available: true };
  const changedComposition = {
    ...wardrobe,
    garments: [...wardrobe.garments, alternateTop],
    outfits: [{ ...wardrobe.outfits[0], items: { ...wardrobe.outfits[0].items, top: alternateTop.id } }]
  };
  assert.equal(D.outfitStatus(state.events[0], changedComposition).status, 'changed');
  const missingReferencedGarment = { ...changedComposition, garments: changedComposition.garments.filter(g => g.id !== 'top-1') };
  assert.equal(D.outfitStatus(state.events[0], missingReferencedGarment).status, 'unavailable');

  // Editing or moving keeps the old snapshot until the user chooses that current outfit.
  const moved = { ...state.events[0], start: '2026-11-26T10:00:00.000Z', end: '2026-11-26T11:00:00.000Z' };
  const keepOld = D.apply(state, D.propose(state, { type: 'update', event: moved }, renamedOutfit));
  assert.deepEqual(keepOld.events[0].outfit, linkedEvent.outfit);
  const selectCurrent = { ...moved, outfit: D.linkedOutfit('outfit-1', renamedOutfit) };
  assert.equal(D.outfitMatches(selectCurrent.outfit, renamedOutfit), true);
  const refreshProposal = D.propose(keepOld, { type: 'update', event: selectCurrent }, renamedOutfit);
  assert.equal(D.outfitMatches(refreshProposal.operation.event.outfit, renamedOutfit), true);
  const refreshLink = D.apply(keepOld, refreshProposal, renamedOutfit);
  assert.deepEqual(refreshLink.events[0].outfit, selectCurrent.outfit);
  assert.equal(D.outfitStatus(refreshLink.events[0], renamedOutfit).status, 'available');

  const newOutfitId = { ...wardrobe, outfits: [{ ...wardrobe.outfits[0], id: 'outfit-2' }] };
  assert.equal(D.outfitStatus(state.events[0], newOutfitId).status, 'unavailable');
});

test('new or changed outfit references are rejected when the wardrobe changed after preview', () => {
  const wardrobe = sampleWardrobe(), link = D.linkedOutfit('outfit-1', wardrobe);
  const selected = event('gym', { outfit: link });
  const missing = { ...wardrobe, revision: wardrobe.revision + 1, outfits: [] };
  assert.throws(() => D.validateNewOutfitReference(undefined, selected, missing), /no longer available/);
  assert.throws(() => D.linkedOutfit('outfit-1', missing), /no longer saved/);
  const preview = D.propose(D.empty(), { type: 'create', event: selected }, wardrobe);
  assert.throws(() => D.apply(D.empty(), preview), /no longer available/);
  assert.throws(() => D.apply(D.empty(), preview, missing), /no longer available/);
  const updated = { ...wardrobe, outfits: [{ ...wardrobe.outfits[0], name: 'Changed outfit' }] };
  assert.throws(() => D.validateNewOutfitReference(undefined, selected, updated), /no longer available/);
  assert.throws(() => D.propose(D.empty(), { type: 'create', event: { ...event(), outfit: { id: 'bad', name: 'Bad', garments: [] } } }), /selected garments/);
});

test('calendar remains usable when wardrobe storage is unavailable and UI discloses device-only outfit linking', () => {
  const state = D.empty();
  assert.equal(D.apply(state, D.propose(state, { type: 'create', event: event() })).events.length, 1);
  const html = fs.readFileSync(path.resolve(__dirname, '../../apps/web/index.html'), 'utf8');
  const app = fs.readFileSync(path.resolve(__dirname, '../../apps/web/app.js'), 'utf8');
  assert.match(html, /Saved outfit \(optional\)/);
  assert.match(html, /saved only in this browser on this device/i);
  assert.match(html, /Undo latest change/);
  assert.match(html, /one-step undo record/);
  assert.match(html, /Remove outfit link/);
  assert.match(html, /wardrobe-domain\.js/);
  assert.match(app, /This plan is currently deleted\. Undo will restore its saved details\./);
  assert.match(app, /version\('Current plan', before\)/);
});
