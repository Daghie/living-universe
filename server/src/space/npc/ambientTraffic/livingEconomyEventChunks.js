"use strict";

// The Living Economy event ring, stored as small chunk rows (L11 step 2a, b29).
//
// The ring is the last 512 economy events (250 without X-Eve). It used to be one flat row,
// /livingEconomyEventsV2, about 88 KB at 5,000 pilots, and every save that carried a new event
// rewrote all of it: one 88 KB row every ~2 s, ~160 MB of writes an hour (perf S0, 19 Nov).
//
// Now each run of 16 consecutive event numbers is one row (LEE-00000001..16 -> chunk 0, 17..32 ->
// chunk 1, ...), and the old flat row is a tiny header saying how many events the ring holds. A new
// event changes only the newest chunk. Trimming the ring's oldest event does not rewrite the
// oldest chunk: the stored chunk keeps the events that fell off the front, and the header's count
// says how many of the concatenated events are the ring. So a save that adds one event writes one
// chunk of at most 16 events (~2.7 KB) instead of 88 KB, and a whole chunk falls away once all of
// its events are trimmed.
//
// A ring whose IDs are not canonical and strictly ascending (a damaged save the journal
// validator would refuse anyway) is stored in positional chunks instead, which round-trip exactly
// but rewrite like the old row did.

const { isDeepStrictEqual } = require("util");

const EVENT_CHUNK_LAYOUT = 1;
const EVENTS_PER_CHUNK = 16;
// The ring header carries these; the state never does.
const HEADER_STATE_KEY = "__livingEconomyEventRingHeader";
const CHUNKS_STATE_KEY = "eventChunks";
const CHUNKS_PATH = "/livingEconomyEventChunksV1";
const CHUNK_ROW_PREFIX = "livingEconomyEventChunkV1:";
const EVENT_ID_PATTERN = /^LEE-(\d{8,})$/;

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function eventNumberOf(event) {
  const match = isRecord(event) ? EVENT_ID_PATTERN.exec(String(event.eventID)) : null;
  const number = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function numberedChunkKey(eventNumber) {
  return String(Math.floor((eventNumber - 1) / EVENTS_PER_CHUNK)).padStart(10, "0");
}

function positionalChunkKey(index) {
  return `u${String(Math.floor(index / EVENTS_PER_CHUNK)).padStart(9, "0")}`;
}

function canonicalAscending(events) {
  let previous = 0;
  for (const event of events) {
    const number = eventNumberOf(event);
    if (number === null || number <= previous) return false;
    previous = number;
  }
  return true;
}

/**
 * The chunk rows for `events`. `readStoredChunk(key)` answers the stored row (or null); it is
 * asked about the oldest chunk only, so that a chunk whose front was merely trimmed off the ring
 * is kept as stored and not rewritten.
 */
function buildEventChunks(events, readStoredChunk = () => null) {
  const ring = Array.isArray(events) ? events : [];
  const chunks = {};
  if (ring.length === 0) return chunks;
  if (!canonicalAscending(ring)) {
    ring.forEach((event, index) => {
      const key = positionalChunkKey(index);
      (chunks[key] ||= { events: [] }).events.push(event);
    });
    return chunks;
  }
  for (const event of ring) {
    const key = numberedChunkKey(eventNumberOf(event));
    (chunks[key] ||= { events: [] }).events.push(event);
  }
  const oldestKey = numberedChunkKey(eventNumberOf(ring[0]));
  const held = chunks[oldestKey].events;
  const stored = readStoredChunk(oldestKey);
  if (isRecord(stored) && Array.isArray(stored.events) && stored.events.length > held.length &&
      isDeepStrictEqual(stored.events.slice(stored.events.length - held.length), held)) {
    chunks[oldestKey] = stored;
  }
  return chunks;
}

// The header names what the chunk rows must add up to: how many rows, how many events the ring
// takes from their end, and the newest event's ID. It changes when an event is added (lastEventID),
// so it is written with the chunk it describes, ~120 bytes.
function buildHeaderRow(state, storageSchemaVersion) {
  const events = isRecord(state) && Array.isArray(state.events) ? state.events : [];
  const chunks = isRecord(state) && isRecord(state[CHUNKS_STATE_KEY]) ? state[CHUNKS_STATE_KEY] : {};
  const last = events.length > 0 && isRecord(events[events.length - 1]) ? events[events.length - 1].eventID : null;
  return {
    storageSchemaVersion, eventChunkLayout: EVENT_CHUNK_LAYOUT, eventCount: events.length,
    chunkCount: Object.keys(chunks).length, lastEventID: last === undefined ? null : last,
  };
}

function isHeaderRow(row) {
  return isRecord(row) && row.eventChunkLayout === EVENT_CHUNK_LAYOUT;
}

/** The events flat row, onto the raw state: a header for the chunks, or the old layout's ring. */
function assembleHeaderRow(raw, stored) {
  if (isHeaderRow(stored)) {
    raw[HEADER_STATE_KEY] = stored;
  } else if (Object.prototype.hasOwnProperty.call(stored, "events")) {
    raw.events = stored.events;
  }
}

/**
 * A header beside chunk rows that do not add up to it is half of a save that did not land whole
 * (the flush is one SQLite transaction, so only a damaged store shows this). The chunks it names
 * are the only copy of the ring, so the save is torn and is refused, not loaded short.
 */
function validateHeaderRow(stored, components) {
  if (!isHeaderRow(stored)) return { valid: true };
  const chunks = components && components.groups && isRecord(components.groups[CHUNKS_STATE_KEY])
    ? components.groups[CHUNKS_STATE_KEY] : {};
  const ring = eventsFromChunks(chunks, stored.eventCount);
  const newest = ring.events.length > 0 && isRecord(ring.events[ring.events.length - 1])
    ? ring.events[ring.events.length - 1].eventID : null;
  if (Object.keys(chunks).length !== stored.chunkCount || ring.missing > 0 ||
      (newest === undefined ? null : newest) !== (stored.lastEventID === undefined ? null : stored.lastEventID)) {
    return { valid: false, reason: "event ring chunk rows do not match their header", torn: true };
  }
  return { valid: true };
}

/** The ring the chunks hold: every chunk in key order, then the header's count from the end. */
function eventsFromChunks(chunks, eventCount) {
  const all = [];
  const source = isRecord(chunks) ? chunks : {};
  for (const key of Object.keys(source).sort()) {
    const chunk = source[key];
    if (isRecord(chunk) && Array.isArray(chunk.events)) all.push(...chunk.events);
  }
  const count = Number.isSafeInteger(eventCount) && eventCount >= 0 ? eventCount : all.length;
  return { events: count >= all.length ? all : all.slice(all.length - count), missing: Math.max(0, count - all.length) };
}

/**
 * Wraps the state normalizer the split writer assembles through: a raw state carrying the ring
 * header gets its `events` back from the chunks; the chunk map and the header never reach the
 * state. A raw state without the header is the older layout (or not from storage) and passes.
 */
function wrapNormalizeState(normalizeState, warn = () => {}) {
  return function normalizeWithEventRing(raw) {
    if (!isRecord(raw) || (!(HEADER_STATE_KEY in raw) && !(CHUNKS_STATE_KEY in raw))) return normalizeState(raw);
    const copy = { ...raw };
    const header = copy[HEADER_STATE_KEY];
    const chunks = copy[CHUNKS_STATE_KEY];
    delete copy[HEADER_STATE_KEY];
    delete copy[CHUNKS_STATE_KEY];
    if (isHeaderRow(header)) {
      const ring = eventsFromChunks(chunks, header.eventCount);
      copy.events = ring.events;
      if (ring.missing > 0) {
        warn(`[LIVING_ECONOMY_STORAGE] Event ring: the header counts ${header.eventCount} event(s) ` +
          `but the chunk rows hold ${ring.events.length}; ${ring.missing} event(s) are missing from the ring.`);
      }
    }
    return normalizeState(copy);
  };
}

/** For tools that read the saved table object directly (verifyXEveCore): the ring as saved. */
function readEventRingFromTable(tableObject) {
  const table = isRecord(tableObject) ? tableObject : {};
  const header = table.livingEconomyEventsV2;
  if (!isHeaderRow(header)) return isRecord(header) && Array.isArray(header.events) ? header.events : [];
  const chunks = {};
  for (const key of Object.keys(table)) {
    if (key.startsWith(CHUNK_ROW_PREFIX)) chunks[key.slice(CHUNK_ROW_PREFIX.length)] = table[key];
  }
  return eventsFromChunks(chunks, header.eventCount).events;
}

module.exports = {
  EVENT_CHUNK_LAYOUT,
  EVENTS_PER_CHUNK,
  HEADER_STATE_KEY,
  CHUNKS_STATE_KEY,
  CHUNKS_PATH,
  CHUNK_ROW_PREFIX,
  buildEventChunks,
  buildHeaderRow,
  assembleHeaderRow,
  validateHeaderRow,
  eventsFromChunks,
  wrapNormalizeState,
  readEventRingFromTable,
};
