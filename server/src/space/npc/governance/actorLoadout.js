"use strict";

// Point an actor at a doctrine, swap it to its fallback, put it back.
//
// Three operations, one field list. Before this module the field list was
// written out by hand at three call sites -- the tier ladder in
// `livingUniversePopulationPasses.js`, and the fallback swap and primary restore
// in `livingUniverseRuntime.js` -- and the three did not agree on which fields
// move. The ladder moved nine; the swap and the restore moved five. A tenth
// field cost three edits, and the one that got forgotten was never the first
// two, because those are the ones somebody is looking at.
//
// So the fields are this module's implementation and not its interface. Nothing
// outside it writes `actor.equipmentBand`.
//
// ## What this module deliberately does NOT do
//
// It resolves nothing. The six governance modules each resolve one axis and
// resolve it well -- `skillTierHullLadder`, `doctrineFallbacks`, `roleTaxonomy`,
// `realFitLibrary`, `packageDoctrineOverrides`, `fittedShipProfile` -- and none
// of them needed changing for this. What was missing was the module that
// *sequences* them, so a caller arrives here having already resolved its
// doctrine, its profile row and its trip count, and this module only assigns.
//
// That is also why the profile row arrives as an argument. The two callers
// resolve it differently and for good reasons: the ladder refuses to move a
// pilot whose target doctrine has no profile row at all, while the fallback swap
// accepts one -- a pilot presenting as itself in a cheaper hull is a worse-
// looking outcome than a clean swap and a much better one than refusing to
// replace the ship.

const path = require("path");

const { resolveDoctrineEquipmentBand } = require(path.join(
  __dirname,
  "./roleTaxonomy",
));

// The nine fields a doctrine assignment owns, and the five that shadow it.
//
// Exported so a test can assert the three operations cover them rather than
// re-listing them, which is the drift this module exists to stop.
const DOCTRINE_FIELDS = Object.freeze([
  "doctrineID",
  "profileID",
  "shipTypeID",
  "equipmentBand",
  "droneBay",
  "pilotSkills",
  "subprofile",
  "fallbackDoctrineID",
  "fallbackTripsRemaining",
]);

// The hand-rolled undo stack. `applyTierHullLadder` skips any actor holding
// `primaryDoctrineID` precisely because re-pointing one mid-fallback would
// strand the restore on a doctrine it never had.
const PRIMARY_SHADOW_FIELDS = Object.freeze([
  ["primaryDoctrineID", "doctrineID", null],
  ["primaryProfileID", "profileID", null],
  ["primaryShipTypeID", "shipTypeID", 0],
  ["primaryEquipmentBand", "equipmentBand", ""],
  ["primaryDroneBay", "droneBay", null],
]);

// Population-owned derived fit indexes subscribe by actor. These weak bindings
// never enter saved rows and are released when that population is replaced.
const fitObservers = new WeakMap();
function observeFit(actor, listener) {
  if (!fitObservers.has(actor)) fitObservers.set(actor, new Set());
  const observers = fitObservers.get(actor);
  observers.add(listener);
  return () => observers.delete(listener);
}
function notifyFit(actor) {
  for (const listener of [...(fitObservers.get(actor) || [])]) listener(actor);
}

function toPositiveInt(value, fallbackValue) {
  const parsed = Math.trunc(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackValue;
}

function isFlyingFallback(actor) {
  return Boolean(actor && actor.primaryDoctrineID);
}

// Point the actor at this doctrine, as its primary.
//
// Used by the tier ladder, which is the most complete of the three original
// sites and reads like the intended behaviour. Only the hull and the fit move:
// the pilot keeps its corporation, faction, home station, route and flight,
// because those came from the origin rather than the profile row -- which is
// what makes re-pointing an actor at another catalog's profile safe at all.
//
// `fallbackDoctrineID` is re-read by the caller rather than kept, because the
// old doctrine's fallback is not this one's, and `fallbackTripsRemaining` resets
// because a pilot in a new primary is not part-way through a sentence.
function assignDoctrine(actor, doctrine, options = {}) {
  if (!actor || !doctrine) {
    return false;
  }
  actor.doctrineID = doctrine.doctrineID;
  if (options.profileID) {
    actor.profileID = options.profileID;
  }
  actor.shipTypeID = toPositiveInt(doctrine.shipTypeID, actor.shipTypeID);
  actor.equipmentBand = resolveDoctrineEquipmentBand(doctrine) || actor.equipmentBand;
  actor.droneBay = Array.isArray(doctrine.droneBay) ? doctrine.droneBay : [];
  actor.pilotSkills = Array.isArray(doctrine.pilotSkills) ? doctrine.pilotSkills : [];
  actor.subprofile = String(doctrine.subprofile || "");
  actor.fallbackDoctrineID = options.fallbackDoctrineID || null;
  actor.fallbackTripsRemaining = 0;
  notifyFit(actor);
  return true;
}

// Move the actor into its fallback, keeping everything the swap overwrites so
// the recovery is a restore rather than a second lookup that could disagree with
// the first.
//
// ## Two fields are deliberately not written here, and that is not the drop it looks like
//
// **`pilotSkills`.** The actor is already carrying the *union* of its primary's
// and its fallback's skills. `applyFallbackPilotSkills` widens it with
// `mergePilotSkillLists` for every actor holding a `fallbackDoctrineID`, and it
// runs immediately after the ladder in both population entry points. Writing the
// fallback's own list here would *narrow* that union and strand the restore in a
// hull the pilot no longer has the skills to fly -- which is the failure the
// widening pass exists to prevent (`realFitLibrary.js:58-76`: a real fit adopted
// without the skills that flew it lands at 627 of 625 CPU and refuses to build).
// So the union is the correct value on both sides of the swap, and leaving it
// alone is what keeps it.
//
// **`fallbackDoctrineID`.** A fallback is never itself issued as a primary, so
// it has nothing to fall to, and `doctrineFallbacks.checkFallbackPair` reports
// `FALLBACK_HAS_ITS_OWN_FALLBACK` for any pair that tries. Leaving the primary's
// value in place is also what lets the widening pass keep recognising this actor
// as one that needs both skill sets.
//
// `subprofile` **is** written, and today that is a no-op: `checkFallbackPair`
// reports `FALLBACK_SUBPROFILE_MISMATCH` unless the pair agrees, and all 80
// imported pairs do -- a roamer that loses its ship is still a roamer. It is
// written anyway so the swap is self-consistent without depending on that
// validation having been run, and because if a pair ever does disagree, the fit
// actually being flown is the honest answer.
function swapToFallback(actor, fallback, options = {}) {
  if (!actor || !fallback) {
    return false;
  }
  if (!isFlyingFallback(actor)) {
    for (const [shadowField, liveField] of PRIMARY_SHADOW_FIELDS) {
      actor[shadowField] = actor[liveField];
    }
  }
  actor.fallbackTripsRemaining = toPositiveInt(options.tripCount, 0);
  actor.doctrineID = fallback.doctrineID;
  actor.shipTypeID = toPositiveInt(fallback.shipTypeID, actor.shipTypeID);
  actor.equipmentBand = resolveDoctrineEquipmentBand(fallback) || actor.equipmentBand;
  actor.droneBay = Array.isArray(fallback.droneBay) ? fallback.droneBay : [];
  actor.subprofile = String(fallback.subprofile || "");
  // A profile row the fallback has no entry for leaves the pilot presenting as
  // itself while flying the cheaper hull. Worse-looking than a swap, far better
  // than refusing to replace the ship.
  if (options.profileID) {
    actor.profileID = options.profileID;
  }
  notifyFit(actor);
  return true;
}

// Put the pilot back in its own fit, from the shadow copy rather than a second
// lookup.
//
// `subprofile` and `pilotSkills` are not restored because neither was lost:
// the subprofile is the same on both sides of a validated pair, and the skills
// are the union that was correct for both. See `swapToFallback` above.
function restorePrimary(actor) {
  if (!isFlyingFallback(actor)) {
    return false;
  }
  for (const [shadowField, liveField, emptyValue] of PRIMARY_SHADOW_FIELDS) {
    actor[liveField] = actor[shadowField];
    actor[shadowField] = emptyValue;
  }
  actor.fallbackTripsRemaining = 0;
  notifyFit(actor);
  return true;
}

module.exports = {
  DOCTRINE_FIELDS,
  PRIMARY_SHADOW_FIELDS,
  assignDoctrine,
  isFlyingFallback,
  observeFit,
  notifyFit,
  restorePrimary,
  swapToFallback,
};
