"use strict";

/**
 * LOCATION DOGMA VERSION (zero-dependency leaf):
 *
 * A Dogma version per location (a ship, a structure, a station), an item or a
 * character, read in O(1). The model is characterRecordInputs.js: a stamp per
 * ID plus one global epoch.
 *
 *   getLocationDogmaVersion(id) = max(epoch, stamp of id)
 *
 * It only ever grows. Per-item caches (a structure's effective hitpoints, its
 * passive state) key on it instead of the global dogmaInvalidationVersion, so
 * a refit on one ship no longer rebuilds every other location's cache. The
 * global version stays and keeps every current caller.
 *
 * Bump rules (the first is itemStore's commit, noteDogmaAffectingRowChanges):
 *   - a committed row in a fitting slot or among the hidden modifiers that was
 *     added, removed or changed its type, owner, place or online state stamps the
 *     row's own ID, its old location if it was a Dogma row there, and its new
 *     location if it is a Dogma row there (a module fitted from a structure's
 *     hangar leaves the structure's version alone);
 *   - a committed row whose type changed (a ship retyped, a capsule) stamps
 *     the row's own ID;
 *   - a commit with no preimage (a staged row that is the stored object, so
 *     what changed is unknown), a write that does not say what changed, and a
 *     store reset move the epoch (every ID) and the global version;
 *   - a character's implants or boosters changing, or a booster running out,
 *     stamp the character; so does a change of his security status, and any
 *     write to his expert-system install list (an install, a removal, a clear,
 *     a campaign install, and the expiry removal by the durable job) and an
 *     expert system running out by the clock (the expiry timer in
 *     expertSystemState.js); a staff base-resource override set or cleared
 *     stamps the ship.
 * Cargo, hangar, drone bay and fighter bay writes, and a charge's quantity,
 * stamp nothing.
 *
 * IDs are positive integers only: any other ID (0, negative, fractional, not a
 * number) is never stamped and reads the epoch.
 *
 * The stamp map is capped at MAX_STAMPS: a stamp that would add an entry past
 * the cap moves the epoch instead, which clears the map, so a long-running
 * server does not grow one entry per charge row forever. The cost is one
 * global-sized invalidation per cap's worth of distinct IDs.
 *
 * One stamp map serves every kind of ID. Item, character, structure and
 * station IDs do not overlap in EveJS; if two ever did, one would only
 * over-invalidate the other.
 *
 * Risks:
 *   - A missed write path leaves a stale cache, silently. Guards: the epoch
 *     for any write that cannot say what it changed, a property test over
 *     every exported writer of itemStore (with an export census that fails on
 *     a new, unclassified export), and the dev cross-check below.
 *   - An epoch invalidates every location, as the global version does today.
 *   - Skills keep their own counters and are not part of this version (a
 *     skill grant or completion stamps nothing here): a cache that depends on
 *     skills keys on the skill map's content or reads the skills' own version
 *     too (fittingRuntime does the latter, through characterRecordInputs). The expert-system stamp above
 *     covers only what an install list adds to the skill map for such caches.
 *   - The version lives in memory in the writer process: reader processes do
 *     not see it move, as with the global version today.
 *
 * Dev cross-check (EVEJS_LOCATION_DOGMA_CROSSCHECK=1, read once at load): a
 * cache that keeps a fingerprint of its inputs calls checkLocationFingerprint;
 * the same version with a different fingerprint is a missed bump, and is
 * logged and counted. Off, it costs one boolean test.
 *
 * This module has NO requires so any mutation site can import it without a
 * circular dependency.
 */

const CROSS_CHECK = process.env.EVEJS_LOCATION_DOGMA_CROSSCHECK === "1";

const MAX_STAMPS = 100000;
let maxStamps = MAX_STAMPS;
let counter = 1;
let epoch = 1;
const stamps = new Map();
// Dev-only cross-check (EVEJS_LOCATION_DOGMA_CROSSCHECK=1): one entry per
// location seen, bounded like the per-location memos. Unused when off.
const MAX_FINGERPRINTS = 4096;
let maxFingerprints = MAX_FINGERPRINTS;
const lastFingerprints = new Map();
let crossCheckFailures = 0;

function toID(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

function noteLocationDogmaChanged(id) {
  const key = toID(id);
  if (!key) return;
  if (stamps.size >= maxStamps && !stamps.has(key)) {
    noteAllLocationDogmaChanged();
    return;
  }
  stamps.set(key, ++counter);
}

function noteAllLocationDogmaChanged() {
  epoch = ++counter;
  stamps.clear();
}

function getLocationDogmaVersion(id) {
  return Math.max(epoch, stamps.get(toID(id)) || 0);
}

function isCrossCheckEnabled() {
  return CROSS_CHECK;
}

// slot: one remembered fingerprint per (location, slot). Consumers whose
// fingerprints differ in content (the fighters' controller rows against a
// structure memo's hidden-modifier rows) each pass their own slot, so one
// consumer's content is never compared with another's. The version is the
// location's either way.
function checkLocationFingerprint(id, fingerprint, slot = "") {
  if (!CROSS_CHECK) return true;
  const key = toID(id);
  const version = getLocationDogmaVersion(key);
  const slotKey = slot ? `${key}#${slot}` : key;
  const previous = lastFingerprints.get(slotKey);
  lastFingerprints.delete(slotKey);
  lastFingerprints.set(slotKey, { version, fingerprint });
  while (lastFingerprints.size > maxFingerprints) {
    lastFingerprints.delete(lastFingerprints.keys().next().value);
  }
  if (previous && previous.version === version && previous.fingerprint !== fingerprint) {
    crossCheckFailures += 1;
    console.error("[location-dogma-version] stale cache", key);
    return false;
  }
  return true;
}

// Fingerprint of a location's Dogma rows, for the cross-check. The caller
// passes rows it has already filtered to the fitting slots and hidden
// modifiers (liveFittingState's isShipFittingFlag / isHiddenModifierItem); this
// only serialises itemID, typeID, flagID and online state, sorted.
function dogmaRowsFingerprint(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => [
      row.itemID, row.typeID, row.flagID, row.moduleState && row.moduleState.online,
    ].map(String).join(":"))
    .sort()
    .join("|");
}

function getCrossCheckFailures() {
  return crossCheckFailures;
}

function _setMaxStampsForTest(max) {
  maxStamps = max;
}

function _setMaxFingerprintsForTest(max) {
  maxFingerprints = max;
}

function _fingerprintCountForTest() {
  return lastFingerprints.size;
}

function _stampCountForTest() {
  return stamps.size;
}

// Store in a per-structure memo and drop its oldest entries past the cap. A
// structure that is gone is never asked for again, so its entry gets old.
const MAX_LOCATION_MEMO_ENTRIES = 4096;
let maxLocationMemoEntries = MAX_LOCATION_MEMO_ENTRIES;

function setBoundedLocationMemo(memo, id, entry) {
  memo.delete(id);
  memo.set(id, entry);
  while (memo.size > maxLocationMemoEntries) {
    memo.delete(memo.keys().next().value);
  }
}

function _setMaxLocationMemoEntriesForTest(max) {
  maxLocationMemoEntries = max;
}

module.exports = {
  MAX_STAMPS,
  MAX_LOCATION_MEMO_ENTRIES,
  setBoundedLocationMemo,
  _setMaxLocationMemoEntriesForTest,
  MAX_FINGERPRINTS,
  _setMaxFingerprintsForTest,
  _fingerprintCountForTest,
  _setMaxStampsForTest,
  _stampCountForTest,
  getLocationDogmaVersion,
  noteLocationDogmaChanged,
  noteAllLocationDogmaChanged,
  checkLocationFingerprint,
  getCrossCheckFailures,
  isCrossCheckEnabled,
  dogmaRowsFingerprint,
};
