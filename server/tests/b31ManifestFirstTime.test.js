"use strict";

// R22 finding (24 Nov): a flight reuses its manifest until depositedAtMs is set and each completion re-stamped completedAtMs, so the cycle time the deposit
// carries (and the custody guard compares) could move PAST the same cargo's own receipt: a same-cargo re-delivery was judged 'stale' and salted (a second
// credit). Fix (a): the FIRST completion time is kept (firstCompletedAtMs) and is the cycle time. Red on 58a2d90df (module has no stampCompleted/cycleTime;
// the deposit takes completedAtMs).
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

let api = null;
try { api = require("../src/_secondary/miningCycleFloor"); } catch (_error) { /* RED by the assert below */ }
const need = () => { assert.ok(api && typeof api.stampCompleted === "function" && typeof api.cycleTime === "function", "miningCycleFloor.stampCompleted/cycleTime exist"); return api; };

test("(a) the first completion time is kept: re-stamping moves completedAtMs only; manifests saved before the field keep their existing time as the first", () => {
  const manifest = { completedAtMs: 0 };
  need().stampCompleted(manifest, 500);
  need().stampCompleted(manifest, 3000);
  assert.equal(manifest.firstCompletedAtMs, 500);
  assert.equal(manifest.completedAtMs, 3000, "completedAtMs keeps its old meaning (latest completion)");
  manifest.completedAtMs = 0; // a re-opened manifest (livingUniverseRuntime resume) re-completes later
  need().stampCompleted(manifest, 9000);
  assert.equal(manifest.firstCompletedAtMs, 500, "never overwritten");
  const legacy = { completedAtMs: 700 }; // saved before the field existed
  need().stampCompleted(legacy, 4000);
  assert.equal(legacy.firstCompletedAtMs, 700, "initialised from the existing completion, not from the re-stamp");
});

test("(a2) cycleTime prefers the first completion, falls back to completedAtMs, else 0", () => {
  assert.equal(need().cycleTime({ firstCompletedAtMs: 500, completedAtMs: 3000 }), 500);
  assert.equal(need().cycleTime({ completedAtMs: 3000 }), 3000);
  assert.equal(need().cycleTime({}), 0);
  assert.equal(need().cycleTime(null), 0);
});

test("(b) through the real custody guard: a same-cargo re-delivery of a RE-STAMPED manifest is ADOPTED, a genuinely newer cycle still SALTS once", () => {
  const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
  const { createFactionEconomy } = require("../src/space/npc/ambientTraffic/livingFactionEconomy");
  const EMPLOYER = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => !row.pirate);
  const cache = new Map();
  const resources = createFactionResources({
    read: id => {
      if (cache.has(id)) return structuredClone(cache.get(id));
      const children = [...cache].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { cache.set(id, structuredClone(value)); return true; }, remove: id => cache.delete(id), flush: () => {}, authorize: () => true });
  const port = createFactionEconomy({ ledger: { factionResources: resources, factionAccess: {} }, catalog: { STATIONS: [] }, getStockRow: () => ({}), adjustStock: () => ({ success: true }) });
  const details = (qty, manifest) => ({ station: { stationID: 60003925 }, corporationID: EMPLOYER.corporationID, good: { typeID: 34, priceAnchor: 5 },
    deltaQuantity: qty, adjustmentID: "LEM-f:mining:1:000001:ore:34", reason: "t", nowMs: 1000, cycleCompletedAtMs: need().cycleTime(manifest) });
  // the cycle first completed at 500; the credit landed at 1000; the manifest was re-stamped at 3000 by a later completion
  const restamped = { firstCompletedAtMs: 500, completedAtMs: 3000 };
  assert.equal(port.adjustStock(details(5, { firstCompletedAtMs: 500, completedAtMs: 500 })).success, true);
  const again = port.adjustStock(details(6, restamped));
  assert.equal(again.collisionAdopted, true, "judged by the FIRST completion (500 <= 1000): the same cargo, adopted");
  assert.equal(again.staleReceipt, undefined);
  // a genuinely newer cycle under a reused ID: its own first completion is after the stored credit
  const newer = port.adjustStock(details(6, { firstCompletedAtMs: 2000, completedAtMs: 2000 }));
  assert.equal(newer.staleReceipt, true, "salts once (the existing collision-epoch path)");
  assert.equal(resources.available(EMPLOYER.factionID, 34, 60003925), 5, "nothing credited by either call");
});

test("(c) runtime: a deposit created from a re-stamped manifest carries the FIRST completion time", () => {
  const ambient = "../src/space/npc/ambientTraffic/";
  const runtime = require(path.join(__dirname, ambient + "livingEconomyRuntime")).createLivingEconomyRuntime();
  const stateStore = require(path.join(__dirname, ambient + "livingEconomyState"));
  const catalog = require(path.join(__dirname, ambient + "livingEconomyCatalog"));
  const state = stateStore.buildDefaultState();
  runtime._testing.setRuntimeStateForTest(state);
  const T = 1_787_600_000_001;
  const destination = catalog.STATIONS.find(station => station.stationID === 60000880);
  const flight = { family: "miner", flightID: "ft-flight", phase: "docked", homeCorporationID: 98190101, homeFactionID: destination.factionID,
    currentSystemID: destination.systemID, missionID: "MM-ft", missionTypeID: 16_265, missionResourceFamily: "ice", missionCorporationID: destination.corporationID,
    missionFactionID: destination.factionID, missionDestinationStationID: destination.stationID, missionDestinationSystemID: destination.systemID,
    miningManifest: { cycleID: "ft-flight:mining:111:000003", cycleNumber: 3, systemID: destination.systemID, beltID: 5_400_027_810_000, resourceFamily: "ice",
      firstCompletedAtMs: T, completedAtMs: T + 5000, ore: [{ typeID: 16_265, quantity: 7, volume: 1_000 }], depositStatus: null } };
  const options = { destinationStationID: destination.stationID, destinationSystemID: destination.systemID, destinationCorporationID: destination.corporationID,
    destinationFactionID: destination.factionID, resourceFamily: "ice", requestedTypeID: 16_265, creditRawOre: true, custodyMode: "mission-destination" };
  assert.equal(runtime.notifyMiningArrival(flight, destination.stationID, T + 6000, options), true);
  assert.equal(state.miningDeposits["LEM-ft-flight:mining:111:000003"].cycleCompletedAtMs, T, "the first completion, not the re-stamp");
});

test("(pin) the five completion sites stamp through stampCompleted; the deposit and the live-manifest fallback read cycleTime", () => {
  const root = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
  const universe = fs.readFileSync(path.join(root, "livingUniverseRuntime.js"), "utf8");
  assert.equal((universe.match(/_secondary\/miningCycleFloor"\)\.stampCompleted\(manifest, nowMs\); noteBeltWorked/g) || []).length, 5);
  assert.ok(!/manifest\.completedAtMs = nowMs; noteBeltWorked/.test(universe), "no bare re-stamp left");
  const economy = fs.readFileSync(path.join(root, "livingEconomyRuntime.js"), "utf8");
  assert.match(economy, /cycleCompletedAtMs: require\("\.\.\/\.\.\/\.\.\/_secondary\/miningCycleFloor"\)\.cycleTime\(manifest\),/);
  assert.match(economy, /\? require\("\.\.\/\.\.\/\.\.\/_secondary\/miningCycleFloor"\)\.cycleTime\(open\) : 0; \}\)\(\),/);
});
