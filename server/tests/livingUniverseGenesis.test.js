"use strict";

// Genesis is a fact about a pilot, and growth is a delta.
//
// Two defects used to break both halves of that. Affiliation, home station and
// route were seeded from `Date.now()`, so re-planning at a different instant gave
// pilot 0417 the same name and face and a different employer. And `initialize()`
// accepted persisted state only when the population size matched exactly, so
// changing `livingUniversePopulation` from 400 to 1,000 discarded all 400 and
// re-minted them -- which would have erased one-shot identity genesis on the
// first config change.
//
// These cases need the static universe: `buildPopulationPlan` walks the route
// table, which is built out of real solar systems and stations. They run in the
// world lane and skip in the fast one.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");

const livingCoverage = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseCoverage",
));

let planApi = null;
let retirementBlockerResolver = () => [];
function plan() {
  if (!planApi) {
    const runtime = require(path.join(
      repoRoot,
      "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
    )).createLivingUniverseRuntime({
      // These population-plan tests use throwaway snapshots, not the local
      // economy database. The economic blocker contract has its own isolated
      // tests; this seam lets migration cases model blockers without opening a
      // second persistence authority.
      livingEconomyRuntime: {
        shouldHoldReplacementFlight: () => false,
        getAllocationRetirementBlockers: (flight, actors) => retirementBlockerResolver(flight, actors),
      },
    });
    planApi = runtime.plan;
  }
  return planApi;
}

const T1 = 1_700_000_000_000;
const ONE_HOUR_MS = 3_600_000;

test("native pirate roster uses every legally based employer without borrowing HQ hosting", { skip }, () => {
  const state = plan().buildPopulationPlan(1000, T1);
  const expected = { 500001: 5, 500002: 5, 500003: 5, 500004: 5,
    500010: 2, 500011: 4, 500012: 1, 500019: 2, 500020: 2 };
  for (const [factionID, count] of Object.entries(expected)) {
    const actors = Object.values(state.actors).filter(a => Number(a.factionID) === Number(factionID));
    const employers = new Set(actors.map(a => Number(a.corporationID)));
    assert.equal(employers.size, count, `populated employers for faction ${factionID}`);
    if (Number(factionID) <= 500004) continue;
    for (const id of employers) {
      const territory = state.corporateTerritories.corporations.find(c => Number(c.corporationID) === id);
      assert.ok(territory?.bases.length, `${id} has a real legal operating base`);
      assert.ok(territory.bases.every(b => Number(b.ownerCorporationID) === id && b.permission === "owned"),
        `${id} did not gain an implicit same-faction hosting permission`);
      const flights = Object.values(state.flights).filter(f => Number(f.homeCorporationID) === id);
      assert.ok(flights.length > 0);
      assert.ok(flights.every(f => f.routeID), `${id} has a planner-selected operating route`);
    }
  }
  assert.ok(!Object.values(state.actors).some(a => [1000436, 1000437].includes(Number(a.corporationID))),
    "Malakim/Commando have no owned station and registered HQ is not an explicit hosting grant");
});

// The fields that answer "who is this pilot and where do they work". Keyed by
// actor ID so a comparison names the pilot that moved.
function identityByActorID(state) {
  const rows = {};
  for (const [actorID, actor] of Object.entries(state.actors)) {
    const flight = state.flights[actor.flightID];
    rows[actorID] = {
      corporationID: actor.corporationID,
      factionID: actor.factionID,
      raceID: actor.raceID,
      homeStationID: actor.homeStationID,
      homeSystemID: actor.homeSystemID,
      routeID: flight ? flight.routeID : null,
      family: flight ? flight.family : null,
    };
  }
  return rows;
}

test("a later plan gives every pilot the same employer, home station and route", { skip }, () => {
  const first = plan().buildPopulationPlan(400, T1);
  const later = plan().buildPopulationPlan(400, T1 + ONE_HOUR_MS);

  assert.deepEqual(
    identityByActorID(later),
    identityByActorID(first),
    "re-planning an hour later must not re-employ anybody",
  );
});

test("an empty disposable state is genesis rather than a policy migration", { skip }, () => {
  const stateStore = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingUniverseState",
  ));
  const reconciled = plan().reconcilePopulationPlan(
    stateStore.buildDefaultState(),
    1000,
    T1,
  );
  assert.equal(reconciled.state.populationMigration.status, "complete");
  assert.equal(reconciled.state.populationMigration.allocationPolicyMismatch, false);
});

test("a later plan still staggers where its flights start", { skip }, () => {
  const first = plan().buildPopulationPlan(400, T1);
  const later = plan().buildPopulationPlan(400, T1 + ONE_HOUR_MS);

  // Where a flight is on its route is a departure time, not an identity, and it
  // is deliberately still clock-seeded. Reconcile keeps a surviving flight's own
  // position, so this only reaches flights being minted for the first time.
  assert.notDeepEqual(
    Object.values(later.flights).map((flight) => flight.nextTransitionAtMs),
    Object.values(first.flights).map((flight) => flight.nextTransitionAtMs),
  );
});

test("fresh plans meet exact faction role budgets at both proof sizes", { skip }, () => {
  const placement = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingFactionPlacementPolicy",
  ));
  const roles = require(path.join(repoRoot, "server/src/space/npc/governance/roleTaxonomy"))
    .listAuthorableRoles();
  for (const target of [1000, 2000, 3000, 4000, 5000]) {
    const state = plan().buildPopulationPlan(target, T1);
    const expected = require("../src/_secondary/shuttleHaulerPopulation").allocationForState(
      placement.populationFactionRoleTargets(target), state);
    const roleCounts = Object.fromEntries(roles.map(role => [role, 0]));
    for (const actor of Object.values(state.actors)) roleCounts[actor.role] += 1;
    assert.deepEqual(roleCounts, expected.roles, `role budget changed at ${target}`);
    for (const [factionID, factionTarget] of Object.entries(expected.factions)) {
      const actual = Object.fromEntries(roles.map(role => [role, 0]));
      for (const actor of Object.values(state.actors)) {
        if (Number(actor.factionID) === Number(factionID)) actual[actor.role] += 1;
      }
      assert.deepEqual(actual, factionTarget, `faction role budget changed for ${factionID}/${target}`);
    }
    // #294 removes the nine shuttle and nine courier cells; other cells remain.
    assert.equal(state.populationCoverage.roleCoverage.filled, 86);
    assert.equal(state.populationCoverage.roleCoverage.required, 86);
    assert.equal(state.populationCoverage.coveragePackCoverage.filled, 86);
    assert.equal(state.populationCoverage.coveragePackCoverage.required, 86);
    const combatRoles = new Set(placement.COMBAT_ROLES);
    const actualCombat = Object.fromEntries(placement.ACTIVE_FACTION_IDS.map(factionID => [
      factionID,
      Object.fromEntries([...placement.COMBAT_ROLES, "salvager"].map(role => [role, 0])),
    ]));
    const actualFamilies = new Map();
    for (const flight of Object.values(state.flights)) {
      assert.ok(flight.actorIDs.length > 0, `${flight.flightID} must have a crew`);
      assert.ok(flight.actorIDs.length <= 4, `${flight.flightID} exceeds the role-pack limit`);
      assert.deepEqual(flight.roleSequence, flight.actorIDs.map(actorID => state.actors[actorID].role),
        `${flight.flightID} role sequence must describe its actual actors`);
      assert.ok(flight.routeID && flight.operationalBaseStationID,
        `${flight.flightID} must have a route and deployment base`);
      assert.equal(new Set(flight.actorIDs.map(actorID => state.actors[actorID].corporationID)).size, 1,
        `${flight.flightID} must have one corporation`);
      for (const actorID of flight.actorIDs) {
        const actor = state.actors[actorID];
        assert.ok(actor, `${flight.flightID} owns ${actorID}`);
        assert.equal(actor.flightID, flight.flightID, `${actorID} points back to its complete flight`);
        assert.equal(actor.corporationID, flight.homeCorporationID);
        assert.equal(actor.factionID, flight.homeFactionID);
        assert.equal(actor.homeStationID, flight.homeStationID);
        assert.equal(actor.homeSystemID, flight.homeSystemID);
        if (actualCombat[actor.factionID]?.[actor.role] !== undefined) actualCombat[actor.factionID][actor.role] += 1;
      }
      if (flight.coverageRole === "salvager") {
        assert.deepEqual(flight.roleSequence, ["salvager", "escort", "escort"]);
      } else if (combatRoles.has(flight.coverageRole)) {
        assert.ok(placement.combatFormationSizes(flight.homeFactionID, flight.coverageRole)
          .includes(flight.actorIDs.length), `${flight.flightID} is not a whole formation`);
        assert.ok(flight.roleSequence.every(role => role === flight.coverageRole),
          `${flight.flightID} must contain one complete ${flight.coverageRole} formation`);
      }
      const family = actualFamilies.get(flight.family) || { flights: 0, ships: 0 };
      family.flights += 1;
      family.ships += flight.actorIDs.length;
      actualFamilies.set(flight.family, family);
    }
    for (const factionID of placement.ACTIVE_FACTION_IDS) {
      for (const role of [...placement.COMBAT_ROLES, "salvager"]) {
        assert.equal(actualCombat[factionID][role], expected.factions[factionID][role],
          `${target}/${factionID}/${role} emitted the wrong combat count`);
      }
    }
    assert.deepEqual(state.familyAllocation.rows, [...actualFamilies].sort(([a], [b]) => a.localeCompare(b))
      .map(([family, counts]) => ({ ...counts, family,
        shipsPerFlight: Number((counts.ships / counts.flights).toFixed(2)) })));
  }
});

test("a realistic plan builds route pools only on choice-cache misses", { skip }, () => {
  const planningWork = {};
  const state = plan().buildPopulationPlan(1_000, T1, { planningWork });
  const flights = Object.keys(state.flights).length;

  assert.ok(planningWork.routePoolBuilds > 0);
  assert.ok(planningWork.routePoolBuilds <= planningWork.choiceCacheMisses,
    JSON.stringify(planningWork));
  assert.ok(planningWork.routePoolBuilds < flights,
    `rebuilt ${planningWork.routePoolBuilds} pools for ${flights} flights`);
});

test("every faction/role producer has a legal route and an issuable governed fit", { skip }, () => {
  const state = plan().buildPopulationPlan(1000, T1);
  const audit = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingTerritorialPopulation",
  )).auditTerritorialCoverage(state);
  assert.equal(audit.complete, true, JSON.stringify(audit.missing));
  assert.equal(audit.roleCells.length, 86);
  assert.ok(audit.roleCells.every(cell => cell.target > 0 && cell.actors >= cell.target));

  const npcData = require(path.join(repoRoot, "server/src/space/npc/npcData"));
  const resolveFit = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingDeploymentFits",
  )).createDeploymentFitResolver(npcData);
  const { createDeploymentStock } = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingDeploymentStock",
  ));
  const rows = new Map();
  const declaredAtPlanning = new Set([
    "manufacturer", "escort",
    "police", "highsec_pirate", "combat",
  ]);
  const resourceRoles = new Set(["miner", "mining_support"]);
  const roleWorkContracts = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingRoleWorkContracts",
  ));
  const assignedAtRuntime = new Set(["courier", "hauler", "market_operator", "salvager"]);
  const stock = createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    now: () => T1,
  });
  for (const actor of Object.values(state.actors)) {
    const flight = state.flights[actor.flightID];
    assert.equal(actor.corporationID, flight.homeCorporationID);
    assert.equal(actor.factionID, flight.homeFactionID);
    assert.ok(actor.homeStationID > 0 && flight.routeID, `${actor.actorID} has no legal origin or route`);
    const workDeclaration = flight.roleWorkContracts && flight.roleWorkContracts[actor.role];
    if (declaredAtPlanning.has(actor.role) || resourceRoles.has(actor.role) && workDeclaration) {
      assert.ok(workDeclaration, `${actor.factionID}/${actor.role} has no authored work declaration`);
    } else if (resourceRoles.has(actor.role)) {
      assert.ok(require(path.join(repoRoot,
        "server/src/space/npc/ambientTraffic/livingFactionPlacementPolicy")).PIRATE_FACTION_IDS
        .includes(actor.factionID), `${actor.factionID}/${actor.role} lost an empire resource route`);
      assert.equal(roleWorkContracts.departureBlocker({ flight, actors: [actor] }),
        roleWorkContracts.CONTRACTS[actor.role].blocker,
      `${actor.factionID}/${actor.role} on pirate patrol fallback must remain held`);
    } else if (assignedAtRuntime.has(actor.role)) {
      assert.equal(workDeclaration, undefined,
        `${actor.factionID}/${actor.role} received work without its runtime cargo or wreck source`);
    } else if (actor.role === "shuttle") {
      assert.ok(workDeclaration || require(path.join(repoRoot,
        "server/src/space/npc/ambientTraffic/livingFactionPlacementPolicy")).PIRATE_FACTION_IDS
        .includes(actor.factionID), `${actor.factionID}/shuttle lost its legal travel work`);
    }
    const fit = resolveFit(actor);
    assert.ok(fit && fit.items.some(item => item.typeID === actor.shipTypeID && item.quantity === 1),
      `${actor.factionID}/${actor.role}/${actor.doctrineID} has no complete governed fit`);
    const stationID = Number(actor.homeStationID);
    stock.credit({
      corporationID: Number(actor.corporationID), stationID,
      token: `allocation-genesis:${actor.actorID}`, items: fit.items,
    });
    const issue = {
      corporationID: Number(actor.corporationID), stationID,
      token: `allocation-issue:${actor.actorID}`, actorID: actor.actorID,
      shipTypeID: Number(actor.shipTypeID), items: fit.items, skillTier: actor.skillTier,
    };
    assert.equal(stock.reserve(issue).success, true, `${actor.actorID} fit could not reserve local stock`);
    assert.equal(stock.issue(issue).success, true, `${actor.actorID} fit could not issue local stock`);
  }
});

test("territorial coverage audit builds each bulk index once", { skip }, () => {
  const state = plan().buildPopulationPlan(1000, T1);
  const work = {};
  const audit = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingTerritorialPopulation",
  )).auditTerritorialCoverage(state, { work });
  assert.equal(audit.complete, true, JSON.stringify(audit.missing));
  assert.equal(work.flightTableReads, 1);
  assert.equal(work.roleCellIndexBuilds, 1);
  assert.equal(audit.roleCells.length, 86);
  assert.ok(audit.roleCells.every(cell => cell.target > 0 && cell.actors >= cell.target));
});

test("a role cell is not legally based when its allocated flight loses its route", { skip }, () => {
  const state = plan().buildPopulationPlan(1000, T1);
  const manufacturer = Object.values(state.actors).find(actor => actor.role === "manufacturer");
  assert.ok(manufacturer);
  const flight = state.flights[manufacturer.flightID];
  assert.ok(flight);
  flight.routeID = "missing-route-for-legal-base-regression";
  flight.dynamicRouteSpec = null;

  const audit = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingTerritorialPopulation",
  )).auditTerritorialCoverage(state);
  const cell = audit.roleCells.find(row => row.factionID === manufacturer.factionID &&
    row.role === "manufacturer");
  assert.ok(cell);
  assert.equal(cell.allocated, true);
  assert.equal(cell.legallyBased, false);
  assert.equal(cell.operational, false);
  assert.ok(audit.missing.some(row => row.flightID === flight.flightID));
});

test("empire gangs are police patrols, and only pirate factions raid", { skip }, () => {
  const state = plan().buildPopulationPlan(1000, T1);
  const placement = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingFactionPlacementPolicy",
  ));
  const hostility = require(path.join(repoRoot, "server/src/space/npc/npcHostilityClasses"));
  const flights = Object.values(state.flights);
  const empire = flight => placement.EMPIRE_FACTION_IDS.includes(flight.homeFactionID);
  assert.equal(flights.filter(flight => empire(flight) && flight.family === "pirate").length, 0,
    "no empire flight has the pirate family");
  assert.equal(Object.values(state.actors).filter(actor =>
    placement.EMPIRE_FACTION_IDS.includes(actor.factionID) && actor.role === "highsec_pirate").length, 0,
  "no empire pilot is a raider");

  const security = flights.find(flight => empire(flight) && flight.family === "police" &&
    flight.actorIDs.length === 3);
  const sameFactionGang = flights.find(flight => flight.homeFactionID === security?.homeFactionID &&
    flight.coverageRole === "police" && flight.actorIDs.length === 4);
  const foreignEmpireGang = flights.find(flight => empire(flight) &&
    flight.homeFactionID !== security?.homeFactionID &&
    flight.coverageRole === "police" && flight.actorIDs.length === 4);
  const foreignRaider = flights.find(flight =>
    flight.family === "pirate" && placement.PIRATE_FACTION_IDS.includes(flight.homeFactionID));
  assert.ok(security && sameFactionGang && foreignEmpireGang && foreignRaider,
    "the plan must contain empire patrols, empire four-ship gangs and pirate-faction raiders");
  for (const gang of [sameFactionGang, foreignEmpireGang]) {
    assert.equal(gang.family, "police");
    assert.match(String(gang.routeID), /^empire_patrol_/);
    for (const actorID of gang.actorIDs) {
      const actor = state.actors[actorID];
      assert.equal(actor.role, "police");
      assert.equal(hostility.isPirateNpc(actor), false, `${actorID} would read as a belt rat`);
    }
  }

  const runtime = require(path.join(
    repoRoot,
    "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
  )).createLivingUniverseRuntime();
  runtime._testing.setRuntimeStateForTest(state, T1);
  const groupFor = flight => ({
    memberFlightIDs: [flight.flightID],
    metadata: { family: flight.family },
  });
  assert.equal(
    runtime._testing.areRoamingGroupsHostile(groupFor(security), groupFor(sameFactionGang)),
    false,
  );
  assert.equal(
    runtime._testing.areRoamingGroupsHostile(groupFor(security), groupFor(foreignRaider)),
    true,
  );
  assert.equal(
    runtime._testing.areRoamingGroupsHostile(groupFor(security), groupFor(foreignEmpireGang)),
    false,
    "two empires' police are not at war",
  );
  security.explicitConflictFactionIDs = [foreignEmpireGang.homeFactionID];
  assert.equal(
    runtime._testing.areRoamingGroupsHostile(groupFor(security), groupFor(foreignEmpireGang)),
    true,
    "an explicit conflict can deliberately override the family default",
  );
});

// Owner decision, 3 Oct 2026 (DECISIONS-queue-20261002.md): automatic allocation
// drift preserves working pilots. The custody regressions below exercise only
// retirements already committed by the older #245 planner (`ffe5de01`). Stage
// their saved operation flags explicitly rather than asking the current planner
// to authorize a new retirement merely because its shape changed.
function settleOutgoingFlights(state, settledAtMs) {
  for (const record of Object.values(state.retirements || {})) {
    if (!state.flights[record.outgoingFlightID]) continue;
    record.state = "equipment_returned";
    record.equipmentSettledAtMs = settledAtMs;
    record.heldEquipment = record.heldEquipment.map(row => ({ ...row,
      status: row.status === "none" ? "none" : "returned",
    }));
  }
}

function reconcileCommittedRetirements(persisted, targetCount, nowMs) {
  const saved = JSON.parse(JSON.stringify(persisted));
  const preview = plan().reconcilePopulationPlan(saved, targetCount, nowMs);
  for (const id of preview.state.populationMigration.grandfatheredFlightIDs || []) {
    saved.flights[id].retirementOperationID = `already-committed:${id}`;
  }
  return plan().reconcilePopulationPlan(saved, targetCount, nowMs);
}

function resizeToCompletion(persisted, targetCount, nowMs) {
  const first = reconcileCommittedRetirements(persisted, targetCount, nowMs);
  settleOutgoingFlights(first.state, nowMs + 1);
  const second = plan().reconcilePopulationPlan(first.state, targetCount, nowMs + 2);
  return { first, second, state: second.state };
}

// Exact #242/#245 accounting for a completed grow. Every new pilot either
// inherits equipment returned by a retired pilot or is a genesis beneficiary,
// never both, and a record replaces exactly as many pilots as it retired.
function assertGrowthAccounting(before, after) {
  const newPilots = Object.values(after.actors).filter(actor => !before.actors[actor.actorID]);
  const linked = newPilots.filter(actor => actor.retirementReplacementOperationID);
  const granted = newPilots.filter(actor => actor.stockGrantEligible === true);
  const retiredCount = Object.values(after.retirements)
    .filter(record => !after.flights[record.outgoingFlightID])
    .reduce((sum, record) => sum + record.outgoingActorIDs.length, 0);
  assert.ok(retiredCount > 0, "the case must retire pilots");
  assert.equal(newPilots.length, linked.length + granted.length,
    "each new pilot is a replacement or a grant, never both or neither");
  assert.ok(linked.every(actor => actor.stockGrantEligible === false));
  assert.equal(linked.length, retiredCount, "exactly the retired pilots are replaced");
  assert.equal(granted.length,
    Object.keys(after.actors).length - Object.keys(before.actors).length,
    "grants equal the growth once replacements fill the retired slots");
  assert.equal(granted.length, newPilots.length - retiredCount);
  assert.ok(granted.every(actor => !before.actors[actor.actorID]),
    "no pre-existing pilot is granted");
  assert.equal(Object.values(after.actors).filter(actor => actor.stockGrantEligible === true).length,
    granted.length, "only new pilots are grant-eligible");
  assert.equal(after.stockGrantCapacityHighWater, Object.keys(after.actors).length,
    "the high-water mark equals the pilots that exist");
  for (const record of Object.values(after.retirements)) {
    if (after.flights[record.outgoingFlightID]) continue;
    const ids = (record.replacement && record.replacement.actorIDs) || [];
    assert.ok(ids.length <= record.outgoingActorIDs.length,
      `${record.operationID} cannot link more pilots than it retired`);
    for (const actorID of ids) {
      assert.equal(after.actors[actorID].retirementReplacementOperationID, record.operationID);
    }
  }
  return { newPilots, linked, granted, retiredCount };
}

test("growing the population keeps the pilots it already had", { skip }, () => {
  const before = plan().buildPopulationPlan(400, T1);
  // Give one pilot a history, so it is visible whether the record survived or a
  // fresh one took its place.
  const witnessID = Object.keys(before.actors).sort()[17];
  before.actors[witnessID].tripsCompleted = 9;
  before.actors[witnessID].pilot = { characterID: 2_120_000_017, characterName: "Witness Otsada" };
  const beforeActorIDs = Object.keys(before.actors);

  const first = plan().reconcilePopulationPlan(before, 600, T1 + ONE_HOUR_MS);
  const grownState = first.state;
  const grown = { state: grownState, keptFlights: first.keptFlights };

  assert.ok(first.mintedFlights > 0, "new authorized capacity hires alongside the saved pilots");
  assert.equal(first.state.populationSize, 600);
  assert.ok(first.grandfatheredFlights > 0, "unmatched saved flights keep working");
  assert.deepEqual(first.state.retirements, {}, "shape changes authorize no retirement");
  assert.ok(beforeActorIDs.every(actorID => first.state.actors[actorID]),
    "every saved pilot keeps its identity");

  assert.ok(Object.keys(grown.state.actors).length > beforeActorIDs.length);
  assert.ok(Object.keys(grown.state.actors).length <= 600,
    "saved shapes hire only within the newly authorized ceiling");
  const newPilots = Object.values(grown.state.actors).filter(actor => !before.actors[actor.actorID]);
  assert.ok(newPilots.every(actor => actor.stockGrantEligible === true));
  assert.equal(grown.state.stockGrantCapacityHighWater, Object.keys(grown.state.actors).length);
  assert.equal(grown.state.populationSize, 600);
  assert.deepEqual(identityByActorID(grown.state), {
    ...identityByActorID(grown.state), ...identityByActorID(before),
  }, "all saved employers and roles survive growth");
  assert.ok(
    grown.keptFlights > Object.keys(before.flights).length * 0.7,
    `a grow must keep most flights, kept ${grown.keptFlights} of ${Object.keys(before.flights).length}`,
  );

  const survivor = grown.state.actors[witnessID];
  assert.ok(survivor, "the witness pilot must still exist under its own actor ID");
  assert.equal(survivor.tripsCompleted, 9);
  assert.equal(survivor.pilot.characterName, "Witness Otsada");
  assert.equal(survivor.corporationID, before.actors[witnessID].corporationID);
});

test("capacity growth grants once while already-committed shrink and regrowth do not mint another entitlement", { skip }, () => {
  const first = plan().buildPopulationPlan(400, T1);
  const grown = resizeToCompletion(first, 600, T1 + ONE_HOUR_MS).state;
  const grownCount = Object.keys(grown.actors).length;
  assert.equal(grown.stockGrantCapacityHighWater, grownCount);
  assertGrowthAccounting(first, grown);
  const shrunk = resizeToCompletion(grown, 400, T1 + 2 * ONE_HOUR_MS).state;
  assert.equal(shrunk.stockGrantCapacityHighWater, grownCount);
  const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  assert.equal(stateStore.writeState(shrunk).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const restored = stateStore.readState();
  assert.equal(restored.stockGrantCapacityHighWater, grownCount);
  const regrowth = resizeToCompletion(restored, 600, T1 + 3 * ONE_HOUR_MS);
  const regrown = regrowth.state;
  // The mark never falls, and rises only by pilots that exist: a replacement
  // flight minted during the shrink stays whole while its parent retirement
  // awaits stock, so the regrown population can briefly exceed the first one.
  assert.equal(regrown.stockGrantCapacityHighWater,
    Math.max(grownCount, Object.keys(regrowth.first.state.actors).length, Object.keys(regrown.actors).length));
  const newlyMinted = Object.values(regrown.actors).filter(actor => !shrunk.actors[actor.actorID]);
  assert.ok(newlyMinted.length > 0);
  const newIdentities = new Map([...Object.values(regrowth.first.state.actors), ...newlyMinted]
    .filter(actor => !shrunk.actors[actor.actorID]).map(actor => [actor.actorID, actor]));
  assert.equal([...newIdentities.values()].filter(actor => actor.stockGrantEligible === true).length,
    regrown.stockGrantCapacityHighWater - grownCount,
    "only actual new capacity above the previous high-water mark receives a grant");
  assert.ok(regrown.stockGrantCapacityHighWater <= 600);
});

test("retired pilots replaced by larger flights link only as many as retired and grant the rest, and a restart repeats neither", { skip }, () => {
  const first = plan().buildPopulationPlan(400, T1);
  const grown = resizeToCompletion(first, 600, T1 + ONE_HOUR_MS).state;
  const { linked, retiredCount } = assertGrowthAccounting(first, grown);
  assert.equal(linked.length, retiredCount);

  // The flights that draw on a retirement hold more pilots than it retired: as
  // many as it retired inherit returned gear, and the rest are new growth pilots
  // in the same whole flight. The counts follow the plan's shape, so the case
  // pins the split rather than the numbers.
  const replacementFlights = Object.values(grown.flights)
    .filter(flight => flight.retirementReplacementOperationID);
  const inFlights = replacementFlights.flatMap(flight => flight.actorIDs.map(id => grown.actors[id]));
  const linkedInFlights = inFlights.filter(actor => actor.retirementReplacementOperationID);
  const extras = inFlights.filter(actor => !actor.retirementReplacementOperationID);
  assert.equal(linkedInFlights.length, retiredCount);
  assert.ok(extras.length > 0, "the case must put growth pilots in a linked flight");
  assert.equal(inFlights.length, retiredCount + extras.length);
  assert.ok(extras.every(actor => actor.stockGrantEligible === true));
  for (const flight of replacementFlights) {
    assert.ok(flight.actorIDs.every(id => grown.actors[id].flightID === flight.flightID),
      "a mixed flight stays one whole identity");
  }

  // Restart: the saved state round-trips, and reconciling it again at the same
  // size mints, links and grants nothing further.
  const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  assert.equal(stateStore.writeState(grown).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const restored = stateStore.readState();
  const snapshot = state => JSON.stringify({
    actors: Object.values(state.actors).map(actor => [actor.actorID, actor.stockGrantEligible === true,
      actor.retirementReplacementOperationID || null]).sort(),
    replacement: Object.values(state.retirements).map(record =>
      [record.operationID, record.replacement.status, [...(record.replacement.actorIDs || [])].sort()]).sort(),
    highWater: state.stockGrantCapacityHighWater,
  });
  assert.equal(snapshot(restored), snapshot(grown), "restart keeps every link and grant flag");
  const replay = plan().reconcilePopulationPlan(restored, 600, T1 + 4 * ONE_HOUR_MS);
  assert.equal(replay.mintedFlights, 0);
  assert.equal(snapshot(replay.state), snapshot(grown), "replay neither re-links nor re-grants");
  assertGrowthAccounting(first, replay.state);
});

test("already-committed allocation retirement preserves whole flights and busy custody", { skip }, () => {
  const before = plan().buildPopulationPlan(1000, T1);
  const flights = Object.values(before.flights).filter(flight => flight.actorIDs.length >= 3);
  const idle = flights[0];
  const busy = flights.find(flight => flight.flightID !== idle.flightID);
  const encounterFlight = flights.find(flight =>
    flight.flightID !== idle.flightID && flight.flightID !== busy.flightID);
  assert.ok(idle && busy && encounterFlight, "the plan must contain three whole flights");

  const idleActorID = idle.actorIDs[0];
  const idleActor = before.actors[idleActorID];
  idleActor.stockReservationID = "migration-issued-hull";
  idleActor.stockDrawn = true;
  idleActor.stockLocationStationID = idleActor.homeStationID;
  const idleShipTypeID = idleActor.shipTypeID;
  idle.routeID = "retired-idle-route";

  const busyActorIDs = [...busy.actorIDs];
  const busyActor = before.actors[busyActorIDs[0]];
  busy.phase = "virtual_transit";
  busy.freightJobID = "freight-in-flight";
  busy.industryJobID = "industry-job-in-flight";
  busy.researchJobID = "research-job-in-flight";
  busy.researchReservationID = "research-reservation-in-flight";
  busy.cargoManifest = { tritanium: 42 };
  busy.missionJourney = {
    ownerID: "busy-journey",
    kind: "freight-support",
    status: "outbound",
    pending: true,
  };
  busy.routeID = "retired-busy-route";
  const busyCargo = busy.cargoManifest;
  const busyJourney = busy.missionJourney;
  busyActor.industryJobID = "industry-job-in-flight";
  busyActor.researchJobID = "research-job-in-flight";
  busyActor.researchPresence = {
    jobID: "research-job-in-flight",
    blueprintTypeID: 787,
    startedAt: T1 - 15 * 60 * 1000,
  };
  const busyResearchPresence = busyActor.researchPresence;

  const encounterID = "migration-encounter-1";
  encounterFlight.encounterID = encounterID;
  encounterFlight.routeID = "retired-encounter-route";
  for (const flight of [idle, busy, encounterFlight]) {
    flight.retirementOperationID = `already-committed:${flight.flightID}`;
  }
  before.encounters[encounterID] = {
    encounterID,
    phase: "active",
    attackerFlightIDs: [encounterFlight.flightID],
    defenderFlightIDs: [],
  };

  const first = plan().reconcilePopulationPlan(before, 1000, T1 + ONE_HOUR_MS);
  const migrated = first.state;
  assert.equal(first.retiredFlights, 0, "custody must complete before a flight retires");
  assert.equal(first.mintedFlights, 0, "a replacement cannot exist beside the outgoing fit");
  assert.deepEqual(migrated.flights[idle.flightID].actorIDs, idle.actorIDs,
    "the outgoing flight remains whole while its equipment is held");
  assert.equal(migrated.actors[idleActorID].shipTypeID, idleShipTypeID);
  assert.equal(migrated.actors[idleActorID].corporationID, idleActor.corporationID);
  assert.equal(migrated.actors[idleActorID].stockReservationID, "migration-issued-hull");
  assert.equal(migrated.actors[idleActorID].retirementOperationID,
    migrated.flights[idle.flightID].retirementOperationID);
  assert.ok(migrated.retirements[migrated.flights[idle.flightID].retirementOperationID]);
  assert.equal(migrated.pendingStockReturns.length, 0,
    "the legacy detached-return queue must not take new retirement work");
  assert.equal(migrated.populationMigration.status, "blocked");

  assert.deepEqual(migrated.flights[busy.flightID].actorIDs, busyActorIDs);
  assert.equal(migrated.flights[busy.flightID].freightJobID, "freight-in-flight");
  assert.equal(migrated.flights[busy.flightID].industryJobID, "industry-job-in-flight");
  assert.equal(migrated.flights[busy.flightID].researchJobID, "research-job-in-flight");
  assert.equal(migrated.flights[busy.flightID].researchReservationID, "research-reservation-in-flight");
  assert.deepEqual(migrated.flights[busy.flightID].cargoManifest, busyCargo);
  assert.deepEqual(migrated.flights[busy.flightID].missionJourney, busyJourney);
  assert.equal(migrated.actors[busyActorIDs[0]].industryJobID, "industry-job-in-flight");
  assert.equal(migrated.actors[busyActorIDs[0]].researchJobID, "research-job-in-flight");
  assert.deepEqual(migrated.actors[busyActorIDs[0]].researchPresence, busyResearchPresence);
  assert.ok(migrated.populationMigration.grandfatheredBusyFlightIDs.includes(busy.flightID));
  assert.ok(migrated.flights[encounterFlight.flightID]);
  assert.ok(migrated.encounters[encounterID]);
  assert.equal(migrated.encounters[encounterID].attackerFlightIDs[0], encounterFlight.flightID);

  for (const flight of Object.values(migrated.flights)) {
    assert.ok(flight.actorIDs.length > 0, `${flight.flightID} is not a partial flight`);
    assert.ok(flight.pirateRole === "scout" || [1, 2, 3, 4].includes(flight.actorIDs.length),
      `${flight.flightID} has an unexpected whole-flight size`);
  }

  const second = plan().reconcilePopulationPlan(migrated, 1000, T1 + 2 * ONE_HOUR_MS);
  assert.deepEqual(
    second.state.pendingStockReturns.map(row => row.operationID),
    migrated.pendingStockReturns.map(row => row.operationID),
    "replay must not enqueue a second intact-hull return",
  );
  assert.equal(second.state.actors[idleActorID].actorID, idleActorID,
    "the same outgoing identity remains in custody on replay");
  assert.equal(Object.values(second.state.retirements)
    .filter(row => row.outgoingFlightID === idle.flightID).length, 1,
  "replay must not create another retirement operation");
});

test("already-committed allocation retirement waits for authoritative work, then retires whole", { skip }, () => {
  const before = plan().buildPopulationPlan(1000, T1);
  const pending = Object.values(before.flights).find(flight => flight.actorIDs.length >= 3);
  assert.ok(pending);
  pending.routeID = "retired-route-shape";
  pending.retirementOperationID = `already-committed:${pending.flightID}`;
  before.shipLossLog.push({ lossID: "history-survives", actorID: "historical-pilot" });
  const actorIDs = [...pending.actorIDs];
  const flightID = pending.flightID;
  retirementBlockerResolver = flight => flight.flightID === flightID ? ["freight:job-77"] : [];

  const deferred = plan().reconcilePopulationPlan(before, 1000, T1 + ONE_HOUR_MS).state;
  assert.ok(deferred.flights[flightID], "an economy blocker keeps the whole flight");
  assert.deepEqual(deferred.flights[flightID].actorIDs, actorIDs);
  assert.deepEqual(deferred.populationMigration.pendingRetirementFlights.find(row => row.flightID === flightID)?.blockers,
    ["freight:job-77"]);
  assert.ok(deferred.populationMigration.grandfatheredBusyFlightIDs.includes(flightID));
  assert.equal(deferred.populationMigration.status, "blocked");
  assert.equal(deferred.shipLossLog[0].lossID, "history-survives");

  retirementBlockerResolver = () => [];
  const converged = plan().reconcilePopulationPlan(deferred, 1000, T1 + 2 * ONE_HOUR_MS).state;
  assert.deepEqual(converged.flights[flightID].actorIDs, actorIDs,
    "clearing work begins custody settlement; it does not delete the flight");
  assert.ok(actorIDs.every(actorID =>
    converged.actors[actorID].retirementOperationID ===
      converged.flights[flightID].retirementOperationID));
  assert.equal(converged.retirements[converged.flights[flightID].retirementOperationID].state,
    "custody_settlement_pending");
  assert.ok(converged.populationMigration.grandfatheredBusyFlightIDs.includes(flightID));
  assert.equal(converged.populationMigration.status, "blocked");
  assert.equal(converged.shipLossLog[0].lossID, "history-survives");

  const operationID = converged.flights[flightID].retirementOperationID;
  converged.retirements[operationID].state = "equipment_returned";
  converged.retirements[operationID].equipmentSettledAtMs = T1 + 3 * ONE_HOUR_MS;
  converged.retirements[operationID].heldEquipment =
    converged.retirements[operationID].heldEquipment.map(row => ({
      ...row,
      status: row.status === "none" ? "none" : "returned",
    }));
  const released = plan().reconcilePopulationPlan(
    converged,
    1000,
    T1 + 3 * ONE_HOUR_MS,
  );
  assert.equal(released.state.flights[flightID], undefined,
    "only a completed equipment receipt releases the outgoing flight");
  for (const actorID of actorIDs) assert.equal(released.state.actors[actorID], undefined);
  const replacement = released.state.retirements[operationID].replacement;
  assert.equal(replacement.status, "pending_stock");
  assert.ok(replacement.flightIDs.length > 0);
  assert.ok(replacement.actorIDs.every(actorID => !actorIDs.includes(actorID)));
  assert.ok(replacement.actorIDs.every(actorID =>
    released.state.actors[actorID].stockGrantEligible === false),
  "retirement replacements are not new #242 genesis beneficiaries");
  assert.ok(replacement.flightIDs.every(replacementFlightID =>
    released.state.flights[replacementFlightID].retirementReplacementOperationID === operationID));
  retirementBlockerResolver = () => [];
});

test("already-committed employer retirement holds busy old employers and their return authority", { skip }, () => {
  const before = plan().buildPopulationPlan(1000, T1);
  const flight = Object.values(before.flights).find(row => Number(row.homeFactionID) === 500001);
  assert.ok(flight);
  const oldEmployer = 1000009;
  flight.homeCorporationID = oldEmployer;
  flight.retirementOperationID = `already-committed:${flight.flightID}`;
  flight.freightJobID = "roster-busy-freight";
  flight.cargoManifest = [{ typeID: 34, quantity: 12 }];
  for (const id of flight.actorIDs) before.actors[id].corporationID = oldEmployer;
  const originalRules = JSON.parse(JSON.stringify(before.corporateTerritories.rules));
  const originalIdentity = identityByActorID(before);
  const originalCorporations = before.corporateTerritories.corporations.map(row => row.corporationID);
  const migrated = plan().reconcilePopulationPlan(before, 1000, T1 + ONE_HOUR_MS);
  assert.equal(migrated.mintedFlights, 0);
  assert.equal(migrated.retiredFlights, 0);
  assert.deepEqual(identityByActorID(migrated.state), originalIdentity);
  assert.deepEqual(migrated.state.flights[flight.flightID].cargoManifest, flight.cargoManifest);
  assert.equal(migrated.state.flights[flight.flightID].freightJobID, "roster-busy-freight");
  assert.deepEqual(migrated.state.corporateTerritories.rules,
    require("../src/space/npc/ambientTraffic/livingEmployerRosterMigration").targetPolicy(originalRules));
  assert.deepEqual(migrated.state.corporateTerritories.corporations.map(row => row.corporationID),
    originalCorporations, "outgoing return authority is not replaced by target planning");
  const operationID = migrated.state.flights[flight.flightID].retirementOperationID;
  assert.ok(operationID, "a committed custody operation survives shape equality");
  assert.equal(migrated.state.retirements[operationID].heldEquipment[0].corporationID, oldEmployer);
  assert.equal(migrated.state.populationMigration.employerRosterMigration.status, "pending");
  const replay = plan().reconcilePopulationPlan(migrated.state, 1000, T1 + 2 * ONE_HOUR_MS);
  assert.equal(replay.state.flights[flight.flightID].retirementOperationID, operationID);
  assert.equal(Object.values(replay.state.retirements).filter(row =>
    row.outgoingFlightID === flight.flightID).length, 1);
});

test("blocked roster planning preserves outgoing custody and can recover after a legal plan returns", { skip }, () => {
  const before = plan().buildPopulationPlan(1000, T1);
  const flight = Object.values(before.flights).find(row => Number(row.homeFactionID) === 500001);
  flight.homeCorporationID = 1000009;
  flight.retirementOperationID = `already-committed:${flight.flightID}`;
  for (const actorID of flight.actorIDs) before.actors[actorID].corporationID = 1000009;
  const originalRadius = before.corporateTerritories.rules.radius;
  before.corporateTerritories.rules.radius = 99;
  const blocked = plan().reconcilePopulationPlan(before, 1000, T1 + 1);
  assert.equal(blocked.retiredFlights, 0);
  assert.equal(blocked.mintedFlights, 0);
  assert.equal(blocked.state.populationMigration.status, "blocked");
  assert.equal(blocked.state.populationMigration.employerRosterMigration.nextRetryAtMs, T1 + 30001);
  assert.deepEqual(identityByActorID(blocked.state), identityByActorID(before));
  assert.deepEqual(blocked.state.retirements, before.retirements);

  blocked.state.corporateTerritories.rules.radius = originalRadius;
  const waiting = plan().reconcilePopulationPlan(blocked.state, 1000, T1 + 30001);
  const operationID = waiting.state.flights[flight.flightID].retirementOperationID;
  assert.ok(operationID);
  // This is the planning seam: durable return execution is covered separately.
  for (const record of Object.values(waiting.state.retirements)) {
    record.state = "equipment_returned";
    record.equipmentSettledAtMs = T1 + 30002;
  }
  waiting.state.corporateTerritories.rules.radius = 99;
  const finalBlocked = plan().reconcilePopulationPlan(waiting.state, 1000, T1 + 30003);
  assert.equal(finalBlocked.retiredFlights, 0);
  assert.ok(finalBlocked.state.flights[flight.flightID]);
  assert.equal(finalBlocked.state.retirements[operationID].equipmentSettledAtMs, T1 + 30002);
  assert.equal(finalBlocked.state.populationMigration.employerRosterMigration.nextRetryAtMs, T1 + 60003);
  finalBlocked.state.corporateTerritories.rules.radius = originalRadius;
  const recovered = plan().reconcilePopulationPlan(finalBlocked.state, 1000, T1 + 60003);
  assert.ok(recovered.retiredFlights > 0);
  assert.equal(recovered.state.flights[flight.flightID], undefined);
  assert.ok(recovered.state.retirements[operationID].replacement.actorIDs.every(actorID =>
    recovered.state.actors[actorID].stockGrantEligible === false));
});

test("an allocation-policy revision mismatch is pending review without rebuilding the saved world", { skip }, () => {
  const before = plan().buildPopulationPlan(1000, T1);
  const roster = require("../src/space/npc/ambientTraffic/livingEmployerRosterMigration");
  // Isolate allocation review from the separately authorized employer-roster
  // migration. A fresh plan has no saved migration receipt; without this
  // checkpoint the production path correctly performs that roster migration.
  const completedRoster = roster.receipt(before, T1);
  assert.equal(completedRoster.status, "complete");
  before.populationMigration = { ...(before.populationMigration || {}),
    employerRosterMigration: completedRoster };
  assert.equal(roster.required(before, 1000), false);
  const actorIDs = Object.keys(before.actors).sort();
  const witnessID = actorIDs[0];
  before.factionAllocationRevision = 1;

  const reconciled = plan().reconcilePopulationPlan(before, 1000, T1 + ONE_HOUR_MS);

  assert.equal(reconciled.state.populationMigration.status, "pending_review");
  assert.equal(reconciled.state.populationMigration.allocationPolicyMismatch, true);
  assert.equal(reconciled.state.populationMigration.redistributionStatus, "pending");
  assert.equal(reconciled.retiredFlights, 0);
  assert.equal(reconciled.mintedFlights, 0);
  assert.deepEqual(Object.keys(reconciled.state.actors).sort(), actorIDs);
  assert.equal(reconciled.state.actors[witnessID].actorID, witnessID);
});

test("already-committed shrinking retires whole flights only after the batch settles", { skip }, () => {
  const before = plan().buildPopulationPlan(600, T1);
  const shrunk = reconcileCommittedRetirements(before, 400, T1 + ONE_HOUR_MS);

  assert.ok(Object.keys(shrunk.state.actors).length >
    Object.keys(plan().buildPopulationPlan(400, T1).actors).length,
  "the ceiling waits for whole-flight custody instead of deleting excess pilots");
  assert.equal(shrunk.state.populationSize, 400);
  assert.equal(shrunk.retiredFlights, 0, "a shrink cannot retire before equipment settlement");
  assert.ok(Object.keys(shrunk.state.retirements).length > 0,
    "committed shrink flags resume their durable retirement work");
  assert.equal(shrunk.mintedFlights, 0, "a shrink cannot mint replacement identities");
  assert.ok(shrunk.keptFlights > 0, "a shrink must keep the flights it can");

  // Resize at restart (owner Q3, 19 Nov 2026): a 600 -> 400 start is a shrink start, so the surplus selector also
  // marks flights (kind "shrink"); those leave one by one once settled (design 2.3 C). The batch rule this row pins
  // holds for the already-committed records, so the early finisher is one of them.
  const records = Object.values(shrunk.state.retirements)
    .filter(record => shrunk.state.flights[record.outgoingFlightID] && record.kind !== "shrink");
  assert.ok(records.length > 1, "fixture: an already-committed batch of more than one flight");
  const first = records[0];
  first.state = "equipment_returned";
  first.equipmentSettledAtMs = T1 + 2 * ONE_HOUR_MS;
  first.heldEquipment = first.heldEquipment.map(row => ({ ...row,
    status: row.status === "none" ? "none" : "returned",
  }));
  // The new rule next to it: a settled shrink record leaves on its own, whatever the batch does.
  const shrinkRecord = Object.values(shrunk.state.retirements)
    .find(record => shrunk.state.flights[record.outgoingFlightID] && record.kind === "shrink");
  assert.ok(shrinkRecord, "fixture: the shrink start chose surplus flights");
  shrinkRecord.state = "equipment_returned";
  shrinkRecord.equipmentSettledAtMs = T1 + 2 * ONE_HOUR_MS;
  shrinkRecord.heldEquipment = shrinkRecord.heldEquipment.map(row => ({ ...row,
    status: row.status === "none" ? "none" : "returned",
  }));
  const partial = plan().reconcilePopulationPlan(
    shrunk.state,
    400,
    T1 + 2 * ONE_HOUR_MS,
  ).state;
  assert.ok(partial.flights[first.outgoingFlightID],
    "one early finisher remains until its whole retirement batch settles");
  assert.equal(partial.flights[shrinkRecord.outgoingFlightID], undefined, "a settled shrink flight leaves on its own");
  assert.equal(partial.retirements[shrinkRecord.operationID].state, "replacement_not_required");

  for (const record of Object.values(partial.retirements)) {
    if (!partial.flights[record.outgoingFlightID]) continue;
    record.state = "equipment_returned";
    record.equipmentSettledAtMs = T1 + 3 * ONE_HOUR_MS;
    record.heldEquipment = record.heldEquipment.map(row => ({ ...row,
      status: row.status === "none" ? "none" : "returned",
    }));
  }
  const completed = plan().reconcilePopulationPlan(
    partial,
    400,
    T1 + 3 * ONE_HOUR_MS,
  ).state;
  assert.equal(completed.flights[first.outgoingFlightID], undefined);
  // Resize at restart (coordinator ruling 19 Nov, gate G table): a reconcile that finishes a shrink mints only into
  // faction/role blocks still short of their plan, so kept drift fills its block first and every block ends at most one
  // flight under its plan, never over (design 2.2). Blocks are the selector's resizeCell: home faction | census block.
  const { ROLE_TO_BLOCK } = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingPopulationCensus"));
  const blockOf = (flight, actor) => `${Number(flight.homeFactionID) || Number(actor.factionID) || 0}|` +
    `${ROLE_TO_BLOCK[actor.role] || flight.family}`;
  const countBlocks = state => {
    const counts = new Map();
    for (const flight of Object.values(state.flights)) {
      for (const actorID of flight.actorIDs || []) {
        const key = blockOf(flight, state.actors[actorID]);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    return counts;
  };
  const planBlocks = countBlocks(plan().buildPopulationPlan(400, T1));
  const completedBlocks = countBlocks(completed);
  for (const key of new Set([...planBlocks.keys(), ...completedBlocks.keys()])) {
    const have = completedBlocks.get(key) || 0;
    const want = planBlocks.get(key) || 0;
    assert.ok(have <= want, `${key}: ${have} pilots over its plan ${want}`);
    assert.ok(have >= want - 4, `${key}: ${have} pilots, more than one flight under its plan ${want}`);
  }
  assert.ok(Object.keys(completed.actors).length <= Object.keys(plan().buildPopulationPlan(400, T1).actors).length);
  for (const record of Object.values(completed.retirements)) {
    const replacement = record.replacement || {};
    const outgoing = completed.flights[record.outgoingFlightID];
    if (outgoing) {
      assert.equal(outgoing.retirementOperationID, record.operationID,
        `${record.operationID} must retain its outgoing flight while pending`);
      assert.equal(replacement.status, "pending",
        `${record.operationID} cannot link a replacement before outgoing release`);
      continue;
    }
    assert.ok(record.equipmentSettledAtMs > 0,
      `${record.operationID} cannot lose its outgoing flight without settlement`);
    if (replacement.status === "not_required") {
      assert.deepEqual(replacement.flightIDs, []);
      assert.deepEqual(replacement.actorIDs, []);
      continue;
    }
    assert.equal(replacement.status, "pending_stock",
      `${record.operationID} must either link its reshaped capacity or need no replacement`);
    assert.ok(replacement.flightIDs.length > 0);
    assert.ok(replacement.actorIDs.length > 0);
    for (const flightID of replacement.flightIDs) {
      assert.equal(completed.flights[flightID].retirementReplacementOperationID,
        record.operationID);
    }
    for (const actorID of replacement.actorIDs) {
      assert.equal(completed.actors[actorID].retirementReplacementOperationID,
        record.operationID);
      assert.equal(completed.actors[actorID].stockGrantEligible, false);
    }
  }
});

test("an actor ID that survives a resize is the same pilot, not a recycled slot", { skip }, () => {
  for (const [from, to] of [[400, 600], [600, 400], [400, 401]]) {
    const before = plan().buildPopulationPlan(from, T1);
    const { state } = plan().reconcilePopulationPlan(before, to, T1 + ONE_HOUR_MS);
    for (const [actorID, actor] of Object.entries(state.actors)) {
      const previous = before.actors[actorID];
      if (!previous) continue;
      // A retired pilot's number is never handed to a new one, so an actor ID
      // present on both sides must be untouched -- employer included.
      const { retirementOperationID: nextRetirement, ...actualIdentity } = actor;
      const { retirementOperationID: previousRetirement, ...expectedIdentity } = previous;
      assert.deepEqual(
        actualIdentity,
        expectedIdentity,
        `${from}->${to}: ${actorID} survived by ID but is a different pilot`,
      );
      if (nextRetirement) assert.equal(previousRetirement, undefined);
    }
  }
});

test("a reconciled population has no partial flights and no dangling actors", { skip }, () => {
  const before = plan().buildPopulationPlan(400, T1);
  const { state } = plan().reconcilePopulationPlan(before, 900, T1 + ONE_HOUR_MS);

  const claimed = new Set();
  for (const flight of Object.values(state.flights)) {
    assert.ok(flight.actorIDs.length > 0, `${flight.flightID} has no actors`);
    for (const actorID of flight.actorIDs) {
      const actor = state.actors[actorID];
      assert.ok(actor, `${flight.flightID} names a missing actor ${actorID}`);
      assert.equal(actor.flightID, flight.flightID, `${actorID} disagrees about its flight`);
      assert.ok(!claimed.has(actorID), `${actorID} is claimed by two flights`);
      claimed.add(actorID);
    }
  }
  assert.equal(
    claimed.size,
    Object.keys(state.actors).length,
    "every actor must belong to exactly one flight",
  );
});

// The shape that had livingUniverse withdrawing itself from the tick on every boot.
//
// The played world on this tree carried four single-pilot shuttle flights claiming
// living_actor_0397..0400, four actors that all named the four-ship pirate flight
// living_flight_0223 instead. Reconcile's intake filter refused a flight with a *dangling*
// actor but not one with a *disputed* one, so it kept every claimant and wrote those four
// actors twice -- 4,996 against a target of 5,000, which threw, which failed the module's
// prepare. The count was the symptom; the double claim was the defect.
//
// Reproduced here by pointing one flight at another's actors, which is that shape exactly:
// the donor's actors still name the donor, so the thief is the flight the data disowns.
test("a flight claiming an actor that names another flight is dropped, not double-counted", { skip }, () => {
  const before = plan().buildPopulationPlan(400, T1);
  const flights = Object.values(before.flights);
  const donor = flights.find((flight) => flight.actorIDs.length > 1) || flights[0];
  const thief = flights.find((flight) => (
    flight.flightID !== donor.flightID && flight.actorIDs.length === donor.actorIDs.length
  ));
  assert.ok(thief, "the plan must contain two flights of the same size to stage this");

  const disowned = [...thief.actorIDs];
  thief.actorIDs = [...donor.actorIDs];
  // The donor's actors still name the donor: that is what makes the thief the corrupt one,
  // and it is what the real world looked like.
  for (const actorID of donor.actorIDs) {
    assert.equal(before.actors[actorID].flightID, donor.flightID);
  }

  const result = plan().reconcilePopulationPlan(before, 400, T1 + ONE_HOUR_MS);

  assert.equal(
    Object.keys(result.state.actors).length,
    Object.keys(before.actors).length + result.mintedFlights * thief.actorIDs.length,
    "the disputed claim must not swallow the donor's actors",
  );
  assert.equal(result.disputedFlights, 1, "the drop must be reported rather than silent");

  // The invalid double claim is gone, but owner policy preserves the disowned
  // pilot identities for operator repair instead of deleting their history.
  assert.ok(!result.state.flights[thief.flightID], "the disputed flight must not be reused");
  for (const actorID of donor.actorIDs) {
    assert.ok(result.state.actors[actorID], `${actorID} must survive with its own flight`);
  }
  for (const actorID of disowned) {
    assert.deepEqual(result.state.actors[actorID], before.actors[actorID],
      `${actorID} keeps its saved identity and history despite the invalid claim`);
  }

  // And the output invariant above still holds: one flight per actor, nothing dangling.
  const claimed = new Set();
  for (const flight of Object.values(result.state.flights)) {
    for (const actorID of flight.actorIDs) {
      assert.equal(result.state.actors[actorID].flightID, flight.flightID);
      assert.ok(!claimed.has(actorID), `${actorID} is still claimed twice`);
      claimed.add(actorID);
    }
  }
  assert.equal(claimed.size + disowned.length, Object.keys(result.state.actors).length);
});

// The test above pins that reconcile REFUSES an overlapping claim it is handed.
// This one pins the other half: that neither writer can PRODUCE one.
//
// That mattered because the played world held an overlap nobody could account for,
// and the reconcile guard survives that shape rather than preventing it. The search
// that closed the question is in the item; what it turns on is that a flight's
// `actorIDs` and each actor's `flightID` are written once, together, at mint, and
// nothing in the tree assigns either afterwards. This asserts the consequence
// directly against both writers, including the shrink the other cases skip.
function assertPairingIsConsistent(state, label) {
  const claimed = new Map();
  for (const flight of Object.values(state.flights)) {
    for (const actorID of flight.actorIDs) {
      const actor = state.actors[actorID];
      assert.ok(actor, `${label}: ${flight.flightID} names a missing actor ${actorID}`);
      assert.equal(
        actor.flightID,
        flight.flightID,
        `${label}: ${actorID} names ${actor.flightID} but is claimed by ${flight.flightID}`,
      );
      assert.ok(
        !claimed.has(actorID),
        `${label}: ${actorID} is claimed by ${claimed.get(actorID)} and ${flight.flightID}`,
      );
      claimed.set(actorID, flight.flightID);
    }
  }
  assert.equal(
    claimed.size,
    Object.keys(state.actors).length,
    `${label}: every actor must be claimed by exactly one flight`,
  );
}

test("neither writer can emit a flight claiming an actor that names another", { skip }, () => {
  for (const target of [50, 400, 1_000]) {
    assertPairingIsConsistent(plan().buildPopulationPlan(target, T1), `plan(${target})`);
  }

  // Both directions: a shrink retires flights and a growth mints them, and the
  // minting cursor is the part that has to keep clear of the numbers already held.
  const before = plan().buildPopulationPlan(400, T1);
  for (const target of [900, 400, 120]) {
    const { state } = plan().reconcilePopulationPlan(before, target, T1 + ONE_HOUR_MS);
    assertPairingIsConsistent(state, `reconcile(400 -> ${target})`);
  }
});

test("a reconciled population carries the world's cumulative metrics forward", { skip }, () => {
  const before = plan().buildPopulationPlan(400, T1);
  before.metrics.completedTrips = 1_234;
  before.metrics.shipLosses = 56;
  before.createdAtMs = T1 - ONE_HOUR_MS;

  const { state } = plan().reconcilePopulationPlan(before, 500, T1 + ONE_HOUR_MS);

  assert.equal(state.metrics.completedTrips, 1_234);
  assert.equal(state.metrics.shipLosses, 56);
  assert.equal(state.createdAtMs, T1 - ONE_HOUR_MS, "the world keeps its own birthday");
});

// ---------------------------------------------------------------------------
// The skill tier ladder
// ---------------------------------------------------------------------------
//
// Settled 2026-09-01: a pilot's skill tier picks the hull, and the fit that
// comes with a hull is fixed. `applyTierHullLadder` is where that becomes a
// ship, and these cases hold it to the two properties that make it safe to run
// over a played world -- it moves the hull and nothing else about the pilot,
// and it moves it to the same place every time.

const LADDER_ROLES = new Set(["police", "highsec_pirate"]);

test("a pilot's skill tier decides its hull", { skip }, () => {
  const state = plan().buildPopulationPlan(1000, T1);
  const hullsByRoleHeritageTier = new Map();
  for (const actor of Object.values(state.actors)) {
    if (!LADDER_ROLES.has(actor.role) || !String(actor.doctrineID).startsWith("package_")) {
      continue;
    }
    const key = `${actor.role}|${actor.raceID}|${actor.pirateFactionKey || ""}`;
    if (!hullsByRoleHeritageTier.has(key)) {
      hullsByRoleHeritageTier.set(key, new Map());
    }
    const byTier = hullsByRoleHeritageTier.get(key);
    const seen = byTier.get(actor.skillTier);
    // Two pilots of the same role, heritage and tier fly the same hull. That is
    // the "fixed fitting" half of the rule: the tier is the only thing that may
    // change the ship.
    if (seen !== undefined) {
      assert.equal(actor.shipTypeID, seen, `${key} ${actor.skillTier} flies two different hulls`);
    }
    byTier.set(actor.skillTier, actor.shipTypeID);
  }
  assert.ok(hullsByRoleHeritageTier.size > 0, "no pilot was placed on a ladder");
  // And across tiers within one group, the hull actually moves.
  let groupsThatClimb = 0;
  for (const byTier of hullsByRoleHeritageTier.values()) {
    if (byTier.size > 1 && new Set(byTier.values()).size > 1) {
      groupsThatClimb += 1;
    }
  }
  assert.ok(groupsThatClimb > 0, "no group of pilots changed hull across its tiers");
});

test("the ladder moves the hull and leaves the pilot's employer alone", { skip }, () => {
  const state = plan().buildPopulationPlan(1000, T1);
  for (const actor of Object.values(state.actors)) {
    if (!String(actor.doctrineID).startsWith("package_")) {
      continue;
    }
    // The imported profile rows are deliberately unowned -- corporationID,
    // factionID and allianceID are all zero on all 416. The pilot's identity
    // comes from its origin rather than its profile, and this is the case that
    // fails if that ever stops being true.
    assert.ok(actor.corporationID > 0, `${actor.actorID} lost its corporation to the ladder`);
    assert.ok(actor.homeStationID > 0, `${actor.actorID} lost its home station`);
    assert.ok(LADDER_ROLES.has(actor.role), `${actor.role} is not a wired ladder role`);
  }
});

test("re-planning puts every pilot back in the same hull", { skip }, () => {
  const first = plan().buildPopulationPlan(400, T1);
  const second = plan().buildPopulationPlan(400, T1);
  for (const [actorID, actor] of Object.entries(first.actors)) {
    assert.equal(
      second.actors[actorID].doctrineID,
      actor.doctrineID,
      `${actorID} was re-planned into a different hull`,
    );
  }
});

// Before the ladder, a census of a fresh population reported "with a fallback:
// 0" -- the 80 imported Pirate primaries are the only doctrines in the tree that
// declare one, and nothing spawned an imported package. This is the case that
// notices if the fallback fits go back to being carried by nobody.
test("pilots drawn onto a pirate ladder carry a fallback fit", { skip }, () => {
  const state = plan().buildPopulationPlan(400, T1);
  const withFallback = Object.values(state.actors).filter((actor) => actor.fallbackDoctrineID);
  assert.ok(withFallback.length > 0, "no pilot in a fresh population has a fallback fit");
  for (const actor of withFallback) {
    assert.equal(actor.role, "highsec_pirate");
    assert.notEqual(actor.fallbackDoctrineID, actor.doctrineID);
  }
});
