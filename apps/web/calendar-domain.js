(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CalendarDomain = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const KEY = 'life-planner.calendar.v1';
  const KINDS = Object.freeze(['workout', 'study', 'meal', 'clothing', 'personal']);
  function fail(message) { throw new Error(message); }
  function exact(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join('|') !== keys.slice().sort().join('|')) fail('Invalid calendar record fields.');
  }
  function id(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(value)) fail('Invalid event ID.');
  }
  function instant(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) fail('Use a valid UTC event time.');
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== value || date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2100) fail('Event times must be valid dates between 2000 and 2100.');
    return date.getTime();
  }
  function validateOutfitLink(link) {
    exact(link, ['id', 'name', 'garments']);
    id(link.id);
    if (typeof link.name !== 'string' || !link.name.trim() || link.name !== link.name.trim() || link.name.length > 80 || /[\u0000-\u001f\u007f]/.test(link.name)) fail('Invalid linked outfit name.');
    if (!Array.isArray(link.garments) || link.garments.length < 2 || link.garments.length > 4) fail('A linked outfit must record its selected garments.');
    for (const garment of link.garments) {
      exact(garment, ['id', 'name']); id(garment.id);
      if (typeof garment.name !== 'string' || !garment.name.trim() || garment.name !== garment.name.trim() || garment.name.length > 80 || /[\u0000-\u001f\u007f]/.test(garment.name)) fail('Invalid linked garment name.');
    }
    if (new Set(link.garments.map(garment => garment.id)).size !== link.garments.length) fail('A linked outfit cannot repeat a garment.');
    return link;
  }
  function validateEvent(event, version = 2) {
    const base = ['id', 'title', 'kind', 'start', 'end', 'fixed'];
    exact(event, Object.hasOwn(event || {}, 'outfit') ? [...base, 'outfit'] : base);
    if (version === 1 && Object.hasOwn(event, 'outfit')) fail('Legacy calendar records cannot contain outfit links.');
    id(event.id);
    if (typeof event.title !== 'string' || !event.title.trim() || event.title !== event.title.trim() || event.title.length > 200 || /[\u0000-\u001f\u007f]/.test(event.title)) fail('Event title must contain 1–200 characters without control characters.');
    if (!KINDS.includes(event.kind) || typeof event.fixed !== 'boolean') fail('Choose a valid event kind and fixed setting.');
    if (instant(event.end) <= instant(event.start)) fail('The end time must be after the start time.');
    if (Object.hasOwn(event, 'outfit')) validateOutfitLink(event.outfit);
    return event;
  }
  function copyUndo(undo) {
    return undo ? {
      baseRevision: undo.baseRevision,
      committedRevision: undo.committedRevision,
      eventId: undo.eventId,
      type: undo.type,
      beforeIndex: undo.beforeIndex,
      beforeEvent: undo.beforeEvent ? copyEvent(undo.beforeEvent) : null,
      afterEvent: undo.afterEvent ? copyEvent(undo.afterEvent) : null
    } : null;
  }
  function validateUndo(undo, revision, events) {
    if (undo === null) return;
    exact(undo, ['baseRevision', 'committedRevision', 'eventId', 'type', 'beforeIndex', 'beforeEvent', 'afterEvent']);
    if (!Number.isSafeInteger(undo.baseRevision) || undo.baseRevision < 0 || undo.baseRevision + 1 !== undo.committedRevision || undo.committedRevision !== revision) fail('The saved undo record is stale.');
    id(undo.eventId);
    if (!['create', 'update', 'delete'].includes(undo.type)) fail('Invalid undo action.');
    if (undo.beforeEvent !== null) { validateEvent(undo.beforeEvent, 3); if (undo.beforeEvent.id !== undo.eventId) fail('Invalid undo event snapshot.'); }
    if (undo.afterEvent !== null) { validateEvent(undo.afterEvent, 3); if (undo.afterEvent.id !== undo.eventId) fail('Invalid undo event snapshot.'); }
    if (undo.type === 'create' && (undo.beforeEvent !== null || undo.afterEvent === null) || undo.type === 'delete' && (undo.beforeEvent === null || undo.afterEvent !== null) || undo.type === 'update' && (undo.beforeEvent === null || undo.afterEvent === null)) fail('Invalid undo snapshots.');
    if (undo.beforeEvent === null ? undo.beforeIndex !== null : !Number.isSafeInteger(undo.beforeIndex) || undo.beforeIndex < 0 || undo.beforeIndex >= 500) fail('Invalid undo event position.');
    const currentIndex = events.findIndex(event => event.id === undo.eventId);
    const current = currentIndex < 0 ? null : events[currentIndex];
    if (JSON.stringify(current && copyEvent(current)) !== JSON.stringify(undo.afterEvent && copyEvent(undo.afterEvent))) fail('The saved undo snapshot does not match the calendar.');
    if (undo.type === 'create' && currentIndex !== events.length - 1 || undo.type === 'update' && currentIndex !== undo.beforeIndex || undo.type === 'delete' && (currentIndex !== -1 || undo.beforeIndex > events.length)) fail('The saved undo position does not match the calendar.');
  }
  function empty() { return { version: 3, revision: 0, events: [], undo: null }; }
  function validate(state) {
    if (![1, 2, 3].includes(state?.version)) fail('Unsupported calendar version or revision.');
    exact(state, state.version === 3 ? ['version', 'revision', 'events', 'undo'] : ['version', 'revision', 'events']);
    if (!Number.isSafeInteger(state.revision) || state.revision < 0) fail('Unsupported calendar version or revision.');
    if (!Array.isArray(state.events) || state.events.length > 500) fail('The device calendar limit is 500 events.');
    state.events.forEach(event => validateEvent(event, state.version));
    if (new Set(state.events.map(event => event.id)).size !== state.events.length) fail('Duplicate event IDs.');
    const ordered = state.events.slice().sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < ordered.length; i++) {
      if (ordered[i].start < ordered[i - 1].end) fail(`“${ordered[i].title}” overlaps “${ordered[i - 1].title}”. Choose another time.`);
    }
    if (state.version === 3) validateUndo(state.undo, state.revision, state.events);
    return state;
  }
  function copyEvent(e) {
    const copy = { id: e.id, title: e.title, kind: e.kind, start: e.start, end: e.end, fixed: e.fixed };
    if (e.outfit) copy.outfit = { id: e.outfit.id, name: e.outfit.name, garments: e.outfit.garments.map(garment => ({ id: garment.id, name: garment.name })) };
    return copy;
  }
  function copyState(s) {
    const copy = { version: s.version, revision: s.revision, events: s.events.map(copyEvent) };
    if (s.version === 3) copy.undo = copyUndo(s.undo);
    return copy;
  }
  function freeze(value) {
    if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
  }
  function propose(state, operation, wardrobe) {
    validate(state);
    if (state.revision === Number.MAX_SAFE_INTEGER) fail('Calendar revision limit reached.');
    if (!operation || !['create', 'update', 'delete'].includes(operation.type)) fail('Choose a supported calendar action.');
    exact(operation, operation.type === 'delete' ? ['type', 'id'] : ['type', 'event']);
    if (operation.type === 'delete') id(operation.id); else validateEvent(operation.event, 2);
    const eventId = operation.type === 'delete' ? operation.id : operation.event.id;
    const old = state.events.find(event => event.id === eventId);
    if (operation.type === 'create' && old) fail('An event with this ID already exists.');
    if (operation.type !== 'create' && !old) fail('This event no longer exists. Reload your calendar.');
    if (old && old.fixed && (operation.type === 'delete' || old.start !== operation.event.start || old.end !== operation.event.end)) fail('This event is fixed. Unlock it first before moving or deleting it.');
    if (operation.type !== 'delete') validateNewOutfitReference(old, operation.event, wardrobe);
    const before = copyState(state), after = copyState(state);
    // Upgrade legacy records only when the user confirms a real calendar
    // change. All v1 event fields are carried forward unchanged.
    after.version = 3;
    const index = after.events.findIndex(event => event.id === eventId);
    if (operation.type === 'create') after.events.push(copyEvent(operation.event));
    else if (operation.type === 'delete') after.events.splice(index, 1);
    else after.events[index] = copyEvent(operation.event);
    after.revision++;
    after.undo = {
      baseRevision: state.revision,
      committedRevision: after.revision,
      eventId,
      type: operation.type,
      beforeIndex: old ? state.events.findIndex(event => event.id === eventId) : null,
      beforeEvent: old ? copyEvent(old) : null,
      afterEvent: operation.type === 'delete' ? null : copyEvent(operation.event)
    };
    validate(after);
    const copiedOperation = operation.type === 'delete' ? { type: 'delete', id: eventId } : { type: operation.type, event: copyEvent(operation.event) };
    return freeze({ baseRevision: state.revision, before, after, operation: copiedOperation });
  }
  function apply(state, proposal, wardrobe) {
    validate(state);
    exact(proposal, ['baseRevision', 'before', 'after', 'operation']);
    validate(proposal.before); validate(proposal.after);
    if (proposal.baseRevision !== state.revision || JSON.stringify(copyState(proposal.before)) !== JSON.stringify(copyState(state))) fail('Your calendar changed since this preview. Create a new preview.');
    // Recompute every operation so a modified or externally supplied preview
    // cannot bypass conflict, fixed-event or revision rules.
    const verified = proposal.operation.type === 'undo' ? proposeUndo(state) : propose(state, proposal.operation, wardrobe);
    if (JSON.stringify(copyState(verified.after)) !== JSON.stringify(copyState(proposal.after))) fail('This preview has changed. Create a new preview.');
    return copyState(verified.after);
  }
  function proposeUndo(state) {
    validate(state);
    if (state.version !== 3 || !state.undo) fail('There is no recent calendar change available to undo.');
    if (state.revision === Number.MAX_SAFE_INTEGER) fail('Calendar revision limit reached.');
    const journal = state.undo;
    const current = state.events.find(event => event.id === journal.eventId) || null;
    if (JSON.stringify(current && copyEvent(current)) !== JSON.stringify(journal.afterEvent && copyEvent(journal.afterEvent))) fail('The latest calendar change no longer matches. Reload saved plans before undoing.');
    const before = copyState(state), after = copyState(state);
    if (journal.beforeEvent === null) after.events = after.events.filter(event => event.id !== journal.eventId);
    else if (current) after.events[after.events.findIndex(event => event.id === journal.eventId)] = copyEvent(journal.beforeEvent);
    else {
      if (journal.beforeIndex > after.events.length) fail('The original plan position is no longer available. Reload saved plans before undoing.');
      after.events.splice(journal.beforeIndex, 0, copyEvent(journal.beforeEvent));
    }
    after.revision++;
    after.undo = null;
    validate(after);
    const operation = { type: 'undo', eventId: journal.eventId };
    return freeze({ baseRevision: state.revision, before, after, operation });
  }
  function currentOutfitGarments(outfit, wardrobe) {
    if (!outfit || typeof outfit.id !== 'string' || typeof outfit.name !== 'string' || !outfit.items || typeof outfit.items !== 'object' || Array.isArray(outfit.items) || !wardrobe || !Array.isArray(wardrobe.outfits) || !Array.isArray(wardrobe.garments)) return null;
    const slots = Object.keys(outfit.items), allowed = ['top', 'bottom', 'onePiece', 'shoes', 'layer'];
    if (slots.some(slot => !allowed.includes(slot)) || !outfit.items.shoes || (outfit.items.onePiece ? outfit.items.top || outfit.items.bottom : !outfit.items.top || !outfit.items.bottom)) return null;
    const category = { top: 'top', bottom: 'bottom', onePiece: 'one-piece', shoes: 'shoes', layer: 'layer' };
    const garments = slots.map(slot => wardrobe.garments.find(g => g.id === outfit.items[slot]));
    if (garments.some((garment, index) => !garment || !garment.available || garment.category !== category[slots[index]])) return null;
    return garments;
  }
  function outfitMatches(link, wardrobe) {
    if (!link || !wardrobe || !Array.isArray(wardrobe.outfits)) return false;
    const outfit = wardrobe.outfits.find(item => item.id === link.id);
    if (!outfit || outfit.name !== link.name) return false;
    const garments = currentOutfitGarments(outfit, wardrobe);
    return !!garments && garments.length === link.garments.length && garments.every((garment, index) => garment.id === link.garments[index].id && garment.name === link.garments[index].name);
  }
  function outfitStatus(event, wardrobe) {
    if (!event?.outfit) return { status: 'none' };
    if (outfitMatches(event.outfit, wardrobe)) return { status: 'available', link: event.outfit };
    const outfit = wardrobe?.outfits?.find(item => item.id === event.outfit.id);
    if (!outfit || !Array.isArray(wardrobe?.garments)) return { status: 'unavailable', link: event.outfit };
    const referencedGarments = event.outfit.garments.map(saved => wardrobe.garments.find(item => item.id === saved.id));
    if (referencedGarments.some(garment => !garment || !garment.available)) return { status: 'unavailable', link: event.outfit };
    return { status: 'changed', link: event.outfit };
  }
  function linkedOutfit(outfit, wardrobe) {
    if (!wardrobe || !Array.isArray(wardrobe.outfits) || !Array.isArray(wardrobe.garments)) fail('Saved wardrobe is unavailable. Reload it before linking an outfit.');
    const saved = wardrobe.outfits.find(item => item.id === outfit);
    if (!saved) fail('This outfit is no longer saved. Reload your wardrobe and choose an available outfit.');
    const garments = currentOutfitGarments(saved, wardrobe);
    if (!garments) fail('This outfit contains an unavailable or invalid garment. Reload your wardrobe and choose another outfit.');
    const link = { id: saved.id, name: saved.name, garments: garments.map(g => ({ id: g.id, name: g.name })) };
    validateOutfitLink(link);
    return link;
  }
  function validateNewOutfitReference(previous, next, wardrobe) {
    if (!next?.outfit) return true;
    // A pre-existing link is a durable snapshot, not a live foreign key. It may
    // be retained while moving/editing its event after the wardrobe changes.
    if (previous?.outfit && JSON.stringify(previous.outfit) === JSON.stringify(next.outfit)) return true;
    if (!outfitMatches(next.outfit, wardrobe)) fail('This outfit is no longer available in your saved wardrobe. Choose a current outfit or remove the link.');
    return true;
  }
  function createStore(storage) {
    function raw() {
      try { return storage.getItem(KEY); } catch (_) { fail('Device storage is unavailable. Enable storage to save your calendar.'); }
    }
    function load() {
      const token = raw();
      try {
        if (token !== null && token.length > 500000) fail('Saved data is too large.');
        return { state: token === null ? empty() : validate(JSON.parse(token)), token };
      } catch (_) {
        const error = new Error('Saved calendar data is unreadable or unsupported. It has not been changed.');
        error.token = token; throw error;
      }
    }
    function check(token) { if (raw() !== token) fail('Your calendar changed in another tab. Reload saved plans before making changes.'); }
    // Browser callers must hold the same origin Web Lock while saving/clearing.
    // Comparing the raw token prevents a stale tab from overwriting newer data.
    function save(state, token) {
      const current = load(); check(token); validate(state);
      if (current.state.revision === Number.MAX_SAFE_INTEGER || state.revision !== current.state.revision + 1) fail('Your calendar revision changed. Create a new preview.');
      const serialized = JSON.stringify(copyState(state));
      if (serialized.length > 500000) fail('This calendar is too large to save on this device. Your saved calendar was not changed.');
      try { storage.setItem(KEY, serialized); }
      catch (_) { fail('Could not save on this device. Storage may be full or disabled. Your saved calendar was not changed.'); }
      return load();
    }
    function clear(token) {
      check(token);
      try { storage.removeItem(KEY); } catch (_) { fail('Could not clear device storage. Your calendar was not changed.'); }
      return load();
    }
    return { load, save, clear };
  }
  function localTimeZone() { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Device local time'; }
  function isoToLocal(value) {
    instant(value);
    const d = new Date(value), pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function localToISO(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) fail('Enter a complete local date and time.');
    const [year, month, day, hour, minute] = value.split(/[-T:]/).map(Number);
    if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) fail('Choose a valid date and time between 2000 and 2100.');
    const local = new Date(year, month - 1, day, hour, minute);
    const matches = d => d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day && d.getHours() === hour && d.getMinutes() === minute;
    if (!matches(local)) fail('This local time does not exist or the date is invalid. Choose another time.');
    // Check nearby offsets rather than assuming that every DST change is one
    // hour. This also catches half-hour folds such as Australia/Lord_Howe.
    const offsets = new Set();
    for (let h = -48; h <= 48; h++) offsets.add(new Date(local.getTime() + h * 3600000).getTimezoneOffset());
    const wall = Date.UTC(year, month - 1, day, hour, minute);
    const candidates = [...offsets].map(offset => new Date(wall + offset * 60000)).filter(matches);
    if (candidates.length !== 1) fail('This local time occurs twice because the clocks change. Choose an unambiguous time.');
    const result = candidates[0].toISOString(); instant(result); return result;
  }
  return { KEY, KINDS, empty, validate, validateEvent, validateOutfitLink, outfitMatches, outfitStatus, linkedOutfit, validateNewOutfitReference, propose, proposeUndo, apply, createStore, localToISO, isoToLocal, localTimeZone };
});
