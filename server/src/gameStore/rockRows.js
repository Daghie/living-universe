"use strict";

// C50 F3 (LU 1.0.2): when only mined rocks of a system changed, the next save packs, compares and hands over those rocks, not the whole
// system row (a 7 MB system cost ~17 ms of the game thread and a waiting save per mined rock). The rock travels as an upsert with its own
// key (rockRowKey.js); the store writes that one rock row and its digest (shared-schema/miningRockSql.js). Nothing on disk changes shape.
//
// The one rule: a system has an entry here only while EVERY write to it since its rows were last captured was a rock write
// (/systems/<system>/entities/<rock>[/...]). No entry = the whole row, as before. So every place that is forgotten falls to the safe side.
// Rollback: EVEJS_ROCK_ROWS=0 = every system row is written whole, as before.
const { rockRowKey, parseRockRowKey } = require("./rockRowKey");

const TABLE = "miningRuntimeState";
const SEP = "\u001f";
const ID = /^[1-9]\d*$/;
const MAX_ROCKS = 128;
const MAX_BYTES = 256 * 1024;
// Baseline entry of a system after a rock write: the row is on disk, its text is unknown here, so the next whole save is never skipped.
const NEWER_THAN_BASELINE = "rock-rows-newer";
// Set by the direct-lane failure handler (index.js): a chunked batch may have committed partly.
const MAY_BE_PARTIAL = "x2-may-be-partial";

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

function createRockRows({ sqliteStore, directLaneEnabled, transientPaths }) {
  const enabled = process.env.EVEJS_ROCK_ROWS !== "0";
  const entries = new Map();   // system row key -> Set(rock id)

  // Called for every write()/remove() mark, BEFORE its row keys are added to `dirty` (the table's dirty-row key set).
  function noteWrite(table, segments, dirty) {
    if (!enabled || table !== TABLE || !Array.isArray(segments) || segments.length < 2 || segments[0] !== "systems") return;
    const systemID = String(segments[1]);
    const systemKey = `systems${SEP}${systemID}`;
    const rockID = segments.length >= 4 && segments[2] === "entities" ? String(segments[3]) : "";
    if (!ID.test(rockID) || !ID.test(systemID)) { entries.delete(systemKey); return; }
    if (!dirty || !dirty.has(systemKey)) entries.set(systemKey, new Set([rockID]));
    else entries.get(systemKey)?.add(rockID);
  }

  // The [key, json] pairs that save this dirty row, or null = write the whole row. `value` is the live row value.
  function capture(table, rowKey, value, baseline) {
    if (!enabled || table !== TABLE) return null;
    const rocks = entries.get(rowKey);
    if (!rocks || rocks.size > MAX_ROCKS) return null;
    if (!directLaneEnabled() || !sqliteStore.isSharedSchemaTable(table) || transientPaths[table]?.size) return null;
    const saved = baseline.get(rowKey);
    if (saved === undefined || saved === MAY_BE_PARTIAL) return null;
    const entities = value?.entities;
    if (!isPlainObject(entities)) return null;
    const pairs = [];
    let bytes = 0;
    for (const rockID of rocks) {
      const rock = entities[rockID];
      if (!isPlainObject(rock)) return null;   // removed since it was written: only the whole row can drop it
      const text = JSON.stringify(rock);
      bytes += text.length;
      if (bytes > MAX_BYTES) return null;
      pairs.push([rockRowKey(rowKey, rockID), text]);
    }
    return pairs;
  }

  // The system row key a rock key belongs to; any other key is returned unchanged.
  const systemKeyOf = (table, key) => parseRockRowKey(table, key)?.systemRowKey || key;
  const release = (table, rowKey) => { if (table === TABLE) entries.delete(rowKey); };
  const releaseTable = table => { if (table === TABLE) entries.clear(); };

  return { noteWrite, capture, systemKeyOf, release, releaseTable, NEWER_THAN_BASELINE,
    sizeForTests: () => entries.size };
}

module.exports = { createRockRows };
