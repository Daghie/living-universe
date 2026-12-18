"use strict";

// LU n1 P2 (DESIGN-n1 sec 9 / DESIGN R2 part (b); W5 answers 30 Nov): the npcRuntimeState rows whose atomic unit is a
// MIRROR CLOSURE, not one row. A flight row, its cold sibling, the actors that name it (their main and cold rows) and the
// encounter/retirement/roaming rows that name it must land in ONE transaction: the load checks tie a cold row to its main
// (equal coldRev, splitStorage) and an actor's mirrored currentSystemID to its flight's row (mirrorTornReason), and flight
// membership is stored on BOTH sides (actor.flightID and flight.actorIDs).
//
// Pure module: it takes already-classified rows (key, payload text, whether the key is already stored), the batch's deleted
// keys, and - for the flights in the batch - their STORED actorIDs (read by the worker, one small flight row each), and
// returns atomic units plus the rows that stay loose. The worker does the lookups, the added/deleted-id scan (sec 14 F-C/T1)
// and the chunk packing.
//
// Rules (sec 9 + W5):
//   unit F = flight row F + its flight cold row + every actor row in the batch whose flightID is F (+ each actor's actor
//            cold row, by id suffix) + every encounter/retirement/roaming row in the batch that NAMES F (the same T1 JSON
//            token scan: quoted string or number with non-digit boundaries - no field enumeration);
//   a row naming several units merges them (union-find);
//   a MOVER: a flight F whose stored actorIDs list an actor X that its batch payload no longer lists, where actor X is in the
//            batch naming F_new -> F and F_new are one unit; an X that is no longer anywhere and whose keys the batch deletes
//            makes F's unit FINAL (the membership change lands with the delete);
//   an actor naming a flight that is NOT in the batch is its own unit (actor + cold);
//   a row naming no batch flight stays loose (whole in the FINAL txn);
//   a unit with an ADD (a row whose key is not stored yet) or with a key deleted in the same batch is FINAL;
//   a unit any of whose rows names an id added or deleted in this batch is FINAL (the worker's T1 scan decides).

const SEP = "\u001f";
const FLIGHTS = "livingUniverseFlightsV2";
const FLIGHTS_COLD = "livingUniverseFlightsColdV1";
const ACTORS = "livingUniverseActorsV2";
const ACTORS_COLD = "livingUniverseActorsColdV1";
const ENCOUNTERS = "livingUniverseEncountersV2";
const RETIREMENTS = "livingUniverseRetirementsV2";
const ROAMING = "livingUniverseRoamingGroupsV2";
// unit members (rows that belong to a closure)
const CLOSURE_CLASSES = Object.freeze([FLIGHTS, FLIGHTS_COLD, ACTORS, ACTORS_COLD]);
// rows that can NAME a closure (join a unit when their payload names a batch flight), else stay loose
const NAMING_CLASSES = Object.freeze([ENCOUNTERS, RETIREMENTS, ROAMING]);
const CLOSURE_CLASS_SET = new Set(CLOSURE_CLASSES);
const NAMING_CLASS_SET = new Set(NAMING_CLASSES);

function rowClassOf(key) {
  const text = String(key);
  const cut = text.indexOf(SEP);
  return cut >= 0 ? text.slice(0, cut) : null;
}

function rowIDOf(key) {
  const text = String(key);
  const cut = text.indexOf(SEP);
  return cut >= 0 ? text.slice(cut + 1) : text;
}

function isClosureClass(keyClass) {
  return CLOSURE_CLASS_SET.has(keyClass);
}

function isNamingClass(keyClass) {
  return NAMING_CLASS_SET.has(keyClass);
}

// T1 token: an id matches a payload as a JSON token - a quoted string, or a number with non-digit boundaries (flightID /
// actorID are JSON numbers). payloadHitsAnyId is the reference matcher (pinned by npcClosurePlan.test P2-h/P2-i); the
// production scans use payloadIdSet, the one-pass form of the same semantics (R38 R-P2-3).
function buildIdTokens(ids) {
  const seen = new Set();
  const tokens = [];
  for (const id of ids) {
    const text = String(id);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    tokens.push({ id: text, quoted: `"${text}"`, numeric: /^\d+$/.test(text) ? text : null });
  }
  return tokens;
}

function payloadHitsAnyId(json, tokens) {
  for (const token of tokens) {
    if (json.includes(token.quoted)) return true;
    if (token.numeric === null) continue;
    let at = json.indexOf(token.numeric);
    while (at >= 0) {
      const before = at > 0 ? json.charCodeAt(at - 1) : 32;
      const afterAt = at + token.numeric.length;
      const after = afterAt < json.length ? json.charCodeAt(afterAt) : 32;
      const digit = (code) => code >= 48 && code <= 57;
      if (!digit(before) && !digit(after)) return true;
      at = json.indexOf(token.numeric, at + 1);
    }
  }
  return false;
}

// R38 R-P2-3 (30 Nov): the one-pass id-token view of a payload. Every maximal digit run (digits inside quoted strings
// included, a decimal's integer part its own run - exactly the reference matcher's non-digit-boundary rule) and every
// quoted string's inner text become Set members, so testing N ids against the payload is N membership checks instead of
// N substring scans of the payload. At owner size (a batch with ~180 added/deleted ids over ~20 MB of payloads) that is
// the difference between seconds and ~100 ms of worker-thread plan time, which the game-thread fences wait out.
function payloadIdSet(json) {
  const text = String(json);
  const ids = new Set();
  for (const match of text.matchAll(/\d+/g)) ids.add(match[0]);
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) ids.add(match[0].slice(1, -1));
  return ids;
}

// R38 06:07 C-2 (30 Nov): the same membership test WITHOUT building a per-payload Set (building one per ~20 MB of
// payloads was the plan-phase cost). One pass over the payload's id-shaped spans - a quoted string or a maximal digit run
// outside quotes - and each span is a membership check against the caller's id Set; a quoted span also contributes its
// inner text and its maximal inner digit runs (a digit run inside quotes is still a maximal run of the JSON text, which is
// the reference matcher's rule). Semantics = payloadIdSet (P2-i pins both against payloadHitsAnyId).
const ID_SPAN = /"(?:[^"\\]|\\.)*"|\d+/g;
const INNER_DIGITS = /\d+/g;
function payloadNamesId(json, ids) {
  if (!ids || ids.size === 0) return false;
  const text = String(json);
  for (const match of text.matchAll(ID_SPAN)) {
    const token = match[0];
    if (token.charCodeAt(0) === 34 /* " */) {
      const inner = token.slice(1, -1);
      if (ids.has(inner)) return true;
      if (/\d/.test(inner)) {
        for (const run of inner.matchAll(INNER_DIGITS)) if (ids.has(run[0])) return true;
      }
    } else if (ids.has(token)) return true;
  }
  return false;
}

/**
 * @param {Array<{key: string, json: string, exists: boolean}>} rows closure/naming-class rows of one batch
 * @param {string[]} deletes the batch's deleted keys (any class)
 * @param {{storedActorIDsByFlight?: Map<string, string[]>}} options stored flight membership read by the worker
 * @returns {{units: Array<{id: string, rows: Array<object>, final: boolean, reason: string}>, loose: Array<object>,
 *   memberReads: number}}
 */
function planNpcClosures(rows, deletes = [], options = {}) {
  const deletedKeys = new Set(deletes.map(String));
  const storedByFlight = options.storedActorIDsByFlight instanceof Map ? options.storedActorIDsByFlight : new Map();
  const units = new Map();          // flightID/unit key -> unit
  const coldByKey = new Map();      // cold key -> row
  const actors = [];                // { row, id, flightID }
  const naming = [];                // rows that may name a flight
  const loose = [];
  const parsed = [];
  for (const row of rows) {
    const keyClass = rowClassOf(row.key);
    if (!isClosureClass(keyClass) && !isNamingClass(keyClass)) continue;
    parsed.push({ row, keyClass, id: rowIDOf(row.key) });
  }
  const ensureUnit = (id) => {
    let unit = units.get(id);
    if (!unit) { unit = { id, rows: [], final: false, reason: null }; units.set(id, unit); }
    return unit;
  };
  for (const { row, keyClass, id } of parsed) {
    if (keyClass === FLIGHTS) ensureUnit(id).rows.push(row);
    else if (keyClass === FLIGHTS_COLD) { coldByKey.set(row.key, row); ensureUnit(id).rows.push(row); }
    else if (keyClass === ACTORS) {
      let payload = null;
      try { payload = JSON.parse(row.json); } catch (_) { payload = null; }
      const flight = payload && payload.flightID !== undefined && payload.flightID !== null ? String(payload.flightID) : "";
      actors.push({ row, id, flightID: flight });
    } else if (keyClass === ACTORS_COLD) coldByKey.set(row.key, row);
    else naming.push(row);
  }
  for (const actor of actors) {
    ensureUnit(actor.flightID || `actor:${actor.id}`).rows.push(actor.row);
  }
  for (const actor of actors) {
    const cold = coldByKey.get(`${ACTORS_COLD}${SEP}${actor.id}`);
    if (cold) ensureUnit(actor.flightID || `actor:${actor.id}`).rows.push(cold);
  }
  // Merging two units: every id that pointed at the other unit now points at the target, so later lookups see the union.
  const dead = new Set();
  const mergeUnits = (target, other) => {
    if (!target || !other || target === other || dead.has(other)) return target;
    for (const row of other.rows) target.rows.push(row);
    if (other.final) { target.final = true; target.reason = target.reason || other.reason; }
    dead.add(other);
    for (const [key, unit] of units) if (unit === other) units.set(key, target);
    return target;
  };
  // MOVERS (W5): a stored flight listed X in actorIDs, its payload no longer does, and X is in this batch naming F_new:
  // F_old and F_new are one unit. A dropped X whose keys this batch deletes makes F's unit FINAL (the membership change
  // lands with the delete). The batch actors are indexed once (R38 R-P2-3): a dropped member is a Map lookup, not a scan
  // of every actor row.
  const actorsByID = new Map();
  for (const actor of actors) actorsByID.set(actor.id, actor);
  let memberReads = 0;
  for (const { row, keyClass, id } of parsed) {
    if (keyClass !== FLIGHTS || storedByFlight.size === 0) continue;
    const stored = storedByFlight.get(String(id));
    if (!stored) continue;
    memberReads += 1;
    let payload = null;
    try { payload = JSON.parse(row.json); } catch (_) { payload = null; }
    const next = new Set((payload && Array.isArray(payload.actorIDs) ? payload.actorIDs : []).map(String));
    for (const actorID of stored.map(String)) {
      if (next.has(actorID)) continue;
      const actor = actorsByID.get(actorID);
      if (actor && actor.flightID && actor.flightID !== String(id)) {
        mergeUnits(ensureUnit(actor.flightID), units.get(String(id)));
      } else if (deletedKeys.has(`${ACTORS}${SEP}${actorID}`)) {
        const unit = ensureUnit(String(id));
        unit.final = true;
        unit.reason = unit.reason || "removed-member";
      }
    }
  }
  // NAMING (W5): the same T1 token semantics, ONE token pass per naming row (R38 R-P2-3): the payload's id tokens are
  // collected once and every batch flight is a membership check, not a substring scan per flight.
  if (naming.length > 0) {
    const flightIDs = [...units.keys()].filter(key => !key.startsWith("actor:"));
    for (const row of naming) {
      const idSet = payloadIdSet(row.json);
      const targets = [];
      for (const id of flightIDs) {
        if (idSet.has(id)) targets.push(units.get(id));
      }
      const live = [...new Set(targets.filter(unit => unit && !dead.has(unit)))];
      if (live.length === 0) { loose.push(row); continue; }
      let target = live[0];
      for (const other of live.slice(1)) target = mergeUnits(target, other);
      target.rows.push(row);
    }
  }
  // final rules: an add (absent key) or a key deleted in the same batch
  for (const unit of [...new Set(units.values())]) {
    if (unit.rows.some(row => row.exists === false)) { unit.final = true; unit.reason = unit.reason || "add"; }
    else if (unit.rows.some(row => deletedKeys.has(String(row.key)))) { unit.final = true; unit.reason = unit.reason || "deleted"; }
  }
  return { units: [...new Set(units.values())], loose, memberReads };
}

module.exports = {
  SEP,
  CLOSURE_CLASSES,
  NAMING_CLASSES,
  FLIGHTS, FLIGHTS_COLD, ACTORS, ACTORS_COLD, ENCOUNTERS, RETIREMENTS, ROAMING,
  planNpcClosures,
  rowClassOf,
  rowIDOf,
  isClosureClass,
  isNamingClass,
  buildIdTokens,
  payloadHitsAnyId,
  payloadIdSet,
  payloadNamesId,
};
