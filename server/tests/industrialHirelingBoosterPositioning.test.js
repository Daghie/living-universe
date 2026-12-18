"use strict";
require("./helpers/testEnv")();

// A hired mining crew's booster parks where its bursts reach the miners
// (industrialHirelingBoosterPositioning): it reads the crew's field from the mining
// engine and gives move, mine and resume orders through the crew's order book.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  PLAN_EVERY_MS,
  RESEND_EVERY_MS,
  createBoosterPositioning,
} = require("../src/services/industrialHirelings/industrialHirelingBoosterPositioning");
const { reachForHull, rockReach } = require("../src/services/industrialHirelings/industrialHirelingBoosterPlanner");
const { createIndustrialHirelingRuntime } = require("../src/services/industrialHirelings/industrialHirelingRuntime");

const FLEET_ID = 5_001;
const OWNER = { operatorKind: "industrial_hireling", operatorID: "contract-1" };
const BOOSTER = 9_100;
const at = (x, y = 0, z = 0) => ({ x, y, z });
const rock = (id, x, oreM3 = 1_000) => ({ id, position: at(x), oreM3 });

// A crew field the fake engine serves, and the orders it was given.
function fakeEngine(field) {
  const calls = [];
  const engine = {
    field,
    calls,
    describeManagedCrewField(fleetID, owner) {
      assert.equal(fleetID, FLEET_ID);
      assert.deepEqual(owner, OWNER);
      return engine.field;
    },
    setManagedCrewShipOrders(fleetID, entityIDs, order, options) {
      calls.push({ fleetID, entityIDs, order, nowMs: options.nowMs });
      const id = entityIDs[0];
      if (order.kind === "resume") delete engine.field.orders[id];
      else engine.field.orders[id] = { ...order };
      return { success: true };
    },
  };
  return engine;
}

function field({ rocks, boosters, miners = [], orders = {}, state = "mining" }) {
  return { fleetID: FLEET_ID, systemID: 30000142, state, rocks, boosters, miners, orders };
}

const orca = (position = at(0)) => ({ id: BOOSTER, typeName: "Orca", position, warping: false });

test("a booster flies to the centre of a field it can cover whole, once", () => {
  const engine = fakeEngine(field({ rocks: [rock(1, 10_000), rock(2, 14_000)], boosters: [orca()] }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  assert.ok(positioning.step("c1", FLEET_ID, OWNER, 0));
  assert.equal(engine.calls.length, 1);
  assert.deepEqual(engine.calls[0].entityIDs, [BOOSTER]);
  assert.equal(engine.calls[0].order.kind, "move");
  assert.equal(engine.calls[0].order.point.x, 12_000);

  // Too soon to plan again, and then the same point: no second order.
  assert.equal(positioning.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS - 1), null);
  engine.field.boosters = [orca(at(12_000))];
  positioning.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS);
  assert.equal(engine.calls.length, 1);
});

test("the employer's own order for the booster wins", () => {
  const engine = fakeEngine(field({
    rocks: [rock(1, 10_000)],
    boosters: [orca()],
    orders: { [BOOSTER]: { kind: "orbit", targetID: 1 } },
  }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  assert.equal(positioning.step("c1", FLEET_ID, OWNER, 0), null);
  assert.equal(engine.calls.length, 0);
});

test("a hull that runs no bursts is no booster: nothing is planned", () => {
  const engine = fakeEngine(field({
    rocks: [rock(1, 10_000)],
    boosters: [{ id: BOOSTER, typeName: "Hulk", position: at(0), warping: false }],
  }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  assert.equal(reachForHull("Hulk"), 0);
  assert.equal(positioning.step("c1", FLEET_ID, OWNER, 0), null);
  assert.equal(engine.calls.length, 0);
});

test("a booster warping in waits, and a crew off grid is not read twice in a window", () => {
  const engine = fakeEngine(field({ rocks: [rock(1, 10_000)], boosters: [{ ...orca(), warping: true }] }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  assert.equal(positioning.step("c1", FLEET_ID, OWNER, 0), null);
  assert.equal(engine.calls.length, 0);
  engine.field = null; // off grid
  assert.equal(positioning.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS), null);
});

test("a miner out of every booster's reach is steered inside it, and released when the booster is gone", () => {
  // Two rock groups far apart: the booster covers the bigger, the miner works the other.
  const reach = rockReach(reachForHull("Orca"));
  const far = 10 * reach;
  const engine = fakeEngine(field({
    rocks: [rock(1, 0, 50_000), rock(2, 1_000, 50_000), rock(3, far, 1_000)],
    boosters: [orca(at(500))],
    miners: [{ id: 7_001, position: at(far + 5_000), targetID: 3 }],
  }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  positioning.step("c1", FLEET_ID, OWNER, 0);
  const steer = engine.calls.find((call) => call.order.kind === "mine");
  assert.ok(steer, "the miner is steered");
  assert.deepEqual(steer.entityIDs, [7_001]);
  assert.ok([1, 2].includes(steer.order.targetID));

  // The booster is destroyed: the miner gets its own choice back.
  engine.field.boosters = [];
  positioning.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS);
  const resume = engine.calls.find((call) => call.order.kind === "resume");
  assert.ok(resume, "the steered miner is released");
  assert.deepEqual(resume.entityIDs, [7_001]);
});

test("a steered miner is released when the employer takes the booster over, or when it leaves the scene", () => {
  const reach = rockReach(reachForHull("Orca"));
  const far = 10 * reach;
  const scene = () => field({
    rocks: [rock(1, 0, 50_000), rock(2, 1_000, 50_000), rock(3, far, 1_000)],
    boosters: [orca(at(500))],
    miners: [{ id: 7_001, position: at(far + 5_000), targetID: 3 }],
  });

  // The employer orders the booster elsewhere: its burst point no longer holds.
  const engine = fakeEngine(scene());
  const positioning = createBoosterPositioning({ miningOperations: engine });
  positioning.step("c1", FLEET_ID, OWNER, 0);
  assert.ok(engine.calls.find((call) => call.order.kind === "mine"), "the miner is steered");
  engine.field.orders[BOOSTER] = { kind: "orbit", targetID: 3 };
  positioning.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS);
  const resume = engine.calls.find((call) => call.order.kind === "resume");
  assert.ok(resume, "the steered miner is released");
  assert.deepEqual(resume.entityIDs, [7_001]);

  // The booster and the miner leave the scene: the miner's mine order is still lifted.
  const gone = fakeEngine(scene());
  const second = createBoosterPositioning({ miningOperations: gone });
  second.step("c1", FLEET_ID, OWNER, 0);
  gone.field.boosters = [];
  gone.field.miners = [];
  second.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS);
  const lifted = gone.calls.find((call) => call.order.kind === "resume");
  assert.ok(lifted, "the absent miner gets its resume");
  assert.deepEqual(lifted.entityIDs, [7_001]);
  assert.equal(second.tracks(FLEET_ID), false);
});

test("a move the order book dropped is sent again, not more often than its resend window", () => {
  const engine = fakeEngine(field({ rocks: [rock(1, 50_000)], boosters: [orca(at(0))] }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  const t0 = 1_000_000;
  positioning.step("c1", FLEET_ID, OWNER, t0);
  assert.equal(engine.calls.length, 1);
  // The scene refused it until the book gave up: no order, the hull where it was.
  delete engine.field.orders[BOOSTER];
  positioning.step("c1", FLEET_ID, OWNER, t0 + PLAN_EVERY_MS);
  assert.equal(engine.calls.length, 2, "re-sent");
  delete engine.field.orders[BOOSTER];
  positioning.step("c1", FLEET_ID, OWNER, t0 + 2 * PLAN_EVERY_MS);
  assert.equal(engine.calls.length, 2, "not again inside the window");
  positioning.step("c1", FLEET_ID, OWNER, t0 + PLAN_EVERY_MS + RESEND_EVERY_MS);
  assert.equal(engine.calls.length, 3);
});

test("a refused or throwing order call never throws out of a pass", () => {
  const engine = fakeEngine(field({ rocks: [rock(1, 10_000)], boosters: [orca()] }));
  engine.setManagedCrewShipOrders = () => {
    throw new Error("scene gone");
  };
  const positioning = createBoosterPositioning({ miningOperations: engine });
  assert.doesNotThrow(() => positioning.step("c1", FLEET_ID, OWNER, 0));
});

test("retain forgets the plans of fleets the pass did not see", () => {
  const engine = fakeEngine(field({ rocks: [rock(1, 10_000)], boosters: [orca()] }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  positioning.step("c1", FLEET_ID, OWNER, 0);
  assert.equal(positioning._crews.size, 1);
  positioning.retain([FLEET_ID]);
  assert.equal(positioning._crews.size, 1);
  positioning.retain([]);
  assert.equal(positioning._crews.size, 0);
});

test("the hireling support pass positions boosters of mining crews with a support hull only", () => {
  const steps = [];
  const retained = [];
  const contracts = [
    { contractID: "mining-1", contractKind: "mining_crew", crewTypeID: "orca", runtimeFleetID: 11 },
    { contractID: "mining-2", contractKind: "mining_crew", crewTypeID: "retriever", runtimeFleetID: 12 },
  ];
  const runtime = createIndustrialHirelingRuntime({
    config: { livingUniverseEnabled: true, industrialHirelingsEnabled: true },
    contractService: {
      listActiveContracts: () => ({ success: true, data: { contracts } }),
      setMiningSupportState: () => ({ success: true, unchanged: true }),
    },
    miningOperations: {
      getManagedMiningFleet: (fleetID) => ({
        fleetID,
        miningSupportEntityIDs: fleetID === 11 ? [9_100] : [],
      }),
    },
    boosterPositioning: {
      step: (label, fleetID) => steps.push({ label, fleetID }),
      retain: (ids) => retained.push(ids),
      tracks: () => false,
    },
  });
  const result = runtime.reconcileMiningSupportState({ nowMs: 1_000 });
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual(steps, [{ label: "mining-1", fleetID: 11 }]);
  assert.deepEqual(retained, [[11]]);
});

// A field where the booster covers rocks 1-2 and the miner works rock 3, far off.
function steerField() {
  const far = 10 * rockReach(reachForHull("Orca"));
  return field({
    rocks: [rock(1, 0, 50_000), rock(2, 1_000, 50_000), rock(3, far, 1_000)],
    boosters: [orca(at(500))],
    miners: [{ id: 7_001, position: at(far + 5_000), targetID: 3 }],
  });
}

test("a miner under the employer's order is never steered", () => {
  const engine = fakeEngine(steerField());
  engine.field.orders[7_001] = { kind: "mine", targetID: 3 };
  const positioning = createBoosterPositioning({ miningOperations: engine });
  positioning.step("c1", FLEET_ID, OWNER, 0);
  assert.equal(engine.calls.filter((call) => call.entityIDs[0] === 7_001).length, 0);
  assert.deepEqual(engine.field.orders[7_001], { kind: "mine", targetID: 3 });
});

test("a steer the order book dropped is steered again after its cooldown", () => {
  const engine = fakeEngine(steerField());
  const positioning = createBoosterPositioning({ miningOperations: engine });
  const t0 = 1_000_000;
  positioning.step("c1", FLEET_ID, OWNER, t0);
  assert.equal(engine.calls.filter((call) => call.order.kind === "mine").length, 1);
  delete engine.field.orders[7_001]; // the mining tick dropped the pin
  positioning.step("c1", FLEET_ID, OWNER, t0 + 6 * PLAN_EVERY_MS);
  assert.equal(engine.calls.filter((call) => call.order.kind === "mine").length, 2);
});

test("a crew that left its field is not positioned, and gets no move while it is away", () => {
  const engine = fakeEngine(field({ rocks: [rock(1, 50_000)], boosters: [orca()], state: "returning_to_site" }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  assert.equal(positioning.step("c1", FLEET_ID, OWNER, 0), null);
  assert.equal(engine.calls.length, 0);
  engine.field.state = "mining";
  assert.ok(positioning.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS));
  assert.equal(engine.calls.length, 1);
});

test("a booster mid-warp keeps its point and dwell for when it is back", () => {
  const engine = fakeEngine(field({ rocks: [rock(1, 10_000), rock(2, 14_000)], boosters: [orca()] }));
  const positioning = createBoosterPositioning({ miningOperations: engine });
  positioning.step("c1", FLEET_ID, OWNER, 0);
  const anchor = positioning._crews.get(FLEET_ID).state.boosters[BOOSTER];
  engine.field.boosters = [{ ...orca(at(12_000)), warping: true }];
  positioning.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS);
  assert.deepEqual(positioning._crews.get(FLEET_ID).state.boosters[BOOSTER], anchor);
});

test("a fleet with no booster is read at most once per planning window", () => {
  const engine = fakeEngine(field({ rocks: [rock(1, 10_000)], boosters: [] }));
  let reads = 0;
  const describe = engine.describeManagedCrewField;
  engine.describeManagedCrewField = (...args) => {
    reads += 1;
    return describe(...args);
  };
  const positioning = createBoosterPositioning({ miningOperations: engine });
  positioning.step("c1", FLEET_ID, OWNER, 0);
  positioning.step("c1", FLEET_ID, OWNER, PLAN_EVERY_MS / 2);
  assert.equal(reads, 1);
});

test("the support pass keeps releasing a crew's miners after its boosters are gone, and survives a throwing step", () => {
  const steps = [];
  let tracked = true;
  const runtime = createIndustrialHirelingRuntime({
    config: { livingUniverseEnabled: true, industrialHirelingsEnabled: true },
    contractService: {
      listActiveContracts: () => ({ success: true, data: { contracts: [
        { contractID: "mining-1", contractKind: "mining_crew", runtimeFleetID: 11 },
        { contractID: "mining-2", contractKind: "mining_crew", runtimeFleetID: 12 },
      ] } }),
      setMiningSupportState: () => ({ success: true, unchanged: true }),
    },
    miningOperations: {
      getManagedMiningFleet: (fleetID) => ({ fleetID, miningSupportEntityIDs: fleetID === 12 ? [9_200] : [] }),
    },
    boosterPositioning: {
      step: (label, fleetID) => {
        steps.push(fleetID);
        if (fleetID === 11) throw new Error("planner bug");
      },
      retain: () => {},
      tracks: (fleetID) => fleetID === 11 && tracked,
    },
  });
  const result = runtime.reconcileMiningSupportState({ nowMs: 1_000 });
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual(steps, [11, 12], "fleet 11 has no booster left but still owes a release; its throw stops nothing");
  tracked = false;
  steps.length = 0;
  runtime.reconcileMiningSupportState({ nowMs: 2_000 });
  assert.deepEqual(steps, [12]);
});
