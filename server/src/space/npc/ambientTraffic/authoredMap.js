"use strict";
// The hand-authored starting map: where the factions start, drawn by a person rather than
// scored by a planner. One schema-versioned document for all four layers, one validator, and
// one directory the Author tab in lu-monitor is allowed to write into.
//
// WHY ONE DOCUMENT AND NOT FOUR
//
// Four files would be four independent validators and no cross-layer consistency check at all.
// A camp naming a corridor no hunting ground works, or a base in a system no faction claims, is
// exactly the kind of mistake hand-authoring produces, and it is only catchable while the four
// layers are in front of one reader. The cost is that all four layers carry one revision, which
// is the right trade for a document that is authored once and reviewed as a diff.
//
// WHAT THIS FILE DOES NOT DO
//
// Nothing here knows what a solar system is. This validator answers "is this document
// well-formed and internally consistent", and that is all -- whether an authored lowsec system
// is actually lowsec, actually reachable from the pirate home, and actually reachable from the
// empire's own highsec is the corridor authority's question, asked against a world, and it stays
// there. An authored system passes the same filters a region-derived one does or it is reported
// as rejected. That rule is what stops the editor becoming a way to paint a camp into highsec.
//
// See docs/MAP-AUTHORING-PLAN.md.

const fs = require("node:fs");
const path = require("node:path");

const corridorPolicy = require(path.join(__dirname, "lowsecCorridorPolicy.json"));

const SCHEMA = "x-eve.living-universe.authored-map.v1";
// One directory, one filename. The panel's write route resolves neither from a request -- it
// writes here or nowhere -- so a traversal has nothing to traverse.
const DOCUMENT_DIR = path.join(__dirname, "authored");
const DOCUMENT_NAME = "startingMap.json";
const DOCUMENT_PATH = path.join(DOCUMENT_DIR, DOCUMENT_NAME);

const LAYERS = Object.freeze(["territory", "bases", "huntingGrounds", "camps"]);
const BASE_ROLES = Object.freeze(["headquarters", "outpost"]);
const TOP_LEVEL_KEYS = Object.freeze(["schema", "revision", "build", "note", ...LAYERS]);

// The corridor IDs the lowsec policy knows. The one fact this file borrows from another
// document, and the reason a single-file authored map buys a cross-layer check: a camp or a
// hunting ground naming a corridor that does not exist is a typo nothing else would catch until
// a world reset drew nothing where somebody expected pirates.
const KNOWN_CORRIDOR_IDS = Object.freeze(
  (corridorPolicy.corridors || []).map(corridor => String(corridor.corridorID)));

// A document with every layer present and empty. This is what a tree that has never been
// authored carries, and it is deliberately a real valid document rather than an absent file:
// the load path is then exercised on every boot instead of on the one boot after somebody first
// saves, which is the boot you least want to be finding a loader bug on.
const EMPTY_DOCUMENT = Object.freeze({
  schema: SCHEMA,
  revision: 1,
  build: corridorPolicy.build,
  note: [],
  territory: [],
  bases: [],
  huntingGrounds: [],
  camps: [],
});

function isInt(value, minimum = 1) {
  return Number.isInteger(value) && value >= minimum;
}

function isText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateTerritory(rows, fail) {
  const seenFactions = new Set();
  const claimedBy = new Map();
  rows.forEach((row, index) => {
    const at = `territory[${index}]`;
    if (!row || typeof row !== "object") { fail(`${at}: must be an object`); return; }
    if (!isInt(row.factionID)) { fail(`${at}: factionID must be a positive integer`); return; }
    if (seenFactions.has(row.factionID)) fail(`${at}: duplicate factionID ${row.factionID}`);
    seenFactions.add(row.factionID);
    if (!Array.isArray(row.systems)) { fail(`${at}: systems must be an array`); return; }
    row.systems.forEach((system, systemIndex) => {
      const where = `${at}.systems[${systemIndex}]`;
      if (!system || typeof system !== "object") { fail(`${where}: must be an object`); return; }
      // The regionID travels with the systemID because livingEmpireTerritory.owner() checks it:
      // a row whose recorded region does not match the system's counts for nothing, silently.
      // An overlay that dropped the pairing would be inert and look authored.
      if (!isInt(system.systemID)) fail(`${where}: systemID must be a positive integer`);
      if (!isInt(system.regionID)) fail(`${where}: regionID must be a positive integer`);
      if (!isInt(system.systemID)) return;
      const already = claimedBy.get(system.systemID);
      if (already !== undefined && already !== row.factionID) {
        fail(`${where}: system ${system.systemID} is already claimed by faction ${already}`);
      }
      claimedBy.set(system.systemID, row.factionID);
    });
  });
  return claimedBy;
}

function validateBases(rows, fail) {
  const seenStations = new Set();
  const headquartersOf = new Set();
  const systemOf = new Map();
  rows.forEach((row, index) => {
    const at = `bases[${index}]`;
    if (!row || typeof row !== "object") { fail(`${at}: must be an object`); return; }
    for (const key of ["corporationID", "stationID", "systemID"]) {
      if (!isInt(row[key])) fail(`${at}: ${key} must be a positive integer`);
    }
    if (!BASE_ROLES.includes(row.role)) fail(`${at}: role must be one of ${BASE_ROLES.join(", ")}`);
    // A placement the audit would refuse needs a recorded reason, so the refusal that gets
    // overridden is one somebody signed for rather than one that happened.
    if (!isText(row.reason)) fail(`${at}: reason must be a non-empty string`);
    if (row.specialty !== undefined && row.specialty !== null && !isText(row.specialty)) {
      fail(`${at}: specialty must be a non-empty string when present`);
    }
    if (isInt(row.stationID)) {
      if (seenStations.has(row.stationID)) fail(`${at}: duplicate stationID ${row.stationID}`);
      seenStations.add(row.stationID);
    }
    if (row.role === "headquarters" && isInt(row.corporationID)) {
      if (headquartersOf.has(row.corporationID)) {
        fail(`${at}: corporation ${row.corporationID} already has a headquarters`);
      }
      headquartersOf.add(row.corporationID);
    }
    if (isInt(row.stationID) && isInt(row.systemID)) systemOf.set(row.stationID, row.systemID);
  });
  return systemOf;
}

function validateHuntingGrounds(rows, fail) {
  const seen = new Set();
  rows.forEach((row, index) => {
    const at = `huntingGrounds[${index}]`;
    if (!row || typeof row !== "object") { fail(`${at}: must be an object`); return; }
    const corridorID = String(row.corridorID || "");
    if (!corridorID) { fail(`${at}: corridorID is required`); return; }
    if (!KNOWN_CORRIDOR_IDS.includes(corridorID)) {
      fail(`${at}: unknown corridorID ${corridorID}`);
    }
    if (seen.has(corridorID)) fail(`${at}: duplicate corridorID ${corridorID}`);
    seen.add(corridorID);
    if (!Array.isArray(row.systemIDs) || !row.systemIDs.every(id => isInt(id))) {
      fail(`${at}: systemIDs must list positive integers`);
      return;
    }
    if (new Set(row.systemIDs).size !== row.systemIDs.length) {
      fail(`${at}: systemIDs repeats a system`);
    }
  });
}

function validateCamps(rows, huntingGrounds, fail) {
  const seen = new Set();
  const workedBy = new Map();
  for (const ground of Array.isArray(huntingGrounds) ? huntingGrounds : []) {
    if (ground && Array.isArray(ground.systemIDs)) {
      workedBy.set(String(ground.corridorID || ""), new Set(ground.systemIDs));
    }
  }
  rows.forEach((row, index) => {
    const at = `camps[${index}]`;
    if (!row || typeof row !== "object") { fail(`${at}: must be an object`); return; }
    const corridorID = String(row.corridorID || "");
    if (!corridorID) { fail(`${at}: corridorID is required`); return; }
    if (!KNOWN_CORRIDOR_IDS.includes(corridorID)) fail(`${at}: unknown corridorID ${corridorID}`);
    // A camp is a directed gate, not a star: the deployment resolves a gateID from a systemID
    // plus a gateToSystemID, and a border wants an explicit location in each direction. So both
    // ends are required and the pair is what is unique, not the system.
    if (!isInt(row.systemID) || !isInt(row.gateToSystemID)) {
      fail(`${at}: systemID and gateToSystemID must be positive integers`);
      return;
    }
    if (row.systemID === row.gateToSystemID) fail(`${at}: a camp gate cannot lead to its own system`);
    const key = `${corridorID}:${row.systemID}:${row.gateToSystemID}`;
    if (seen.has(key)) fail(`${at}: duplicate camp ${key}`);
    seen.add(key);
    // The cross-layer check one document buys. Not fatal geography -- a camp may legitimately
    // sit on a system the corridor reached through its own regions -- so this only fires when
    // the corridor has an authored ground list at all and the camp is outside it.
    const worked = workedBy.get(corridorID);
    if (worked && worked.size && !worked.has(row.systemID)) {
      fail(`${at}: system ${row.systemID} is not in ${corridorID}'s authored hunting grounds`);
    }
  });
}

/**
 * The checks no single layer can make, and the reason all four live in one file.
 *
 * Empire territory is highsec and a pirate hunting ground is lowsec; one system cannot honestly
 * be both, and neither layer's own validator can see the other. Same for a base: an empire base
 * standing in a system somebody drew as a pirate corridor's working ground is a contradiction
 * that no world build would report as one -- the corridor would refuse the system for being
 * highsec, the planner would place the base, and the author would be left with a map that read
 * as working and did half of what it said.
 *
 * Nothing here asks a world anything. Whether a system *is* highsec is the consumers' question,
 * asked against a world, and it stays there. This only catches the map disagreeing with itself.
 */
function validateAcrossLayers(doc, claimedBy, baseSystemOf, fail) {
  const workedBy = new Map();
  for (const ground of doc.huntingGrounds) {
    if (!ground || !Array.isArray(ground.systemIDs)) continue;
    for (const systemID of ground.systemIDs) {
      if (!workedBy.has(systemID)) workedBy.set(systemID, String(ground.corridorID || ""));
    }
  }
  if (!workedBy.size) return;
  for (const [systemID, factionID] of claimedBy) {
    if (workedBy.has(systemID)) {
      fail(`territory: system ${systemID} is claimed by faction ${factionID} and drawn as ` +
        `${workedBy.get(systemID)}'s hunting ground; empire territory is highsec and a ` +
        "hunting ground is lowsec");
    }
  }
  for (const [stationID, systemID] of baseSystemOf) {
    if (workedBy.has(systemID)) {
      fail(`bases: station ${stationID} sits in system ${systemID}, drawn as ` +
        `${workedBy.get(systemID)}'s hunting ground; an empire base cannot stand in lowsec`);
    }
  }
}

/**
 * Whether a document is well-formed and internally consistent. Never raises, never looks at a
 * world: `{ valid, errors }`, with one error per problem so a review reads them all at once
 * rather than one per save.
 */
function validateDocument(doc) {
  const errors = [];
  const fail = message => errors.push(message);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { valid: false, errors: ["authored map document missing"] };
  }
  if (doc.schema !== SCHEMA) fail(`schema must be ${SCHEMA}`);
  if (!isInt(doc.revision)) fail("revision must be a positive integer");
  if (!isInt(doc.build)) fail("build must be a positive integer");
  if (doc.note !== undefined &&
      (!Array.isArray(doc.note) || !doc.note.every(line => typeof line === "string"))) {
    fail("note must be a list of strings");
  }
  // Strict about unknown keys. A layer misspelled in a hand-edited file is a layer that draws
  // nothing and reports nothing, which is the one failure this document cannot afford.
  for (const key of Object.keys(doc)) {
    if (!TOP_LEVEL_KEYS.includes(key)) fail(`unknown key ${key}`);
  }
  for (const layer of LAYERS) {
    if (!Array.isArray(doc[layer])) fail(`${layer} must be an array`);
  }
  if (errors.some(message => message.endsWith("must be an array"))) {
    return { valid: false, errors };
  }
  const claimedBy = validateTerritory(doc.territory, fail);
  const baseSystemOf = validateBases(doc.bases, fail);
  validateHuntingGrounds(doc.huntingGrounds, fail);
  validateCamps(doc.camps, doc.huntingGrounds, fail);
  validateAcrossLayers(doc, claimedBy, baseSystemOf, fail);
  return { valid: !errors.length, errors };
}

/**
 * The document on disk, or `{ present: false }` with the empty document. Never raises: the
 * panel's read route and the Author tab both want a bad document reported rather than thrown,
 * because the tab is where it gets fixed.
 */
function readDocument(documentPath = DOCUMENT_PATH) {
  let text;
  try {
    text = fs.readFileSync(documentPath, "utf8");
  } catch (error) {
    return {
      present: false, document: EMPTY_DOCUMENT, errors: [],
      message: `no authored map at ${documentPath}`, path: documentPath,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      present: true, document: EMPTY_DOCUMENT, errors: [`not JSON: ${error.message}`],
      message: null, path: documentPath,
    };
  }
  const result = validateDocument(parsed);
  return {
    present: true,
    document: result.valid ? parsed : EMPTY_DOCUMENT,
    errors: result.errors,
    message: null,
    path: documentPath,
  };
}

/**
 * The document, or a throw naming every problem with it. This is the server's own load, and it
 * is deliberately fatal for the same reason `loadPolicy` is: a world built from a document
 * nobody could read is a world whose geography is a surprise.
 */
function loadDocument(documentPath = DOCUMENT_PATH) {
  const read = readDocument(documentPath);
  if (!read.present) return EMPTY_DOCUMENT;
  if (read.errors.length) {
    throw new Error(`AUTHORED_MAP_INVALID: ${read.errors.join("; ")}`);
  }
  return read.document;
}

// The layer accessors the consumers use, each answering with nothing rather than undefined so a
// caller never has to guard an absent layer.
function huntingGroundsFor(doc, corridorID) {
  const row = (doc?.huntingGrounds || []).find(entry => entry.corridorID === corridorID);
  return row && Array.isArray(row.systemIDs) ? [...row.systemIDs] : [];
}

function campsFor(doc, corridorID) {
  return (doc?.camps || [])
    .filter(entry => entry.corridorID === corridorID)
    .map(entry => ({ systemID: Number(entry.systemID), gateToSystemID: Number(entry.gateToSystemID) }));
}

/**
 * The territory layer flattened to one row per system: `{ systemID, regionID, factionID }`.
 *
 * The regionID travels with every row because `livingEmpireTerritory.owner()` checks it against
 * the world's. An overlay that dropped the pairing would be inert and still look authored, which
 * is the one failure mode a hand-drawn ownership table has that a generated one does not.
 */
function territoryClaims(doc) {
  const rows = [];
  for (const claim of doc?.territory || []) {
    for (const system of claim.systems || []) {
      rows.push({ systemID: Number(system.systemID), regionID: Number(system.regionID),
        factionID: Number(claim.factionID) });
    }
  }
  return rows.sort((left, right) => left.systemID - right.systemID);
}

// The bases a corporation was hand-placed into, headquarters first: the planner sets a base's
// kind from its position in the list, so the order the author meant has to be the order it reads.
function basesFor(doc, corporationID) {
  return (doc?.bases || [])
    .filter(row => Number(row.corporationID) === Number(corporationID))
    .map(row => ({ ...row, stationID: Number(row.stationID), systemID: Number(row.systemID) }))
    .sort((left, right) => (left.role === "headquarters" ? 0 : 1) - (right.role === "headquarters" ? 0 : 1) ||
      left.stationID - right.stationID);
}

// Loaded once, on first use rather than at require. The corridor policy beside this one loads at
// require and that is right for it, because nothing but the server reads it. This document is
// also read by lu-monitor's Author tab, which is where a broken one gets *fixed* -- a module that
// threw on require would take the editor down with the document and leave no way back in. So the
// refusal still happens, at the first call that wants the geography, which is world build.
let loaded = null;
function currentDocument() {
  if (!loaded) loaded = loadDocument();
  return loaded;
}

module.exports = {
  SCHEMA, LAYERS, BASE_ROLES, KNOWN_CORRIDOR_IDS,
  DOCUMENT_DIR, DOCUMENT_NAME, DOCUMENT_PATH,
  EMPTY_DOCUMENT,
  validateDocument, readDocument, loadDocument,
  huntingGroundsFor, campsFor, territoryClaims, basesFor,
};

Object.defineProperties(module.exports, {
  document: { enumerable: true, get: currentDocument },
  revision: { enumerable: true, get: () => currentDocument().revision },
});
