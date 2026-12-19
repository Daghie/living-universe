"use strict";

// Two code paths computing one answer.
//
// An observed miner runs its cycle in `miningRuntime.executeMiningCycle`, from a
// real fitted entity in a live scene. An unobserved one runs it in
// `miningOffGridCycle`, from a stored fit and a persisted roid with no scene at
// all. The whole risk of off-grid mining is that those two drift, so these
// cases assert they agree -- transferred, wasted, critical and remaining -- for
// the same fit against the same roid with the same seeded RNG.
//
// They agree because there is one function. `miningCycleArithmetic` owns the
// clamp, the waste roll and the critical cap, and both paths call it; the drone
// lane calls it too. A case here that fails is a case where one of the three
// stopped calling it or started passing different arguments.
//
// What was here before this: the off-grid path computed `cycles x
// miningAmountM3` -- no waste roll, no critical roll, no clamp against the roid
// and no clamp against the hold -- so the two paths did not agree and nothing
// said so.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();

const repoRoot = path.join(__dirname, "..", "..");
const {
  computeMiningCycleOutcome,
} = require(path.join(repoRoot, "server/src/services/mining/miningCycleArithmetic"));
const {
  buildOffGridLoadout,
  createMiningOffGridCycleService,
} = require(path.join(repoRoot, "server/src/services/mining/miningOffGridCycle"));
const {
  buildMiningModuleSnapshot,
} = require(path.join(repoRoot, "server/src/services/mining/miningDogma"));
const {
  resolveItemByTypeID,
} = require(path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"));
const {
  isShipFittingFlag,
} = require(path.join(repoRoot, "server/src/services/fitting/liveFittingState"));
const {
  buildOffGridDroneMiningSnapshots,
} = require(path.join(repoRoot, "server/src/services/drone/droneDogma"));
const {
  buildSkillMap,
} = require(path.join(repoRoot, "server/src/space/npc/governance/fittedShipProfile"));

// Cases that resolve a real hull and a real module rather than stating their
// numbers need the item types and dogma linked in.
const fitUnavailable = reference.available ? false : (
  reference.reason || "item types and dogma are not linked in"
);

// A deterministic stream both paths draw from in the same order. Seeding is
// already possible without touching computeMiningResult, which takes injectable
// random / randomInt.
function createSeededRng(seed) {
  let state = (seed >>> 0) || 1;
  return function next() {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function createRngPair(seed) {
  const random = createSeededRng(seed);
  return {
    random,
    randomInt: () => Math.floor(random() * 101),
  };
}

// A strip miner's numbers, stated rather than resolved, so the agreement is
// tested on a checkout with no game database. The fitted cases below resolve a
// real one and skip when the reference data is not linked.
const STRIP_MINER_SNAPSHOT = Object.freeze({
  family: "ore",
  moduleID: -2,
  moduleTypeID: 17_912,
  durationMs: 180_000,
  miningAmountM3: 540,
  wasteVolumeMultiplier: 0.35,
  wasteProbability: 40,
  critChance: 0.15,
  critQuantityMultiplier: 0.4,
});

function buildRoid(overrides = {}) {
  return {
    entityID: 4_000_001,
    beltID: 40_008_922,
    yieldTypeID: 1_230, // Veldspar
    yieldKind: "ore",
    unitVolume: 0.1,
    remainingQuantity: 500_000,
    ...overrides,
  };
}

// The observed path's call, reduced to the arguments it passes. Everything
// above this line in executeMiningCycle is target/range/charge validation that
// an off-grid miner has no equivalent of; everything below it is applying the
// answer. This is the answer itself.
function runObservedCycle(snapshot, mineableState, availableVolume, rng) {
  return computeMiningCycleOutcome({
    snapshot,
    mineableState,
    availableVolume,
    efficiency: 1,
    random: rng.random,
    randomInt: rng.randomInt,
  });
}

test("one observed cycle and one off-grid cycle return the same numbers", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot });
  const roid = buildRoid();
  const capacityM3 = 35_000;

  const observed = runObservedCycle(
    STRIP_MINER_SNAPSHOT,
    roid,
    capacityM3,
    createRngPair(20_260_829),
  );
  assert.equal(observed.success, true, "the observed cycle produced nothing to compare");

  const offGrid = service.runOffGridMiningCycles({
    snapshots: [STRIP_MINER_SNAPSHOT],
    mineables: [buildRoid()],
    capacityM3,
    holdVolumeM3: 0,
    elapsedMs: STRIP_MINER_SNAPSHOT.durationMs,
    ...createRngPair(20_260_829),
  });

  assert.equal(offGrid.cyclesRun, 1, "one cycle's worth of elapsed time is one cycle");
  const allocation = offGrid.allocations[0];
  assert.equal(
    allocation.transferredQuantity,
    observed.transferredQuantity,
    "transferred must be identical -- this is the number that becomes ore",
  );
  assert.equal(
    allocation.wastedQuantity,
    observed.wastedQuantity,
    "wasted must be identical -- it leaves the roid without becoming ore",
  );
  assert.equal(
    allocation.requestedQuantity,
    observed.depletedQuantity,
    "what the roid loses must be identical, or the belt drifts from the hold",
  );
  assert.equal(
    offGrid.transferredByTypeID[roid.yieldTypeID],
    observed.transferredQuantity,
    "the ore credited must be the ore mined",
  );
});

test("the critical hit and the waste roll are both present off-grid", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot });
  let sawWaste = false;
  let sawCritical = false;

  for (let seed = 1; seed <= 60 && !(sawWaste && sawCritical); seed += 1) {
    const result = service.runOffGridMiningCycles({
      snapshots: [STRIP_MINER_SNAPSHOT],
      mineables: [buildRoid()],
      capacityM3: 35_000,
      elapsedMs: STRIP_MINER_SNAPSHOT.durationMs,
      ...createRngPair(seed),
    });
    const allocation = result.allocations[0];
    if (allocation && allocation.wastedQuantity > 0) {
      sawWaste = true;
    }
    if (allocation && allocation.transferredQuantity > 5_400) {
      sawCritical = true;
    }
  }

  assert.ok(sawWaste, "no cycle ever wasted a unit, so the waste roll is not being made");
  assert.ok(
    sawCritical,
    "no cycle ever exceeded a plain 540 m3 yield, so the critical roll is not being made",
  );
});

test("a full hold stops the off-grid miner, exactly as it stops the observed one", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot });
  // Room for 100 units of a 0.1 m3 ore. One 540 m3 cycle would take 5,400.
  const capacityM3 = 10;

  const observed = runObservedCycle(
    STRIP_MINER_SNAPSHOT,
    buildRoid(),
    capacityM3,
    createRngPair(7),
  );
  assert.equal(observed.success, true);
  assert.ok(
    observed.transferredQuantity <= 100,
    "the observed clamp is the thing being matched, and it did not hold",
  );

  const offGrid = service.runOffGridMiningCycles({
    snapshots: [STRIP_MINER_SNAPSHOT],
    mineables: [buildRoid()],
    capacityM3,
    elapsedMs: STRIP_MINER_SNAPSHOT.durationMs * 20,
    ...createRngPair(7),
  });

  const totalTransferred = Object.values(offGrid.transferredByTypeID)
    .reduce((sum, quantity) => sum + quantity, 0);
  assert.ok(
    totalTransferred <= 100,
    `an off-grid miner mined ${totalTransferred} units into a 100-unit hold`,
  );
  assert.equal(
    offGrid.stopReason,
    "cargo",
    "twenty cycles into a hold that takes one means it stopped for room, and said so",
  );
});

test("a roid runs dry rather than going negative, and the miner moves to the next one", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot });
  const result = service.runOffGridMiningCycles({
    snapshots: [STRIP_MINER_SNAPSHOT],
    mineables: [
      buildRoid({ entityID: 4_000_001, remainingQuantity: 2_000 }),
      buildRoid({ entityID: 4_000_002, remainingQuantity: 500_000 }),
    ],
    capacityM3: 100_000,
    elapsedMs: STRIP_MINER_SNAPSHOT.durationMs * 3,
    ...createRngPair(11),
  });

  const first = result.allocations.find((entry) => entry.entityID === 4_000_001);
  const second = result.allocations.find((entry) => entry.entityID === 4_000_002);
  assert.ok(first, "the first roid was never mined");
  assert.ok(
    first.requestedQuantity <= 2_000,
    `the first roid gave up ${first.requestedQuantity} of the 2,000 units it had`,
  );
  assert.ok(second, "the miner did not move on to the second roid when the first ran dry");
});

test("elapsed time decides the cycle count, and the cap bounds it", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot });
  const oneHour = 60 * 60 * 1_000;

  const uncapped = service.runOffGridMiningCycles({
    snapshots: [STRIP_MINER_SNAPSHOT],
    mineables: [buildRoid({ remainingQuantity: 100_000_000 })],
    capacityM3: 1_000_000, // a legal big hold: 0 no longer means unlimited (b35)
    elapsedMs: oneHour,
    ...createRngPair(3),
  });
  assert.equal(
    uncapped.cyclesRun,
    Math.floor(oneHour / STRIP_MINER_SNAPSHOT.durationMs),
    "an hour of a 180 s cycle is twenty cycles, and nothing else",
  );

  const capped = service.runOffGridMiningCycles({
    snapshots: [STRIP_MINER_SNAPSHOT],
    mineables: [buildRoid({ remainingQuantity: 100_000_000 })],
    capacityM3: 1_000_000, // a legal big hold: 0 no longer means unlimited (b35)
    elapsedMs: oneHour * 1_000,
    maxCycles: 12,
    ...createRngPair(3),
  });
  assert.equal(capped.cyclesRun, 12, "a miner dematerialised for a month must not catch up in full");
});

test("a fit with no mining module on it mines nothing and says why", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot });
  const result = service.runOffGridMiningCycles({
    snapshots: [],
    mineables: [buildRoid()],
    elapsedMs: 600_000,
  });
  assert.equal(result.cyclesRun, 0);
  assert.equal(result.stopReason, "module");
});

test("a strip miner is never offered as an ice harvester", { skip: fitUnavailable }, () => {
  const service = createMiningOffGridCycleService({
    buildMiningModuleSnapshot,
    resolveItemByTypeID,
  });
  // The family filter sits in the snapshot builder, which is where the observed
  // path's own family check reads from. Ice support is ours and his chain
  // refuses it outright, so the direction that matters is that the filter
  // discriminates rather than excludes.
  assert.deepEqual(
    service.buildOffGridModuleSnapshots({
      shipTypeID: 17_478, // Retriever
      modules: [{ typeID: 17_912, quantity: 2 }], // Strip Miner I
      resourceFamily: "ice",
    }),
    [],
    "a strip miner was offered as an ice harvester",
  );
  assert.equal(
    service.buildOffGridModuleSnapshots({
      shipTypeID: 17_478,
      modules: [{ typeID: 17_912, quantity: 2 }],
      resourceFamily: "ore",
    }).length,
    2,
    "the same fit resolved to no ore modules either, so the filter excludes rather than discriminates",
  );
});

test("a real fit reconstructs into a real snapshot with no scene", { skip: fitUnavailable }, () => {
  const service = createMiningOffGridCycleService({
    buildMiningModuleSnapshot,
    resolveItemByTypeID,
  });
  const snapshots = service.buildOffGridModuleSnapshots({
    shipTypeID: 17_478, // Retriever
    modules: [{ typeID: 17_912, quantity: 2 }], // Strip Miner I
    resourceFamily: "ore",
  });

  assert.equal(snapshots.length, 2, "two strip miners produced a different number of snapshots");
  for (const snapshot of snapshots) {
    assert.ok(
      snapshot.miningAmountM3 > 0,
      "a reconstructed strip miner resolved to no yield at all",
    );
    assert.ok(snapshot.durationMs > 0, "a reconstructed strip miner resolved to no cycle time");
  }
});

test("the reconstructed fit is the fit, module for module", { skip: fitUnavailable }, () => {
  const { shipItem, fittedItems } = buildOffGridLoadout({
    shipTypeID: 17_478,
    modules: [{ typeID: 17_912, quantity: 2 }, { typeID: 22_542, quantity: 1 }],
    resolveItemByTypeID,
  });

  assert.equal(shipItem.typeID, 17_478);
  assert.equal(fittedItems.length, 3);
  assert.equal(
    new Set(fittedItems.map((item) => item.itemID)).size,
    3,
    "two pseudo-modules shared an itemID, which the snapshot builder excludes by",
  );
  assert.ok(
    fittedItems.every((item) => item.itemID < 0),
    "a pseudo-fit must not use itemIDs the inventory projection could issue",
  );
});

test("every module of a long fit gets a fitting slot of its own, and an authored slot stays", () => {
  const { fittedItems, charges } = buildOffGridLoadout({
    shipTypeID: 17_478,
    // Twelve modules: the eighth and later ones used to get flags 35 to 39, which are no slots.
    modules: [{ typeID: 1, quantity: 11 }, { typeID: 2, quantity: 1, flagIDs: [28] }],
    charges: [{ typeID: 9, moduleFlagID: 28 }],
  });
  const flags = fittedItems.map((item) => item.flagID);
  assert.equal(new Set(flags).size, 12, `a slot was used twice: ${flags}`);
  assert.deepEqual(flags.filter((flagID) => !isShipFittingFlag(flagID)), [], `flags that are no slots in ${flags}`);
  assert.equal(flags.at(-1), 28, "the slot the fit authors stays, also when the module comes last");
  assert.deepEqual(charges.map((charge) => charge.flagID), [28], "the charge goes to the one module in its slot");
});

test("a mining upgrade counts in the last place of a long fit", { skip: fitUnavailable }, () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot, resolveItemByTypeID });
  const yieldOf = (modules) => service.buildOffGridModuleSnapshots({
    shipTypeID: 17_478, // Retriever
    modules,
    resourceFamily: "ore",
  }).map((snapshot) => snapshot.miningAmountM3);
  const strips = { typeID: 17_912, quantity: 2 }; // Strip Miner I
  const tank = { typeID: 2_048, quantity: 5 }; // Damage Control II, which changes no yield
  const upgrade = { typeID: 22_542, quantity: 1 }; // Mining Laser Upgrade I
  const plain = yieldOf([strips, tank]);
  const last = yieldOf([strips, tank, upgrade]);
  assert.equal(last.length, 2);
  assert.ok(last[0] > plain[0], `the upgrade in the eighth place gave ${last[0]} m3 against ${plain[0]} without it`);
  assert.deepEqual(yieldOf([upgrade, strips, tank]), last, "the order of the modules changed the yield");
});

// ---------------------------------------------------------------------------
// The two axes an untrained, drone-free comparison could not see.
//
// Everything above compares two miners with no skills and no drones. Both
// paths agreed there and both were wrong: `completeVirtualMiningDuty` passed
// no skill map at all, so an unobserved pilot mined at level 0 while the same
// pilot observed mined with Astrogeology and its hull specialisation, and an
// unobserved miner's mining drones contributed nothing whatever. The cases
// below are the ones that would have caught each.

// A Retriever with two strip miners: the fit the industrial-crew doctrines fly.
const TRAINED_FIT = Object.freeze({
  shipTypeID: 17_478, // Retriever
  modules: Object.freeze([{ typeID: 17_912, quantity: 2 }]), // Strip Miner I
  resourceFamily: "ore",
});

// Stated by type ID rather than resolved by name because a test is not a
// doctrine -- nothing here reaches a spawner. Mining and Astrogeology are the
// yield skills, Mining Barge the hull specialisation, and the three drone
// skills are what a mining-drone bay implies.
const TRAINED_PILOT_SKILLS = Object.freeze([
  { typeID: 3_386, level: 5 }, // Mining
  { typeID: 3_410, level: 5 }, // Astrogeology
  { typeID: 17_940, level: 5 }, // Mining Barge
  { typeID: 3_436, level: 5 }, // Drones
  { typeID: 3_438, level: 5 }, // Mining Drone Operation
  { typeID: 22_541, level: 5 }, // Mining Drone Specialization
]);

const MINING_DRONE_II_TYPE_ID = 10_250;
const HORNET_II_TYPE_ID = 2_486;

function createFullService() {
  return createMiningOffGridCycleService({
    buildMiningModuleSnapshot,
    buildOffGridDroneMiningSnapshots,
    resolveItemByTypeID,
  });
}

test("a trained pilot mines more off-grid than an untrained one", { skip: fitUnavailable }, () => {
  const service = createFullService();
  const untrained = service.buildOffGridModuleSnapshots(TRAINED_FIT);
  const trained = service.buildOffGridModuleSnapshots({
    ...TRAINED_FIT,
    skillMap: buildSkillMap(TRAINED_PILOT_SKILLS),
  });

  assert.equal(untrained.length, trained.length, "the same fit resolved a different module count");
  assert.ok(
    trained[0].miningAmountM3 > untrained[0].miningAmountM3,
    `a trained strip miner yielded ${trained[0].miningAmountM3} against an untrained ` +
      `${untrained[0].miningAmountM3} -- the skill map is not reaching the snapshot`,
  );
});

test(
  "the same pilot's skills reach the off-grid snapshot and the observed one alike",
  { skip: fitUnavailable },
  () => {
    const service = createFullService();
    const skillMap = buildSkillMap(TRAINED_PILOT_SKILLS);

    // The observed side, as the NPC path builds it: a real ship item, real
    // fitted items in real slot flags, and the entity's own skill map.
    const shipItem = {
      itemID: 900_001,
      typeID: TRAINED_FIT.shipTypeID,
      groupID: 463,
      categoryID: 6,
      quantity: 1,
      stacksize: 1,
      singleton: 1,
    };
    const fittedItems = [27, 28].map((flagID, index) => ({
      itemID: 900_002 + index,
      typeID: 17_912,
      quantity: 1,
      stacksize: 1,
      singleton: 1,
      flagID,
      online: true,
    }));
    const observed = fittedItems.map((moduleItem) => buildMiningModuleSnapshot({
      shipItem,
      moduleItem,
      effectRecord: null,
      fittedItems,
      skillMap,
    }));
    const offGrid = service.buildOffGridModuleSnapshots({ ...TRAINED_FIT, skillMap });

    assert.equal(offGrid.length, observed.length, "the reconstructed fit lost a module");
    for (let index = 0; index < observed.length; index += 1) {
      assert.equal(
        offGrid[index].miningAmountM3,
        observed[index].miningAmountM3,
        "a trained miner's yield differs between the two paths",
      );
      assert.equal(
        offGrid[index].durationMs,
        observed[index].durationMs,
        "a trained miner's cycle time differs between the two paths",
      );
      assert.equal(
        offGrid[index].wasteProbability,
        observed[index].wasteProbability,
        "the waste roll differs between the two paths, so the distributions cannot match",
      );
    }
  },
);

test("an actor's skill map is the doctrine's own skills", () => {
  const fittedShipProfile = require(path.join(
    repoRoot,
    "server/src/space/npc/governance/fittedShipProfile",
  ));
  // No profile row exists in a bare test store, so the loadout lookup is
  // short-circuited: the actor's own list is what is being checked.
  const skillMap = fittedShipProfile.resolveActorSkillMap(
    { pilotSkills: TRAINED_PILOT_SKILLS },
    { loadout: null },
  );

  assert.equal(skillMap.size, TRAINED_PILOT_SKILLS.length);
  for (const entry of TRAINED_PILOT_SKILLS) {
    assert.equal(
      skillMap.get(entry.typeID).effectiveSkillLevel,
      entry.level,
      `skill ${entry.typeID} did not survive into the map the cycle is computed with`,
    );
  }
});

test("an unobserved miner's mining drones mine", { skip: fitUnavailable }, () => {
  const service = createFullService();
  const skillMap = buildSkillMap(TRAINED_PILOT_SKILLS);
  const droneBay = [{ typeID: MINING_DRONE_II_TYPE_ID, quantity: 5 }];

  const lasersOnly = service.buildOffGridYieldSnapshots({ ...TRAINED_FIT, skillMap });
  const withDrones = service.buildOffGridYieldSnapshots({ ...TRAINED_FIT, skillMap, droneBay });

  assert.ok(
    withDrones.length > lasersOnly.length,
    "a bay of five mining drones added no yield channel at all, which is the bug",
  );
  const droneSnapshots = withDrones.filter((snapshot) => snapshot.drone === true);
  assert.equal(droneSnapshots.length, 5, "five drones in the bay produced a different flight");
  for (const snapshot of droneSnapshots) {
    assert.ok(snapshot.miningAmountM3 > 0, "a mining drone resolved to no yield");
    assert.ok(snapshot.durationMs > 0, "a mining drone resolved to no cycle time");
    assert.equal(snapshot.family, "ore");
  }
  assert.equal(
    new Set(withDrones.map((snapshot) => snapshot.moduleID)).size,
    withDrones.length,
    "a drone and a module claimed the same moduleID, which the cycle schedule sorts on",
  );
});

test("an off-grid drone rolls neither waste nor a critical, as an observed one does not", () => {
  // The observed drone lane passes these four zeroes into
  // `computeMiningCycleOutcome` (services/drone/droneRuntime). An off-grid
  // drone snapshot carries them, so the two make the same call.
  const droneSnapshot = {
    family: "ore",
    moduleID: -100_001,
    durationMs: 60_000,
    miningAmountM3: 68.0625,
    wasteVolumeMultiplier: 0,
    wasteProbability: 0,
    critChance: 0,
    critQuantityMultiplier: 0,
    drone: true,
  };
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot });

  const observed = runObservedCycle(
    droneSnapshot,
    buildRoid(),
    35_000,
    createRngPair(4_242),
  );
  const offGrid = service.runOffGridMiningCycles({
    snapshots: [droneSnapshot],
    mineables: [buildRoid()],
    capacityM3: 35_000,
    elapsedMs: droneSnapshot.durationMs,
    ...createRngPair(4_242),
  });

  assert.equal(offGrid.cyclesRun, 1);
  const allocation = offGrid.allocations[0];
  assert.equal(allocation.transferredQuantity, observed.transferredQuantity);
  assert.equal(allocation.wastedQuantity, 0, "a drone wasted ore, which no drone does");
  assert.equal(allocation.requestedQuantity, observed.depletedQuantity);
});

test("off-grid drones fly no further than the hull allows", { skip: fitUnavailable }, () => {
  const service = createFullService();

  // A Retriever carries 50 Mbit/s of bandwidth and a Mining Drone II draws 5,
  // so ten would fit -- but the active-drone cap is five, and it bites first.
  const snapshots = service.buildOffGridDroneSnapshots({
    ...TRAINED_FIT,
    skillMap: buildSkillMap(TRAINED_PILOT_SKILLS),
    droneBay: [{ typeID: MINING_DRONE_II_TYPE_ID, quantity: 25 }],
  });

  assert.equal(
    snapshots.length,
    5,
    `an unobserved miner flew ${snapshots.length} drones, which its hull could not launch`,
  );
});

test("a bay of combat drones adds no mining yield", { skip: fitUnavailable }, () => {
  const service = createFullService();

  assert.deepEqual(
    service.buildOffGridDroneSnapshots({
      ...TRAINED_FIT,
      skillMap: buildSkillMap(TRAINED_PILOT_SKILLS),
      // Hornet II -- what every industrial-crew mining doctrine actually
      // carries today, and it is there to shoot rather than to dig.
      droneBay: [{ typeID: HORNET_II_TYPE_ID, quantity: 5 }],
    }),
    [],
    "a combat drone was counted as a mining channel",
  );
});

test("a service built with no drone builder simply has no drone channel", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot });
  assert.deepEqual(
    service.buildOffGridDroneSnapshots({
      shipTypeID: 17_478,
      modules: [{ typeID: 17_912, quantity: 2 }],
      droneBay: [{ typeID: MINING_DRONE_II_TYPE_ID, quantity: 5 }],
      resourceFamily: "ore",
    }),
    [],
  );
});

// ---- b35: a hull whose mining hold does not resolve is capped, not unlimited ----
test("capacity 0 is the 5,000 m3 fallback, not unlimited, and warns once per hull type", () => {
  const warns = [];
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot, warn: line => warns.push(line) });
  const run = shipTypeID => service.runOffGridMiningCycles({
    snapshots: [STRIP_MINER_SNAPSHOT], mineables: [buildRoid({ remainingQuantity: 100_000_000 })],
    capacityM3: 0, shipTypeID, elapsedMs: STRIP_MINER_SNAPSHOT.durationMs * 40, ...createRngPair(3) });
  const first = run(4321);
  assert.ok(first.transferredVolumeM3 <= 5_000, `${first.transferredVolumeM3} m3 over the fallback`);
  assert.ok(first.transferredVolumeM3 > 0, "mining goes on, capped");
  assert.equal(first.stopReason, "cargo");
  run(4321);
  assert.equal(warns.length, 1, "once per hull type");
  assert.match(warns[0], /mining hold unknown for type 4321, using fallback 5000 m3/);
  run(8765);
  assert.equal(warns.length, 2);
});

test("a legal big hold mines exactly as before: 100,000 m3 and a million give the same run", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot, warn() { throw new Error("no warning for a known hold"); } });
  const run = capacityM3 => service.runOffGridMiningCycles({
    snapshots: [STRIP_MINER_SNAPSHOT], mineables: [buildRoid({ remainingQuantity: 100_000_000 })],
    capacityM3, elapsedMs: STRIP_MINER_SNAPSHOT.durationMs * 20, ...createRngPair(3) });
  const a = run(100_000), b = run(1_000_000);
  assert.ok(a.transferredVolumeM3 > 5_000, "more than the fallback would allow");
  assert.equal(a.transferredVolumeM3, b.transferredVolumeM3);
  assert.equal(a.cyclesRun, 20);
});
