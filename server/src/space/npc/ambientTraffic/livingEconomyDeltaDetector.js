"use strict";

// #617 option A: the safety net for per-stage dirty marks.
//
// The economy pulse used to end with a blanket full-rewrite mark, because its stages mutate rows
// without saying which. Dropping that mark is only safe if every mutation is named. This detector
// proves it: it keeps a fingerprint of every persisted row (the 13 marked collections) and of every
// group a delta write only rewrites when marked (meta keys, telemetry, clocks, mineral policy, NPC
// restock row), and after each stage reports any row that changed without a mark since the last check.
// Dev/test only (EVEJS_ECONOMY_DELTA_DETECTOR=1 or the runtime option): it serializes the whole state.
//
// A stage is "classified" when a pulse over a fixture leaves this detector with no violation.

const GROUPS = Object.freeze({
  telemetry: "telemetry",
  clocks: "clocks",
  mineralPolicy: "mineralPolicy",
  npcRestock: "npcRestock",
});

function createDeltaDetector({ collections, idFields, splitKeys, maxViolations = 200 }) {
  const { META_EXCLUDED_TOP_KEYS, CLOCK_KEYS, MINERAL_POLICY_KEYS, TELEMETRY_KEYS, NPC_RESTOCK_KEYS } = splitKeys;
  let baselineState = null;
  let baseline = null; // { rows: Map<collection, Map<id, json>>, groups: Map<name, json> }
  let marks = newMarks();
  const violations = [];
  let checks = 0;
  let overflow = 0;

  function newMarks() {
    return {
      dirty: new Map(collections.map(name => [name, new Set()])),
      removed: new Map(collections.map(name => [name, new Set()])),
      groups: new Set(),
      metaKeysAll: false,
      full: false,
    };
  }

  function rowsOf(state, collection) {
    if (collection === "procurementOrders") return state && state.procurement && state.procurement.orders;
    return state && state[collection];
  }

  function json(value) {
    try { return JSON.stringify(value); } catch (_error) { return "unserializable"; }
  }

  function snapshot(state) {
    const rows = new Map();
    for (const collection of collections) {
      const source = rowsOf(state, collection);
      const map = new Map();
      if (source && typeof source === "object") {
        for (const [key, value] of Object.entries(source)) map.set(key, json(value));
      }
      rows.set(collection, map);
    }
    const groups = new Map();
    const add = (name, keys) => groups.set(name, json(keys.map(key => state ? state[key] : undefined)));
    add(GROUPS.telemetry, [...TELEMETRY_KEYS]);
    add(GROUPS.clocks, [...CLOCK_KEYS]);
    add(GROUPS.mineralPolicy, [...MINERAL_POLICY_KEYS]);
    add(GROUPS.npcRestock, [...NPC_RESTOCK_KEYS]);
    for (const key of Object.keys(state || {})) {
      if (META_EXCLUDED_TOP_KEYS.has(key)) continue;
      groups.set(`meta:${key}`, json(state[key]));
    }
    return { rows, groups };
  }

  function record(entry) {
    if (violations.length >= maxViolations) { overflow += 1; return; }
    violations.push(entry);
  }

  // Marks arrive from the runtime's own mark functions.
  const hooks = {
    dirty(collection, id) {
      if (!marks.dirty.has(collection) || !id) { marks.full = true; return; }
      marks.dirty.get(collection).add(id);
      marks.removed.get(collection).delete(id);
    },
    removed(collection, id) {
      if (!marks.removed.has(collection) || !id) { marks.full = true; return; }
      marks.removed.get(collection).add(id);
      marks.dirty.get(collection).delete(id);
    },
    group(name) { marks.groups.add(name); },
    meta() { marks.metaKeysAll = true; },
    full() { marks.full = true; },
  };

  // Compare the state with the last checkpoint; every row or group that moved without a mark is a violation.
  function check(stage, state) {
    checks += 1;
    const current = snapshot(state);
    if (baselineState !== state || !baseline) {
      baselineState = state;
      baseline = current;
      marks = newMarks();
      return [];
    }
    const found = [];
    if (!marks.full) {
      for (const collection of collections) {
        const before = baseline.rows.get(collection);
        const after = current.rows.get(collection);
        const dirty = marks.dirty.get(collection);
        const removed = marks.removed.get(collection);
        for (const [id, text] of after) {
          if (before.get(id) !== text && !dirty.has(id)) found.push({ stage, kind: "row", collection, id });
        }
        for (const id of before.keys()) {
          if (!after.has(id) && !removed.has(id)) found.push({ stage, kind: "removed-row", collection, id });
        }
      }
      for (const [name, text] of current.groups) {
        if (baseline.groups.get(name) === text) continue;
        if (name.startsWith("meta:")) {
          if (!marks.metaKeysAll) found.push({ stage, kind: "meta", collection: "meta", id: name.slice(5) });
        } else if (!marks.groups.has(name)) {
          found.push({ stage, kind: "group", collection: name, id: name });
        }
      }
    }
    for (const entry of found) record(entry);
    if (found.length && process.env.EVEJS_ECONOMY_DELTA_DETECTOR_OUT) {
      try {
        require("fs").appendFileSync(process.env.EVEJS_ECONOMY_DELTA_DETECTOR_OUT,
          found.map(entry => JSON.stringify(entry)).join("\n") + "\n");
      } catch (_error) { /* diagnostics only */ }
    }
    baseline = current;
    marks = newMarks();
    return found;
  }

  function reset() { baselineState = null; baseline = null; marks = newMarks(); }

  function summary() {
    const byStage = {};
    for (const entry of violations) {
      const row = byStage[entry.stage] || (byStage[entry.stage] = {});
      const key = `${entry.kind}:${entry.collection}`;
      row[key] = (row[key] || 0) + 1;
    }
    return { checks, violations: violations.length + overflow, byStage };
  }

  return { hooks, check, reset, summary, violations: () => violations.slice(), GROUPS };
}

module.exports = { createDeltaDetector, GROUPS };
