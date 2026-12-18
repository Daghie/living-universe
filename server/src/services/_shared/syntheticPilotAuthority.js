"use strict";

// How a stock EveJS service learns that some characters are not players.
//
// Stock EveJS has no such characters. Nothing registers here, every character
// classifies as a player, and every service below behaves exactly as it did
// before this seam existed. Living Universe projects synthetic pilots into the
// world, and its pilot directory -- the one module under
// space/npc/ambientTraffic/ that holds them -- registers itself here once at
// module load, because it is the record authority for what a synthetic pilot
// is. This file deliberately never names that module: the whole point is that
// the dependency runs the other way, and syntheticPilotAuthority.test.js fails
// if any stock service names it, this one included.
//
// The direction matters. Before this module, six services under services/
// named the mod module directly, which made the mod non-optional: requiring
// services/character/characterState pulled space/npc/ambientTraffic in behind
// it. The dependency now points the other way, so the stock services load on
// their own and the mod registers into them.
//
// This is the neutral half of the seam that
// services/agent/syntheticPilotResearchAuthority introduced. That module keeps
// the research command tickets, which are genuinely research-specific, and
// delegates every pilot-identity question here -- a skills service reading a
// module under services/agent/ would be a second inversion rather than a fix.
//
// The failure mode this shape exists to prevent
// ---------------------------------------------
// Callers use the answer to decide whether to *refuse* a write. characterState
// refuses a rename or a stat edit when the character is a synthetic pilot;
// skillState refuses a skill write the same way. So the dangerous state is a
// synthetic pilot that classifies as a player: nothing throws, and the pilot is
// quietly edited as though it were somebody's character.
//
// classifyPilot therefore reports three states rather than a boolean, so
// "nobody can answer" stays distinguishable from "answered, and it is a
// player". Collapsing those two is the bug. A synthetic pilot cannot exist
// without the directory that holds it, so whenever there is one to
// misclassify, the directory is registered -- but describeRegistration() is
// there so a test or a bootstrap check can prove that rather than infer it
// from an answer that looks identical either way.

// No directory registered. Not the same as PILOT_PLAYER: it means nothing in
// this process can answer the question, which on a stock server is because
// there is nothing to answer it about.
const PILOT_UNKNOWN = "unknown";
const PILOT_PLAYER = "player";
const PILOT_SYNTHETIC = "synthetic";

// Every method a registered directory must carry. A directory missing one of
// these is refused whole rather than registered half-working, because a
// partially registered directory answers some questions and silently fails
// open on the rest.
const REQUIRED_DIRECTORY_METHODS = Object.freeze([
  "getPilotRecord",
  "isSyntheticPilot",
  "listPilots",
]);

let pilotDirectory = null;
// Counts registrations, so a revision read from one directory is never taken
// for the same revision of another.
let registrationGeneration = 0;

function registerPilotDirectory(directory) {
  const missing = directory
    ? REQUIRED_DIRECTORY_METHODS.filter(
        (method) => typeof directory[method] !== "function",
      )
    : REQUIRED_DIRECTORY_METHODS.slice();
  if (missing.length > 0) {
    // The working registration is left alone. A refusal that unregistered
    // would create the very unknown state this module guards against.
    return {
      success: false,
      errorMsg: "SYNTHETIC_PILOT_DIRECTORY_INVALID",
      missing,
    };
  }
  pilotDirectory = directory;
  registrationGeneration += 1;
  return { success: true };
}

// For tests that need the unregistered state back. Nothing in the running
// server unregisters, because nothing unloads the mod.
function unregisterPilotDirectory() {
  pilotDirectory = null;
  registrationGeneration += 1;
}

// What a test or a bootstrap check asks to prove the seam is wired, rather
// than inferring it from an answer that looks the same either way.
function describeRegistration() {
  return { pilotDirectory: pilotDirectory !== null };
}

function classifyPilot(characterID) {
  if (!pilotDirectory) {
    return PILOT_UNKNOWN;
  }
  return pilotDirectory.isSyntheticPilot(characterID)
    ? PILOT_SYNTHETIC
    : PILOT_PLAYER;
}

function isSyntheticPilot(characterID) {
  return classifyPilot(characterID) === PILOT_SYNTHETIC;
}

// Null covers both "no directory" and "no such pilot". That collapse is safe
// in a way classifyPilot's is not: every caller treats a record as the reason
// to refuse and its absence as the ordinary player path, which is the correct
// behaviour on a server with no synthetic pilots in it. Callers that need to
// tell the two apart ask describeRegistration().
function getPilotRecord(characterID) {
  if (!pilotDirectory) {
    return null;
  }
  return pilotDirectory.getPilotRecord(characterID);
}

// An empty list on a stock server, for the same reason.
function listPilots() {
  if (!pilotDirectory) {
    return [];
  }
  return pilotDirectory.listPilots();
}

// The people search's reads. Optional on a directory, unlike the three above:
// a directory without them is still searched, by its listPilots, with no
// revision -- so its names are re-read on every search, which only a small
// test directory can afford. The real directory carries both.
function listPilotNames() {
  if (!pilotDirectory) {
    return [];
  }
  if (typeof pilotDirectory.listPilotNames === "function") {
    return pilotDirectory.listPilotNames();
  }
  return pilotDirectory.listPilots().map((pilot) => ({
    characterID: pilot && pilot.characterID,
    characterName: pilot && pilot.characterName,
  }));
}

// Null when nothing can say whether the names changed: re-read them.
function getPilotNamesRevision() {
  if (!pilotDirectory || typeof pilotDirectory.getPilotNamesRevision !== "function") {
    return null;
  }
  return `${registrationGeneration}:${pilotDirectory.getPilotNamesRevision()}`;
}

module.exports = {
  PILOT_PLAYER,
  PILOT_SYNTHETIC,
  PILOT_UNKNOWN,
  classifyPilot,
  describeRegistration,
  getPilotNamesRevision,
  getPilotRecord,
  isSyntheticPilot,
  listPilotNames,
  listPilots,
  registerPilotDirectory,
  unregisterPilotDirectory,
};
