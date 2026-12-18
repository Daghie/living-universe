"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// Each case queues its corporation-stock rows for the persistence worker; the next case's first sync fence has a fixed
// 5 s contract, so on a loaded host the worker can still be busy and the case fails FLUSH_ERROR (#704/#633). Let the
// worker finish off the game thread before the next case starts; the fence contract itself is not touched.
test.afterEach(async () => {
  if (skip) return;
  await require("../src/gameStore").waitForDirtyTableFlushes();
});

// Played bundle 14 (#330): every off-grid ore settlement kept failing, so at the 3 h limit each
// expedition miner asked to settle, failed, stayed at its belt and asked again every tick, while
// its escort went home without it. No wing came home and no order was credited.
function unsettled(t, mode) {
  const root = "../src/space/npc/ambientTraffic/";
  const adapter = require(root + "livingLowsecExpeditionRuntime"), original = adapter.createExpeditionRuntime;
  let ports; const deposits = [];
  t.mock.method(adapter, "createExpeditionRuntime", d => { ports = d; return original(d); });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    config: { miningMissionsEnabled: true },
    livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [],
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [],
      // As the economy: a record that is not closed cannot be deposited.
      notifyMiningArrival(f) {
        if (!(f.miningManifest.completedAtMs > 0)) return false;
        deposits.push((f.miningManifest.ore || []).reduce((sum, row) => sum + row.quantity, 0));
        f.miningManifest.depositStatus = "delivered"; return true; } },
  });
  let now = 1800000000000, state = universe.plan.buildPopulationPlan(5000, now);
  universe._testing.setRuntimeStateForTest(state, now);
  const stock = universe.machines.getCorporationStockLedger(); stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).deficits, 0);
  const world = require("../src/space/worldData"), space = require("../src/space/runtime");
  const oreTypeID = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Brimful Zeolites");
  const permission = require(root + "livingLowsecExpeditionPermission");
  const miner = Object.values(state.flights).find(f => f.family === "miner" && f.homeFactionID === 500003 && f.tier === "specialist");
  assert.ok(miner);
  for (const f of Object.values(state.flights)) if (f.family === "miner" && f !== miner) f.missionID = "fixture-other-work";
  // The four scenarios replay one 5000-pilot plan at one clock in one process sharing one store, so they
  // would share the flight-cycle identity `${flightID}:mining:${populationRunID}:000001`
  // (livingUniverseRuntime.js:4573-4580; populationRunID is the plan's createdAtMs) and with it the
  // virtual-mining transaction ID (livingUniverseRuntime.js:4776). Two scenarios that settle at different
  // belts of one system would then conflict in the shared receipt store (TRANSACTION_CONFLICT,
  // virtualMiningTransactions.js:209-213) and deliver nothing. In play every expedition is a distinct
  // flight or cycle, so give each scenario its own population run identity.
  state.createdAtMs += ["pending", "refused", "upgrade", "expired"].indexOf(mode) + 1;
  const candidate = universe.expeditions.listSites(oreTypeID, miner.homeCorporationID).find(row =>
    permission.plan(world, miner.homeFactionID, miner.currentSystemID, row.systemID, 32, oreTypeID)?.length > 1);
  assert.ok(candidate);
  let result;
  for (let pass = 0; pass < 100; pass++) {
    result = universe.expeditions.claim({ missionID: "native-empire-request", corporationID: miner.homeCorporationID,
      systemID: candidate.systemID, typeID: oreTypeID, requestedUnits: 100, nowMs: now + pass });
    if (result.success || result.errorMsg !== "ESCORT_ROUTE_SEARCH_PENDING") break;
  }
  assert.equal(result.success, true, result.errorMsg);
  const minerID = miner.flightID, escortID = miner.lowsecExpedition.escortFlightID, escort = state.flights[escortID];
  const step = () => {
    now += 60000;
    for (const id of [minerID, escortID]) {
      const f = state.flights[id];
      for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= now && i < 64; i++)
        require(root + "livingTerritorialPopulation").runFlight(state, f, universe.plan.getRouteDefinition(f.routeID), world,
          f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
    }
    universe.expeditions.tick(now);
  };
  const advanceUntil = (predicate, limit = 1000) => {
    for (let i = 0; !predicate() && i < limit; i++) step();
    assert.ok(predicate(), JSON.stringify(state.flights[minerID].lowsecExpedition));
  };
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "mining");
  const op = state.flights[minerID].lowsecExpedition, home = op.systemIDs[0], site = op.site.systemID;
  assert.notEqual(home, site);
  // As the played world: the off-grid settlement's durable save never lands while the wing is out.
  const storage = require(root + "livingUniverseState"), flush = storage.flushDurably;
  let saving = false;
  t.mock.method(storage, "flushDurably", options => saving || options?.queue !== true ? flush(options)
    : { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING" });
  if (mode === "refused") {
    // The miner's road home is refused once: its escort must not go home without it.
    const returnHome = ports.journeys.returnHome; let refused = false;
    t.mock.method(ports.journeys, "returnHome", (id, ...rest) => {
      if (id === minerID && !refused) { refused = true; return { success: false, errorMsg: "ROUTE_REFUSED_ONCE" }; }
      return returnHome(id, ...rest);
    });
  }
  let escortHome = null;
  if (mode === "upgrade") {
    // A saved bundle 14 world: the miner asked to cancel and stayed, its escort went home alone.
    op.cancelRequested = true;
    // As returnHome sends a rendezvous escort: back to the miner's home station.
    const sent = ports.journeys.divert(escortID, op.ownerID, { systemID: home, anchorID: op.minerHomeStationID }, now);
    assert.equal(sent.success, true, sent.errorMsg);
    escort.lowsecExpedition.status = "returning";
    for (let i = 0; i < 300 && (escort.missionJourney?.status !== "arrived" || escort.missionJourney.pending); i++) {
      now += 60000;
      for (let k = 0; escort.missionJourney && escort.nextTransitionAtMs <= now && k < 64; k++)
        require(root + "livingTerritorialPopulation").runFlight(state, escort, universe.plan.getRouteDefinition(escort.routeID), world,
          escort.nextTransitionAtMs, () => universe.journeys.tick(space, escort, escort.nextTransitionAtMs), () => false);
    }
    escortHome = escort.currentSystemID;
    assert.notEqual(escortHome, site, "the escort is already home");
    assert.equal(state.flights[minerID].lowsecExpedition.status, "mining");
    // The first tick after the update sends the miner home alone; it does not wait for its escort.
    universe.expeditions.tick(now);
    assert.equal(state.flights[minerID].lowsecExpedition.status, "returning", "the left-behind miner leaves on the first tick");
    const j = state.flights[minerID].missionJourney;
    assert.equal((j.pending?.destination || j.destination).systemID, home);
    advanceUntil(() => state.flights[minerID].lastMissionJourney?.status === "returned" &&
      state.flights[minerID].currentSystemID === home, 300);
    assert.equal(escort.currentSystemID, escortHome, "the escort is not sent back out");
  } else {
  now = op.startedAtMs + 3 * 3600000 + 1;
  universe.expeditions.tick(now);
  }
  if (mode === "refused") {
    assert.equal(state.flights[minerID].lowsecExpedition.status, "mining", "the refused miner is still at its belt");
    assert.equal(escort.lowsecExpedition.status, "outbound", "its escort stays with it");
    assert.equal(escort.missionJourney.destination.systemID, site);
    universe.expeditions.tick(now + 1);
  }
  // Bounded: the limit sends the wing home on this tick, settled or not, and both halves together.
  if (mode !== "upgrade") {
  assert.equal(state.flights[minerID].lowsecExpedition.status, "returning", "the miner leaves its belt at the limit");
  assert.equal(escort.lowsecExpedition.status, "returning", "the escort leaves with the miner");
  for (const flight of [state.flights[minerID], escort]) {
    const j = flight.missionJourney;
    assert.equal((j.pending?.destination || j.destination).systemID, home, `${flight.flightID} heads home`);
  }
  advanceUntil(() => state.flights[minerID].lastMissionJourney?.status === "returned" &&
    state.flights[minerID].currentSystemID === home, 300);
  assert.equal(escort.currentSystemID, home, "the escort comes home with the miner");
  }
  assert.equal(state.flights[minerID].phase, "docked");
  // At home the order waits for the settlement, not the other way round: nothing is credited yet.
  for (let i = 0; i < 5; i++) step();
  assert.equal(state.flights[minerID].lowsecExpedition.status, "returning");
  assert.deepEqual(deposits, []);
  if (mode === "expired") {
    // The belt's anomaly expired while the wing flew home: the frozen settlement still owns that ore.
    assert.ok(state.flights[minerID].miningManifest.pendingVirtualMining, "the settlement is still pending");
    op.site.instanceID ||= 987654;
    t.mock.method(require("../src/services/mining/lowsecAnomalyResources"), "list", () => []);
  }
  // The save lands: the frozen settlement is applied at the home dock and credited once.
  saving = true;
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "complete", 10);
  assert.equal(deposits.length, 1);
  assert.ok(deposits[0] > 0, "the ore mined at the belt is delivered");
  assert.equal(state.flights[minerID].lowsecExpedition.deliveredUnits, deposits[0]);
  assert.equal(state.flights[minerID].phase, "docked");
}

test.after(() => require("../src/gameStore").shutdown("mining-limit-unsettled-test"));
test("an expedition wing whose ore cannot be settled still goes home together at the trip limit and is credited at the dock",
  { skip }, t => unsettled(t, "pending"));
test("an expedition miner whose road home is refused once keeps its escort, then both go home",
  { skip }, t => unsettled(t, "refused"));
test("a miner left at its belt by bundle 14 goes home alone on the first tick and is credited, its escort already home",
  { skip }, t => unsettled(t, "upgrade"));
test("a settlement pending when the belt's anomaly expires is still applied and credited at the home dock",
  { skip }, t => unsettled(t, "expired"));
