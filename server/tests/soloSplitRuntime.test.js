"use strict";

// Solo split for existing worlds: the runtime port (livingUniverseRuntime getSoloSplit and friends).
// Fake-world runtime (createLivingUniverseRuntime with injected seams), no reference data.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const flightAssignments = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingFlightAssignments"));
const planner = require(path.join(__dirname, "../src/_secondary/soloSplit/planner"));
const world = require("./helpers/livingWorld");

const { fixture, FACTION, HOME_SYSTEM, STATION, NOW } = require("./helpers/soloSplitFixture");

const solos = state => Object.values(state.flights).filter(f => f.actorIDs.length === 1);

test("a split through the runtime keeps every index and the save batch right (units 8, 9)", () => {
  const { runtime, state } = fixture({ wings: 2 });
  runtime._testing.persistenceBatchForTest();
  const result = runtime.soloSplit.tick(NOW);
  assert.equal(result.changes, 1, JSON.stringify(runtime.soloSplit.status().blocked));
  assert.equal(solos(state).length, 3);
  assert.deepEqual(planner.audit(state), []);
  const { flightIDsBySystem, flightDeadlineQueue } = runtime._testing.soloSplitIndexesForTest();
  for (const flight of Object.values(state.flights)) {
    assert.ok(flightIDsBySystem.get(HOME_SYSTEM)?.has(flight.flightID), `${flight.flightID} in the by-system index`);
    assert.ok(flightDeadlineQueue.get(flight.flightID), `${flight.flightID} scheduled`);
  }
  const batch = runtime._testing.persistenceBatchForTest();
  for (const id of solos(state).map(f => f.flightID)) assert.ok(batch.dirtyFlightIDs.includes(id), `${id} dirty`);
  for (const id of solos(state).flatMap(f => f.actorIDs).slice(1)) assert.ok(batch.dirtyActorIDs.includes(id), `${id} dirty`);
  assert.ok(batch.metaDirty);
  const base = state.corporateTerritories.corporations[0].bases[0];
  for (const id of Object.keys(state.flights)) assert.ok(base.deploymentFlightIDs.includes(id));  // Escort demand rides with the split counters (S4, SS-13).
  const { escortDemand } = runtime.soloSplit.status();
  assert.ok(escortDemand && Number.isInteger(escortDemand.noWingMisses) && "freeEscortWings" in escortDemand, JSON.stringify(escortDemand));
});

test("new rows are held from work until the save is durable; the runtime hold sites honour it (M1)", () => {
  const epoch = { value: 0 };
  const { runtime, state } = fixture({ wings: 1, mark: 5, epoch });
  runtime.soloSplit.tick(NOW);
  const held = Object.values(state.flights).filter(f => f.soloSplitHeld === true);
  assert.equal(held.length, 3, "parent and both new rows");
  for (const flight of held) {
    assert.equal(flightAssignments.unreserved(flight), false);
    assert.equal(runtime.machines.shouldHoldFlightAwaitingStock(flight, NOW), true);
  }
  runtime.soloSplit.tick(NOW + 30_000);          // arms the mark (5)
  epoch.value = 6;
  runtime.soloSplit.tick(NOW + 60_000);
  assert.equal(Object.values(state.flights).filter(f => f.soloSplitHeld).length, 0);
  assert.equal(runtime.soloSplit.status().pendingDurable, 0);
});

test("a merge deletes rows cleanly: indexes, save batch, retired IDs, deployment lists (units 8, 9, N1)", () => {
  const epoch = { value: 0 };
  const { runtime, state, config } = fixture({ wings: 1, epoch });
  runtime.soloSplit.tick(NOW);
  runtime.soloSplit.tick(NOW + 30_000);
  epoch.value = 99;
  runtime.soloSplit.tick(NOW + 60_000);
  assert.equal(solos(state).length, 3);
  runtime._testing.persistenceBatchForTest();
  config.livingUniverseSoloPilotPercent = 0;
  const lowered = runtime.soloSplit.tick(NOW + 90_000);
  assert.equal(lowered.changes, 1, JSON.stringify(runtime.soloSplit.status().blocked));
  assert.deepEqual(Object.keys(state.flights), ["living_flight_0010"]);
  assert.equal(state.flights.living_flight_0010.actorIDs.length, 3);
  assert.equal(state.flights.living_flight_0010.coverageKey, `allocation:${FACTION}:hauler:10`);
  assert.deepEqual(planner.audit(state), []);
  const { flightIDsBySystem, indexedSystemByFlightID, flightDeadlineQueue } = runtime._testing.soloSplitIndexesForTest();
  assert.equal(state.retiredFlightIDs.length, 2);
  for (const id of state.retiredFlightIDs) {
    assert.equal(flightIDsBySystem.get(HOME_SYSTEM)?.has(id) || false, false, `${id} left the by-system index`);
    assert.equal(indexedSystemByFlightID.has(id), false);
    assert.equal(Boolean(flightDeadlineQueue.get(id)), false, `${id} left the wake queue`);
  }
  const batch = runtime._testing.persistenceBatchForTest();
  for (const id of state.retiredFlightIDs) assert.ok(batch.dirtyFlightIDs.includes(id), `${id} dirty (removed by the storage)`);
  assert.deepEqual(state.corporateTerritories.corporations[0].bases[0].deploymentFlightIDs, ["living_flight_0010"]);
});

test("the economy audit is asked only for flights that passed the row checks (M2)", () => {
  let calls = 0;
  const { runtime, state } = fixture({ wings: 3, economyBlockers: () => { calls += 1; return ["freight:job-1"]; } });
  for (const flight of Object.values(state.flights)) flight.freightJobID = "busy";
  for (let tick = 0; tick < 10; tick += 1) runtime.soloSplit.tick(NOW + tick * 30_000);
  assert.equal(calls, 0);
  for (const flight of Object.values(state.flights)) flight.freightJobID = null;
  runtime.soloSplit.tick(NOW + 400_000);
  assert.ok(calls >= 1 && calls <= 4, `${calls} economy audits`);
  const before = calls;
  runtime.soloSplit.tick(NOW + 410_000);
  assert.equal(calls, before, "a refusal is remembered for a minute");
  assert.equal(solos(state).length, 0);
});

// Review fix 1 (9c38ca29): the kill switch turned OFF while a change waits for its durable save. The module
// no longer ticks; the population's own pass releases the rows once the save is durable. The pass asks the
// economy for more than the split does; a stub answers "nothing" for every other question.
const quietEconomy = () => new Proxy({ getAllocationRetirementBlockers: () => [], shouldHoldReplacementFlight: () => false,
  registerReplacementLoss: () => [], registerSalvageOpportunity() {} }, { get: (target, key) => (key in target ? target[key] : () => undefined) });
test("switch turned OFF live: held rows are released by the population pass once durable", () => {
  const epoch = { value: 0 };
  const { runtime, state, config } = fixture({ wings: 1, epoch, economy: quietEconomy() });
  assert.equal(runtime.soloSplit.tick(NOW).changes, 1);
  assert.equal(Object.values(state.flights).filter(f => f.soloSplitHeld === true).length, 3);
  config.livingUniverseSoloSplitEnabled = false;
  for (let pass = 0; pass < 3; pass += 1) {
    const { passStartedAtMs } = runtime.pass.open(NOW + 1000 + pass * 1000);
    runtime.pass.close(NOW + 1000 + pass * 1000, passStartedAtMs);
    epoch.value += 10;                       // the save of that pass became durable
  }
  assert.deepEqual(Object.values(state.flights).filter(f => f.soloSplitHeld !== undefined).map(f => f.flightID), []);
});

test("held rows are not released by the pass before their save is durable (switch OFF)", () => {
  const epoch = { value: 0 };
  const { runtime, state, config } = fixture({ wings: 1, epoch, economy: quietEconomy() });
  runtime.soloSplit.tick(NOW);
  config.livingUniverseSoloSplitEnabled = false;
  for (let pass = 0; pass < 3; pass += 1) {
    const { passStartedAtMs } = runtime.pass.open(NOW + 1000 + pass * 1000);
    runtime.pass.close(NOW + 1000 + pass * 1000, passStartedAtMs);
  }
  assert.equal(Object.values(state.flights).filter(f => f.soloSplitHeld === true).length, 3, "no durable save, still held");
});

// Review fix 2 (9c38ca29): the economy freight pass keeps row objects across awaits. A row a merge deleted
// must not be able to take a job.
test("a row a merge deleted is neutralised: no pilots, held, so a stale reference takes no job", () => {
  const epoch = { value: 0 };
  const { runtime, state, config } = fixture({ wings: 1, epoch });
  runtime.soloSplit.tick(NOW);
  for (let tick = 1; tick < 4; tick += 1) { epoch.value += 10; runtime.soloSplit.tick(NOW + tick * 30_000); }
  const solos = Object.values(state.flights).filter(f => f.actorIDs.length === 1);
  assert.equal(solos.length, 3);
  const stale = solos.map(f => f);                 // what a freight pass collected before its await
  config.livingUniverseSoloPilotPercent = 0;
  let merged = false;
  for (let tick = 4; tick < 12 && !merged; tick += 1) {
    epoch.value += 10;
    runtime.soloSplit.tick(NOW + tick * 30_000);
    merged = Object.keys(state.flights).length === 1;
  }
  assert.ok(merged, JSON.stringify(runtime.soloSplit.status().blocked));
  const deleted = stale.filter(f => !state.flights[f.flightID]);
  assert.equal(deleted.length, 2);
  for (const row of deleted) {
    assert.deepEqual(row.actorIDs, [], `${row.flightID} keeps no pilot`);
    assert.equal(row.soloSplitHeld, true);
    assert.equal(flightAssignments.unreserved(row), false, "every hold site refuses it");
  }
  assert.deepEqual(planner.audit(state), []);
});

// Review nit 3 (design 4.3): a throw inside the apply pauses the module, marks the touched rows and logs.
test("a throw inside the apply pauses the module, says so and changes nothing more", () => {
  const { runtime, state } = fixture({ wings: 2 });
  const applyPlan = planner.applyPlan;
  const touchedParents = [];
  planner.applyPlan = (target, plan) => {
    // Half applied: the parent row is patched, then the step throws (as SOLO_SPLIT_ACTOR_MISSING would).
    touchedParents.push(plan.parentFlightID);
    Object.assign(target.flights[plan.parentFlightID], { soloSplitFrom: { test: true } });
    throw new Error("TEST_APPLY_THROW");
  };
  let result;
  try {
    assert.doesNotThrow(() => { result = runtime.soloSplit.tick(NOW); });
  } finally {
    planner.applyPlan = applyPlan;
  }
  assert.equal(result.changes, 0);
  const status = runtime.soloSplit.status();
  assert.match(String(status.paused), /^apply-failed:TEST_APPLY_THROW/);
  assert.equal(runtime.soloSplit.tick(NOW + 30_000).skipped, status.paused, "paused: no further change");
  const batch = runtime._testing.persistenceBatchForTest();
  assert.ok(batch.dirtyFlightIDs.includes(touchedParents[0]), "the half-applied row is saved as memory has it");
  void state;
});

test("switch off: no change at all (unit 11)", () => {
  const { runtime, state } = fixture({ wings: 2, config: { livingUniverseSoloSplitEnabled: false } });
  const before = JSON.stringify(state.flights);
  for (let tick = 0; tick < 20; tick += 1) assert.equal(runtime.soloSplit.tick(NOW + tick * 30_000).skipped, "disabled");
  assert.equal(JSON.stringify(state.flights), before);
});

test("every economy writer that names a flight checks the solo split hold (M1 census, per function)", () => {
  const root = path.join(__dirname, "../src");
  const writers = []; // { relative, name, body }: the function around each `assignedFlightID: flight.flightID`
  const declaration = /^\s*(async\s+)?function\s*\*?\s*(\w+)/;
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith(".js")) continue;
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      lines.forEach((line, at) => {
        if (!/assignedFlightID: flight\.flightID/.test(line)) return;
        let from = at;
        while (from > 0 && !declaration.test(lines[from])) from -= 1;
        let to = at + 1;
        while (to < lines.length && !declaration.test(lines[to])) to += 1;
        writers.push({ relative: path.relative(root, full).split(path.sep).join("/"),
          name: (lines[from].match(declaration) || [])[2] || "(top level)", body: lines.slice(from, to).join("\n") });
      });
    }
  };
  walk(path.join(root, "space/npc/ambientTraffic"));
  walk(path.join(root, "_secondary"));
  // A writer listed here (file#function) names a flight the solo split never makes or touches, or can never
  // reach while a row is held, with the reason. Review nit 5: the census names the function, not the file.
  const exempt = new Map([
    ["_secondary/planetaryOperators/planetTrip.js#start", "PI operators (shuttle-key one-pilot haulers) are never split or merged"],
    ["space/npc/ambientTraffic/livingEconomyRuntime.js#notifyMiningArrival",
      "needs a miningManifest with ore, which a fresh or held row never has (the split gate refuses a flight with a manifest)"],
  ]);
  assert.ok(writers.length >= 5, `found ${writers.length} writers`);
  const names = writers.map(w => `${w.relative}#${w.name}`);
  for (const key of exempt.keys()) assert.ok(names.includes(key), `exempt writer ${key} still exists (remove stale entries)`);
  for (const w of writers) {
    const key = `${w.relative}#${w.name}`;
    if (exempt.has(key)) continue;
    assert.match(w.body, /soloSplitHeld/, `${key} writes assignedFlightID without the hold check`);
  }
  // reserveJob is the one that used to pass the file-level check on its own: a second writer in that file must not hide behind it.
  assert.equal(names.filter(n => n === "space/npc/ambientTraffic/livingEconomyRuntime.js#reserveJob").length, 1);
});

test("the economy audit on a 20,000-job economy: one index walk, then cheap lookups (7b)", (t) => {
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const economy = createLivingEconomyRuntime({ config: {} });
  const jobs = Array.from({ length: 20_000 }, (_u, index) => ({ jobID: `job-${index}`, status: index % 10 ? "completed" : "in_transit",
    assignedFlightID: `living_flight_${String(5_000 + index).padStart(5, "0")}`, quantity: 1 }));
  jobs.push({ jobID: "job-target", status: "in_transit", assignedFlightID: "living_flight_0010", quantity: 1 });
  world.installEconomy({ runtime: economy, jobs, nowMs: NOW });
  economy.buildAllocationReferenceIndex();
  const walk = process.hrtime.bigint();
  const index = economy.buildAllocationReferenceIndex();
  const walkMs = Number(process.hrtime.bigint() - walk) / 1e6;
  const look = process.hrtime.bigint();
  const busy = economy.getAllocationRetirementBlockers({ flightID: "living_flight_0010" }, [], index);
  const idle = economy.getAllocationRetirementBlockers({ flightID: "living_flight_0011" }, [], index);
  for (let call = 0; call < 2; call += 1) economy.getAllocationRetirementBlockers({ flightID: "living_flight_0012" }, [], index);
  const lookMs = Number(process.hrtime.bigint() - look) / 4e6;
  t.diagnostic(`20,001 jobs: index walk ${walkMs.toFixed(2)} ms, only on a tick that reaches the audit after an economy write; lookup ${lookMs.toFixed(3)} ms each`);
  assert.ok(busy.some(reason => reason.startsWith("freight:job-target")), JSON.stringify(busy));
  assert.deepEqual(idle, []);
  assert.ok(lookMs < 1, `lookup ${lookMs} ms`);
});

// The pre-b28 single-flight walk, kept verbatim as the reference the shared index must agree with.
function referenceBlockers(economyState, flight, actors, getIdentityID, isActive) {
  const flightID = String(flight.flightID);
  const actorIDs = new Set(actors.map(actor => String(actor && actor.actorID || "")).filter(Boolean));
  const personIDs = new Set();
  const personIdentityIDs = new Set();
  for (const actor of actors) {
    const identity = getIdentityID(actor);
    if (identity) personIdentityIDs.add(identity);
    for (const candidate of [actor && actor.industryPilotID, actor && actor.workforcePilotID, actor && actor.pilot && actor.pilot.characterID]) {
      if (candidate !== null && candidate !== undefined && String(candidate)) personIDs.add(String(candidate));
    }
  }
  const blockers = [];
  for (const job of Object.values(economyState.jobs || {})) {
    if (isActive(job) && String(job.assignedFlightID || "") === flightID) blockers.push(job.stationCollection ? `station-collection:${job.jobID}` : `freight:${job.jobID}`);
  }
  for (const deposit of Object.values(economyState.miningDeposits || {})) {
    if (String(deposit && deposit.status || "") === "pending" && String(deposit.assignedFlightID || "") === flightID) blockers.push(`mining-deposit:${deposit.depositID}`);
  }
  for (const demand of Object.values(economyState.replacementDemands || {})) {
    if (isActive(demand) && String(demand.flightID || "") === flightID) blockers.push(`replacement-demand:${demand.demandID}`);
  }
  for (const collectionName of ["industryJobs", "projects", "industryProjects", "researchProjects", "reservations", "industryReservations",
    "researchReservations", "jobs", "manufacturerResearchWorkflows", "researchState", "journeys", "missionJourneys", "workforceJourneys",
    "campaignDemands", "salvageJobs", "procurementOrders"]) {
    for (const row of Object.values(economyState[collectionName] || {})) {
      if (!isActive(row)) continue;
      const linkedFlight = String(row.assignedFlightID || row.flightID || "");
      const linkedActor = String(row.actorID || "");
      const linkedPerson = String(row.pilotID || row.personID || row.workerID || row.characterID || "");
      const linkedIdentity = getIdentityID(row);
      if (linkedFlight === flightID || actorIDs.has(linkedActor) || personIDs.has(linkedPerson) || personIdentityIDs.has(linkedIdentity)) {
        blockers.push(`${collectionName}:${row.jobID || row.demandID || row.orderID || row.siteID || "active"}`);
      }
    }
  }
  for (const pilot of Object.values(economyState.industryPilots || {})) {
    const pilotID = String(pilot && pilot.pilotID || "");
    const identity = getIdentityID(pilot);
    if (!personIDs.has(pilotID) && !personIdentityIDs.has(identity)) continue;
    if (pilot.researchReservation || pilot.researchPresence || pilot.activeJourney || pilot.manufacturingJourney ||
        pilot.researchJourney || pilot.projectReservation) blockers.push(`industry-person-work:${identity || pilotID}`);
  }
  return [...new Set(blockers)];
}

test("the shared index gives the same blockers, in the same order, as the old per-flight walk", () => {
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const manufacturerIdentity = require("../src/space/npc/ambientTraffic/manufacturerIndustryIdentityBridge");
  const economy = createLivingEconomyRuntime({ config: {} });
  const statuses = ["in_transit", "completed", "pending", "reserving", "cancelled", "delivery_pending"];
  let seed = 7;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  const pick = list => list[next() % list.length];
  const flights = ["f1", "f2", "f3", "f4"];
  const people = ["a1", "a2", "a3", "a4", "a5", "a6"];
  const jobs = Array.from({ length: 60 }, (_u, i) => ({ jobID: `j${i}`, status: pick(statuses), assignedFlightID: pick([...flights, ""]),
    stationCollection: i % 7 === 0, actorID: pick([...people, ""]) }));
  const deposits = Array.from({ length: 20 }, (_u, i) => ({ depositID: `d${i}`, status: pick(["pending", "done"]), assignedFlightID: pick(flights) }));
  const state = world.buildEconomyState({ jobs, deposits });
  state.replacementDemands = Object.fromEntries(Array.from({ length: 15 }, (_u, i) => [`r${i}`, { demandID: `r${i}`, status: pick(statuses), flightID: pick(flights) }]));
  state.industryJobs = Object.fromEntries(Array.from({ length: 30 }, (_u, i) => [`i${i}`, { jobID: `i${i}`, status: pick(statuses),
    actorID: pick([...people, ""]), pilotID: pick(["p1", "p2", "", ""]), flightID: pick([...flights, ""]) }]));
  state.industryPilots = { p1: { pilotID: "p1", activeJourney: { x: 1 } }, p2: { pilotID: "p2" } };
  economy._testing.setRuntimeStateForTest(state, NOW);
  const isActive = row => {
    const status = String(row && row.status || "");
    return ["in_transit", "pending", "reserving", "delivery_pending", "output_pending", "assigned", "loading", "unloading", "active", "running"].includes(status);
  };
  void isActive;
  // The audit's activity test is the pre-b28 predicate, state for state.
  const { ACTIVE_JOB_STATES } = require("../src/space/npc/ambientTraffic/livingEconomyInspector");
  const oldPredicate = row => Boolean(row && (ACTIVE_JOB_STATES.has(String(row.status || "")) ||
    ["pending", "reserving", "in_transit", "delivery_pending", "output_pending"].includes(String(row.status || ""))));
  for (const status of [...ACTIVE_JOB_STATES, ...statuses, "output_pending", "planet_trip", "", "done", "assigned"]) {
    assert.equal(economy._testing.isActiveReferenceForTest({ status }), oldPredicate({ status }), status);
  }
  assert.equal(economy._testing.isActiveReferenceForTest(null), false);
  const index = economy.buildAllocationReferenceIndex();
  for (const flightID of flights) {
    const actors = [{ actorID: pick(people), pilot: { characterID: pick(["p1", "p2", "p9"]) } }, { actorID: pick(people) }];
    const shared = economy.getAllocationRetirementBlockers({ flightID }, actors, index);
    const fresh = economy.getAllocationRetirementBlockers({ flightID }, actors);
    assert.deepEqual(shared, fresh, flightID);
    const reference = referenceBlockers(state, { flightID }, actors, row => manufacturerIdentity.getIdentityID(row),
      row => economy._testing.isActiveReferenceForTest(row));
    assert.deepEqual(shared, reference, flightID);
  }
});

test("the shared index is reused while the economy write epoch is unchanged (cost point, SS-11)", () => {
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const economy = createLivingEconomyRuntime({ config: {} });
  const jobs = [{ jobID: "j1", status: "in_transit", assignedFlightID: "f1" }, { jobID: "j2", status: "completed", assignedFlightID: "f2" }];
  const { state } = world.installEconomy({ runtime: economy, jobs, nowMs: NOW });
  const first = economy.getSharedAllocationReferenceIndex({ nowMs: NOW });
  assert.equal(economy.getSharedAllocationReferenceIndex({ nowMs: NOW + 30_000 }), first, "no write: same index");
  assert.deepEqual(economy.getAllocationRetirementBlockers({ flightID: "f2" }, [], first), []);
  // A job given to f2 is marked; the next ask rebuilds and sees it.
  state.jobs.j2.status = "in_transit";
  economy._testing.markEconomyDirtyForTest("jobs", "j2");
  const second = economy.getSharedAllocationReferenceIndex({ nowMs: NOW + 60_000 });
  assert.notEqual(second, first);
  assert.deepEqual(economy.getAllocationRetirementBlockers({ flightID: "f2" }, [], second), ["freight:j2", "jobs:j2"]);
  // Guard against a write that skipped its mark: at most 5 minutes old.
  assert.equal(economy.getSharedAllocationReferenceIndex({ nowMs: NOW + 60_000 + 299_000 }), second);
  assert.notEqual(economy.getSharedAllocationReferenceIndex({ nowMs: NOW + 60_000 + 300_000 }), second);
  // A replaced economy state is never answered from the old one.
  const kept = economy.getSharedAllocationReferenceIndex({ nowMs: NOW + 400_000 });
  world.installEconomy({ runtime: economy, jobs: [{ jobID: "j9", status: "in_transit", assignedFlightID: "f9" }], nowMs: NOW });
  const replaced = economy.getSharedAllocationReferenceIndex({ nowMs: NOW + 400_000 });
  assert.notEqual(replaced, kept);
  assert.deepEqual(economy.getAllocationRetirementBlockers({ flightID: "f9" }, [], replaced), ["freight:j9", "jobs:j9"]);
  assert.ok(economy.getSharedAllocationReferenceStats().builds >= 1);
});

// SS-11 (cost flat): 5,000 pilots in 3-pilot wings and a 20,000-job economy, percent raised to 50, two
// changes a tick. "busy": the economy writes between every two ticks (the shared index rebuilds on every
// tick that reaches the audit, the worst case); "quiet": no economy writes (it is reused). Wall time per
// tick, and the same with the garbage collector's pauses inside the tick taken out (a GC pause lands on
// whichever code is running; the world run's runtimeTick profile is the SS-11 proof).
async function measureSoloSplitTicks({ busy }) {
  const { PerformanceObserver, performance } = require("perf_hooks");
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const economy = createLivingEconomyRuntime({ config: {} });
  const jobs = Array.from({ length: 20_000 }, (_u, index) => ({ jobID: `job-${index}`, status: index % 10 ? "completed" : "in_transit",
    assignedFlightID: `living_flight_${String(5_000 + index).padStart(5, "0")}`, quantity: 1 }));
  world.installEconomy({ runtime: economy, jobs, nowMs: NOW });
  const epoch = { value: 0 };
  const { runtime, state } = fixture({ wings: 1_667, epoch, economy });
  const gcPauses = [];
  const observer = new PerformanceObserver(list => { for (const entry of list.getEntries()) gcPauses.push(entry); });
  observer.observe({ entryTypes: ["gc"] });
  const ticks = [];
  let changes = 0;
  for (let tick = 0; tick < 240; tick += 1) {
    epoch.value += 1;
    if (busy) economy._testing.markEconomyDirtyForTest("jobs", `job-${tick}`);
    const startedAt = performance.now();
    changes += runtime.soloSplit.tick(NOW + tick * 30_000).changes;
    ticks.push({ startedAt, endedAt: performance.now() });
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  observer.disconnect();
  const wall = ticks.map(row => row.endedAt - row.startedAt);
  const net = ticks.map((row, index) => wall[index] - gcPauses
    .filter(entry => entry.startTime >= row.startedAt && entry.startTime < row.endedAt)
    .reduce((sum, entry) => sum + entry.duration, 0));
  const stats = list => {
    const sorted = list.slice(1).sort((a, b) => a - b);  // tick 0 (cold boot walk + audit) reported apart
    return { p50: sorted[Math.floor(sorted.length * 0.5)], p99: sorted[Math.ceil(sorted.length * 0.99) - 1], max: sorted.at(-1) };
  };
  return { wall: stats(wall), net: stats(net), changes, builds: economy.getSharedAllocationReferenceStats().builds,
    audit: planner.audit(state), first: wall[0] };
}

test("SS-11 cost: module tick p50/p99/max at 5,000 pilots and 20,000 jobs, busy and quiet economy", async (t) => {
  for (const busy of [true, false]) {
    const row = await measureSoloSplitTicks({ busy });
    const line = name => `p50 ${row[name].p50.toFixed(2)} p99 ${row[name].p99.toFixed(2)} max ${row[name].max.toFixed(2)} ms`;
    t.diagnostic(`${busy ? "busy " : "quiet"}: ${row.changes} changes in 240 ticks, index builds ${row.builds}; ` +
      `wall ${line("wall")}; without GC pauses ${line("net")}; tick 0 (cold walk + boot audit) ${row.first.toFixed(2)} ms`);
    assert.deepEqual(row.audit, []);
    assert.ok(row.changes >= 200, `${row.changes} changes`);
    if (!busy) assert.ok(row.builds <= 240 * 30_000 / 300_000 + 1, `quiet economy rebuilt ${row.builds} times`);
    // Regression bound, loose for a shared, CPU-capped test slice; the figures are the diagnostic line.
    assert.ok(row.wall.p50 < 10, `p50 ${row.wall.p50} ms`);
  }
});

test("spawn: a split solo asks 1 of a 3-entry group; a wing needs a group of its size (unit 12)", () => {
  const { createNpcGroupProfiles } = require("../src/_secondary/npcGroupProfiles");
  const resolve = createNpcGroupProfiles({ buildDefinition: id => ({ profile: { profileID: id } }) });
  const group = n => ({ success: true, data: { definitions: Array.from({ length: n }, (_u, i) => ({ profile: { profileID: `g${i}` } })) } });
  // shipLimit 1 slices a 3-entry group to 1 slot (npcSelection.js:455-463); one pilot fills it.
  assert.equal(resolve(group(1), ["solo"]).success, true);
  assert.equal(resolve(group(4), ["a", "b", "c", "d"]).success, true);
  assert.equal(resolve(group(1), ["a", "b", "c", "d"]).errorMsg, "NPC_PROFILE_OVERRIDE_COUNT_MISMATCH",
    "a 4-pilot wing on a 1-entry group never undocks, hence the merge group rule");
});

test("#596: the runtime gate builds the encounter set once per tick, not once per gate call", () => {
  const { runtime, state } = fixture({ wings: 4 });
  let scans = 0;
  state.encounters = new Proxy({}, { ownKeys(target) { scans += 1; return Reflect.ownKeys(target); } });
  const result = runtime.soloSplit.tick(NOW + 1_000);
  assert.ok(result.gateCalls >= 2, `fixture: several gate calls in one tick (${result.gateCalls})`);
  assert.equal(scans, 1, `encounter scans in one tick with ${result.gateCalls} gate calls`);
});

test("#596: the economy index build is counted, timed and sized (jobs and rows walked) for scaling to 20k", () => {
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const economy = createLivingEconomyRuntime({ config: {} });
  const jobs = Array.from({ length: 50 }, (_u, index) => ({ jobID: `j${index}`, status: index % 2 ? "completed" : "in_transit",
    assignedFlightID: `f${index}` }));
  world.installEconomy({ runtime: economy, jobs, nowMs: NOW });
  const index = economy.getSharedAllocationReferenceIndex({ nowMs: NOW });
  const stats = economy.getSharedAllocationReferenceStats();
  assert.equal(stats.totalBuilds, 1);
  assert.equal(stats.lastBuildJobs, 50, "every job walked, active or not");
  assert.ok(stats.lastBuildRows >= 50);
  assert.ok(stats.lastBuildMs >= 0 && stats.maxBuildMs >= stats.lastBuildMs);
  assert.deepEqual(Object.keys(index).sort(), ["byActor", "byFlight", "byIdentity", "byPerson", "industryByIdentity",
    "industryByPerson"], "the index's own shape is unchanged");
});

// b29 tidy (verified, no behaviour change): buildAllocationReferenceIndex replaced `isActiveJob(row) || ACTIVE_JOB_STATES.has(status)`
// with the state list alone. That is the same answer because isActiveJob is ACTIVE_JOB_STATES membership (both come from
// livingEconomyInspector.js), not merely a subset of it. Pinned so a future isActiveJob that adds a rule breaks this test.
test("isActiveJob is exactly ACTIVE_JOB_STATES membership (the allocation index relies on it)", () => {
  const inspector = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyInspector"));
  for (const status of [...inspector.ACTIVE_JOB_STATES, "pending", "output_pending", "completed", "", undefined, "PLANET_TRIP"]) {
    assert.equal(inspector.isActiveJob({ status }), inspector.ACTIVE_JOB_STATES.has(String(status || "")), `status ${status}`);
  }
  assert.equal(inspector.isActiveJob(null), false);
  assert.equal(inspector.isActiveJob({}), false);
});
