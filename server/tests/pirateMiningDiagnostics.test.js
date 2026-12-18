"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateMining } = require("../src/_secondary/pirateMining");
const { createMiningSupply } = require("../src/_secondary/pirateMiningSupply");
const diagnostics = require("../src/_secondary/pirateMiningDiagnostics");

function fixture(count = 1) {
  const state = { flights: {} };
  for (let i = 0; i < count; i++) state.flights[`miner-${i}`] = {
    flightID: `miner-${i}`, family: "miner", rung: 3, phase: "docked",
    homeFactionID: 500020, homeCorporationID: 1000157, operationalBaseStationID: 60013993,
    currentSystemID: 1, pirateMining: { resource: "ore" },
  };
  state.flights.escort = { flightID: "escort", family: "escort", phase: "docked",
    homeFactionID: 500020, currentSystemID: 1 };
  const d = { state: () => state, supplied: () => true, holdUnits: () => 0, mark() {},
    destinations: () => [{ systemID: 9, systemIDs: [1, 9] }],
    supplyTargets: () => new Map([["1000157:1", [2, 3, 4].map(systemID => ({
      systemID, systemIDs: [1, systemID], typeID: 19, requestedUnits: 300, requiresEscort: true,
    }))]]),
    site: systemID => ({ systemID, anchorID: 99 }),
    journeys: { assign(id, claim) { state.flights[id].missionJourney = claim; return { success: true }; },
      returnHome() {} },
  };
  return { state, d, read: () => diagnostics.readStatus(state.pirateMiningSupply).factions.find(f => f.factionID === 500020) };
}

test("dispatch reports missing supplied crew, missing escort, unavailable and occupied sites", () => {
  for (const [reason, setup] of [
    ["MISSING_SUPPLIED_CREW", f => { f.d.supplied = flight => flight.family !== "miner"; }],
    ["MISSING_ESCORT", f => { delete f.state.flights.escort; }],
    ["NO_ADMITTED_SITE", f => { f.d.site = systemID => systemID === 9 ? { systemID, anchorID: 99 } : null; }],
    ["SITE_OCCUPIED", f => { for (const systemID of [2, 3, 4]) f.state.flights[`busy-${systemID}`] = {
      family: "miner", phase: "duty", currentSystemID: systemID,
      miningManifest: { systemID, beltID: 99, resourceFamily: "ore" } }; }],
  ]) {
    const f = fixture(); setup(f); createPirateMining(f.d)(1000);
    assert.ok(f.read().attempts[0].blockers.includes(reason), reason);
    if (reason === "MISSING_ESCORT") assert.equal(f.state.flights["miner-0"].lowsecExpedition.supply, undefined,
      "ordinary home mining still works and does not erase the supply refusal");
  }
});

test("bounded source selection distinguishes no admitted ore from no legal path", () => {
  for (const admitted of [false, true]) {
    const f = fixture();
    f.d.supplyTargets = createMiningSupply({
      shortfalls: () => [{ factionID: 500020, mineralTypeID: 34, shortfall: 10, factoryShortfall: 10 }],
      ores: [{ typeID: 19, priceAnchor: 1 }], spawnable: () => true,
      portion: () => ({ portionSize: 100, perPortion: new Map([[34, 100]]) }),
      systems: () => admitted ? [2] : [99],
      corridor: () => ({ homeSystemIDs: [1], admitted: [{ systemID: 2 }] }), paths: () => new Map(),
    });
    createPirateMining(f.d)(1000);
    assert.deepEqual(f.read().attempts[0].blockers, [admitted ? "NO_LEGAL_PATH" : "NO_ADMITTED_SITE"]);
  }
});

test("supply/proactive trips survive restart without trip caps or duplicate launches", () => {
  const f = fixture(4);
  for (let i = 1; i < 4; i++) f.state.flights[`escort-${i}`] = { ...f.state.flights.escort, flightID: `escort-${i}` };
  f.d.supplyTargets = () => new Map([["1000157:1", [2, 3, 4, 5].map(systemID => ({
    systemID, systemIDs: [1, systemID], typeID: 19, requestedUnits: 300, requiresEscort: true,
    proactive: systemID === 2,
  }))]]);
  createPirateMining(f.d)(1000);
  // Owner decision, 14 Oct 2026: no trip caps; all four existing crews leave on this pass.
  assert.equal(f.read().total, 4);
  assert.deepEqual(f.read().rows.map(row => row.mode), ["proactive", "supply", "supply", "supply"]);
  assert.ok(f.read().attempts.every(row => !row.blockers.includes("CAP_REACHED")));
  const saved = structuredClone(f.state);
  assert.deepEqual(diagnostics.readStatus(JSON.parse(JSON.stringify(saved.pirateMiningSupply))),
    diagnostics.readStatus(saved.pirateMiningSupply));
  const read = f.read(); read.rows[0].status = "edited"; read.attempts[0].blockers.push("edited");
  assert.deepEqual(f.state, saved, "returned rows and blocker arrays are detached");
  const storage = require("../src/space/npc/ambientTraffic/livingUniverseState")._testing;
  const meta = storage.buildMetaV2(saved);
  assert.equal(meta.flights, undefined);
  const restored = storage.normalizeState(JSON.parse(JSON.stringify({ ...meta, flights: saved.flights })));
  let metaWrites = 0;
  f.d.state = () => restored;
  f.d.markMeta = () => metaWrites++;
  f.d.journeys.assign = (id, claim) => { restored.flights[id].missionJourney = claim; return { success: true }; };
  const oldTrips = Object.values(restored.flights).filter(row => row.lowsecExpedition?.supply)
    .map(row => [row.flightID, structuredClone(row.lowsecExpedition)]);
  createPirateMining(f.d)(2000);
  assert.equal(metaWrites, 1, "the new capture explicitly marks the split-storage meta row dirty");
  const restarted = diagnostics.readStatus(restored.pirateMiningSupply).factions.find(row => row.factionID === 500020);
  // Owner decision, 14 Oct 2026: no trip caps; restart preserves all four already launched trips.
  assert.equal(restarted.total, 4, "restart creates no duplicate trip or crew");
  for (const [id, trip] of oldTrips) assert.deepEqual(restored.flights[id].lowsecExpedition, trip,
    "the existing trips keep their identities and are not relaunched");
  assert.equal(new Set(restarted.rows.map(row => row.ownerID)).size, 4);
  const attempts = structuredClone(restarted.attempts);
  createPirateMining(f.d)(3000);
  const capped = diagnostics.readStatus(restored.pirateMiningSupply).factions.find(row => row.factionID === 500020);
  // Owner decision, 14 Oct 2026: no trip caps; total is bounded here by the four real crews.
  assert.equal(capped.total, 4, "a further restart preserves the four existing crews");
  assert.deepEqual(capped.attempts, attempts, "last attempts survive a pass with no ready miner");
});

test("dispatch scans a large unrelated population once; reading the bounded capture visits no flights", () => {
  const f = fixture();
  for (let i = 0; i < 5000; i++) f.state.flights[`other-${i}`] = { flightID: `other-${i}`, family: "hauler", phase: "docked" };
  let scans = 0;
  f.state.flights = new Proxy(f.state.flights, { ownKeys(target) { scans++; return Reflect.ownKeys(target); } });
  createPirateMining(f.d)(1000);
  assert.equal(scans, 1);
  const capture = f.state.pirateMiningSupply;
  Object.defineProperty(f.state, "flights", { get() { throw Error("OBSERVER_SCANNED_WORLD"); } });
  for (let i = 0; i < 9; i++) assert.equal(diagnostics.readStatus(capture).factions.length, 5);
  assert.equal(scans, 1);
});

test("capture retains at most fifty trips and two attempt modes per faction and states the overflow", () => {
  const state = {};
  const recorder = diagnostics.createDispatchDiagnostics(state, 1000);
  for (const factionID of diagnostics.FACTIONS) for (let i = 0; i < 300; i++) {
    const flight = { family: "miner", flightID: `f-${factionID}-${i}`, homeFactionID: factionID,
      homeCorporationID: 1000157, lowsecExpedition: { pirate: true, supply: true, ownerID: `op-${i}`,
        status: "mining", site: { systemID: 2 } } };
    recorder.observe(flight);
    recorder.attempt(flight, i % 2 === 0, "MISSING_ESCORT");
  }
  recorder.finish();
  const capture = diagnostics.readStatus(state.pirateMiningSupply);
  assert.ok(capture.factions.every(row => row.total === 300 && row.rows.length === 50 && row.attempts.length === 2));
});

test("the same bounded supply capture exposes rendezvous, uncapped trips and finite deposit renewal", () => {
  const state = { pirateHomeDeposits: { onlineMs: 60000, deposits: {
    full: { depositID: "full", factionID: 500020, typeID: 1230, systemID: 2, stationID: 99,
      volumeM3: 20000, originalQuantity: 200000, remainingQuantity: 100000, depletedAtOnlineMs: null, generation: 1 },
    empty: { depositID: "empty", factionID: 500020, typeID: 1230, systemID: 2, stationID: 99,
      volumeM3: 20000, originalQuantity: 200000, remainingQuantity: 0, depletedAtOnlineMs: 0, generation: 1 },
  } } };
  const recorder = diagnostics.createDispatchDiagnostics(state, 1000);
  recorder.observe({ family: "miner", flightID: "miner", homeFactionID: 500020, lowsecExpedition: {
    pirate: true, supply: true, ownerID: "meet", status: "rendezvous", rendezvousStationID: 99,
    workDurationMs: 1800000, systemIDs: [1, 2], site: { systemID: 2 },
  } });
  recorder.observe({ family: "miner", flightID: "deposit-pending", homeFactionID: 500020,
    miningManifest: { depositStatus: "pending" }, lowsecExpedition: {
      pirate: true, supply: true, ownerID: "pending", status: "complete", site: { systemID: 2 },
    } });
  recorder.finish({ work: { origins: 1, offered: 2 } });
  Object.defineProperty(state, "flights", { get() { throw Error("OBSERVER_SCANNED_WORLD"); } });
  const status = diagnostics.readStatus(state.pirateMiningSupply), faction = status.factions.find(f => f.factionID === 500020);
  // Owner decision, 14 Oct 2026: no trip caps; null explicitly denotes an absent ceiling.
  assert.equal(faction.wingLimit, null); assert.equal(status.activeWings, 2); assert.equal(status.globalWingLimit, null);
  assert.equal(faction.rows[1].status, "awaiting_deposit");
  assert.equal(faction.rows[0].rendezvousStationID, 99); assert.equal(faction.rows[0].jumps, 1);
  assert.equal(faction.deposits[0].remainingVolumeM3, 10000);
  // REPLACED 13 Oct 2026: real clock = the recorder's nowMs (1000)
  assert.equal(faction.deposits[1].renewInMs, 24 * 3600000 - 1000); assert.equal(faction.deposits[1].status, "renewing");
  faction.deposits[0].remainingVolumeM3 = 123;
  assert.equal(state.pirateMiningSupply.byFaction[500020].deposits[0].remainingVolumeM3, 10000);
});

test("an invalid deposit row is reported without suppressing pirate dispatch or the other deposits", () => {
  const f = fixture();
  f.state.pirateHomeDeposits = { onlineMs: 0, deposits: {
    "500020:0": null,
    "500020:1": { depositID: "500020:1", factionID: 500020, typeID: 1230,
      volumeM3: 20000, originalQuantity: 200000, remainingQuantity: 200000, depletedAtOnlineMs: null },
  } };
  assert.doesNotThrow(() => createPirateMining(f.d)(1000));
  assert.equal(f.read().total, 1);
  assert.equal(f.read().deposits[0].status, "unavailable");
  assert.equal(f.read().deposits[0].lastError, "INVALID_DEPOSIT_ROW");
  assert.equal(f.read().deposits[1].status, "available");
});
