require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const { createMiningOffGridCycleService } = require("../src/services/mining/miningOffGridCycle");
const { buildMiningModuleSnapshot } = require("../src/services/mining/miningDogma");
const { buildOffGridDroneMiningSnapshots } = require("../src/services/drone/droneDogma");
const { resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");
const fitted = require("../src/space/npc/governance/fittedShipProfile");
const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot, buildOffGridDroneMiningSnapshots, resolveItemByTypeID });
const rock = { entityID: 2, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 10000000 };

test("catch-up windows credit only new complete cycles and keep the fractional cycle", () => {
  const snapshots = [{ moduleID: 1, durationMs: 30000, miningAmountM3: 10 }];
  const run = (startElapsedMs, elapsedMs) => service.runOffGridMiningCycles({ snapshots,
    mineables: [rock], capacityM3: 100, startElapsedMs, elapsedMs });
  assert.equal(run(0, 29000).cyclesRun, 0);
  assert.equal(run(29000, 30000).cyclesRun, 1);
  assert.equal(run(30000, 59000).cyclesRun, 0);
  assert.equal(run(59000, 60000).cyclesRun, 1);
  assert.equal(run(60000, 60000).cyclesRun, 0);
});

test("foreman cycle boosts affect lasers without speeding up mining drones", () => {
  const snapshots = [{ moduleID: 1, durationMs: 30000, miningAmountM3: 10 },
    { moduleID: 2, durationMs: 30000, miningAmountM3: 1, drone: true }];
  const result = service.runOffGridMiningCycles({ snapshots, mineables: [rock], capacityM3: 100,
    elapsedMs: 45000, cycleTimeMultiplier: 0.5 });
  assert.equal(result.cyclesRun, 4);
  assert.equal(result.transferredVolumeM3, 31);
});

test("authored mining fleets have legal mining drones and separate combat flights", { skip: !reference.available && reference.reason }, () => {
  const doctrines = require("../src/space/npc/governance/trafficDoctrineCatalog").TRAFFIC_DOCTRINES;
  for (const d of doctrines.filter(d => d.role === "miner" && d.miningProfile?.resourceFamily === "ore")) {
    const snapshots = service.buildOffGridYieldSnapshots({ ...d, resourceFamily: "ore", skillMap: fitted.buildSkillMap(d.pilotSkills) });
    const drones = snapshots.filter(s => s.drone);
    assert.ok(drones.length > 0, d.doctrineID);
    assert.ok(d.defenseFlights.length > 0, d.doctrineID);
    assert.ok(d.defenseFlights.every(f => !drones.some(s => s.moduleTypeID === f.droneTypeID)));
  }
});

test("virtual settlement updates each hold once and retries the same transaction", { skip: !reference.available && reference.reason }, async () => {
  const { finishPending } = require("./helpers/finishPending");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  const { getLivingProfileID } = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const requests = [];
  let busy = true;
  let mineables = [rock];
  const runtime = createLivingUniverseRuntime({
    miningOffGridCycleService: { ...service, listOffGridMineables: () => mineables },
    miningRuntimeState: { applyPersistedMiningBatch(request) {
      requests.push(structuredClone(request));
      if (busy) { busy = false; mineables = []; return { success: false, errorMsg: "SYSTEM_BUSY" }; }
      return { success: true, data: { results: request.allocations.map(row => ({ ...row, acceptedQuantity: row.requestedQuantity })) } };
    } },
  });
  const actors = [world.actor("first", { role: "miner", profileID: getLivingProfileID("jita_miner_standard_venture_v1") })];
  const { flight } = world.installUniverse({ runtime, actors });
  flight.miningManifest = { cycleID: "cycle", startedAtMs: 1, beltID: 1, ore: [], activityTimeMultiplier: 1 };
  const route = { systemID: world.DEFAULT_SYSTEM_ID, dutyAnchorID: 1, resourceFamily: "ore" };
  const space = { scenes: new Map() };
  assert.equal(runtime.machines.completeVirtualMiningDuty(space, route, flight, 60001), false);
  assert.equal(await finishPending(() => runtime.machines.completeVirtualMiningDuty(space, route, flight, 90001),
    result => result === true), true);
  assert.deepEqual(requests[0], requests[1]);
  const hold = runtime.machines.getActorMiningHold(actors[0]);
  assert.ok(hold[0].quantity > 0);
  runtime.machines.completeVirtualMiningDuty(space, route, flight, 120001);
  assert.deepEqual(runtime.machines.getActorMiningHold(actors[0]), hold);
  assert.equal(requests.length, 2);
});

test("partial shared-rock settlement assigns every depleted unit to yield or explicit waste", { skip: !reference.available && reference.reason }, async () => {
  const { finishPending } = require("./helpers/finishPending");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  const { getLivingProfileID } = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const miningOffGridCycleService = {
    listOffGridMineables: () => [rock],
    buildOffGridYieldSnapshots: () => [{ moduleID: 1 }],
    runOffGridMiningCycles: options => ({
      mineables: options.mineables,
      cyclesRun: 1,
      allocations: [{ entityID: 2, yieldTypeID: 1230, unitVolume: 0.1,
        requestedQuantity: 10, transferredQuantity: 8, wastedQuantity: 2 }],
    }),
  };
  const runtime = createLivingUniverseRuntime({
    miningOffGridCycleService,
    miningRuntimeState: { applyPersistedMiningBatch(request) {
      assert.deepEqual(request.allocations, [{ entityID: 2, requestedQuantity: 20 }]);
      return { success: true, data: { results: [{ entityID: 2,
        requestedQuantity: 20, acceptedQuantity: 7 }] } };
    } },
  });
  const profileID = getLivingProfileID("jita_miner_standard_venture_v1");
  const actors = [
    world.actor("partial-first", { role: "miner", profileID }),
    world.actor("partial-second", { role: "miner", profileID }),
  ];
  const { flight } = world.installUniverse({ runtime, actors });
  flight.miningManifest = { cycleID: "partial-cycle", startedAtMs: 1,
    beltID: 1, ore: [], activityTimeMultiplier: 1 };
  const route = { systemID: world.DEFAULT_SYSTEM_ID, dutyAnchorID: 1, resourceFamily: "ore" };
  assert.equal(await finishPending(() => runtime.machines.completeVirtualMiningDuty({ scenes: new Map() }, route, flight, 60001),
    result => result === true), true);
  const accounting = flight.miningManifest.virtualMiningAccounting;
  assert.deepEqual({ depleted: accounting.depletedUnits, transferred: accounting.transferredUnits,
    wasted: accounting.wastedUnits, critical: accounting.criticalUnits,
    unassigned: accounting.unassignedDepletedUnits },
  { depleted: 7, transferred: 5, wasted: 2, critical: 0, unassigned: 0 });
  assert.equal(runtime.machines.sumFlightMiningHolds(flight)
    .reduce((sum, row) => sum + row.quantity, 0), 5);
});

test("500 virtual fleets do no mining or fitting work between deadlines", t => {
  const { performance } = require("node:perf_hooks");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  let miningCalls = 0;
  const runtime = createLivingUniverseRuntime({ log: { info() {}, warn() {} },
    miningOffGridCycleService: { listOffGridMineables() { miningCalls++; throw Error("idle mining work"); },
      buildOffGridYieldSnapshots() { miningCalls++; throw Error("idle fitting work"); } } });
  const flights = Array.from({ length: 500 }, (_, i) => world.flight(`idle-${i}`, [],
    { phase: "duty", nextTransitionAtMs: 1000000 }));
  world.installUniverse({ runtime, flights });
  const space = { scenes: new Map() };
  const route = { kind: "duty", systemID: world.DEFAULT_SYSTEM_ID };
  const start = performance.now();
  for (let tick = 1; tick <= 100; tick++) {
    for (const flight of flights) runtime.machines.tickVirtual(space, route, flight, tick * 1000);
  }
  t.diagnostic(`50,000 virtual fleet visits: ${(performance.now() - start).toFixed(2)} ms, mining/fitting calls: ${miningCalls}`);
  assert.equal(miningCalls, 0);
});
