"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// MINING-REACH r2 (r1 section 4): a player-corporation miner is gated like a faction pilot.
// A hull without a deep-core module skips a Mercoxit-only site and plans another ore; a fit
// whose crystal cannot hold the target ore loads the same grade's crystal; the corp off-grid
// service is built with oreGate and crystalForOre; the planned ore rows are conserved on commit.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const MERCOXIT = 11396, VELDSPAR = 1230;
const SYSTEM = 1, SITE_A = 700, SITE_B = 800, BELT = 11;
const MIN = 60 * 1000;

function rock(itemID, typeID, quantity = 10_000) {
  return { itemID, yieldTypeID: typeID, yieldKind: "ore", unitVolume: 0.1,
    miningRemainingQuantity: quantity, remainingQuantity: quantity };
}
function site(siteID, typeID) {
  return { anchor: { itemID: siteID, signalTrackerAnomalySite: true, signalTrackerAnomalySiteFamily: "ore",
    signalTrackerSiteTemplateID: "dungeon:test:ore-anomaly" },
  instanceID: siteID + 1_000_000, defendersPresent: false, rocks: [rock(siteID + 500_000, typeID)] };
}
function world({ sites = [], beltOre = {} } = {}) {
  const rows = { [SYSTEM]: {} };
  for (const [entityID, row] of Object.entries(beltOre)) rows[SYSTEM][entityID] = { ...row, beltID: BELT };
  const counts = { seeded: [], listed: [] };
  const offGrid = {
    buildOffGridYieldSnapshots: () => [{ miningAmountM3: 100 }],
    // The gate's own answer: a hull with no deep-core module cannot mine Mercoxit.
    compatible: (_snapshot, state) => Number(state.yieldTypeID) !== MERCOXIT,
    listOffGridMineables: ({ systemID, beltID }) => {
      counts.listed.push(`${systemID}:${beltID}`);
      return Object.values(rows[systemID] || {}).filter(row => row.beltID === beltID && row.remainingQuantity > 0);
    },
    runOffGridMiningCycles: ({ mineables }) => ({
      cyclesRun: 1, stopReason: "elapsed",
      allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 5, transferredQuantity: 5,
        yieldTypeID: mineables[0].yieldTypeID, unitVolume: 0.1 }],
    }),
  };
  const miningState = {
    readPersistedSystemEntities: systemID => rows[systemID] || {},
    ensurePersistedAsteroidBaselines: () => ({ success: true, data: { seededCount: 0 } }),
    applyPersistedMiningBatch: request => ({ success: true,
      data: { results: request.allocations.map(entry => {
        const row = rows[SYSTEM][String(entry.entityID)];
        row.remainingQuantity -= entry.requestedQuantity;
        return { entityID: entry.entityID, acceptedQuantity: entry.requestedQuantity };
      }) } }),
  };
  const oreAnomalies = require("../src/_secondary/playerCorporations/mining/oreAnomalySites").createOreAnomalySites({
    listSites: () => sites,
    seedSite: (systemID, chosen) => {
      counts.seeded.push(`${systemID}:${chosen.anchor.itemID}`);
      for (const entry of chosen.rocks) rows[systemID][String(entry.itemID)] = { ...entry,
        entityID: entry.itemID, beltID: chosen.anchor.itemID, remainingQuantity: entry.miningRemainingQuantity };
    },
    percent: () => 100,
    isHomeBackup: () => false,
  });
  const idle = require("../src/_secondary/playerCorporations/playerCorpIdleMining").createIdleMining({
    offGrid, miningState,
    belts: () => [{ itemID: BELT }], neighbours: () => [], getScene: () => null,
    skillMap: () => new Map(), holdCapacityM3: () => 5000, oreAnomalies,
  });
  return { idle, counts, rows };
}
const request = (extra = {}) => ({ homeSystemID: SYSTEM, shipTypeID: 32880,
  modules: [{ typeID: 483, quantity: 1 }], windowMs: 60 * MIN, nowMs: 1_000_000, spread: 1,
  random: () => 0.5, ...extra });

test("a Mercoxit-only anomaly is skipped and another ore is planned; with nothing compatible the answer is NO_ORE_IN_RANGE", () => {
  const w = world({ sites: [site(SITE_A, MERCOXIT), site(SITE_B, VELDSPAR)] });
  const planned = w.idle.plan(request());
  assert.equal(planned.success, true, planned.errorMsg);
  assert.equal(planned.data.siteID, SITE_B, "the Veldspar site, not the Mercoxit site");
  assert.deepEqual(planned.data.allocations.map(entry => entry.yieldTypeID), [VELDSPAR]);
  const blocked = world({ sites: [site(SITE_A, MERCOXIT)] });
  const refused = blocked.idle.plan(request());
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "NO_ORE_IN_RANGE", "a member who cannot mine it stays idle");
});

test("the planned ore rows are conserved on commit: every requested unit depletes exactly one unit", () => {
  const w = world({ sites: [site(SITE_B, VELDSPAR)] });
  const planned = w.idle.plan(request());
  const before = w.rows[SYSTEM][String(SITE_B + 500_000)].remainingQuantity;
  const committed = w.idle.commit({ ...planned.data, key: "corp-deep-core", characterID: 7 }, 1_000_000);
  assert.equal(committed.success, true, committed.errorMsg);
  const held = committed.data.ore.reduce((sum, row) => sum + row.quantity, 0);
  const requested = planned.data.allocations.reduce((sum, row) => sum + row.requestedQuantity, 0);
  assert.equal(held, requested, "every requested unit reaches the hold");
  assert.equal(w.rows[SYSTEM][String(SITE_B + 500_000)].remainingQuantity, before - requested,
    "and the rock row loses exactly those units, no second debit");
});

test("the corp off-grid service is built with the ore gate and the crystal chooser", () => {
  const source = fs.readFileSync(path.join(__dirname,
    "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  assert.match(source, /oreGate:[^]*deepCoreOreGate[^]*mayMine/,
    "buildIdleMining passes oreGate = getDeepCoreOreGate().mayMine");
  assert.match(source, /crystalForOre:[^]*miningCrystalForOre/,
    "buildIdleMining passes the same crystal chooser faction pilots get");
});

// World lane: the real crystal chooser on a Simple-crystal hull pointed at Bistot.
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;
// The crystal rule reads the client type lists: copy the small read-only table into the
// isolated test store before its first read (as miningCrystalForOre.test.js does).
if (linked.available) {
  fs.cpSync(path.join(__dirname, "../../_local/gameStore/data/clientTypeLists"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "clientTypeLists"), { recursive: true });
}
const id = name => require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName(name);
test("a Simple-crystal hull pointed at Bistot loads the Complex crystal, so the rock is compatible", { skip }, () => {
  const service = require("../src/services/mining/miningOffGridCycle").createMiningOffGridCycleService({
    buildMiningModuleSnapshot: require("../src/services/mining/miningDogma").buildMiningModuleSnapshot,
    resolveItemByTypeID: typeID => require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID),
    crystalForOre: require("../src/_secondary/miningCrystalForOre").getMiningCrystalForOre(),
  });
  const snapshots = service.buildOffGridModuleSnapshots({
    shipTypeID: id("Retriever"),
    modules: [{ typeID: id("Modulated Strip Miner II"), quantity: 1 }],
    // A charge binds to its module by moduleTypeIDs/moduleFlagIDs (miningOffGridCycle.js:131-136);
    // without the binding the snapshot has no charge and never carries crystalForOre.
    charges: [{ typeID: id("Simple Asteroid Mining Crystal Type A II"), quantityPerModule: 1,
      moduleTypeIDs: [id("Modulated Strip Miner II")] }],
    resourceFamily: "ore",
  });
  const crystal = snapshots.find(snapshot => typeof snapshot.crystalForOre === "function");
  assert.ok(crystal, "the crystal module carries the chooser");
  const bistot = { yieldTypeID: id("Bistot"), yieldKind: "ore", remainingQuantity: 10_000 };
  assert.equal(service.compatible(crystal, bistot), true,
    "the Simple crystal cannot hold Bistot; the same-grade Complex crystal is loaded instead");
});
