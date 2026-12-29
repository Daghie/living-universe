"use strict";

// go1q 40 (LOGREV A1): an Accept whose missionRuntimeState save fence answered pending was
// dropped to the idle conversation with no message ("mission accept not registering"). The
// accept fences (offered identity, accepted row) are resumable, so they wait on the bounded #430a shared budget and name their caller; a pending accept
// keeps the offer on screen with a plain "click Accept again" line, and the retried accept
// stays idempotent (the courier cargo is granted exactly once).
// Port 261223.2: the third fence of 1.0.2 (mission.accept.cargo, between the cargo grant and the accepted row) is gone.
// Stock now writes the grant with a durable receipt under the offer's number, which the identity fence has saved before;
// the last row here is the crash that fence was for.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") &&
    reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agentAuthority/missionAuthority reference tables absent",
};

const db = require("../src/gameStore");
const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const missionState = require("../src/services/agent/missionRuntimeState");
const { listContainerItems } = require("../src/services/inventory/itemStore");
const registry = require("../src/_secondary/luMissionSample/luMissionSampleRegistry");

const COURIER_AGENT_ID = 3990003; // LU - Sealed Navy Dispatches, a transport mission
const DISPATCH_TYPE_ID = 3814;
const STATION_ID = 60003925;
let nextCharacterID = 140000401;

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Mission fence ${characterID}`, corporationID: 1000009,
    homeStationID: STATION_ID, cloneStationID: STATION_ID, stationID: STATION_ID, solarSystemID: 30001363,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function hangarQuantity(characterID, typeID) {
  return listContainerItems(characterID, STATION_ID, 4)
    .filter((item) => Number(item.typeID) === typeID)
    .reduce((sum, item) => sum + Number(item.quantity || item.stacksize || 1), 0);
}

test.before(() => {
  registry.register({ agentAuthority, missionAuthority });
});
test.after(() => {
  registry.unregister({ agentAuthority, missionAuthority });
});

test("R1: a pending accept fence keeps the offer and asks the pilot to retry, then accepts once", needsReference, (t) => {
  const characterID = newCharacter();
  assert.equal(
    runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST).success,
    true,
  );
  const realFlush = db.flushTableSync;
  let hold = true;
  t.mock.method(db, "flushTableSync", function (table, options) {
    if (hold && table === "missionRuntimeState") {
      return { success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true };
    }
    return realFlush.call(db, table, options);
  });
  const refused = runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(refused.success, true);
  assert.equal(refused.data.agentSays[0], runtime.MISSION_ACCEPT_RETRY_TEXT, "the pilot is told, not dropped to idle talk");
  assert.deepEqual(refused.data.actions.map((action) => action[1]), [
    runtime.AGENT_DIALOGUE_BUTTON_ACCEPT,
    runtime.AGENT_DIALOGUE_BUTTON_DECLINE,
    runtime.AGENT_DIALOGUE_BUTTON_DEFER,
  ], "the offer stays on screen for the retry");
  assert.equal(runtime.getMissionRecord(characterID, COURIER_AGENT_ID).runtimeStatus, "offered");
  assert.equal(hangarQuantity(characterID, DISPATCH_TYPE_ID), 0, "nothing is granted while the save is pending");
  hold = false;
  const accepted = runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(accepted.success, true);
  assert.notEqual(accepted.data.agentSays[0], runtime.MISSION_ACCEPT_RETRY_TEXT);
  assert.equal(runtime.getMissionRecord(characterID, COURIER_AGENT_ID).runtimeStatus, "accepted");
  assert.equal(hangarQuantity(characterID, DISPATCH_TYPE_ID), 5);
  runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(hangarQuantity(characterID, DISPATCH_TYPE_ID), 5, "the retried accept never grants twice");
});

test("R1: a pending commit fence still sends the 'accepted' notify on the retry", needsReference, (t) => {
  const characterID = newCharacter();
  const events = [];
  runtime.setExternalMissionHooks({ listener: (charID, eventName, agentID) => events.push([charID, eventName, agentID]) });
  t.after(() => runtime.setExternalMissionHooks({}));
  assert.equal(
    runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST).success,
    true,
  );
  const realFlush = db.flushTableSync;
  let commitFences = 0;
  t.mock.method(db, "flushTableSync", function (table, options) {
    if (table === "missionRuntimeState" && options && options.caller === "mission.accept.commit") {
      commitFences += 1;
      if (commitFences === 1) {
        return { success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true };
      }
    }
    return realFlush.call(db, table, options);
  });
  const refused = runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(refused.success, true);
  assert.equal(refused.data.agentSays[0], runtime.MISSION_ACCEPT_RETRY_TEXT, "the pilot is told, not dropped to idle talk");
  assert.equal(runtime.getMissionRecord(characterID, COURIER_AGENT_ID).runtimeStatus, "accepted",
    "the accepted row is already in memory while its commit is pending");
  assert.deepEqual(
    events.filter(([, eventName]) => eventName === runtime.AGENT_MISSION_ACCEPTED),
    [],
    "the pending first click cannot claim acceptance",
  );
  const accepted = runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(accepted.success, true);
  assert.notEqual(accepted.data.agentSays[0], runtime.MISSION_ACCEPT_RETRY_TEXT, "the retry lands the offer as accepted");
  assert.deepEqual(
    events.filter(([, eventName]) => eventName === runtime.AGENT_MISSION_ACCEPTED),
    [[characterID, runtime.AGENT_MISSION_ACCEPTED, COURIER_AGENT_ID]],
    "the retry's durable identity recommit sends the 'accepted' notify",
  );
  runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(
    events.filter(([, eventName]) => eventName === runtime.AGENT_MISSION_ACCEPTED).length,
    1,
    "the notify is sent once, not on every later click",
  );
});

test("R1: every accept fence waits from the bounded #430a budget and names its caller", needsReference, (t) => {
  const characterID = newCharacter();
  runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const realFlush = db.flushTableSync;
  const calls = [];
  let recording = false;
  t.mock.method(db, "flushTableSync", function (table, options) {
    if (recording && table === "missionRuntimeState") calls.push(options ? { ...options } : null);
    return realFlush.call(db, table, options);
  });
  recording = true;
  const accepted = runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  recording = false;
  assert.equal(accepted.success, true);
  assert.equal(runtime.getMissionRecord(characterID, COURIER_AGENT_ID).runtimeStatus, "accepted");
  assert.deepEqual(calls.map((options) => options && options.caller), [
    "mission.accept.identity",
    "mission.accept.commit",
  ]);
  for (const options of calls) {
    assert.ok(Number.isFinite(options.syncWaitMs), "bounded wait, not the ordinary 5 s fence");
    assert.ok(options.syncWaitMs >= 50 && options.syncWaitMs <= 1000, "the #430a budget clamps the wait");
  }
});

test("R1: a crash after the cargo grant, before the mission row was saved: Accept again grants nothing twice", needsReference, () => {
  const characterID = newCharacter();
  runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  // The row the identity fence puts on disk: offered, no cargo granted yet.
  let onDisk = null;
  missionState.mutateCharacterState(characterID, (state) => {
    onDisk = structuredClone(state.missionsByAgentID[String(COURIER_AGENT_ID)]);
    return true;
  });
  assert.equal(onDisk.runtimeStatus, "offered");
  assert.notEqual(onDisk.cargo.granted, true);
  runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(hangarQuantity(characterID, DISPATCH_TYPE_ID), 5, "the first accept grants the cargo");
  missionState.mutateCharacterState(characterID, (state) => { // the restart reads the old row, the cargo is on disk
    state.missionsByAgentID[String(COURIER_AGENT_ID)] = structuredClone(onDisk);
    return true;
  });
  assert.equal(runtime.getMissionRecord(characterID, COURIER_AGENT_ID).runtimeStatus, "offered");
  const again = runtime.doAgentAction(characterID, COURIER_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(again.success, true);
  const record = runtime.getMissionRecord(characterID, COURIER_AGENT_ID);
  assert.equal(record.runtimeStatus, "accepted");
  assert.equal(record.cargo.granted, true);
  assert.equal(hangarQuantity(characterID, DISPATCH_TYPE_ID), 5, "no second cargo");
});
