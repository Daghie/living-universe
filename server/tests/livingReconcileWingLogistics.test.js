"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// #405 (spec SPEC-b23-405-population-ceiling, Option A). A new lore world gives every police / convoy wing one
// wing-logistics pilot after the plan (applyWingLogistics, owner 31 Oct 2026), numbered past the target. The
// reconcile builds its comparison plan with wingLogistics:false, so each of those saved wings is one pilot larger
// than its planned twin. Before the fix the size compare missed every one of them: the saved wing was kept as
// allocation drift and its twin was listed as "whole flight held until the allocation ceiling has room" (662
// phantom pending keys at 5000), the Monitor showed migration pending forever and every boot ran a full reconcile.
// These rows build the REAL 5,000-pilot lore plan, in memory only (no world or market database).
const T1 = 1_700_000_000_000;
const TARGET = 5000;
const HOME_ROUTE_329 = "lowsec_patrol_60014326_home_30001840";
let built = null;
function setup() {
  if (built) return built;
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
  });
  const passes = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses")
    .createPopulationPasses({ resolveProfileID: () => 1 });
  const genesisJSON = JSON.stringify(api.plan.buildPopulationPlan(TARGET, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 }));
  const genesis = () => JSON.parse(genesisJSON);
  const first = api.plan.reconcilePopulationPlan(genesis(), TARGET, T1 + 1000);
  built = { api, passes, genesis, genesisJSON, first };
  return built;
}
const logiWings = (state, passes) => Object.values(state.flights).filter(flight => flight.actorIDs.some(id =>
  passes.isWingLogisticsPilot(state, state.actors[id], TARGET)));
const sorted = obj => JSON.stringify(Object.keys(obj).sort().map(key => [key, obj[key]]));

test("R1: a new lore world's logistics wings match their planned twins (no phantom pending)", { skip }, () => {
  const { genesis, first, passes } = setup();
  const saved = genesis();
  assert.ok(logiWings(saved, passes).length > 0, "fixture: the plan has wing-logistics wings");
  assert.deepEqual(first.pendingFlightKeys, [], "pending keys");
  assert.equal(first.keptFlights, Object.keys(saved.flights).length, "every saved flight matched");
  assert.equal(first.mintedFlights, 0, "minted");
  assert.equal(first.retiredFlights, 0, "retired");
  assert.deepEqual(first.state.populationMigration.grandfatheredFlightIDs, [], "no flight kept as allocation drift");
});

test("R2: a second reconcile of the reconciled world changes nothing", { skip }, () => {
  const { api, first } = setup();
  const before = JSON.parse(JSON.stringify(first.state));
  const second = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(first.state)), TARGET, T1 + 2000);
  assert.deepEqual(second.pendingFlightKeys, []);
  assert.equal(second.keptFlights, first.keptFlights);
  assert.equal(second.mintedFlights, 0);
  assert.equal(sorted(second.state.flights), sorted(before.flights), "flights");
  assert.equal(sorted(second.state.actors), sorted(before.actors), "actors");
});

test("R3: reconcile creates, renames and removes no pilot, and keeps every flight ID and crew", { skip }, () => {
  const { genesis, first } = setup();
  const saved = genesis();
  assert.equal(sorted(first.state.actors), sorted(saved.actors), "actor map byte-identical");
  assert.deepEqual(Object.keys(first.state.flights).sort(), Object.keys(saved.flights).sort(), "flight IDs");
  for (const [flightID, flight] of Object.entries(saved.flights)) {
    assert.deepEqual(first.state.flights[flightID].actorIDs, flight.actorIDs, `crew of ${flightID}`);
  }
});

test("R4a: a logistics wing that is really missing is minted again (without a new logistics pilot) when there is room", { skip }, () => {
  const { api, genesis, passes } = setup();
  const saved = genesis();
  const wing = logiWings(saved, passes)[0];
  for (const id of wing.actorIDs) delete saved.actors[id];
  delete saved.flights[wing.flightID];
  const result = api.plan.reconcilePopulationPlan(saved, TARGET, T1 + 1000);
  assert.deepEqual(result.pendingFlightKeys, []);
  assert.equal(result.mintedFlights, 1, "the missing wing is minted");
  assert.equal(result.keptFlights, Object.keys(saved.flights).length);
});

test("R4b: real route drift on a logistics wing is still kept as drift, never matched or retired", { skip }, () => {
  const { api, genesis, passes } = setup();
  const saved = genesis();
  const wing = logiWings(saved, passes).find(flight => flight.family === "police");
  wing.routeID = `${wing.routeID}_drifted_405`;
  const result = api.plan.reconcilePopulationPlan(saved, TARGET, T1 + 1000);
  assert.ok(result.state.populationMigration.grandfatheredFlightIDs.includes(wing.flightID), "kept as drift (owner 3 Oct)");
  assert.deepEqual(result.state.flights[wing.flightID].actorIDs, wing.actorIDs, "crew unchanged");
  assert.equal(result.retiredFlights, 0);
  // #599: the world is full, so the twin is held for ceiling room, not pending (the next start does not re-plan).
  assert.deepEqual(result.pendingFlightKeys, []);
  assert.equal(result.ceilingHeldFlightKeys.length, 1, "only its own twin waits for room");
  assert.equal(result.ceilingHeldFlightKeys[0].reason, "whole flight held until the allocation ceiling has room");
});

test("R4c: an extra pilot that is not a wing-logistics pilot does not make a wing match a smaller twin", { skip }, () => {
  const { api, genesis, passes } = setup();
  const saved = genesis();
  const wing = logiWings(saved, passes).find(flight => flight.family === "police");
  const logiID = wing.actorIDs.find(id => passes.isWingLogisticsPilot(saved, saved.actors[id], TARGET));
  saved.actors[logiID].loreFleetSubprofile = "one per wing";
  const result = api.plan.reconcilePopulationPlan(saved, TARGET, T1 + 1000);
  assert.ok(result.state.populationMigration.grandfatheredFlightIDs.includes(wing.flightID), "size compare unchanged for it");
  assert.equal(result.pendingFlightKeys.length + result.ceilingHeldFlightKeys.length, 1);
});

test("R4d: wings without a logistics pilot match exactly as before", { skip }, () => {
  const { genesis, first, passes } = setup();
  const saved = genesis();
  const logi = new Set(logiWings(saved, passes).map(flight => flight.flightID));
  const plain = Object.values(saved.flights).filter(flight => !logi.has(flight.flightID));
  assert.ok(plain.length > 0 && logi.size > 0);
  for (const flight of plain) assert.ok(first.state.flights[flight.flightID], `kept ${flight.flightID}`);
});

test("R5: the reconciled new world passes the startup exact-persisted gate (no full reconcile on the next boot)", { skip }, () => {
  const { first, passes } = setup();
  const livingCoverage = require("../src/space/npc/ambientTraffic/livingUniverseCoverage");
  const state = first.state;
  const migration = state.populationMigration;
  assert.equal(migration.status, "complete", "census migration status");
  assert.deepEqual(migration.pendingFlightKeys, []);
  assert.deepEqual(migration.grandfatheredBusyFlightIDs, []);
  assert.ok(Object.keys(state.actors).length <= TARGET + passes.wingLogisticsAllowance(state, TARGET), "actor ceiling");
  assert.equal(livingCoverage.isCoverageSatisfied(state, TARGET), true, "coverage");
});

test("R6: a saved b22 world carrying the phantom pending list clears it in one reconcile, pilots unchanged", { skip }, () => {
  const { api, genesis, passes } = setup();
  const saved = genesis();
  const wings = logiWings(saved, passes);
  saved.populationMigration = { status: "pending", pendingFlightKeys: wings.map(flight => ({
    key: `${flight.family}|${flight.spawnGroupID}|${flight.routeID}|${flight.operationalBaseStationID}`,
    coverageKey: flight.coverageKey || null, family: flight.family, size: flight.actorIDs.length - 1,
    reason: "whole flight held until the allocation ceiling has room",
  })), grandfatheredBusyFlightIDs: [], grandfatheredFlightIDs: wings.map(flight => flight.flightID) };
  const actorsBefore = sorted(saved.actors);
  const flightIDs = Object.keys(saved.flights).sort();
  const result = api.plan.reconcilePopulationPlan(saved, TARGET, T1 + 1000);
  assert.deepEqual(result.state.populationMigration.pendingFlightKeys, []);
  assert.deepEqual(result.state.populationMigration.grandfatheredFlightIDs, []);
  assert.equal(result.state.populationMigration.status, "complete");
  assert.deepEqual(Object.keys(result.state.flights).sort(), flightIDs);
  assert.equal(sorted(result.state.actors), actorsBefore);
});

test("R7 (#329): the True Power home-guard police wing is kept after reconcile, not pending", { skip }, () => {
  const { genesis, first } = setup();
  const home = Object.values(genesis().flights).filter(flight => flight.routeID === HOME_ROUTE_329 && flight.family === "police");
  assert.ok(home.length >= 1, "planned at genesis");
  for (const flight of home) {
    assert.ok(first.state.flights[flight.flightID], `${flight.flightID} kept`);
    assert.ok(!first.state.populationMigration.grandfatheredFlightIDs.includes(flight.flightID), "matched, not drift");
  }
  assert.ok(!first.pendingFlightKeys.some(row => String(row.key).includes(HOME_ROUTE_329)), "no pending twin");
});

test("R8: reconcile keeps the world's lore and scout revisions (they decide the logistics allowance and the next plan)", { skip }, () => {
  const { first, passes } = setup();
  assert.equal(first.state.loreFleetRevision, 1, "loreFleetRevision");
  assert.equal(first.state.scoutRevision, 1, "scoutRevision");
  assert.ok(passes.wingLogisticsAllowance(first.state, TARGET) > 0, "allowance still counted");
});

test("R8b: a pre-lore saved world does not gain the lore or scout revision from a reconcile", { skip }, () => {
  const { api } = setup();
  const legacy = api.plan.buildPopulationPlan(400, T1);
  assert.equal(legacy.loreFleetRevision, undefined);
  const result = api.plan.reconcilePopulationPlan(legacy, 400, T1 + 1000);
  assert.equal(result.state.loreFleetRevision, undefined);
  assert.equal(result.state.scoutRevision, undefined);
});

// P1 (Perf c2dea4f5): the real start path on the test throwaway store. A new 1,000-pilot world is built, a reconcile is
// forced once (allocation revision cleared, as an install or resize would), and the start after that must take the
// exact-persisted path: no "population reconciled" line, no comparison plan. Before the fix that start reconciled
// again (phantom pending keys, and the lore revision lost by the first reconcile). Open times go to the diagnostics.
test("P1: after one reconcile the next start takes the exact-persisted path (no full reconcile)", { skip, timeout: 290000 }, async (t) => {
  const { finishPendingSave } = require("./helpers/finishPending");
  const lines = [];
  const log = { info: m => lines.push(String(m)), warn: m => lines.push(String(m)), error: m => lines.push(String(m)),
    debug() {}, log() {}, success() {} };
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniversePopulationSize: 1000, xEveEnabled: false, livingConflictEnabled: false };
  const dependencies = { config, log,
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: {
      ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
      ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }),
      flushPersistedBaselines: () => ({ success: true }),
    } };
  const runtimeModule = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const open = async (now) => {
    const runtime = runtimeModule.createLivingUniverseRuntime(dependencies);
    const started = process.hrtime.bigint();
    await finishPendingSave(() => runtime.pass.open({ scenes: new Map() }, now), {
      pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING"],
    });
    return Number(process.hrtime.bigint() - started) / 1e6;
  };
  runtimeModule.createLivingUniverseRuntime(dependencies).machines.getCorporationStockLedger().clear();
  const genesisMs = await open(T1);
  const genesis = store.readState();
  assert.equal(genesis.loreFleetRevision, 1, "fixture: a fresh install is a lore world");
  const ids = Object.keys(genesis.actors).sort();

  const forced = store.readState();
  forced.factionAllocationRevision = 0; // the next start goes through the reconcile once
  store.writeState(forced, { fullRewrite: true, metaDirty: true, roamingDirty: true, reconcileEncounterRows: true });
  lines.length = 0;
  const reconcileMs = await open(T1 + 1000);
  const reconciledLine = lines.find(line => /population reconciled/.test(line)) || "";
  assert.match(reconciledLine, /minted=0 .*pending=0\)/, reconciledLine || lines.join("\n"));
  const afterReconcile = store.readState();
  assert.equal(afterReconcile.loreFleetRevision, 1, "the reconcile keeps the lore revision");
  assert.deepEqual(afterReconcile.populationMigration.pendingFlightKeys, []);

  lines.length = 0;
  const exactMs = await open(T1 + 2000);
  assert.ok(!lines.some(line => /population reconciled|Skill tier ladder/.test(line)), lines.join("\n"));
  assert.deepEqual(Object.keys(store.readState().actors).sort(), ids, "same pilots through all three starts");
  t.diagnostic(`P1 open ms (1000 pilots): genesis=${genesisMs.toFixed(0)} forced-reconcile=${reconcileMs.toFixed(0)} ` +
    `next-start=${exactMs.toFixed(0)}`);
});

// R9 (CPL 10 Nov 2026): a b22 world reconciled before this fix was saved without loreFleetRevision / scoutRevision.
// The reconcile restores them from what only lore genesis writes (lore actors, lore scout flights) and says so once.
function loggedApi() {
  const lines = [];
  const log = { info: m => lines.push(String(m)), warn: m => lines.push(String(m)), error: m => lines.push(String(m)),
    debug() {}, log() {}, success() {} };
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({ log,
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
  return { api, lines, restoredLines: () => lines.filter(line => /\[LivingUniverse\] restored .* from actors\/flights/.test(line)) };
}
function strippedB22World(saved, passes) {
  const wings = logiWings(saved, passes);
  delete saved.loreFleetRevision;
  delete saved.scoutRevision;
  delete saved.wingLogisticsBase; // a b22 save predates the numbering range too
  delete saved.wingLogisticsTop;
  saved.populationMigration = { status: "pending", pendingFlightKeys: wings.map(flight => ({
    key: `${flight.family}|${flight.spawnGroupID}|${flight.routeID}|${flight.operationalBaseStationID}`,
    family: flight.family, size: flight.actorIDs.length - 1, reason: "whole flight held until the allocation ceiling has room",
  })), grandfatheredBusyFlightIDs: [], grandfatheredFlightIDs: wings.map(flight => flight.flightID) };
  return saved;
}

test("R9a: a world saved without its lore revision gets it back, plans lore and passes the exact gate", { skip }, () => {
  const { genesis, passes } = setup();
  const { api, restoredLines } = loggedApi();
  const livingCoverage = require("../src/space/npc/ambientTraffic/livingUniverseCoverage");
  const saved = strippedB22World(genesis(), passes);
  const actorsBefore = sorted(saved.actors);
  const flightIDs = Object.keys(saved.flights).sort();
  const result = api.plan.reconcilePopulationPlan(saved, TARGET, T1 + 1000);
  assert.equal(restoredLines().length, 1, "one restore line");
  assert.match(restoredLines()[0], /loreFleetRevision\/scoutRevision/);
  assert.equal(result.state.loreFleetRevision, 1);
  assert.equal(result.state.scoutRevision, 1);
  assert.deepEqual(result.pendingFlightKeys, []);
  assert.equal(result.mintedFlights, 0);
  assert.equal(result.retiredFlights, 0);
  assert.equal(result.keptFlights, flightIDs.length, "the lore plan matches every saved flight");
  assert.deepEqual(result.state.populationMigration.grandfatheredFlightIDs, []);
  assert.equal(result.state.populationMigration.status, "complete");
  assert.ok(passes.wingLogisticsAllowance(result.state, TARGET) > 0, "allowance counted again");
  assert.ok(Object.keys(result.state.actors).length <= TARGET + passes.wingLogisticsAllowance(result.state, TARGET));
  assert.equal(livingCoverage.isCoverageSatisfied(result.state, TARGET), true);
  assert.deepEqual(Object.keys(result.state.flights).sort(), flightIDs);
  assert.equal(sorted(result.state.actors), actorsBefore, "the restore creates or retires no pilot");
});

test("R9b: a true pre-lore world (no lore actor) stays pre-lore and logs no restore", { skip }, () => {
  const { api, restoredLines } = loggedApi();
  const legacy = api.plan.buildPopulationPlan(400, T1);
  assert.ok(!Object.values(legacy.actors).some(actor => actor.loreFleetRevision === 1), "fixture: pre-lore actors");
  const result = api.plan.reconcilePopulationPlan(legacy, 400, T1 + 1000);
  assert.equal(result.state.loreFleetRevision, undefined);
  assert.equal(result.state.scoutRevision, undefined);
  assert.deepEqual(restoredLines(), []);
});

test("R9c: the restore is idempotent: the next reconcile logs nothing and changes nothing", { skip }, () => {
  const { genesis, passes } = setup();
  const { api, restoredLines } = loggedApi();
  const once = api.plan.reconcilePopulationPlan(strippedB22World(genesis(), passes), TARGET, T1 + 1000);
  const again = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(once.state)), TARGET, T1 + 2000);
  assert.equal(restoredLines().length, 1, "only the first reconcile restores");
  assert.deepEqual(again.pendingFlightKeys, []);
  assert.equal(sorted(again.state.flights), sorted(once.state.flights));
  assert.equal(sorted(again.state.actors), sorted(once.state.actors));
});

test("R9d: scoutRevision comes back only when the world has a lore scout flight", { skip }, () => {
  const { api, restoredLines } = loggedApi();
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const noScouts = api.plan.buildPopulationPlan(1000, T1, { loreFleetRevision: lore.REVISION });
  assert.ok(!Object.values(noScouts.flights).some(flight => flight.pirateRole === "scout"), "fixture: no scout flights");
  delete noScouts.loreFleetRevision;
  const result = api.plan.reconcilePopulationPlan(noScouts, 1000, T1 + 1000);
  assert.equal(result.state.loreFleetRevision, 1);
  assert.equal(result.state.scoutRevision, undefined, "a saved world never gains scouts by migration");
  assert.equal(restoredLines().length, 1);
  assert.doesNotMatch(restoredLines()[0], /scoutRevision/);
});

// P2: the same restore on the real start path. A new 1,000-pilot world is saved the way a pre-fix reconcile left it
// (no lore or scout revision); the next start reconciles once and restores them, and the start after it is exact.
test("P2: a start on a world that lost its lore revision restores it, and the next start is exact", { skip, timeout: 290000 }, async () => {
  const { finishPendingSave } = require("./helpers/finishPending");
  const lines = [];
  const log = { info: m => lines.push(String(m)), warn: m => lines.push(String(m)), error: m => lines.push(String(m)),
    debug() {}, log() {}, success() {} };
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniversePopulationSize: 1000, xEveEnabled: false, livingConflictEnabled: false };
  const dependencies = { config, log,
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: {
      ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
      ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }),
      flushPersistedBaselines: () => ({ success: true }),
    } };
  const runtimeModule = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const open = (now) => finishPendingSave(() => runtimeModule.createLivingUniverseRuntime(dependencies)
    .pass.open({ scenes: new Map() }, now), {
    pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING"],
  });
  // P1 leaves its new world in the throwaway store; run alone, this row makes one.
  if (Object.keys(store.readState().actors || {}).length === 0) {
    runtimeModule.createLivingUniverseRuntime(dependencies).machines.getCorporationStockLedger().clear();
    await open(T1 + 10000);
  }
  const stripped = store.readState();
  assert.equal(stripped.loreFleetRevision, 1, "fixture: a fresh install is a lore world");
  const ids = Object.keys(stripped.actors).sort();
  delete stripped.loreFleetRevision;
  delete stripped.scoutRevision;
  delete stripped.wingLogisticsBase;
  delete stripped.wingLogisticsTop;
  store.writeState(stripped, { fullRewrite: true, metaDirty: true, roamingDirty: true, reconcileEncounterRows: true });
  assert.equal(store.readState().loreFleetRevision, undefined, "fixture: saved without the revision");
  lines.length = 0;
  await open(T1 + 11000);
  assert.ok(lines.some(line => /restored loreFleetRevision\/scoutRevision\/wingLogisticsBase=\d+\/wingLogisticsTop=\d+ from actors\/flights/.test(line)), lines.join("\n"));
  assert.match(lines.find(line => /population reconciled/.test(line)) || "", /minted=0 .*pending=0\)/, lines.join("\n"));
  const restored = store.readState();
  assert.equal(restored.loreFleetRevision, 1);
  assert.equal(restored.scoutRevision, 1);
  lines.length = 0;
  await open(T1 + 12000);
  assert.ok(!lines.some(line => /population reconciled|\] restored |Skill tier ladder/.test(line)), lines.join("\n"));
  assert.deepEqual(Object.keys(store.readState().actors).sort(), ids, "same pilots through every start");
});

// R10 (CPL 10 Nov 2026): the logistics pilots are the ones numbered after the plan size at lore GENESIS
// (wingLogisticsBase .. wingLogisticsTop), not after the current target, so a resize neither hides them nor invents them.
const numberOf = id => Number(/(\d+)$/.exec(String(id))[1]);
const logiActorIDs = (state, passes) => Object.values(state.actors)
  .filter(actor => passes.isWingLogisticsPilot(state, actor)).map(actor => actor.actorID).sort();
let resized = null;
function resizedUp() {
  if (resized) return resized;
  const { api, genesis, passes } = setup();
  const saved = genesis();
  const up = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(saved)), 6000, T1 + 1000);
  const next = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(up.state)), 6000, T1 + 2000);
  resized = { saved, up, next, passes };
  return resized;
}

test("R10a: a resize up keeps matching the logistics wings; only the logistics pilots of its new wings are new logistics", { skip }, () => {
  const { saved, up, passes } = resizedUp();
  assert.equal(saved.wingLogisticsBase, TARGET, "fixture: genesis numbers the logistics pilots after the plan size");
  assert.ok(saved.wingLogisticsTop > TARGET);
  const logiWingIDs = new Set(logiWings(saved, passes).map(flight => flight.flightID));
  const drift = up.state.populationMigration.grandfatheredFlightIDs;
  assert.deepEqual(drift.filter(id => logiWingIDs.has(id)), [], "no logistics wing falls back to drift");
  for (const id of logiWingIDs) assert.ok(up.state.flights[id], `${id} kept`);
  assert.equal(up.retiredFlights, 0);
  assert.ok(up.mintedFlights > 0, "the resize mints its genuinely new flights");
  // Resize at restart (owner Q3, 19 Nov 2026): the wings a grow mints get their logistics pilot, marked wingLogisticsGrown.
  const grownLogi = Object.values(up.state.actors).filter(actor => actor.wingLogisticsGrown === true).map(actor => actor.actorID);
  assert.ok(grownLogi.length > 0, "the new wings got logistics pilots");
  assert.ok(grownLogi.every(id => !saved.actors[id]));
  assert.deepEqual(logiActorIDs(up.state, passes), [...logiActorIDs(saved, passes), ...grownLogi].sort(),
    "the genesis logistics pilots plus the new wings' ones");
  // The resize mints police pilots with the lore escort duty, in police/convoy flights, numbered past the top: the very
  // shape of a logistics pilot. None of them may be read as one.
  const escortDutyMinted = Object.values(up.state.actors).filter(actor => !saved.actors[actor.actorID] &&
    actor.wingLogisticsGrown !== true &&
    actor.role === "police" && actor.loreFleetSubprofile === "escort" && actor.loreFleetRevision === 1 &&
    ["police", "defence", "escort", "convoy"].includes(up.state.flights[actor.flightID]?.family));
  assert.ok(escortDutyMinted.length > 0, "fixture: the resize mints escort-duty police");
  assert.ok(escortDutyMinted.every(actor => numberOf(actor.actorID) > saved.wingLogisticsTop));
  assert.deepEqual(escortDutyMinted.filter(actor => passes.isWingLogisticsPilot(up.state, actor)).map(actor => actor.actorID), [],
    "no newly minted escort-duty police is read as a logistics pilot");
  assert.ok(Object.keys(up.state.actors).length - passes.wingLogisticsAllowance(up.state, 6000) <= 6000,
    "the minted pilots stay inside the new target");
  assert.ok(up.pendingFlightKeys.every(row => row.reason === "whole flight held until the allocation ceiling has room"));
});

test("R10b: a resize down reads no plan escort numbered past the new size as a logistics pilot", { skip }, () => {
  const { api, passes } = setup();
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const big = api.plan.buildPopulationPlan(6000, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 });
  const escortsPastNewSize = Object.values(big.actors).filter(actor => numberOf(actor.actorID) > TARGET &&
    numberOf(actor.actorID) <= 6000 && actor.role === "police" && actor.loreFleetSubprofile === "escort");
  assert.ok(escortsPastNewSize.length > 0, "fixture: plan escorts numbered 5001-6000 exist");
  const down = api.plan.reconcilePopulationPlan(big, TARGET, T1 + 1000);
  assert.equal(down.state.wingLogisticsBase, 6000, "base carried");
  assert.deepEqual(Object.values(down.state.actors).filter(actor => numberOf(actor.actorID) <= 6000 &&
    passes.isWingLogisticsPilot(down.state, actor)).map(actor => actor.actorID), []);
  assert.deepEqual(logiActorIDs(down.state, passes), logiActorIDs(big, passes));
  assert.equal(down.retiredFlights, 0, "a shrink never retires working pilots (owner 3 Oct)");
});

test("R10c: the reconcile after a resize keeps the range and changes nothing", { skip }, () => {
  const { saved, up, next, passes } = resizedUp();
  assert.equal(next.state.wingLogisticsBase, saved.wingLogisticsBase);
  assert.equal(next.state.wingLogisticsTop, saved.wingLogisticsTop);
  assert.equal(next.mintedFlights, 0);
  assert.equal(next.retiredFlights, 0);
  assert.equal(next.pendingFlightKeys.length, up.pendingFlightKeys.length);
  assert.deepEqual(logiActorIDs(next.state, passes), logiActorIDs(up.state, passes));
  assert.equal(sorted(next.state.actors), sorted(up.state.actors));
});

test("R10d: a lore world saved without the range gets base = its size and top = the end of its logistics run", { skip }, () => {
  const { genesis } = setup();
  const { api, restoredLines } = loggedApi();
  const saved = genesis();
  const { wingLogisticsBase: base, wingLogisticsTop: top } = saved;
  delete saved.wingLogisticsBase;
  delete saved.wingLogisticsTop;
  const result = api.plan.reconcilePopulationPlan(saved, TARGET, T1 + 1000);
  assert.equal(result.state.wingLogisticsBase, base);
  assert.equal(result.state.wingLogisticsTop, top);
  assert.equal(restoredLines().length, 1);
  assert.match(restoredLines()[0], new RegExp(`wingLogisticsBase=${base}/wingLogisticsTop=${top}`));
  assert.deepEqual(result.pendingFlightKeys, []);
  const again = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(result.state)), TARGET, T1 + 2000);
  assert.equal(restoredLines().length, 1, "restored once: the next reconcile logs nothing");
  assert.equal(again.state.wingLogisticsBase, base);
  assert.equal(again.state.wingLogisticsTop, top);
});
