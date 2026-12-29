"use strict";

// Two inputs of the drone and fighter Dogma memos (droneDogma, fighterDogma)
// that no location version (character/locationDogmaVersion) carries: the content
// of the pilot's skill map, and a booster that runs out by the clock.

const path = require("path");
const {
  getLocationDogmaVersion,
} = require(path.join(__dirname, "../character/locationDogmaVersion"));

// Lazy: activeImplantModifiers loads much of the Dogma code.
let implantModule = null;
function implantRuntime() {
  if (!implantModule) {
    implantModule = require(path.join(__dirname, "./implants/activeImplantModifiers"));
  }
  return implantModule;
}

const skillFingerprints = new WeakMap();

function skillLevelOf(record) {
  return Math.max(0, Math.trunc(Number(
    record && (record.effectiveSkillLevel ?? record.trainedSkillLevel ?? record.skillLevel),
  ) || 0));
}

// The skill map's content as the Dogma graph builder reads it (type and level),
// memoised per Map object. The cached skill map is shared and read-only, so a
// Map keeps one fingerprint for its life; an equal map in another object gets
// the same string.
function getSkillMapFingerprint(skillMap) {
  if (!(skillMap instanceof Map)) return "-";
  const known = skillFingerprints.get(skillMap);
  if (known !== undefined) return known;
  const parts = [];
  // The builder asks skillMap.has(<number>), so 3300 and "3300" are different keys.
  for (const [skillTypeID, record] of skillMap) {
    parts.push(`${typeof skillTypeID === "number" ? "n" : "s"}${skillTypeID}:${skillLevelOf(record)}`);
  }
  const fingerprint = parts.sort().join(",");
  skillFingerprints.set(skillMap, fingerprint);
  return fingerprint;
}

// Boosters expire with no write. The booster timer stamps the character only
// when one was armed, so the key carries the expiry itself: per character, the
// earliest active booster expiry is memoised against the character's version
// (computed once per version, on a miss). Once the clock reaches it the memo is
// recomputed from the boosters still running and the marker moves, so every
// expiry gives a new key and the build then reads the live booster list.
// The marker comes from one global counter and is also drawn when a memo entry
// is created: a memo evicted and recreated after an expiry has a marker no
// earlier key ever carried, so a key holding a marker can never recur.
const boosterExpiryMemo = new Map(); // charID -> { version, earliest (BigInt | null), marker }, oldest first
let boosterMarkerSeq = 0;
const DEFAULT_BOOSTER_MEMO_CAP = 4096;
let boosterMemoCap = DEFAULT_BOOSTER_MEMO_CAP;

function earliestBoosterExpiry(charID) {
  let earliest = null;
  for (const booster of implantRuntime().getActiveBoosters(charID)) {
    let expiry;
    try {
      expiry = BigInt(booster.expiryTime && booster.expiryTime.type === "long" ? booster.expiryTime.value : booster.expiryTime);
    } catch (_error) {
      continue; // not a number: it names no time, so it adds no epoch
    }
    if (earliest === null || expiry < earliest) earliest = expiry;
  }
  return earliest;
}

// A character's booster expiry marker. It moves each time a booster runs out,
// with no write.
function getBoosterExpiryMarker(charID) {
  const version = getLocationDogmaVersion(charID);
  let memo = boosterExpiryMemo.get(charID);
  if (!memo || memo.version !== version) {
    // A moved version drops the old entry; the new one goes in as the newest,
    // and the oldest characters fall out past the cap.
    boosterExpiryMemo.delete(charID);
    memo = { version, earliest: earliestBoosterExpiry(charID), marker: ++boosterMarkerSeq };
    boosterExpiryMemo.set(charID, memo);
    while (boosterExpiryMemo.size > boosterMemoCap) {
      boosterExpiryMemo.delete(boosterExpiryMemo.keys().next().value);
    }
  }
  if (memo.earliest !== null && implantRuntime().currentFileTime() >= memo.earliest) {
    memo.earliest = earliestBoosterExpiry(charID);
    memo.marker = ++boosterMarkerSeq;
  }
  return `x${memo.marker}`;
}

function _setBoosterMemoCapForTests(cap) {
  boosterMemoCap = cap || DEFAULT_BOOSTER_MEMO_CAP;
}

function _boosterMemoCharactersForTests() {
  return [...boosterExpiryMemo.keys()];
}

function _clearForTests() {
  boosterExpiryMemo.clear();
}

module.exports = {
  getSkillMapFingerprint,
  getBoosterExpiryMarker,
  _setBoosterMemoCapForTests,
  _boosterMemoCharactersForTests,
  _clearForTests,
};
