'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const D = require('../../apps/web/wardrobe-domain.js');
const garment = (id, category = 'top', extra = {}) => ({ id, category, name: `My ${id}`, color: 'Cream', occasion: 'any', available: true, ...extra });
function ready() { return { ...D.empty(), garments: [garment('shirt'), garment('trousers', 'bottom'), garment('dress', 'one-piece'), garment('shoes', 'shoes'), garment('jacket', 'layer')] }; }
const outfit = (items = { top: 'shirt', bottom: 'trousers', shoes: 'shoes' }) => ({ id: 'outfit', name: 'A day out', items });
function memory() {
  const values = new Map();
  return { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
}
test('starts empty and persists validated state across store instances', () => {
  const storage = memory(), a = D.createStore(storage);
  assert.deepEqual(a.read().state, D.empty());
  const saved = a.write(null, ready());
  assert.equal(saved.state.revision, 1);
  assert.deepEqual(D.createStore(storage).read(), saved);
});
test('outfit requires complete separates or one piece plus shoes', () => {
  assert.equal(D.saveOutfit(ready(), outfit()).outfits.length, 1);
  assert.equal(D.saveOutfit(ready(), outfit({ onePiece: 'dress', shoes: 'shoes', layer: 'jacket' })).outfits.length, 1);
  for (const items of [{ top: 'shirt', shoes: 'shoes' }, { onePiece: 'dress' }, { onePiece: 'dress', top: 'shirt', shoes: 'shoes' }, { top: 'shirt', bottom: 'shirt', shoes: 'shoes' }, { shoes: 'shoes' }]) assert.throws(() => D.saveOutfit(ready(), outfit(items)));
});
test('never saves an outfit referencing missing or unavailable clothes', () => {
  const state = ready(); state.garments[0].available = false;
  assert.throws(() => D.saveOutfit(state, outfit()), /unavailable/);
  assert.throws(() => D.saveOutfit(ready(), outfit({ top: 'missing', bottom: 'trousers', shoes: 'shoes' })), /missing/);
});
test('deletion and unavailable/category edits remove affected outfits; renames resolve current data', () => {
  const state = D.saveOutfit(ready(), outfit());
  assert.equal(D.deleteGarment(state, 'shirt').outfits.length, 0);
  assert.equal(D.updateGarment(state, garment('shirt', 'top', { available: false })).outfits.length, 0);
  assert.equal(D.updateGarment(state, garment('shirt', 'layer')).outfits.length, 0);
  const renamed = D.updateGarment(state, garment('shirt', 'top', { name: 'New name' }));
  assert.equal(renamed.outfits.length, 1);
  assert.equal(renamed.garments.find(g => g.id === renamed.outfits[0].items.top).name, 'New name');
  assert.equal(state.garments[0].name, 'My shirt');
});
test('rejects invalid input and stored structures', () => {
  for (const changes of [{ name: '' }, { name: 'x'.repeat(81) }, { name: ' embedded ' }, { color: '\u0000red' }, { category: 'hat' }, { occasion: 'party' }, { available: 'true' }, { id: '../bad' }]) assert.throws(() => D.updateGarment(ready(), garment('shirt', 'top', changes)));
  for (const state of [null, [], {}, { ...ready(), version: 2 }, { ...ready(), revision: -1 }, { ...ready(), revision: 1.5 }, { ...ready(), other: 'data' }, { ...ready(), garments: [garment('a'), garment('a')] }, { ...ready(), outfits: [outfit(), outfit()] }]) assert.throws(() => D.validate(state));
  assert.throws(() => D.saveOutfit(ready(), { ...outfit(), items: { ...outfit().items, unknown: 'shirt' } }));
  assert.throws(() => D.saveOutfit(ready(), { ...outfit(), name: '' }));
});
test('enforces garment and outfit count limits', () => {
  const garments = Array.from({ length: 200 }, (_, i) => garment(`item-${i}`));
  const state = { ...D.empty(), garments };
  assert.equal(D.validate(state).garments.length, 200);
  assert.throws(() => D.updateGarment(state, garment('another')), /limit/);
  const outfits = Array.from({ length: 100 }, (_, i) => ({ ...outfit(), id: `outfit-${i}` }));
  assert.equal(D.validate({ ...ready(), outfits }).outfits.length, 100);
  assert.throws(() => D.saveOutfit({ ...ready(), outfits }, outfit()), /limit/);
});
test('corrupt or unsupported saved data is preserved, never replaced by a write', () => {
  const storage = memory(), store = D.createStore(storage);
  for (const raw of ['invalid json', '{"version":2}', JSON.stringify({ ...ready(), outfits: [outfit({ top: 'missing', bottom: 'trousers', shoes: 'shoes' })] }), 'x'.repeat(300001)]) {
    storage.setItem(D.KEY, raw);
    assert.throws(() => store.read(), /unreadable/);
    assert.throws(() => store.write(raw, ready()), /unreadable/);
    assert.equal(storage.getItem(D.KEY), raw);
  }
});
test('stale tabs cannot overwrite or clear newer saved changes', () => {
  const storage = memory(), a = D.createStore(storage), b = D.createStore(storage);
  const first = a.read(), second = b.read();
  const saved = a.write(first.token, ready());
  assert.throws(() => b.write(second.token, D.empty()), /another tab/);
  assert.throws(() => b.clear(second.token), /another tab/);
  assert.deepEqual(a.read(), saved);
  const later = b.write(saved.token, D.updateGarment(saved.state, garment('coat', 'layer')));
  assert.throws(() => a.write(saved.token, saved.state), /another tab/);
  assert.equal(later.state.revision, 2);
});
test('clear removes only the wardrobe key, including explicit recovery from corruption', () => {
  const storage = memory(), store = D.createStore(storage);
  storage.setItem('other-data', 'keep'); storage.setItem(D.KEY, 'bad');
  let token; try { store.read(); } catch (error) { token = error.token; }
  assert.deepEqual(store.clear(token).state, D.empty());
  assert.equal(storage.getItem('other-data'), 'keep');
});
test('storage failures are visible and do not produce successful saves', () => {
  assert.throws(() => D.createStore({ getItem() { throw Error('disabled'); } }).read(), /unavailable/);
  const storage = memory(); storage.setItem(D.KEY, JSON.stringify(ready()));
  const before = storage.getItem(D.KEY), store = D.createStore(storage);
  storage.setItem = () => { throw Error('quota'); };
  assert.throws(() => store.write(before, ready()), /Could not save/);
  assert.equal(storage.getItem(D.KEY), before);
  storage.removeItem = () => { throw Error('disabled'); };
  assert.throws(() => store.clear(before), /Could not clear/);
});

function occasionCloset() {
  return D.validate({ ...D.empty(), garments: [
    garment('casual-top', 'top', { occasion: 'casual' }),
    garment('any-top', 'top'),
    garment('work-bottom', 'bottom', { occasion: 'work' }),
    garment('casual-bottom', 'bottom', { occasion: 'casual' }),
    garment('work-dress', 'one-piece', { occasion: 'work' }),
    garment('casual-shoes', 'shoes', { occasion: 'casual' }),
    garment('any-shoes', 'shoes'),
    garment('work-layer', 'layer', { occasion: 'work' }),
    garment('laundry-top', 'top', { occasion: 'casual', available: false }),
    garment('workout-only', 'top', { occasion: 'workout' })
  ] });
}

test('occasion finder includes only available garments matching the chosen occasion or any', () => {
  const result = D.suggestOutfits(occasionCloset(), 'casual');
  assert.ok(result.outfits.length > 0);
  for (const suggestion of result.outfits) {
    for (const id of Object.values(suggestion.items)) {
      const item = occasionCloset().garments.find(g => g.id === id);
      assert.ok(item.available);
      assert.ok(item.occasion === 'casual' || item.occasion === 'any');
    }
  }
  assert.equal(result.outfits.some(o => Object.values(o.items).includes('work-bottom')), false);
  assert.equal(result.outfits.some(o => Object.values(o.items).includes('laundry-top')), false);
  assert.equal(result.outfits.some(o => Object.values(o.items).includes('workout-only')), false);
});

test('finder returns complete separates and one-piece options with only an optional layer', () => {
  const result = D.suggestOutfits(occasionCloset(), 'work');
  assert.ok(result.outfits.some(o => o.items.top && o.items.bottom && o.items.shoes && !o.items.onePiece));
  assert.ok(result.outfits.some(o => o.items.onePiece && o.items.shoes && !o.items.top && !o.items.bottom));
  assert.ok(result.outfits.some(o => !o.items.layer), 'layers stay optional');
  assert.ok(result.outfits.some(o => o.items.layer), 'some options may use a matching saved layer');
  for (const suggestion of result.outfits) {
    assert.ok(Object.keys(suggestion.items).every(slot => ['top', 'bottom', 'onePiece', 'shoes', 'layer'].includes(slot)));
    assert.ok(suggestion.items.shoes);
  }
});

test('reserved one-piece results remain represented when separate combinations fill their quota', () => {
  const closet = D.validate({ ...D.empty(), garments: [
    garment('top-a'), garment('top-b'),
    garment('bottom-a', 'bottom'), garment('bottom-b', 'bottom'),
    garment('dress', 'one-piece'), garment('shoes', 'shoes')
  ] });
  const result = D.suggestOutfits(closet, 'casual');
  assert.ok(result.outfits.filter(o => o.items.top && o.items.bottom).length >= 3);
  assert.ok(result.outfits.some(o => o.items.onePiece && o.items.shoes));
});

test('empty and incomplete closets explain what is missing for the selected occasion', () => {
  assert.match(D.suggestOutfits(D.empty(), 'casual').reason, /available shoes.*a top.*a bottom/);
  const noShoes = { ...D.empty(), garments: [garment('top'), garment('bottom', 'bottom'), garment('dress', 'one-piece')] };
  assert.match(D.suggestOutfits(noShoes, 'casual').reason, /No available shoes/);
  const missingBottom = { ...D.empty(), garments: [garment('top'), garment('shoes', 'shoes')] };
  assert.match(D.suggestOutfits(missingBottom, 'casual').reason, /a bottom/);
  const incompatible = { ...D.empty(), garments: [garment('work-top', 'top', { occasion: 'work' }), garment('work-shoes', 'shoes', { occasion: 'work' })] };
  assert.match(D.suggestOutfits(incompatible, 'casual').reason, /a top/);
  assert.throws(() => D.suggestOutfits(occasionCloset(), 'party'), /Choose an occasion/);
});

test('suggestions are deterministic, capped at six, and do not mutate wardrobe state', () => {
  const state = occasionCloset(), before = JSON.stringify(state);
  const first = D.suggestOutfits(state, 'casual'), second = D.suggestOutfits(state, 'casual');
  assert.deepEqual(first, second);
  assert.ok(first.outfits.length <= 6);
  assert.equal(JSON.stringify(state), before);
  assert.throws(() => D.suggestOutfits(state, 'casual', 100000), /between 1 and 6/);
  const large = { ...D.empty(), garments: [] };
  for (let i = 0; i < 40; i++) {
    large.garments.push(garment(`t-${i}`), garment(`b-${i}`, 'bottom'), garment(`s-${i}`, 'shoes'));
  }
  assert.ok(D.suggestOutfits(large, 'casual').outfits.length <= 6);
});

test('finder previews are read-only; save requires confirmation and cancel does not write', () => {
  const storage = memory(), store = D.createStore(storage), initial = store.write(null, occasionCloset());
  const raw = storage.getItem(D.KEY), suggestion = D.suggestOutfits(initial.state, 'casual').outfits[0];
  const app = fs.readFileSync(path.join(__dirname, '../../apps/web/wardrobe.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../../apps/web/wardrobe.html'), 'utf8');
  assert.equal(storage.getItem(D.KEY), raw, 'finding and previewing options does not write');
  assert.match(app, /action\('Preview this outfit', \(\) => showPreview/);
  assert.match(app, /confirm-outfit'\)\.addEventListener\('click', \(\) => \{ if \(preview\).*mutate\(s => D\.saveOutfit/);
  assert.match(app, /cancel-preview'\)\.addEventListener\('click', \(\) => \{ cancelPreview\(\)/);
  assert.match(html, /Simple rule-based suggestions/);
  assert.match(html, /id="confirm-outfit"[^>]*>Save this outfit/);
  assert.match(html, /id="cancel-preview"[^>]*>Keep editing/);
  // The same immutable candidate is persisted only through the explicit confirmed save path.
  const saved = store.write(initial.token, D.saveOutfit(initial.state, { ...suggestion, id: 'suggested' }));
  assert.equal(saved.state.outfits.length, 1);
  const failedStorage = memory(), failedStore = D.createStore(failedStorage);
  const base = failedStore.write(null, occasionCloset()), beforeFailedSave = failedStorage.getItem(D.KEY);
  failedStorage.setItem = () => { throw Error('full'); };
  assert.throws(() => failedStore.write(base.token, D.saveOutfit(base.state, { ...suggestion, id: 'failed' })), /Could not save/);
  assert.equal(failedStorage.getItem(D.KEY), beforeFailedSave);
});
