"use strict";

// #401 (b23 M-3): a mining mission's ore counts at hand-in when it sits in the ship's ore/mining hold,
// not only in the cargo hold or the drop-off item hangar. Spec: internal-docs/reviewers/missions/
// SPEC-b23-missions-M1-M3-DRAFT-20261109.md section B3, rows B3-1..B3-4.
//
// The progress snapshot (journal/tracker "complete") and the settlement (what is consumed) must agree:
// a tracker that turns green while the hand-in still cannot find the ore is the failure this guards.
// The rows seed an accepted stock mining-mission record straight into missionRuntimeState and use a
// real dungeon instance for the site objective, so they need no agent/mission reference tables and
// run the real completeMission -> reward settlement path.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("dungeonAuthority")
    ? false
    : reference.reason || "dungeonAuthority reference table absent",
};

const character = require("../src/services/character/characterState");
const runtime = require("../src/services/agent/agentMissionRuntime");
const missionState = require("../src/services/agent/missionRuntimeState");
const itemStore = require("../src/services/inventory/itemStore");
const sessionRegistry = require("../src/services/chat/sessionRegistry");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");

const STATION_ID = 60003925; // Sobaseki X - Moon 1 - Caldari Navy Assembly Plant
const OTHER_STATION_ID = 60003928;
const SYSTEM_ID = 30001363;
const AGENT_ID = 3990401; // test-only agent record handed straight to completeMission
const TEMPLATE_ID = "client-dungeon:1940"; // any real mission template without a fetch objective
const BANIDINE = 28617;
const REQUIRED = 5000;
const BLUE_ICE = 16264;
const FULLERITE_C50 = 30370;
const { HANGAR, CARGO_HOLD, GENERAL_MINING_HOLD, SPECIALIZED_ICE_HOLD, SPECIALIZED_GAS_HOLD } = itemStore.ITEM_FLAGS;

const AGENT = Object.freeze({
  agentID: AGENT_ID, agentTypeID: 2, divisionID: 23, level: 1, corporationID: 1000035,
  factionID: 500001, stationID: STATION_ID, solarSystemID: SYSTEM_ID, isInSpace: false,
  missionKind: "mining",
});

// Date is frozen for this file (timers are not). Stock missionRuntimeState.ensureCharacterState stamps
// characterState.lastUpdatedAtMs = Date.now() on the live cache on every read, and
// getCharacterStateSnapshot never writes it back, so a millisecond tick between two reads trips the
// gameStore lost-write detector at random (pre-existing, issue #419). Freezing Date
// keeps the detector armed for real lost writes without that noise.
test.before(() => test.mock.timers.enable({ apis: ["Date"], now: Date.now() }));
test.after(() => test.mock.timers.reset());

let nextCharacterID = 140401001;
let nextSequence = 1;

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Ore hold ${characterID}`, corporationID: 1000009,
    homeStationID: STATION_ID, cloneStationID: STATION_ID, stationID: STATION_ID, solarSystemID: SYSTEM_ID,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

// An accepted mission as buildMissionRecord leaves it. `kind`: "mining", "courier", or "encounter"
// (a kill mission whose objective item must be brought back, already granted once).
function seedMission(characterID, { kind = "mining", siteDone = true, typeID = BANIDINE } = {}) {
  const mining = kind === "mining";
  const site = kind !== "courier";
  let instanceID = null;
  if (site) {
    const instance = dungeonRuntime.createInstance({
      templateID: TEMPLATE_ID, solarSystemID: SYSTEM_ID, siteOrigin: "agentMission",
      siteKey: `test-401:${characterID}`, position: { x: 1, y: 2, z: 3 },
    });
    instanceID = instance.instanceID;
    if (siteDone) {
      dungeonRuntime.markInstanceObjectiveSatisfied(instanceID);
    }
  }
  const missionSequence = nextSequence++;
  const record = {
    missionSequence, agentID: AGENT_ID, contentID: { mining: 940100, courier: 940101, encounter: 940102 }[kind],
    missionTemplateID: `test-401-${kind}`,
    missionKind: kind,
    missionTypeLabel: { mining: "UI/Agents/MissionTypes/Mining", courier: "UI/Agents/MissionTypes/Courier",
      encounter: "UI/Agents/MissionTypes/Encounter" }[kind],
    runtimeStatus: "accepted", placeholder: false,
    objectiveMode: site ? "dungeon" : "transport",
    // Every time-defaulted field set here, as buildMissionRecord does: a field left for the read
    // path to default is filled on the live cache and trips the gameStore mutation detector.
    offeredAtFileTime: missionState.currentFileTimeString(),
    lastUpdatedAtMs: Date.now(),
    acceptedAtFileTime: missionState.currentFileTimeString(),
    expiresAtFileTime: missionState.futureFileTimeString(24 * 60 * 60 * 1000),
    dungeonTemplateID: site ? TEMPLATE_ID : "",
    dungeonInstanceID: instanceID,
    // granted: the kill-mission objective item was already handed out once, so the runtime does not
    // grant a fresh copy into the cargo hold.
    cargo: { typeID, quantity: REQUIRED, volume: 0.1, granted: kind === "encounter" },
    pickupLocation: kind === "courier" ? { locationID: OTHER_STATION_ID, locationType: "station" } : null,
    dropoffLocation: { locationID: STATION_ID, locationType: "station", solarsystemID: SYSTEM_ID },
    rewards: { isk: 1000, bonusIsk: 0, loyaltyPoints: 0, itemRewards: [], bonusItemRewards: [] },
  };
  missionState.mutateCharacterState(characterID, (characterState) => {
    characterState.missionsByAgentID[String(AGENT_ID)] = record;
    return null;
  });
  assert.ok(runtime.getMissionRecord(characterID, AGENT_ID), "seeded mission is readable");
  return runtime.getMissionRecord(characterID, AGENT_ID);
}

function ship(characterID) {
  const activeShip = itemStore.getActiveShipItem(characterID);
  assert.ok(activeShip && activeShip.itemID > 0, "test pilot has an active ship");
  return activeShip;
}

function grant(characterID, locationID, flagID, amount, typeID = BANIDINE) {
  const result = itemStore.grantItemsToOwnerLocation(characterID, locationID, flagID,
    [{ itemType: typeID, quantity: amount }]);
  assert.equal(result.success, true, JSON.stringify(result));
}

function quantity(characterID, locationID, flagID, typeID = BANIDINE) {
  return itemStore.listContainerItems(characterID, locationID, flagID)
    .filter((item) => Number(item.typeID) === typeID)
    .reduce((sum, item) => sum + Number(item.stacksize ?? item.quantity ?? 1), 0);
}

function docked(characterID, stationID = STATION_ID) {
  const session = { characterID, stationid: stationID, socket: { destroyed: false }, sendNotification() {} };
  sessionRegistry.register(session);
  return session;
}

async function withSession(session, fn) {
  try {
    return await fn();
  } finally {
    if (session) sessionRegistry.unregister(session);
  }
}

test("B3-1 #401: 5,000 ore only in the mining hold, docked at the agent, completes and is consumed from the mining hold", needsReference, async () => {
  const characterID = newCharacter();
  seedMission(characterID);
  const hull = ship(characterID);
  grant(characterID, hull.itemID, GENERAL_MINING_HOLD, REQUIRED);
  await withSession(docked(characterID), async () => {
    const progress = runtime.evaluateMissionProgress(characterID, runtime.getMissionRecord(characterID, AGENT_ID));
    assert.equal(progress.objectiveCompleted, true, "journal/tracker: the mining hold counts");
    assert.equal(progress.cargo.hasCargo, true, "tracker: ore present in the ship");
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, true, JSON.stringify(done));
  });
  assert.equal(quantity(characterID, hull.itemID, GENERAL_MINING_HOLD), 0, "ore consumed from the mining hold");
  assert.equal(runtime.getMissionRecord(characterID, AGENT_ID), null, "mission closed");
  assert.equal(Number(character.getCharacterRecord(characterID).balance || 0) > 0, true, "reward paid");
});

test("B3-2 #401: split stacks (3,000 mining hold + 2,000 + 1,000 spare cargo hold) complete; exactly 5,000 consumed", needsReference, async () => {
  const characterID = newCharacter();
  seedMission(characterID);
  const hull = ship(characterID);
  grant(characterID, hull.itemID, GENERAL_MINING_HOLD, 3000);
  grant(characterID, hull.itemID, CARGO_HOLD, 3000);
  // 6,000 in the ship in total: the hand-in takes exactly 5,000 and the rest stays.
  await withSession(docked(characterID), async () => {
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, true, JSON.stringify(done));
  });
  const left = quantity(characterID, hull.itemID, GENERAL_MINING_HOLD) +
    quantity(characterID, hull.itemID, CARGO_HOLD);
  assert.equal(left, 1000, "exactly 5,000 consumed across both holds");
});

test("B3-2b #401: 4,999 across the mining and cargo holds is short and nothing is consumed", needsReference, async () => {
  const characterID = newCharacter();
  seedMission(characterID);
  const hull = ship(characterID);
  grant(characterID, hull.itemID, GENERAL_MINING_HOLD, 2999);
  grant(characterID, hull.itemID, CARGO_HOLD, 2000);
  await withSession(docked(characterID), async () => {
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, false, "short by one: not complete");
  });
  assert.equal(quantity(characterID, hull.itemID, GENERAL_MINING_HOLD), 2999);
  assert.equal(quantity(characterID, hull.itemID, CARGO_HOLD), 2000);
  assert.ok(runtime.getMissionRecord(characterID, AGENT_ID), "mission still open");
});

test("B3-1b #401: ice in the ice hold and gas in the gas hold count for mining missions too", needsReference, async () => {
  for (const [label, typeID, flagID] of [["ice", BLUE_ICE, SPECIALIZED_ICE_HOLD], ["gas", FULLERITE_C50, SPECIALIZED_GAS_HOLD]]) {
    const characterID = newCharacter();
    seedMission(characterID, { typeID });
    const hull = ship(characterID);
    grant(characterID, hull.itemID, flagID, REQUIRED, typeID);
    await withSession(docked(characterID), async () => {
      const done = await runtime.completeMission(characterID, AGENT);
      assert.equal(done.success, true, `${label}: ${JSON.stringify(done)}`);
    });
    assert.equal(quantity(characterID, hull.itemID, flagID, typeID), 0, `${label}: consumed from its hold`);
  }
});

test("B3-3 #401: courier cargo in the mining hold is still NOT counted (only mining missions use the ore holds)", needsReference, async () => {
  const characterID = newCharacter();
  seedMission(characterID, { kind: "courier" });
  const hull = ship(characterID);
  grant(characterID, hull.itemID, GENERAL_MINING_HOLD, REQUIRED);
  await withSession(docked(characterID), async () => {
    const progress = runtime.evaluateMissionProgress(characterID, runtime.getMissionRecord(characterID, AGENT_ID));
    assert.equal(progress.objectiveCompleted, false, "courier: the mining hold does not count");
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, false);
  });
  assert.equal(quantity(characterID, hull.itemID, GENERAL_MINING_HOLD), REQUIRED, "nothing consumed");
});

test("B3-3b #401: a non-mining (kill mission) objective item in the mining hold is NOT counted", needsReference, async () => {
  const characterID = newCharacter();
  seedMission(characterID, { kind: "encounter" });
  const hull = ship(characterID);
  grant(characterID, hull.itemID, GENERAL_MINING_HOLD, REQUIRED);
  await withSession(docked(characterID), async () => {
    const progress = runtime.evaluateMissionProgress(characterID, runtime.getMissionRecord(characterID, AGENT_ID));
    assert.equal(progress.objectiveCompleted, false, "kill-mission item: the mining hold does not count");
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, false);
  });
  assert.equal(quantity(characterID, hull.itemID, GENERAL_MINING_HOLD), REQUIRED, "nothing consumed");
  // Control: the same item in the cargo hold completes, so the refusal above is the hold, not the fixture.
  grant(characterID, hull.itemID, CARGO_HOLD, REQUIRED);
  await withSession(docked(characterID), async () => {
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, true, JSON.stringify(done));
  });
  assert.equal(quantity(characterID, hull.itemID, CARGO_HOLD), 0, "taken from the cargo hold");
  assert.equal(quantity(characterID, hull.itemID, GENERAL_MINING_HOLD), REQUIRED, "mining hold untouched");
});

test("B3-4 #401: ore in the mining hold while not docked at the drop-off is not complete (unchanged rule)", needsReference, async () => {
  const characterID = newCharacter();
  seedMission(characterID);
  const hull = ship(characterID);
  grant(characterID, hull.itemID, GENERAL_MINING_HOLD, REQUIRED);
  for (const session of [null, docked(characterID, OTHER_STATION_ID)]) {
    await withSession(session, async () => {
      const done = await runtime.completeMission(characterID, AGENT);
      assert.equal(done.success, false, session ? "docked elsewhere" : "in space / no session");
      assert.equal(done.errorMsg, "OBJECTIVES_NOT_COMPLETE");
    });
  }
  assert.equal(quantity(characterID, hull.itemID, GENERAL_MINING_HOLD), REQUIRED, "nothing consumed");
});

test("B3-5 #401: site not done keeps a full mining hold incomplete (the hold does not bypass the site)", needsReference, async () => {
  const characterID = newCharacter();
  seedMission(characterID, { siteDone: false });
  const hull = ship(characterID);
  grant(characterID, hull.itemID, GENERAL_MINING_HOLD, REQUIRED);
  await withSession(docked(characterID), async () => {
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, false);
  });
  assert.equal(quantity(characterID, hull.itemID, GENERAL_MINING_HOLD), REQUIRED);
});

test("control #401: cargo-hold and hangar hand-in still work for mining missions", needsReference, async () => {
  for (const where of ["cargo", "hangar"]) {
    const characterID = newCharacter();
    seedMission(characterID);
    const hull = ship(characterID);
    if (where === "cargo") grant(characterID, hull.itemID, CARGO_HOLD, REQUIRED);
    else grant(characterID, STATION_ID, HANGAR, REQUIRED);
    await withSession(where === "cargo" ? docked(characterID) : null, async () => {
      const done = await runtime.completeMission(characterID, AGENT);
      assert.equal(done.success, true, `${where}: ${JSON.stringify(done)}`);
    });
    assert.equal(where === "cargo"
      ? quantity(characterID, hull.itemID, CARGO_HOLD)
      : quantity(characterID, STATION_ID, HANGAR), 0, `${where}: consumed`);
  }
});
