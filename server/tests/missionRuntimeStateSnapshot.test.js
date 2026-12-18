"use strict";

// #419: reading a pilot's mission state must never edit the gameStore cache without a write.
//
// missionRuntimeState.getCharacterStateSnapshot ran ensureCharacterState -- which creates a missing
// pilot entry and stamps lastUpdatedAtMs = Date.now() -- on the live cached table and never wrote it
// back. getMutableState's own pass stamps every pilot and writes when anything changed, so the stray
// edit only survives when the clock ticks between that pass and the snapshot's stamp. Then the next
// read throws LostWriteError under the detector (tests/quiet.env): random in real time, about half
// the runs of a file that reads mission state often (the #401 file froze Date to hide it).
//
// These rows make the race deterministic. R1 needs no tick (a new pilot entry is the edit). R2/R3
// use a clock that reads T inside getMutableState and T+1 everywhere else, i.e. "the millisecond
// ticked right after the store's pass", which is exactly the losing interleaving.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const character = require("../src/services/character/characterState");
const missionState = require("../src/services/agent/missionRuntimeState");
const runtime = require("../src/services/agent/agentMissionRuntime");

const STATION_ID = 60003925; // Sobaseki X - Moon 1 - Caldari Navy Assembly Plant
let nextCharacterID = 140419001;

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Snapshot ${characterID}`, corporationID: 1000009,
    homeStationID: STATION_ID, cloneStationID: STATION_ID, stationID: STATION_ID, solarSystemID: 30001363,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

// Date.now() is T while getMutableState is on the stack and T+1 otherwise.
function withTickAfterStorePass(fn) {
  const realNow = Date.now;
  const base = realNow.call(Date);
  Date.now = () => (new Error().stack.includes("getMutableState") ? base : base + 1);
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

// Frozen clock: getMutableState's pass changes nothing and so writes nothing.
function withFrozenClock(fn) {
  const realNow = Date.now;
  const base = realNow.call(Date);
  Date.now = () => base;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

function ensureTableExists() {
  // A first read of an absent table creates and writes it; do that outside the rows.
  const primer = newCharacter();
  assert.equal(missionState.mutateCharacterState(primer, () => null).success, true);
}

test("#419 R1: a snapshot of a pilot with no mission state adds nothing to the cached table", () => {
  ensureTableExists();
  const characterID = newCharacter();
  withFrozenClock(() => {
    missionState.getStateSnapshot(); // settle: the pass stamps everyone at this T and writes once
    const snapshot = missionState.getCharacterStateSnapshot(characterID);
    assert.equal(snapshot.characterID, characterID, "the snapshot still gives the default pilot state");
    let state = null;
    // The next read is where the detector compares the cache with its last fingerprint.
    assert.doesNotThrow(() => { state = missionState.getStateSnapshot(); });
    assert.equal(state.charactersByID[String(characterID)], undefined, "a read creates no pilot entry");
  });
});

test("#419 R2: a millisecond tick between the store pass and the snapshot edits nothing in place", () => {
  const characterID = newCharacter();
  assert.equal(missionState.mutateCharacterState(characterID, () => null).success, true);
  withTickAfterStorePass(() => {
    for (let i = 0; i < 3; i += 1) {
      assert.doesNotThrow(() => missionState.getCharacterStateSnapshot(characterID));
    }
    assert.doesNotThrow(() => missionState.getStateSnapshot());
  });
});

test("#419 R2b: a snapshot is a detached copy", () => {
  const characterID = newCharacter();
  assert.equal(missionState.mutateCharacterState(characterID, () => null).success, true);
  const snapshot = missionState.getCharacterStateSnapshot(characterID);
  snapshot.missionsByAgentID["1"] = { tampered: true };
  assert.doesNotThrow(() => missionState.getStateSnapshot());
  assert.equal(missionState.getCharacterStateSnapshot(characterID).missionsByAgentID["1"], undefined);
});

test("#419 R3: the stock agent/journal read paths never edit the mission store in place", () => {
  // Stock-only port of the LU mission sample's row (51009ee3: a second agent asked after a tick).
  // getMissionRecord is what every agent conversation reads first; the journal reads the same way.
  const characterID = newCharacter();
  assert.equal(missionState.mutateCharacterState(characterID, () => null).success, true);
  withTickAfterStorePass(() => {
    assert.doesNotThrow(() => runtime.getMissionRecord(characterID, 3009846));
    assert.doesNotThrow(() => runtime.getMissionRecord(characterID, 3009847));
    assert.doesNotThrow(() => runtime.getJournalDetails(characterID));
    assert.doesNotThrow(() => runtime.getCompletedCareerAgentMap(characterID, [3009846]));
    assert.doesNotThrow(() => missionState.getStateSnapshot());
  });
});
