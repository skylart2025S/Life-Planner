(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Wardrobe = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const KEY = 'life-planner.wardrobe.v1';
  const CATEGORIES = ['top', 'bottom', 'one-piece', 'shoes', 'layer'];
  const OCCASIONS = ['casual', 'work', 'workout', 'any'];
  const MAX_STYLE_TAGS = 10, MAX_STYLE_TAG_LENGTH = 40;
  const SLOTS = { top: 'top', bottom: 'bottom', onePiece: 'one-piece', shoes: 'shoes', layer: 'layer' };
  function fail(message) { throw new Error(message); }
  function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function exact(value, keys) {
    if (!object(value) || Object.keys(value).sort().join('|') !== keys.slice().sort().join('|')) fail('Invalid record fields.');
  }
  function text(value, max, label) {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || /[\u0000-\u001f\u007f-\u009f]/.test(value)) fail(`${label} must contain 1–${max} characters, without control characters.`);
    return value;
  }
  // Python's casefold() is used by the service contract. Normalize common
  // case-fold differences not covered by JS lowercasing (notably sharp-s,
  // long s, ligatures, and final sigma). Do not compatibility-normalize:
  // those distinctions remain meaningful to the service's exact style match.
  function styleTagKey(value) {
    return value.toLowerCase()
      .replace(/\u00df/g, 'ss').replace(/\u03c2/g, '\u03c3').replace(/\u017f/g, 's')
      .replace(/\ufb00/g, 'ff').replace(/\ufb01/g, 'fi').replace(/\ufb02/g, 'fl')
      .replace(/\ufb03/g, 'ffi').replace(/\ufb04/g, 'ffl').replace(/\ufb05|\ufb06/g, 'st');
  }
  function validateStyleTags(tags) {
    if (!Array.isArray(tags) || tags.length > MAX_STYLE_TAGS) fail(`Add no more than ${MAX_STYLE_TAGS} style tags.`);
    const seen = new Set();
    for (const tag of tags) {
      text(tag, MAX_STYLE_TAG_LENGTH, 'Style tag');
      const key = styleTagKey(tag);
      if (seen.has(key)) fail('Style tags must be unique, ignoring case.');
      seen.add(key);
    }
    return tags;
  }
  function parseStyleTags(value) {
    if (typeof value !== 'string') fail('Style tags must be entered as comma-separated text.');
    const tags = [], seen = new Set();
    for (const raw of value.split(',')) {
      const tag = raw.trim();
      if (!tag) continue;
      text(tag, MAX_STYLE_TAG_LENGTH, 'Style tag');
      const key = styleTagKey(tag);
      if (seen.has(key)) continue;
      seen.add(key); tags.push(tag);
      if (tags.length > MAX_STYLE_TAGS) fail(`Add no more than ${MAX_STYLE_TAGS} style tags.`);
    }
    return tags;
  }
  function id(value) { if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(value)) fail('Invalid record ID.'); }
  function validateGarment(g) {
    // `style_tags` was added after device wardrobes were already in use.
    // Accept the old shape here and migrate it to [] when read from storage.
    if (!object(g) || !(['available|category|color|id|name|occasion', 'available|category|color|id|name|occasion|style_tags']
      .includes(Object.keys(g).sort().join('|')))) fail('Invalid record fields.');
    id(g.id); text(g.name, 80, 'Item name'); text(g.color, 40, 'Color');
    if (!CATEGORIES.includes(g.category) || !OCCASIONS.includes(g.occasion) || typeof g.available !== 'boolean') fail('Choose a valid category, occasion and availability.');
    if (Object.hasOwn(g, 'style_tags')) validateStyleTags(g.style_tags);
    return g;
  }
  function validateOutfit(outfit, garments) {
    exact(outfit, ['id', 'name', 'items']); id(outfit.id); text(outfit.name, 80, 'Outfit name');
    if (!object(outfit.items) || Object.keys(outfit.items).some(key => !Object.hasOwn(SLOTS, key))) fail('Invalid outfit selections.');
    const s = outfit.items;
    if (s.onePiece ? (s.top || s.bottom) : (!s.top || !s.bottom)) fail('Choose a top and bottom, or one piece.');
    if (!s.shoes) fail('Choose shoes to complete this outfit.');
    for (const [slot, garmentId] of Object.entries(s)) {
      id(garmentId);
      const garment = garments.find(g => g.id === garmentId);
      if (!garment || !garment.available || garment.category !== SLOTS[slot]) fail('An outfit item is missing, unavailable or in the wrong category. Review your selections.');
    }
    return outfit;
  }
  function empty() { return { version: 1, revision: 0, garments: [], outfits: [] }; }
  function validate(state) {
    exact(state, ['version', 'revision', 'garments', 'outfits']);
    if (state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0) fail('Unsupported wardrobe version or revision.');
    if (!Array.isArray(state.garments) || state.garments.length > 200 || !Array.isArray(state.outfits) || state.outfits.length > 100) fail('The wardrobe limit is 200 items and 100 outfits.');
    for (const g of state.garments) validateGarment(g);
    for (const outfit of state.outfits) validateOutfit(outfit, state.garments);
    if (new Set(state.garments.map(g => g.id)).size !== state.garments.length || new Set(state.outfits.map(o => o.id)).size !== state.outfits.length) fail('Duplicate record IDs.');
    return state;
  }
  function updateGarment(state, garment) {
    validate(state); validateGarment(garment);
    const garments = state.garments.filter(g => g.id !== garment.id).concat(garment);
    const outfits = state.outfits.filter(outfit => {
      try { validateOutfit(outfit, garments); return true; } catch (_) { return false; }
    });
    return validate({ ...state, garments, outfits });
  }
  function deleteGarment(state, garmentId) {
    validate(state);
    return validate({ ...state, garments: state.garments.filter(g => g.id !== garmentId), outfits: state.outfits.filter(o => !Object.values(o.items).includes(garmentId)) });
  }
  function saveOutfit(state, outfit) {
    validate(state); validateOutfit(outfit, state.garments);
    return validate({ ...state, outfits: state.outfits.filter(o => o.id !== outfit.id).concat(outfit) });
  }
  // Small, deterministic search over a fixed prefix of each slot. This is a
  // rule-based convenience, not an AI or a claim about weather or personal taste.
  function suggestOutfits(state, occasion, limit = 6) {
    validate(state);
    if (!['casual', 'work', 'workout'].includes(occasion)) fail('Choose an occasion to find outfits.');
    if (!Number.isInteger(limit) || limit < 1 || limit > 6) fail('Suggestion limit must be between 1 and 6.');
    const compatible = g => g.available && (g.occasion === 'any' || g.occasion === occasion);
    const byCategory = category => state.garments.filter(g => g.category === category && compatible(g)).slice(0, 8);
    const tops = byCategory('top'), bottoms = byCategory('bottom'), onePieces = byCategory('one-piece');
    const shoes = byCategory('shoes'), layers = byCategory('layer');
    const results = [];
    const seen = new Set();
    function add(items) {
      const signature = Object.keys(items).sort().map(slot => `${slot}:${items[slot]}`).join('|');
      if (seen.has(signature)) return;
      seen.add(signature);
      results.push({ name: `${occasion[0].toUpperCase()}${occasion.slice(1)} outfit ${results.length + 1}`, items });
    }
    // Bound both search size and results. When both bases are possible, reserve
    // room for each so a closet with many separates does not hide dresses.
    let examined = 0;
    function separates(quota) {
      const start = results.length;
      search: for (const top of tops) for (const bottom of bottoms) for (const pair of shoes) {
        if (examined >= 512 || results.length >= limit || results.length - start >= quota) break search;
        examined++;
        const items = { top: top.id, bottom: bottom.id, shoes: pair.id };
        if (layers.length && results.length % 2 === 1) items.layer = layers[(results.length) % layers.length].id;
        add(items);
      }
    }
    function onePiece(quota) {
      const start = results.length;
      search: for (const piece of onePieces) for (const pair of shoes) {
        if (examined >= 512 || results.length >= limit || results.length - start >= quota) break search;
        examined++;
        const items = { onePiece: piece.id, shoes: pair.id };
        if (layers.length && results.length % 2 === 1) items.layer = layers[(results.length) % layers.length].id;
        add(items);
      }
    }
    if (tops.length && bottoms.length && onePieces.length && shoes.length) {
      separates(Math.ceil(limit / 2)); onePiece(Math.floor(limit / 2));
    }
    separates(limit - results.length); onePiece(limit - results.length);
    let reason = '';
    if (!results.length) {
      const hasBase = tops.length && bottoms.length || onePieces.length;
      if (!hasBase) {
        const missing = [];
        if (!tops.length) missing.push('a top');
        if (!bottoms.length) missing.push('a bottom');
        if (!onePieces.length) missing.push('a one-piece option');
        if (!shoes.length) missing.unshift('available shoes');
        reason = `No complete ${occasion} outfit yet. Add ${missing.join(', ')} marked for ${occasion} or any occasion.`;
      } else if (!shoes.length) reason = `No available shoes for ${occasion} or any occasion. Add or mark a pair available.`;
      else reason = `No complete ${occasion} outfit could be assembled from the available items.`;
    }
    return { outfits: results, reason };
  }
  function createStore(storage) {
    function raw() {
      try { return storage.getItem(KEY); } catch (_) { fail('Device storage is unavailable. Enable storage to save your wardrobe.'); }
    }
    function read() {
      const token = raw();
      try {
        if (token !== null && token.length > 300000) fail('Saved data is too large.');
        const parsed = token === null ? empty() : JSON.parse(token);
        if (Array.isArray(parsed?.garments)) parsed.garments = parsed.garments.map(g =>
          Object.hasOwn(g || {}, 'style_tags') ? g : { ...g, style_tags: [] });
        return { token, state: validate(parsed) };
      } catch (_) {
        const error = new Error('Saved wardrobe data is unreadable or unsupported. It has not been changed. Clear this wardrobe only if you no longer need its saved items.');
        error.token = token; throw error;
      }
    }
    function check(token) { if (raw() !== token) fail('Your wardrobe changed in another tab. Reload saved items before making changes.'); }
    // Call write/clear inside the same origin Web Lock in browser code. The token
    // check detects stale forms; Web Locks serialize overlapping tab writes.
    function write(token, next) {
      const current = read(); check(token);
      if (current.state.revision === Number.MAX_SAFE_INTEGER) fail('Wardrobe revision limit reached.');
      const saved = validate({ ...next, revision: current.state.revision + 1 });
      try { storage.setItem(KEY, JSON.stringify(saved)); } catch (_) { fail('Could not save on this device. Storage may be full or disabled. Your saved wardrobe was not changed.'); }
      return read();
    }
    function clear(token) {
      check(token);
      try { storage.removeItem(KEY); } catch (_) { fail('Could not clear device storage. Your wardrobe was not changed.'); }
      return read();
    }
    return { read, write, clear };
  }
  return { KEY, CATEGORIES, OCCASIONS, SLOTS, MAX_STYLE_TAGS, MAX_STYLE_TAG_LENGTH, empty, validate, validateGarment,
    validateStyleTags, parseStyleTags, styleTagKey, validateOutfit, updateGarment, deleteGarment, saveOutfit, suggestOutfits, createStore };
});
