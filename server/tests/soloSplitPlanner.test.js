"use strict";

// Solo split for existing worlds (owner Q-SOLO = C, 18 Nov 2026): the pure planner.
// Design: internal-docs/reviewers/population/DESIGN-solo-split-existing-worlds-20261118.md.
// Every case here is pure (plain rows, no world, no reference data).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const planner = require(path.join(repoRoot, "server/src/_secondary/soloSplit/planner"));
const soloPilots = require(path.join(repoRoot, "server/src/_secondary/soloPilots"));

const FACTION = 500001;
const PIRATE = 500010;
const T0 = 1_800_000_000_000;

function actor(number, flightID, extra = {}) {
  const actorID = `living_actor_${String(number).padStart(4, "0")}`;
  return { actorID, flightID, role: "hauler", skillTier: "entry", shipTypeID: 648, profileID: `p${number}`,
    corporationID: 1000100, factionID: FACTION, liveEntityID: 0, state: "virtual", stockDrawn: true, ...extra };
}

function wing({ number = 10, first = 100, size = 3, role = "hauler", factionID = FACTION, extra = {}, actorExtra = {} } = {}) {
  const flightID = `living_flight_${String(number).padStart(4, "0")}`;
  const actors = Array.from({ length: size }, (_u, index) => actor(first + index, flightID, { role, factionID, ...actorExtra }));
  const flight = {
    flightID, family: role, coverageRole: role, coverageRoles: [role], roleSequence: Array(size).fill(role),
    coverageKey: `allocation:${factionID}:${role}:${number}`, allocationPolicyRevision: 3, tier: "entry", rung: 1,
    ...(role === "hauler" ? { haulerMixVersion: 1, haulerGroupKey: "haulerStandard" } : { resourceFamily: "ore" }),
    spawnGroupID: role === "hauler" ? "living_hauler_std" : "living_role_miner_4", routeID: "route_a",
    dynamicRouteSpec: null, routeClass: "industrial", riskBand: "highsec", minimumSecurity: 0.5,
    doctrineFactionKey: "caldari", campaignID: null, campaignName: null, campaignIntensity: 0,
    logisticsProfile: null, miningSupportProfile: null, actorIDs: actors.map(a => a.actorID),
    operationalBaseStationID: 60003760, homeNodeIndex: 0, homeStationID: 60003760, homeStationName: "Base",
    homeSystemID: 30000142, homeSystemName: "Sys", homeCorporationID: 1000100, homeCorporationName: "Corp",
    homeFactionID: factionID, homeFactionName: "Faction", coverageCorporationID: null,
    currentNodeIndex: 0, currentSystemID: 30000142, direction: 1, phase: "docked",
    nextTransitionAtMs: T0 + 60_000, materialized: false, physicalReservationID: null, entityIDs: [],
    leadEntityID: 0, poweredUndock: null, warpPlan: null, miningFleetID: 0, miningCycleNumber: 0,
    miningManifest: null, freightJobID: null, virtualTravel: null,
    lastTransitionReason: "docked-dwell", lastError: null, roleWorkContracts: { [role]: { kind: "work", routeID: "route_a" } },
    ...extra,
  };
  return { flight, actors };
}

function world(...wings) {
  const state = { flights: {}, actors: {}, retiredFlightIDs: [] };
  for (const { flight, actors } of wings) {
    state.flights[flight.flightID] = flight;
    for (const a of actors) state.actors[a.actorID] = a;
  }
  return state;
}

const actorsOf = (state, flight) => flight.actorIDs.map(id => state.actors[id]);

// ---- 1. target arithmetic ----

test("target solos equal the genesis splitPacks arithmetic, whole wings only", () => {
  for (const [pilots, size] of [[0, 3], [2, 3], [86, 3], [108, 3], [94, 4], [142, 4], [769, 3]]) {
    for (const percent of [0, 10, 25, 50]) {
      assert.equal(planner.targetSolos(pilots, size, percent), soloPilots.splitPacks(pilots, size, percent).solos);
    }
  }
});

test("direction: split while solos + k <= target, merge while solos - k >= target, else hold", () => {
  assert.equal(planner.direction({ solos: 0, target: 3, wingSize: 3 }), "split");
  assert.equal(planner.direction({ solos: 1, target: 3, wingSize: 3 }), "hold");
  assert.equal(planner.direction({ solos: 6, target: 3, wingSize: 3 }), "merge");
  assert.equal(planner.direction({ solos: 5, target: 3, wingSize: 3 }), "hold");
  assert.equal(planner.direction({ solos: 4, target: 4, wingSize: 4 }), "hold");
});

test("mergeFloorPercent: config wins, but below the genesis share only when set explicitly", () => {
  assert.deepEqual(planner.mergeFloorPercent({ configPercent: 25, explicit: true, genesisPercent: 0 }),
    { percent: 25, belowGenesis: false });
  assert.deepEqual(planner.mergeFloorPercent({ configPercent: 0, explicit: true, genesisPercent: 25 }),
    { percent: 0, belowGenesis: true });
  assert.deepEqual(planner.mergeFloorPercent({ configPercent: 0, explicit: false, genesisPercent: 25 }),
    { percent: 25, belowGenesis: false });
  assert.deepEqual(planner.mergeFloorPercent({ configPercent: 80, explicit: true, genesisPercent: 0 }),
    { percent: 50, belowGenesis: false }, "clamped to the schema maximum");
});

// ---- 2. eligibility ----

test("pure hauler wings and non-pirate pure miner wings are eligible", () => {
  const hauler = wing();
  const miner = wing({ role: "miner", size: 4, number: 11, first: 200 });
  assert.deepEqual(planner.wingShape(hauler.flight, hauler.actors), { role: "hauler", wingSize: 3, solo: false });
  assert.deepEqual(planner.wingShape(miner.flight, miner.actors), { role: "miner", wingSize: 4, solo: false });
  const solo = wing({ size: 1, number: 12, first: 300 });
  assert.deepEqual(planner.wingShape(solo.flight, solo.actors), { role: "hauler", wingSize: 3, solo: true });
});

test("support wings, pirate miners, PI shuttle slots and other families are never eligible", () => {
  const support = wing({ role: "miner", size: 4, first: 400, extra: { roleSequence: ["miner", "mining_support", "miner", "miner"] } });
  support.actors[1].role = "mining_support";
  assert.equal(planner.wingShape(support.flight, support.actors), null);
  const pirate = wing({ role: "miner", size: 4, first: 410, factionID: PIRATE });
  assert.equal(planner.wingShape(pirate.flight, pirate.actors, { pirateFactionIDs: [PIRATE] }), null);
  const pirateWing = wing({ role: "miner", size: 4, first: 420, extra: { pirateMining: { resource: "ore" } } });
  assert.equal(planner.wingShape(pirateWing.flight, pirateWing.actors), null);
  const piSlot = wing({ size: 1, first: 430, extra: { coverageKey: `allocation:${FACTION}:shuttle:4` } });
  assert.equal(planner.wingShape(piSlot.flight, piSlot.actors), null);
  const police = wing({ first: 440, extra: { family: "police", coverageRole: "police" } });
  assert.equal(planner.wingShape(police.flight, police.actors), null);
  const lucorp = wing({ first: 450, extra: { capsuleerGroupRecovery: { station: {} } } });
  assert.equal(planner.wingShape(lucorp.flight, lucorp.actors), null);
});

test("experienced miner wings are never split; entry wings rank before specialist ones", () => {
  const experienced = wing({ role: "miner", size: 4, first: 500, extra: { tier: "experienced" } });
  assert.equal(planner.splitRank(experienced.flight, experienced.actors), null);
  const entry = wing({ role: "miner", size: 4, first: 510, extra: { tier: "entry" } });
  const specialist = wing({ role: "miner", size: 4, first: 520, extra: { tier: "specialist" } });
  assert.ok(planner.splitRank(entry.flight, entry.actors) < planner.splitRank(specialist.flight, specialist.actors));
  const civilian = wing({ first: 530, extra: { haulerGroupKey: "haulerCivilian" } });
  const trunk = wing({ first: 540, extra: { haulerGroupKey: "haulerTrunk" } });
  assert.ok(planner.splitRank(civilian.flight, civilian.actors) < planner.splitRank(trunk.flight, trunk.actors));
});

// ---- 3. the quiet gate (the row half; the runtime adds its own checks) ----

test("a quiet docked wing at its base has no row blockers", () => {
  const { flight, actors } = wing();
  assert.deepEqual(planner.rowBlockers(flight, actors, { nowMs: T0 }), []);
});

test("each busy condition alone blocks, with its reason", () => {
  const cases = [
    [{ phase: "warping" }, "not-docked"],
    [{ currentSystemID: 30000144 }, "not-at-base"],
    [{ materialized: true }, "in-space"],
    [{ entityIDs: [9001] }, "in-space"],
    [{ freightJobID: "job-1" }, "busy:freightJobID"],
    [{ missionJourney: { ownerID: "x" } }, "busy:missionJourney"],
    [{ miningManifest: { rows: [] } }, "busy:miningManifest"],
    [{ miningFleetID: 77 }, "busy:miningFleetID"],
    [{ securityAssignment: { kind: "x" } }, "busy:securityAssignment"],
    [{ shipmentEscort: { jobID: "j" } }, "busy:shipmentEscort"],
    [{ roamingGroupID: "rg" }, "busy:roamingGroupID"],
    [{ capsuleerRouteTask: { status: "x" } }, "busy:capsuleerRouteTask"],
    [{ capsuleerRouteTransfer: { x: 1 } }, "busy:capsuleerRouteTransfer"],
    [{ retirementReplacementOperationID: "op" }, "busy:retirementReplacementOperationID"],
    [{ replacementDemandIDs: ["d1"] }, "busy:replacementDemandIDs"],
    [{ encounterID: "e1" }, "busy:encounterID"],
    [{ nextTransitionAtMs: T0 - 1 }, "wake-due"],
    [{ someNewFeatureCustody: { x: 1 } }, "unknown-field:someNewFeatureCustody"],
  ];
  for (const [patch, reason] of cases) {
    const { flight, actors } = wing({ extra: patch });
    assert.ok(planner.rowBlockers(flight, actors, { nowMs: T0 }).includes(reason), `${JSON.stringify(patch)} -> ${reason}`);
  }
  const live = wing();
  live.actors[1].liveEntityID = 123;
  assert.ok(planner.rowBlockers(live.flight, live.actors, { nowMs: T0 }).includes("in-space"));
  const custody = wing();
  custody.actors[2].flightID = "living_flight_9999";
  assert.ok(planner.rowBlockers(custody.flight, custody.actors, { nowMs: T0 }).includes("actor-custody"));
});

test("an empty unknown field and the quiet history fields do not block", () => {
  const { flight, actors } = wing({ extra: { someNewFeatureCustody: null, lastMissionJourney: { done: true },
    territoryRefusals: 3, lastFreightReposition: { at: 1 } } });
  assert.deepEqual(planner.rowBlockers(flight, actors, { nowMs: T0 }), []);
});

test("#591: a freight-reposition cooldown is no blocker, past or future, and split and merge carry it", () => {
  for (const until of [T0 - 3_600_000, T0 + 3_600_000]) {
    const { flight, actors } = wing({ extra: { freightRepositionCooldownUntilMs: until } });
    assert.deepEqual(planner.rowBlockers(flight, actors, { nowMs: T0 }), [], `cooldown ${until - T0} ms from now`);
  }
  const state = world(wing({ extra: { freightRepositionCooldownUntilMs: T0 + 5_000 } }));
  const parent = state.flights.living_flight_0010;
  planner.applyPlan(state, planner.buildSplit(parent, actorsOf(state, parent), { nextFlightNumber: 501, nowMs: T0 }));
  for (const flight of Object.values(state.flights)) {
    assert.equal(flight.freightRepositionCooldownUntilMs, T0 + 5_000, `${flight.flightID} keeps the parent's cooldown`);
  }
  // One solo repositioned again meanwhile: the merged wing keeps the latest cooldown.
  state.flights.living_flight_0502.freightRepositionCooldownUntilMs = T0 + 90_000;
  const set = planner.mergeSets(Object.values(state.flights), { wingSize: 3 })[0];
  const plan = planner.buildMerge(set, id => state.actors[id], { groupEntries: () => 3 });
  assert.equal(plan.kept.freightRepositionCooldownUntilMs, T0 + 90_000);
  planner.applyPlan(state, plan);
  assert.equal(state.flights.living_flight_0010.freightRepositionCooldownUntilMs, T0 + 90_000);
  // Solos that never repositioned merge into a wing without the field.
  const fresh = world(wing({ number: 20, first: 200 }));
  const freshParent = fresh.flights.living_flight_0020;
  planner.applyPlan(fresh, planner.buildSplit(freshParent, actorsOf(fresh, freshParent), { nextFlightNumber: 601, nowMs: T0 }));
  const freshPlan = planner.buildMerge(planner.mergeSets(Object.values(fresh.flights), { wingSize: 3 })[0],
    id => fresh.actors[id], { groupEntries: () => 3 });
  assert.equal("freightRepositionCooldownUntilMs" in freshPlan.kept, false);
});

test("a flight named by a retirement record is blocked", () => {
  const { flight, actors } = wing();
  const retirements = { op1: { outgoingFlightID: "living_flight_0001", replacement: { flightIDs: [flight.flightID] } } };
  assert.ok(planner.rowBlockers(flight, actors, { nowMs: T0, retirements }).includes("retirement-record"));
});

// ---- 4. split rows ----

test("split: the lead keeps the row, each other pilot gets a fresh docked one-ship flight", () => {
  const state = world(wing());
  const parent = state.flights.living_flight_0010;
  const before = JSON.parse(JSON.stringify(state));
  const plan = planner.buildSplit(parent, actorsOf(state, parent), { nextFlightNumber: 501, nowMs: T0 });
  assert.equal(plan.parentPatch.actorIDs.length, 1);
  assert.deepEqual(plan.parentPatch.actorIDs, ["living_actor_0100"]);
  assert.deepEqual(plan.parentPatch.roleSequence, ["hauler"]);
  assert.equal(plan.newFlights.length, 2);
  assert.deepEqual(plan.newFlights.map(f => f.flightID), ["living_flight_0501", "living_flight_0502"]);
  for (const [index, row] of plan.newFlights.entries()) {
    assert.deepEqual(row.actorIDs, [before.flights.living_flight_0010.actorIDs[index + 1]]);
    for (const key of ["family", "coverageRole", "haulerGroupKey", "spawnGroupID", "routeID", "operationalBaseStationID",
      "homeStationID", "homeCorporationID", "homeFactionID", "currentSystemID", "currentNodeIndex", "phase", "tier", "rung"]) {
      assert.deepEqual(row[key], parent[key], key);
    }
    assert.deepEqual(row.roleWorkContracts, parent.roleWorkContracts);
    assert.notEqual(row.roleWorkContracts, parent.roleWorkContracts, "deep copy, not shared");
    assert.deepEqual(row.roleSequence, ["hauler"]);
    assert.equal(row.coverageKey, `${parent.coverageKey}:split:${101 + index}`);
    assert.equal(/^allocation:(\d+):shuttle:(\d+)$/.test(row.coverageKey), false);
    assert.equal(row.materialized, false);
    assert.deepEqual(row.entityIDs, []);
    assert.equal(row.freightJobID, null);
    assert.equal(row.lastTransitionReason, "solo-split");
    assert.ok(row.nextTransitionAtMs >= parent.nextTransitionAtMs && row.nextTransitionAtMs <= parent.nextTransitionAtMs + 60_000);
    assert.deepEqual(row.soloSplitFrom, { parentFlightID: "living_flight_0010", spawnGroupID: parent.spawnGroupID,
      coverageKey: parent.coverageKey, atMs: T0 });
  }
  assert.deepEqual(plan.parentPatch.soloSplitFrom, plan.newFlights[0].soloSplitFrom);
  assert.deepEqual(plan.actorMoves, [
    { actorID: "living_actor_0101", flightID: "living_flight_0501" },
    { actorID: "living_actor_0102", flightID: "living_flight_0502" },
  ]);
  assert.deepEqual(state, before, "buildSplit is pure");
});

test("applySplit moves actors and changes nothing else on them", () => {
  const state = world(wing());
  const before = JSON.parse(JSON.stringify(state));
  const parent = state.flights.living_flight_0010;
  const plan = planner.buildSplit(parent, actorsOf(state, parent), { nextFlightNumber: 501, nowMs: T0 });
  const touched = planner.applyPlan(state, plan);
  assert.deepEqual(touched.flightIDs.sort(), ["living_flight_0010", "living_flight_0501", "living_flight_0502"]);
  assert.deepEqual(touched.actorIDs.sort(), ["living_actor_0101", "living_actor_0102"]);
  for (const [actorID, row] of Object.entries(state.actors)) {
    const { flightID, ...rest } = row;
    const { flightID: oldFlightID, ...oldRest } = before.actors[actorID];
    assert.deepEqual(rest, oldRest, actorID);
    assert.ok(state.flights[flightID].actorIDs.includes(actorID));
    void oldFlightID;
  }
  assert.deepEqual(planner.audit(state), []);
});

// ---- 5. merge ----

test("merge prefers siblings and restores the parent row, group and key", () => {
  const state = world(wing());
  const parent = state.flights.living_flight_0010;
  planner.applyPlan(state, planner.buildSplit(parent, actorsOf(state, parent), { nextFlightNumber: 501, nowMs: T0 }));
  const solos = Object.values(state.flights);
  const sets = planner.mergeSets(solos, { wingSize: 3 });
  assert.equal(sets.length, 1);
  assert.deepEqual(sets[0].map(f => f.flightID).sort(), ["living_flight_0010", "living_flight_0501", "living_flight_0502"]);
  const plan = planner.buildMerge(sets[0], id => state.actors[id], { groupEntries: () => 3 });
  assert.equal(plan.kept.flightID, "living_flight_0010");
  assert.deepEqual(plan.kept.actorIDs, ["living_actor_0100", "living_actor_0101", "living_actor_0102"]);
  assert.equal(plan.kept.coverageKey, `allocation:${FACTION}:hauler:10`);
  assert.equal(plan.kept.soloSplitFrom, undefined);
  assert.deepEqual(plan.deletedFlightIDs.sort(), ["living_flight_0501", "living_flight_0502"]);
  planner.applyPlan(state, plan);
  assert.deepEqual(Object.keys(state.flights), ["living_flight_0010"]);
  assert.deepEqual(state.retiredFlightIDs.sort(), ["living_flight_0501", "living_flight_0502"]);
  assert.deepEqual(planner.audit(state), []);
});

test("merge never mixes bands, tiers, bases, corporations or PI slots", () => {
  const mk = (n, extra) => wing({ size: 1, number: n, first: n * 10, extra }).flight;
  const base = [mk(20), mk(21), mk(22)];
  assert.equal(planner.mergeSets(base, { wingSize: 3 }).length, 1);
  for (const extra of [{ haulerGroupKey: "haulerBulk" }, { operationalBaseStationID: 1 }, { homeCorporationID: 2 },
    { homeStationID: 3 }, { coverageKey: `allocation:${FACTION}:shuttle:1` }]) {
    assert.equal(planner.mergeSets([mk(20), mk(21), mk(23, extra)], { wingSize: 3 }).length, 0, JSON.stringify(extra));
  }
  const minerA = wing({ role: "miner", size: 1, number: 30, first: 300, extra: { tier: "entry" } });
  const minerB = wing({ role: "miner", size: 1, number: 31, first: 310, extra: { tier: "entry" } });
  const minerC = wing({ role: "miner", size: 1, number: 32, first: 320, extra: { tier: "entry" } });
  const minerD = wing({ role: "miner", size: 1, number: 33, first: 330, extra: { tier: "competent" } });
  assert.equal(planner.mergeSets([minerA, minerB, minerC, minerD].map(w => w.flight), { wingSize: 4 }).length, 0);
});

test("a merged wing whose spawn group is too small takes the role's k-pack group", () => {
  const solos = [40, 41, 42, 43].map(n => wing({ role: "miner", size: 1, number: n, first: n * 10,
    extra: { spawnGroupID: "living_role_miner_1" } }));
  const lookup = Object.fromEntries(solos.flatMap(w => w.actors.map(a => [a.actorID, a])));
  const plan = planner.buildMerge(solos.map(w => w.flight), id => lookup[id], {
    groupEntries: group => (group === "living_role_miner_1" ? 1 : 4),
    wingGroupFor: (role, size) => `living_role_${role}_${size}`,
  });
  assert.equal(plan.kept.spawnGroupID, "living_role_miner_4");
  assert.deepEqual(plan.kept.roleSequence, ["miner", "miner", "miner", "miner"]);
});

// ---- 6. conservation over generated sequences ----

test("generated split/merge sequences conserve pilots, hulls and custody", () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    let rnd = seed;
    const next = () => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return rnd / 2147483648; };
    const wings = Array.from({ length: 8 }, (_u, index) => wing({ number: 10 + index, first: 100 + index * 10,
      size: index % 2 ? 4 : 3, role: index % 2 ? "miner" : "hauler" }));
    const state = world(...wings);
    const hulls = () => Object.values(state.actors).map(a => a.shipTypeID).sort().join(",");
    const pilots = Object.keys(state.actors).length;
    const startHulls = hulls();
    let cursor = 600;
    for (let step = 0; step < 40; step += 1) {
      const flights = Object.values(state.flights);
      if (next() < 0.5) {
        const candidates = flights.filter(f => f.actorIDs.length > 1);
        if (!candidates.length) continue;
        const target = candidates[Math.floor(next() * candidates.length)];
        const plan = planner.buildSplit(target, actorsOf(state, target), { nextFlightNumber: cursor, nowMs: T0 });
        cursor += plan.newFlights.length;
        planner.applyPlan(state, plan);
      } else {
        for (const wingSize of [3, 4]) {
          const role = wingSize === 3 ? "hauler" : "miner";
          const sets = planner.mergeSets(flights.filter(f => f.family === role && f.actorIDs.length === 1), { wingSize });
          if (sets.length) planner.applyPlan(state, planner.buildMerge(sets[0], id => state.actors[id], { groupEntries: () => wingSize }));
        }
      }
      assert.equal(Object.keys(state.actors).length, pilots, `seed ${seed} step ${step}`);
      assert.equal(hulls(), startHulls, `seed ${seed} step ${step}`);
      assert.deepEqual(planner.audit(state), [], `seed ${seed} step ${step}`);
      const listed = Object.values(state.flights).reduce((sum, f) => sum + f.actorIDs.length, 0);
      assert.equal(listed, pilots, `seed ${seed} step ${step}`);
    }
  }
});

// ---- second-reader review (5de8370a, 18 Nov): field survey, actor checks, territory lists ----

test("timed and expiring duty fields block only while live", () => {
  const live = [
    [{ defenseUntilMs: T0 + 1 }, "busy:defenseUntilMs"],
    [{ huntUntilMs: T0 + 1 }, "busy:huntUntilMs"],
    [{ securityMarks: [{ entityID: 1, expiresAtMs: T0 + 5 }] }, "busy:securityMarks"],
    [{ securityReports: [{ expiresAtMs: T0 + 5 }] }, "busy:securityReports"],
    [{ pirateHunt: { id: 1 } }, "busy:pirateHunt"],
    [{ soloSplitHeld: true }, "busy:soloSplitHeld"],
  ];
  for (const [patch, reason] of live) {
    const { flight, actors } = wing({ extra: patch });
    assert.ok(planner.rowBlockers(flight, actors, { nowMs: T0 }).includes(reason), reason);
  }
  const stale = wing({ extra: { defenseUntilMs: T0 - 1, huntUntilMs: T0 - 1, defenseStage: "done",
    securityMarks: [{ entityID: 1, expiresAtMs: T0 - 5 }], securityReports: [{ expiresAtMs: T0 - 5 }],
    securityStatus: "released", huntCooldownUntilMs: T0 + 99, lastPirateHunt: { at: 1 }, miningCycleNumber: 5 } });
  assert.deepEqual(planner.rowBlockers(stale.flight, stale.actors, { nowMs: T0 }), []);
});

test("pilot-level work and holds block (review S1)", () => {
  for (const field of ["miningRefitIntent", "pendingIceDestruction", "awaitingStockShipTypeID", "retirementOperationID",
    "retirementReplacementOperationID", "haulerMoveupIntent", "fetch", "capsuleerDetached"]) {
    const { flight, actors } = wing();
    actors[1][field] = field === "awaitingStockShipTypeID" ? 648 : { x: 1 };
    assert.ok(planner.rowBlockers(flight, actors, { nowMs: T0 }).includes(`actor-busy:${field}`), field);
  }
  const pendingStock = wing();
  pendingStock.actors[0].stockReservationID = "r1";
  pendingStock.actors[0].stockDrawn = false;
  assert.ok(planner.rowBlockers(pendingStock.flight, pendingStock.actors, { nowMs: T0 }).includes("actor-busy:stock-issue-pending"));
});

test("saved hull state follows each pilot through a split and back through a merge; cargo in it blocks", () => {
  const hulls = { living_actor_0100: { damage: 0.1 }, living_actor_0102: { damage: 0.3 } };
  const state = world(wing({ extra: { journeyHullState: structuredClone(hulls) } }));
  const parent = state.flights.living_flight_0010;
  assert.deepEqual(planner.rowBlockers(parent, actorsOf(state, parent), { nowMs: T0 }), []);
  planner.applyPlan(state, planner.buildSplit(parent, actorsOf(state, parent), { nextFlightNumber: 501, nowMs: T0 }));
  assert.deepEqual(state.flights.living_flight_0010.journeyHullState, { living_actor_0100: { damage: 0.1 } });
  assert.equal(state.flights.living_flight_0501.journeyHullState, undefined);
  assert.deepEqual(state.flights.living_flight_0502.journeyHullState, { living_actor_0102: { damage: 0.3 } });
  const sets = planner.mergeSets(Object.values(state.flights), { wingSize: 3 });
  planner.applyPlan(state, planner.buildMerge(sets[0], id => state.actors[id], { groupEntries: () => 3 }));
  assert.deepEqual(state.flights.living_flight_0010.journeyHullState, hulls);
  const cargo = wing({ extra: { journeyHullState: { living_actor_0100: { cargo: [{ typeID: 34, quantity: 5 }] } } } });
  assert.ok(planner.rowBlockers(cargo.flight, cargo.actors, { nowMs: T0 }).includes("busy:journeyHullState"));
});

test("base deployment lists follow a split and a merge (review S2)", () => {
  const state = world(wing());
  state.corporateTerritories = { corporations: [{ corporationID: 1000100,
    bases: [{ stationID: 60003760, deploymentFlightIDs: ["living_flight_0010", "living_flight_0099"] }] }] };
  const parent = state.flights.living_flight_0010;
  planner.applyPlan(state, planner.buildSplit(parent, actorsOf(state, parent), { nextFlightNumber: 501, nowMs: T0 }));
  const base = state.corporateTerritories.corporations[0].bases[0];
  assert.deepEqual(base.deploymentFlightIDs, ["living_flight_0010", "living_flight_0099", "living_flight_0501", "living_flight_0502"]);
  const sets = planner.mergeSets(Object.values(state.flights), { wingSize: 3 });
  planner.applyPlan(state, planner.buildMerge(sets[0], id => state.actors[id], { groupEntries: () => 3 }));
  assert.deepEqual(base.deploymentFlightIDs, ["living_flight_0010", "living_flight_0099"]);
});

test("merge also needs the same route class, risk, security floor and resource (review N2)", () => {
  const mk = (n, extra) => wing({ role: "miner", size: 1, number: n, first: n * 10, extra }).flight;
  assert.equal(planner.mergeSets([mk(50), mk(51), mk(52), mk(53)], { wingSize: 4 }).length, 1);
  for (const extra of [{ routeClass: "duty" }, { riskBand: "lowsec" }, { minimumSecurity: 0.4 }, { resourceFamily: "ice" }]) {
    assert.equal(planner.mergeSets([mk(50), mk(51), mk(52), mk(53, extra)], { wingSize: 4 }).length, 0, JSON.stringify(extra));
  }
});

test("a split keeps the hauler wing's logistics profile on every new row (review S3)", () => {
  const state = world(wing({ extra: { logisticsProfile: { haulClass: "t1", capacityM3: 12000 } } }));
  const parent = state.flights.living_flight_0010;
  const plan = planner.buildSplit(parent, actorsOf(state, parent), { nextFlightNumber: 501, nowMs: T0 });
  for (const row of plan.newFlights) assert.deepEqual(row.logisticsProfile, parent.logisticsProfile);
});

// b29 first-pass review: a fractional percent is cut to a whole one exactly as the genesis split does
// (livingTerritorialPopulation trunc), so a world created at 12.5 % (stored 12) and config 12.5 agree: no merge below genesis.
test("a fractional config percent is truncated like the genesis share: 12.5 vs a genesis of 12 is not below genesis", () => {
  assert.deepEqual(planner.mergeFloorPercent({ configPercent: 12.5, explicit: true, genesisPercent: 12 }), { percent: 12, belowGenesis: false });
  assert.deepEqual(planner.mergeFloorPercent({ configPercent: 12.99, explicit: false, genesisPercent: 12 }), { percent: 12, belowGenesis: false });
  assert.deepEqual(planner.mergeFloorPercent({ configPercent: 11.9, explicit: true, genesisPercent: 12 }), { percent: 11, belowGenesis: true });
});

// b29 tidy (nit: retiredFlightIDs growth): the merged-away ids are kept only as an id high-water (the cursor of the next
// flight number is max(live, retired) + 1), so the list is bounded; compaction never lowers that high-water.
test("merge keeps retiredFlightIDs bounded and keeps the highest retired id", () => {
  const state = world(wing());
  const parent = state.flights.living_flight_0010;
  planner.applyPlan(state, planner.buildSplit(parent, actorsOf(state, parent), { nextFlightNumber: 501, nowMs: T0 }));
  state.retiredFlightIDs = Array.from({ length: 800 }, (_, i) => `living_flight_${String(1000 + i).padStart(4, "0")}`);
  state.retiredFlightIDs[3] = "living_flight_9000"; // the high-water sits early in the list
  const solos = Object.values(state.flights);
  const plan = planner.buildMerge(planner.mergeSets(solos, { wingSize: 3 })[0], id => state.actors[id], { groupEntries: () => 3 });
  planner.applyPlan(state, plan);
  assert.ok(state.retiredFlightIDs.length <= planner.MAX_RETIRED_FLIGHT_IDS, `${state.retiredFlightIDs.length} ids kept`);
  assert.ok(state.retiredFlightIDs.includes("living_flight_9000"), "the highest retired id is kept");
  for (const id of ["living_flight_0501", "living_flight_0502"]) assert.ok(state.retiredFlightIDs.includes(id), `${id} (just retired) is kept`);
  assert.equal(Math.max(...state.retiredFlightIDs.map(planner.trailingNumber)), 9000);
});

test("merge compaction leaves a short list alone (no behaviour change below the bound)", () => {
  const list = Array.from({ length: planner.MAX_RETIRED_FLIGHT_IDS }, (_, i) => `living_flight_${String(2000 + i)}`);
  assert.equal(planner.boundRetiredFlightIDs(list), list);
});
