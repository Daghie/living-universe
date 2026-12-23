"use strict";

require("./helpers/testEnv")({ livingEconomy: true, testWorld: true, durableFenceQueue: true });

// C31: corp miners and moon belts with the LIVE save setting (queued fences). A visit
// leaves the belt's rocks marked "save pending" until a later visit, so the ranking must
// not wait for that mark to go, or no miner ever makes that later visit.

// The moon clock can be moved on: set up before any product module.
const realNow = Date.now;
let aheadMs = 0;
Date.now = () => realNow() + aheadMs;

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const linked = require("./helpers/referenceData").linkWorldData();
if (linked.available) {
  fs.cpSync(path.join(__dirname, "../../_local/gameStore/data/clientTypeLists"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "clientTypeLists"), { recursive: true });
}

const SAISIO = 30000146; // high-sec
const MAILA = 30000162; // low-sec: rare first whatever the ore is worth
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function load(SYSTEM = MAILA, band = "lowsec") {
  assert.equal(linked.available, true, linked.reason);
  const mining = require("../src/services/mining/miningRuntimeState");
  const moon = require("../src/_secondary/moonBeltPolicy");
  const worldData = require("../src/space/worldData");
  const store = require("../src/gameStore");
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const wiring = require("../src/_secondary/playerCorporations/wiring");
  const idOf = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName;
  const belts = worldData.getAsteroidBeltsForSystem(SYSTEM).map((belt) => Number(belt.itemID));
  const moonBelts = belts.filter((beltID) => moon.occupied(beltID, band));
  const plainBelt = belts.find((beltID) => !moon.occupied(beltID, band));
  assert.ok(moonBelts.length > 0 && plainBelt, "belts with and without a moon deposit");

  // The store finishes its save, as it does on a live server between two windows.
  const saved = async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await store.waitForTableFlush("miningRuntimeState");
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  const visit = async (beltID) => {
    assert.equal(mining.ensurePersistedAsteroidBaselines(SYSTEM, { beltIDs: [beltID] }).success, true);
    await saved();
  };
  const moonRows = () => Object.values(mining.readPersistedSystemEntities(SYSTEM))
    .filter((row) => row.resourceSource === "moon-belt");
  // A new corp miner brain (nothing learned yet) sends one miner a few times, three new
  // belt summaries a plan, until every belt of the system is known.
  const planUntilKnown = async (nowMs) => {
    const idle = wiring.buildIdleMining({ engine: { itemTypeRegistry: registry, worldData }, getScene: () => null });
    let plan = null;
    for (let round = 0; round < Math.ceil(belts.length / 3); round += 1) {
      plan = idle.plan({ corporationID: 98000001, homeSystemID: SYSTEM, jumpRange: 0, preferBeltID: plainBelt,
        shipTypeID: idOf("Retriever"), modules: [{ typeID: idOf("Strip Miner I"), quantity: 2 }],
        pilotSkills: [{ typeID: 3386, level: 4 }, { typeID: 3410, level: 3 }],
        windowMs: 30 * MIN, spread: 0, random: () => 0.5, nowMs });
      await saved();
    }
    return plan;
  };
  const moonAllocations = (plan) => plan.data.allocations.filter((entry) => moon.ore(entry.yieldTypeID));
  return { SYSTEM, mining, moon, moonBelts, plainBelt, saved, visit, moonRows, planUntilKnown, moonAllocations };
}

test("C31 a second miner goes to a moon belt somebody visited before", async () => {
  const { SYSTEM, mining, moonBelts, visit, moonRows, planUntilKnown, moonAllocations } = load();
  for (const beltID of moonBelts) await visit(beltID);
  assert.ok(moonRows().every((row) => !mining.isMoonRockAvailable(SYSTEM, row)),
    "precondition: with queued saves a visited moon belt stays marked until the next visit");

  const plan = await planUntilKnown(Date.now());
  assert.equal(plan.success, true);
  assert.ok(moonBelts.includes(plan.data.beltID), `took belt ${plan.data.beltID}, not a moon belt`);
  assert.ok(moonAllocations(plan).length > 0, "mines the moon ore");
});

test("C31 a mined-out moon belt is taken again after its daily renewal", async () => {
  const { SYSTEM, mining, moonBelts, plainBelt, saved, visit, moonRows, planUntilKnown, moonAllocations } = load();
  for (const beltID of moonBelts) { await visit(beltID); await visit(beltID); }
  for (const beltID of moonBelts) {
    const rocks = moonRows().filter((row) => row.beltID === beltID && row.remainingQuantity > 0);
    if (rocks.length === 0) continue;
    const batch = () => mining.applyPersistedMiningBatch({ transactionID: `r:${beltID}`, eventID: "r", systemID: SYSTEM, beltID,
      allocations: rocks.map((row) => ({ entityID: row.entityID, requestedQuantity: row.remainingQuantity })) },
    { nowMs: Date.now(), isSystemSceneLoaded: () => false });
    let done = batch();
    for (let attempt = 0; !done.success && attempt < 20; attempt += 1) { await saved(); done = batch(); }
    assert.equal(done.success, true, done.errorMsg);
    await saved();
  }
  assert.ok(moonRows().every((row) => row.remainingQuantity === 0), "precondition: mined out");
  const empty = await planUntilKnown(Date.now());
  assert.equal(empty.data.beltID, plainBelt, "mined out: the home belt");
  const oldIDs = new Set(moonRows().map((row) => row.entityID));

  aheadMs = 25 * HOUR;
  // The first look at a renewed belt makes its new rocks; their save is still under way.
  await planUntilKnown(Date.now());
  aheadMs += 2 * HOUR;
  const plan = await planUntilKnown(Date.now());
  assert.equal(plan.success, true);
  assert.ok(moonBelts.includes(plan.data.beltID), `took belt ${plan.data.beltID}, not a renewed moon belt`);
  assert.ok(moonAllocations(plan).length > 0, "mines the new moon ore");
  assert.ok(moonAllocations(plan).every((entry) => !oldIDs.has(entry.entityID)), "rocks of the new generation");
});

// The server's own wiring: real security, real moon rocks, real prices.
test("C31 high-sec: a visited moon belt of cheap ore does not pull a miner from the plain belt", async () => {
  const { moonBelts, plainBelt, visit, planUntilKnown, moonAllocations } = load(SAISIO, "highsec");
  for (const beltID of moonBelts) await visit(beltID);
  const plan = await planUntilKnown(Date.now());
  assert.equal(plan.success, true);
  assert.equal(plan.data.beltID, plainBelt, "the belt the miner works otherwise");
  assert.equal(moonAllocations(plan).length, 0);
});
