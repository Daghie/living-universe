"use strict";

// b27 P4: freight courier missions (cosmetic first). A real Distribution agent at a station that LU
// faction freight leaves from offers a stock courier mission along that real route: the drop-off is
// the route's destination and the cargo is the good LU hauls there. Stock pays its usual courier
// reward; no faction money moves yet.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEconomyPort } = require("../src/_secondary/luMissions/economyPort");
const { createFreightCourier, LEVEL_CAPS } = require("../src/_secondary/luMissions/freightCourier");
const shells = require("../src/_secondary/luMissions/shells");

const CALDARI = 500001;
const CORP = 1000035;
const SOURCE = 60003925;
const DEST = 60003760;
const TRITANIUM = 34;
const COURIER_SHELL_ID = shells.SHELL_IDS.FREIGHT_COURIER;

function port({ jobs = {}, pirate = false, price = 5 } = {}) {
  return createEconomyPort({
    accounts: () => [], accountFor: () => null, creditStock: () => ({ success: true }), commit: () => {},
    jobs: () => jobs, employerOf: () => ({ factionID: CALDARI, pirate }), priceOf: () => price,
  });
}

const job = (overrides = {}) => ({ factionLogistics: true, status: "in_transit", factionID: CALDARI, corporationID: CORP,
  sourceStationID: SOURCE, destinationStationID: DEST, typeID: TRITANIUM, quantity: 100000, ...overrides });

const agent = (overrides = {}) => ({ agentID: 3001, level: 1, missionKind: "courier", stationID: SOURCE,
  factionID: CALDARI, corporationID: CORP, isInSpace: false, ...overrides });

function courier({ jobs = { j1: job() }, security = 0.9, enabled = true, volume = 0.01, price = 5, pirate = false } = {}) {
  const economy = port({ jobs, pirate, price });
  return createFreightCourier({
    economy: () => economy,
    itemVolume: () => volume,
    stationSecurity: () => security,
    settings: () => ({ enabled }),
  });
}

test("F1 routes: active faction freight jobs become source -> destination routes; pirates, idle jobs and loops are left out", () => {
  const jobs = { a: job(), b: job({ status: "delivered" }), c: job({ destinationStationID: SOURCE }),
    d: job({ factionLogistics: false }) };
  assert.deepEqual(port({ jobs }).listFreightRoutes().map((r) => [r.sourceStationID, r.destinationStationID, r.typeID]),
    [[SOURCE, DEST, TRITANIUM]]);
  assert.deepEqual(port({ jobs, pirate: true }).listFreightRoutes(), []);
});

test("F2 claims: only Distribution agents at a route source, after a sweep, and only while switched on", async () => {
  const generator = courier();
  assert.equal(generator.claims(agent()), false, "no routes before the first sweep");
  await generator.sweep(1000);
  assert.equal(generator.claims(agent()), true);
  assert.equal(generator.claims(agent({ missionKind: "research" })), false);
  assert.equal(generator.claims(agent({ stationID: DEST })), false, "no freight leaves the destination");
  assert.equal(generator.claims(agent({ factionID: 500002 })), false, "another faction's route");
  const off = courier({ enabled: false });
  await off.sweep(1000);
  assert.equal(off.claims(agent()), false);
});

test("F3 offer: the stock courier shell along the real route, cargo capped by level volume and value", async () => {
  const generator = courier();
  await generator.sweep(1000);
  const offer = generator.offer(agent(), 7, 1000);
  assert.equal(offer.missionID, COURIER_SHELL_ID);
  assert.equal(offer.missionKind, "courier");
  assert.equal(offer.luCourierDropoffStationID, DEST);
  assert.equal(offer.courierMission.objectiveTypeID, TRITANIUM);
  // L1: 450 m3 / 0.01 = 45,000 units; value cap 50,000 ISK / 5 = 10,000 units -> 10,000.
  assert.equal(offer.courierMission.objectiveQuantity, Math.min(45000, LEVEL_CAPS[1].cargoValueISK / 5));
  assert.equal(offer.missionRewards, null, "stock courier reward");
});

test("F4 levels 1-2 send pilots only to high-sec destinations", async () => {
  const low = courier({ security: 0.3 });
  await low.sweep(1000);
  assert.equal(low.claims(agent()), false);
  assert.equal(low.claims(agent({ level: 3 })), true);
});

test("F5 a good worth more than the value cap per unit is not offered", async () => {
  const pricey = courier({ price: 1e7 });
  await pricey.sweep(1000);
  assert.equal(pricey.offer(agent(), 7, 1000), null);
});

// ---- the drop-off seam through the real stock runtime ----

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") &&
    reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agent/mission reference tables absent",
};

test("F6 seam: an LU courier names its drop-off; accept puts the cargo at the pickup, delivery there completes", needsReference, async () => {
  const character = require("../src/services/character/characterState");
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const runtime = require("../src/services/agent/agentMissionRuntime");
  const itemStore = require("../src/services/inventory/itemStore");
  const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
  const real = agentAuthority.listAgentsAsBuilt().find((candidate) => candidate.missionKind === "courier" &&
    candidate.level === 1 && candidate.isInSpace !== true && candidate.stationID > 0 && candidate.agentID < 3990000);
  const dropoff = agentAuthority.listAgentsAsBuilt().find((candidate) => candidate.stationID > 0 &&
    candidate.stationID !== real.stationID).stationID;
  const framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority });
  framework.addGenerator({
    kind: "test-courier", shells: [shells.FREIGHT_COURIER_SHELL],
    claims: (candidate) => candidate.agentID === real.agentID,
    offer: () => shells.fillCourierShell(shells.FREIGHT_COURIER_SHELL,
      { typeID: TRITANIUM, quantity: 200, dropoffStationID: dropoff }),
  });
  framework.install();
  try {
    const characterID = 140000981;
    assert.equal(character.writeCharacterRecord(characterID, {
      characterID, characterName: `Freight ${characterID}`, corporationID: 1000009, homeStationID: real.stationID,
      cloneStationID: real.stationID, stationID: real.stationID, solarSystemID: real.solarSystemID, balance: 0,
      implants: [], boosters: [],
    }).success, true);
    runtime.doAgentAction(characterID, real.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    const offered = runtime.getMissionRecord(characterID, real.agentID);
    assert.equal(offered.contentID, COURIER_SHELL_ID);
    assert.equal(offered.objectiveMode, "transport");
    assert.equal(offered.dropoffLocation.locationID, dropoff, "the LU route's destination, not a random station");
    assert.equal(offered.pickupLocation.locationID, real.stationID);
    runtime.doAgentAction(characterID, real.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
    const cargo = itemStore.listContainerItems(characterID, real.stationID, HANGAR)
      .filter((item) => Number(item.typeID) === TRITANIUM);
    assert.equal(cargo.reduce((sum, item) => sum + Number(item.stacksize ?? item.quantity ?? 1), 0), 200);
    for (const item of cargo) assert.equal(itemStore.moveItemToLocation(item.itemID, dropoff, HANGAR).success, true);
    const done = await runtime.completeMission(characterID, real);
    assert.equal(done.success, true, JSON.stringify(done));
  } finally {
    framework.uninstall();
  }
});

test("F7 the service adds freight couriers only with their switch and the living economy on, after supply missions", () => {
  const config = require("../src/config");
  const service = require("../src/_secondary/luMissions/server");
  const saved = [config.luMissionsFreightCourierEnabled, config.luMissionsShortageDeliveryEnabled, config.livingEconomyEnabled];
  // b30: combat, mining and station courier missions ship ON; this row is about freight couriers only, so it pins
  // them off (restored after).
  const others = ["luMissionsCombatEnabled", "luMissionsCombatGlobalEnabled", "luMissionsMiningEnabled", "luMissionsStationCourierEnabled"];
  const savedOthers = others.map((key) => config[key]);
  try {
    for (const key of others) config[key] = false;
    config.luMissionsShortageDeliveryEnabled = true;
    config.luMissionsFreightCourierEnabled = false;
    config.livingEconomyEnabled = true;
    // +510 missions P2: the chain progress recorder is always pushed (it never offers); the exact kind lists
    // keep the same bite as the B1 P3-W fix in luMissionsShortageDelivery.test.js.
    assert.deepEqual(service._testing.buildGenerators().map((g) => g.kind), ["shortageDelivery", "luMissionChains"], "default off");
    config.luMissionsFreightCourierEnabled = true;
    assert.deepEqual(service._testing.buildGenerators().map((g) => g.kind), ["shortageDelivery", "freightCourier", "luMissionChains"]);
    config.livingEconomyEnabled = false;
    assert.deepEqual(service._testing.buildGenerators().map((g) => g.kind), ["luMissionChains"], "needs the living economy");
  } finally {
    [config.luMissionsFreightCourierEnabled, config.luMissionsShortageDeliveryEnabled, config.livingEconomyEnabled] = saved;
    others.forEach((key, i) => { config[key] = savedOthers[i]; });
  }
});
