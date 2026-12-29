"use strict";

// b23 M-1 (owner MUST): a kill mission that names an objective item but whose dungeon template has
// no fetch objective drops that item into the wreck of the site's last kill, not straight into the
// ship's cargo hold. The pilot loots it like normal loot and brings it to the agent.
// Spec: internal-docs/reviewers/missions/SPEC-b23-missions-M1-M3-DRAFT-20261109.md section B1.
//
// The rows seed an accepted kill-mission record and a real dungeon instance (the fixture shape of
// missionMiningHoldHandIn.test.js), plus a native wreck scoped to that instance, and run the real
// evaluateMissionProgress / wreck-loot / completeMission paths.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("dungeonAuthority")
    ? false
    : reference.reason || "dungeonAuthority reference table absent",
};

const config = require("../src/config");
const character = require("../src/services/character/characterState");
const runtime = require("../src/services/agent/agentMissionRuntime");
const missionState = require("../src/services/agent/missionRuntimeState");
const itemStore = require("../src/services/inventory/itemStore");
const sessionRegistry = require("../src/services/chat/sessionRegistry");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const wreckStore = require("../src/space/npc/nativeNpcStore");
const wreckService = require("../src/space/npc/nativeNpcWreckService");

const STATION_ID = 60003925;
const SYSTEM_ID = 30001363;
const AGENT_ID = 3990402;
const TEMPLATE_ID = "client-dungeon:1940"; // a real mission template without a fetch objective
const OBJECTIVE_TYPE = 34; // Tritanium stands in for the named objective item
const AGENT = Object.freeze({
  agentID: AGENT_ID, agentTypeID: 2, divisionID: 22, level: 1, corporationID: 1000035,
  factionID: 500001, stationID: STATION_ID, solarSystemID: SYSTEM_ID, isInSpace: false,
  missionKind: "encounter",
});
const { CARGO_HOLD } = itemStore.ITEM_FLAGS;

// Same reason as missionMiningHoldHandIn.test.js (issue #419): freeze Date, not timers.
test.before(() => test.mock.timers.enable({ apis: ["Date"], now: Date.now() }));
test.after(() => test.mock.timers.reset());

let nextCharacterID = 140402001;
let nextSequence = 1;
let nextWreckID = 980402000001;

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Wreck drop ${characterID}`, corporationID: 1000009,
    homeStationID: STATION_ID, cloneStationID: STATION_ID, stationID: STATION_ID, solarSystemID: SYSTEM_ID,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function seedKillMission(characterID, { quantity = 1, contentID = 940202 } = {}) {
  const instance = dungeonRuntime.createInstance({
    templateID: TEMPLATE_ID, solarSystemID: SYSTEM_ID, siteOrigin: "agentMission",
    siteKey: `test-m1:${characterID}`, position: { x: 1, y: 2, z: 3 },
  });
  dungeonRuntime.markInstanceObjectiveSatisfied(instance.instanceID);
  const record = {
    missionSequence: nextSequence++, agentID: AGENT_ID, contentID,
    missionTemplateID: "test-m1-encounter", missionKind: "encounter",
    missionTypeLabel: "UI/Agents/MissionTypes/Encounter",
    runtimeStatus: "accepted", placeholder: false, objectiveMode: "dungeon",
    offeredAtFileTime: missionState.currentFileTimeString(),
    lastUpdatedAtMs: Date.now(),
    acceptedAtFileTime: missionState.currentFileTimeString(),
    expiresAtFileTime: missionState.futureFileTimeString(24 * 60 * 60 * 1000),
    dungeonTemplateID: TEMPLATE_ID,
    dungeonInstanceID: instance.instanceID,
    cargo: { typeID: OBJECTIVE_TYPE, quantity, volume: 0.01, granted: false },
    pickupLocation: null,
    dropoffLocation: { locationID: STATION_ID, locationType: "station", solarsystemID: SYSTEM_ID },
    rewards: { isk: 1000, bonusIsk: 0, loyaltyPoints: 0, itemRewards: [], bonusItemRewards: [] },
  };
  missionState.mutateCharacterState(characterID, (characterState) => {
    characterState.missionsByAgentID[String(AGENT_ID)] = record;
    return null;
  });
  return instance.instanceID;
}

// A durable native wreck of the site, as the destruction path leaves it (owner = mission owner).
function seedWreck(characterID, instanceID, { createdAtMs = Date.now(), ownerID = characterID } = {}) {
  const wreckID = nextWreckID++;
  assert.equal(wreckStore.upsertNativeWreck({
    wreckID, sourceEntityID: wreckID - 1000, systemID: SYSTEM_ID, typeID: 26557, groupID: 186, categoryID: 2,
    itemName: "Wreck", sourceTypeID: 587, ownerID, lootRightCorpID: 1000009, lootAbandoned: false,
    createdAtMs, expiresAtMs: createdAtMs + 7200000, position: { x: 1, y: 2, z: 3 },
    conditionState: { armorDamage: 0 }, dunRotation: [1, 0, 0], transient: false,
    dungeonSiteInstanceID: instanceID,
  }).success, true);
  return wreckID;
}

function ship(characterID) {
  const activeShip = itemStore.getActiveShipItem(characterID);
  assert.ok(activeShip && activeShip.itemID > 0, "test pilot has an active ship");
  return activeShip;
}

function cargoQuantity(characterID, typeID = OBJECTIVE_TYPE) {
  return itemStore.listContainerItems(characterID, ship(characterID).itemID, CARGO_HOLD)
    .filter((item) => Number(item.typeID) === typeID)
    .reduce((sum, item) => sum + Number(item.stacksize ?? item.quantity ?? 1), 0);
}

function objectiveRows(wreckID) {
  return wreckStore.listNativeWreckItemsForWreck(wreckID)
    .filter((row) => Number(row.typeID) === OBJECTIVE_TYPE);
}

function sync(characterID) {
  const record = runtime.getMissionRecord(characterID, AGENT_ID);
  return runtime.syncMissionRecordForDungeonInstance(record.dungeonInstanceID,
    { characterID, agentID: AGENT_ID, notifyTracker: false });
}

function loot(characterID, wreckID, row) {
  const result = wreckService.transferNativeWreckItemToCharacterLocation({
    characterID, wreckID, wreckItemID: row.wreckItemID,
    destinationLocationID: ship(characterID).itemID, destinationFlagID: CARGO_HOLD,
  });
  assert.equal(result.success, true, JSON.stringify(result));
}

test("B1-1: after the last kill the objective item is in that wreck, owned by the pilot, and not in the cargo hold", needsReference, () => {
  const characterID = newCharacter();
  const instanceID = seedKillMission(characterID);
  const older = seedWreck(characterID, instanceID, { createdAtMs: Date.now() - 60000 });
  const last = seedWreck(characterID, instanceID);
  const otherSite = seedWreck(characterID, instanceID + 999999);
  const record = sync(characterID);
  assert.equal(objectiveRows(last).length, 1, "item placed in the newest wreck of the site");
  assert.equal(Number(objectiveRows(last)[0].quantity), 1);
  assert.equal(Number(objectiveRows(last)[0].ownerID), characterID, "the wreck item belongs to the mission owner");
  assert.equal(objectiveRows(older).length, 0);
  assert.equal(objectiveRows(otherSite).length, 0, "another site's wreck is never used");
  assert.equal(cargoQuantity(characterID), 0, "no straight cargo grant");
  assert.equal(record.cargo.granted, true);
  assert.equal(Number(record.cargo.placedInWreckID), last);
  assert.equal(record.objectiveCompleted, false, "not complete until the item is brought back");
});

test("B1-2: loot the item from the wreck, hand it in at the agent: complete, item consumed once", needsReference, async () => {
  const characterID = newCharacter();
  const instanceID = seedKillMission(characterID);
  const wreckID = seedWreck(characterID, instanceID);
  sync(characterID);
  const [row] = objectiveRows(wreckID);
  loot(characterID, wreckID, row);
  assert.equal(cargoQuantity(characterID), 1, "looted into the cargo hold");
  assert.equal(objectiveRows(wreckID).length, 0, "the wreck no longer holds it");
  const session = { characterID, stationid: STATION_ID, socket: { destroyed: false }, sendNotification() {} };
  sessionRegistry.register(session);
  try {
    const progress = sync(characterID);
    assert.equal(progress.objectiveCompleted, true);
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, true, JSON.stringify(done));
  } finally {
    sessionRegistry.unregister(session);
  }
  assert.equal(cargoQuantity(characterID), 0, "consumed once");
  assert.equal(runtime.getMissionRecord(characterID, AGENT_ID), null, "mission closed");
});

test("B1-3: repeated syncs and evaluations never place a second item", needsReference, () => {
  const characterID = newCharacter();
  const instanceID = seedKillMission(characterID);
  const wreckID = seedWreck(characterID, instanceID);
  sync(characterID);
  sync(characterID);
  // An evaluation of the pre-placement record (a stale copy that never saw the placement) must
  // still find the item already in the wreck rather than drop another.
  const stale = { ...runtime.getMissionRecord(characterID, AGENT_ID) };
  stale.cargo = { typeID: OBJECTIVE_TYPE, quantity: 1, volume: 0.01, granted: false };
  runtime.evaluateMissionProgress(characterID, stale);
  sync(characterID);
  assert.equal(objectiveRows(wreckID).length, 1, "exactly one item in the wreck");
  assert.equal(cargoQuantity(characterID), 0);
});

test("B1-4: wreck gone before looting: the next sync re-grants once to the cargo hold; later syncs add nothing", needsReference, () => {
  const characterID = newCharacter();
  const instanceID = seedKillMission(characterID);
  const wreckID = seedWreck(characterID, instanceID);
  sync(characterID);
  assert.equal(objectiveRows(wreckID).length, 1);
  assert.equal(wreckStore.removeNativeWreckCascade(wreckID).success, true, "wreck despawns with the item");
  const record = sync(characterID);
  assert.equal(cargoQuantity(characterID), 1, "re-granted once into the cargo hold");
  assert.ok(record.cargo.regrantedAtMs > 0);
  // The pilot jettisons it: still no third copy.
  const [stack] = itemStore.listContainerItems(characterID, ship(characterID).itemID, CARGO_HOLD)
    .filter((item) => Number(item.typeID) === OBJECTIVE_TYPE);
  assert.equal(itemStore.removeInventoryItem(stack.itemID, { removeContents: true }).success, true);
  sync(characterID);
  sync(characterID);
  assert.equal(cargoQuantity(characterID), 0, "at most one re-grant per mission");
});

test("B1-5: item looted, then lost with the ship's cargo, and the wreck gone: no re-grant (EVE rule)", needsReference, () => {
  const characterID = newCharacter();
  const instanceID = seedKillMission(characterID);
  const wreckID = seedWreck(characterID, instanceID);
  sync(characterID);
  const [row] = objectiveRows(wreckID);
  // No mission sync runs between the loot, the loss and the wreck despawn.
  loot(characterID, wreckID, row);
  const [stack] = itemStore.listContainerItems(characterID, ship(characterID).itemID, CARGO_HOLD)
    .filter((item) => Number(item.typeID) === OBJECTIVE_TYPE);
  assert.equal(itemStore.removeInventoryItem(stack.itemID, { removeContents: true }).success, true);
  assert.equal(wreckStore.removeNativeWreckCascade(wreckID).success, true);
  const record = sync(characterID);
  assert.equal(cargoQuantity(characterID), 0, "a looted item is the pilot's; no re-grant");
  assert.ok(record.cargo.lootedAtMs > 0, "the loot was recorded");
  assert.equal(record.cargo.regrantedAtMs || 0, 0);
});

test("B1-4b: no owned wreck of the site at completion falls back to the cargo grant", needsReference, () => {
  const characterID = newCharacter();
  const instanceID = seedKillMission(characterID);
  const foreign = seedWreck(characterID, instanceID, { ownerID: characterID + 500000 });
  const record = sync(characterID);
  assert.equal(objectiveRows(foreign).length, 0, "another pilot's wreck is never used");
  assert.equal(cargoQuantity(characterID), 1, "today's cargo grant");
  assert.equal(record.cargo.granted, true);
  assert.equal(record.cargo.placedInWreckID || 0, 0);
});

test("B1-7: the placed wreck item is a durable row of a durable wreck (survives a restart like loot)", needsReference, () => {
  const characterID = newCharacter();
  const instanceID = seedKillMission(characterID);
  const wreckID = seedWreck(characterID, instanceID);
  sync(characterID);
  const [row] = objectiveRows(wreckID);
  assert.equal(row.transient, false, "same persistence as the wreck's rolled loot");
  assert.equal(Number(row.locationID), wreckID);
});

// --- Port 261223.2: luStockMissionItemInWreckEnabled. On (default) = the rows above. Off = stock's cargo grant.
// A mission begun in one position is finished in the other, and no order of events gives the item twice.
function withStockItemInWreck(value, run) {
  const before = config.luStockMissionItemInWreckEnabled;
  config.luStockMissionItemInWreckEnabled = value;
  try { return run(); } finally { config.luStockMissionItemInWreckEnabled = before; }
}

async function handIn(characterID) {
  const session = { characterID, stationid: STATION_ID, socket: { destroyed: false }, sendNotification() {} };
  sessionRegistry.register(session);
  try {
    assert.equal(sync(characterID).objectiveCompleted, true);
    const done = await runtime.completeMission(characterID, AGENT);
    assert.equal(done.success, true, JSON.stringify(done));
  } finally {
    sessionRegistry.unregister(session);
  }
  assert.equal(runtime.getMissionRecord(characterID, AGENT_ID), null, "mission closed");
}

test("switch: ships ON (as LU 1.0.2) until the owner answers", () => {
  const row = require("../src/config/schema/xeve").find((entry) => entry.key === "luStockMissionItemInWreckEnabled");
  assert.ok(row, "the key is declared");
  assert.equal(row.defaultValue, true);
  assert.equal(config.luStockMissionItemInWreckEnabled, true);
});

test("switch off: a stock mission's item goes into the cargo hold once, the wreck stays without it", needsReference, () => {
  const characterID = newCharacter();
  const wreckID = seedWreck(characterID, seedKillMission(characterID));
  withStockItemInWreck(false, () => {
    const record = sync(characterID);
    sync(characterID);
    assert.equal(cargoQuantity(characterID), 1, "stock's grant, once");
    assert.equal(objectiveRows(wreckID).length, 0);
    assert.equal(record.cargo.granted, true);
    assert.equal(record.cargo.placedInWreckID || 0, 0);
  });
});

test("switch off: an LU mission still puts its item in the wreck", needsReference, () => {
  const characterID = newCharacter();
  const wreckID = seedWreck(characterID, seedKillMission(characterID, { contentID: 910000001 }));
  withStockItemInWreck(false, () => sync(characterID));
  assert.equal(objectiveRows(wreckID).length, 1);
  assert.equal(cargoQuantity(characterID), 0);
});

test("on -> off: the item already in the wreck is looted and handed in, no second one comes", needsReference, async () => {
  const characterID = newCharacter();
  const wreckID = seedWreck(characterID, seedKillMission(characterID));
  sync(characterID);
  withStockItemInWreck(false, () => {
    sync(characterID);
    assert.equal(cargoQuantity(characterID), 0, "turning the switch grants nothing");
    loot(characterID, wreckID, objectiveRows(wreckID)[0]);
    sync(characterID);
    assert.equal(cargoQuantity(characterID), 1);
  });
  await handIn(characterID);
  assert.equal(cargoQuantity(characterID), 0, "consumed, nothing left over");
});

test("on -> off, wreck gone unlooted: the item still comes once, into the cargo hold", needsReference, () => {
  const characterID = newCharacter();
  const wreckID = seedWreck(characterID, seedKillMission(characterID));
  sync(characterID);
  assert.equal(wreckStore.removeNativeWreckCascade(wreckID).success, true);
  withStockItemInWreck(false, () => { sync(characterID); sync(characterID); });
  assert.equal(cargoQuantity(characterID), 1);
});

test("off -> on: the item already in the cargo hold is handed in, none is put in the wreck", needsReference, async () => {
  const characterID = newCharacter();
  const wreckID = seedWreck(characterID, seedKillMission(characterID));
  withStockItemInWreck(false, () => sync(characterID));
  sync(characterID);
  assert.equal(objectiveRows(wreckID).length, 0, "no wreck item for a mission that was granted to cargo");
  assert.equal(cargoQuantity(characterID), 1);
  await handIn(characterID);
  assert.equal(cargoQuantity(characterID), 0);
});

test("crash between the two saves, then on -> off: the item in the wreck is adopted, no cargo grant beside it", needsReference, () => {
  const characterID = newCharacter();
  const wreckID = seedWreck(characterID, seedKillMission(characterID));
  sync(characterID);
  // The wreck row reached the disk, the mission's save did not: the mission comes back as it was before.
  missionState.mutateCharacterState(characterID, (characterState) => {
    characterState.missionsByAgentID[String(AGENT_ID)].cargo =
      { typeID: OBJECTIVE_TYPE, quantity: 1, volume: 0.01, granted: false };
    return null;
  });
  const record = withStockItemInWreck(false, () => sync(characterID));
  assert.equal(cargoQuantity(characterID), 0, "no second item");
  assert.equal(objectiveRows(wreckID).length, 1);
  assert.equal(Number(record.cargo.placedInWreckID), wreckID, "adopted: a later loss of the wreck re-grants it");
});
