"use strict";

// The alliance brain's decisions, against stubs.
//
// Nothing here touches the space runtime, the game store or the NPC engine:
// allianceBrain takes every collaborator through `deps`, so the interesting
// half of the POC -- when a raid launches, when a defence fleet is raised,
// when ore is credited, when a wiped fleet comes back -- is testable in
// milliseconds. What stubs cannot answer lives in
// server/scripts/verifyAllianceAi.js instead.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const modulePath = (name) =>
  path.join(repoRoot, "server/src/_secondary/allianceAi", name);

const catalog = require(modulePath("allianceCatalog"));
const state = require(modulePath("allianceState"));
const brain = require(modulePath("allianceBrain"));

const { FLEET_STATE } = state;
const [FIRST, SECOND] = catalog.ALLIANCES;

// A deps object that records what it was asked to do and does nothing else.
function stubDeps(overrides = {}) {
  const calls = {
    engagedFleets: [],
    engagedEntities: [],
    transits: [],
    defenceRequests: [],
    defenceTicks: [],
    materialized: [],
    dematerialized: [],
  };
  const deps = {
    calls,
    defence: {
      request(alliance, contact) { calls.defenceRequests.push({ alliance, contact }); return null; },
      tick(alliance, now) { calls.defenceTicks.push([alliance.key, now]); },
      view() { return null; },
    },
    log: { debug() {}, info() {}, warn() {}, err() {} },
    home: {
      bootstrapAlliances(allianceState) {
        for (const alliance of state.listAlliances(allianceState)) {
          alliance.allianceID = 99_000_000;
          alliance.corporationID = 98_900_000;
          alliance.fortizarStructureID = 1_500_000;
        }
        allianceState.bootstrapped = true;
        return [];
      },
    },
    fleets: {
      pickBelt: (systemID, index) => ({ itemID: 40_000_000 + index }),
      syncPresence: () => ({ materialized: 0, dematerialized: 0 }),
      reconcileFleetLosses: () => 0,
      detectAggression: () => null,
      holdMiningGround: () => false,
      collectMiningCargo: () => null,
      accrueVirtualOre(fleet, elapsedMs) {
        const mined = (elapsedMs / 60_000) * catalog.MINING_FLEET_MINERS * 900;
        const room = Math.max(0, catalog.MINING_HAUL_THRESHOLD_M3 - fleet.cargoVolumeM3);
        const accepted = Math.min(mined, room);
        if (accepted <= 0) return 0;
        fleet.cargo["1230"] = (fleet.cargo["1230"] || 0) + Math.round(accepted / 0.1);
        fleet.cargoVolumeM3 += accepted;
        return accepted;
      },
      deliverCargo(alliance, fleet) {
        const credited = state.creditResources(alliance, fleet.cargo, {
          volumeM3: fleet.cargoVolumeM3,
        });
        fleet.cargo = {};
        fleet.cargoVolumeM3 = 0;
        return credited;
      },
      dematerializeFleet(alliance, fleet) {
        calls.dematerialized.push(fleet.fleetID);
        fleet.materialized = false;
        return true;
      },
    },
    combat: {
      engageFleet(attacker, defender) {
        // The defender's role travels with the call: "a raid never shoots an
        // ore wing" is a claim about roles, and a fleet ID that has since been
        // retired cannot be looked up after the fact.
        calls.engagedFleets.push([attacker.fleetID, defender.fleetID, defender.role]);
        return attacker.entityIDs.length;
      },
      engageEntity(fleet, entityID) {
        calls.engagedEntities.push([fleet.fleetID, entityID]);
        return 1;
      },
      resolveVirtualEngagement(attacker, attackerFleet, defender, defenderFleet, nowMs) {
        state.markFleetLost(defender, defenderFleet, nowMs);
        return { winner: "attacker", attackerLost: false, defenderLost: true };
      },
    },
    travel: {
      beginTransit(alliance, fleet, destinationSystemID, nowMs) {
        calls.transits.push([fleet.fleetID, destinationSystemID]);
        fleet.systemID = destinationSystemID;
        fleet.arrivesAtMs = nowMs + catalog.TRANSIT_MS;
        state.setFleetState(fleet, FLEET_STATE.TRANSITING, nowMs);
        return true;
      },
      isTransitComplete: (fleet, nowMs) =>
        fleet.state === FLEET_STATE.TRANSITING && nowMs >= fleet.arrivesAtMs,
      completeTransit(fleet, nowMs, nextState) {
        state.setFleetState(fleet, nextState, nowMs);
        return true;
      },
    },
  };
  return Object.assign(deps, overrides);
}

function boot(nowMs = 1_000_000) {
  const allianceState = state.createState({ nowMs });
  const deps = stubDeps();
  brain.tick(allianceState, nowMs, deps);
  return { allianceState, deps };
}

test("both alliances stand up their mining and raid fleets to cap", () => {
  const { allianceState } = boot();
  for (const alliance of state.listAlliances(allianceState)) {
    assert.equal(
      state.countLiveFleets(alliance, catalog.ROLE.MINING),
      catalog.FLEET_CAPS[catalog.ROLE.MINING],
      `${alliance.key} must hold its mining cap`,
    );
    assert.equal(
      state.countLiveFleets(alliance, catalog.ROLE.RAID),
      catalog.FLEET_CAPS[catalog.ROLE.RAID],
    );
    // Defence is reactive: nothing has been attacked, so nothing is standing.
    assert.equal(state.countLiveFleets(alliance, catalog.ROLE.DEFENCE), 0);
  }
});

test("mining wings spread across separate belts", () => {
  const { allianceState } = boot();
  const alliance = state.getAlliance(allianceState, FIRST.key);
  const belts = state
    .listFleets(alliance, catalog.ROLE.MINING)
    .map((fleet) => fleet.targetBeltID);
  assert.equal(new Set(belts).size, belts.length, "each wing needs its own belt");
});

test("ore reaches the alliance ledger only when a wing delivers it", () => {
  let nowMs = 1_000_000;
  const { allianceState, deps } = boot(nowMs);
  const alliance = state.getAlliance(allianceState, FIRST.key);
  assert.equal(alliance.totalOreUnits, 0);

  // Long enough for a hold to fill and the wing to start for home.
  nowMs += catalog.MINING_CYCLE_MS + 1;
  brain.tick(allianceState, nowMs, deps);
  const returning = state
    .listFleets(alliance, catalog.ROLE.MINING)
    .filter((fleet) => fleet.state === FLEET_STATE.RETURNING);
  assert.ok(returning.length > 0, "a full wing must head home");
  assert.equal(alliance.totalOreUnits, 0, "ore in a hold is not alliance property");

  // And once it arrives.
  nowMs += 25_000;
  brain.tick(allianceState, nowMs, deps);
  assert.ok(alliance.totalOreUnits > 0, "delivered ore must be credited");
  assert.ok(alliance.deliveryCount > 0);
  assert.ok(alliance.resources["1230"] > 0, "ore is tracked by type");
});

test("a raid launches at the enemy fortizar and crosses to their system", () => {
  const nowMs = 1_000_000;
  const { allianceState, deps } = boot(nowMs);
  const alliance = state.getAlliance(allianceState, FIRST.key);
  const enemy = state.getAlliance(allianceState, SECOND.key);

  brain.tick(allianceState, nowMs + 1, deps);

  const raid = state.listFleets(alliance, catalog.ROLE.RAID)[0];
  assert.equal(raid.state, FLEET_STATE.TRANSITING);
  assert.equal(raid.systemID, SECOND.homeSystemID, "a raid goes to the enemy home");
  assert.equal(
    raid.targetStructureID,
    enemy.fortizarStructureID,
    "a raid carries the structure it is going to, so it materializes on it",
  );
  assert.equal(raid.targetAllianceKey, enemy.key);
  assert.equal(alliance.stats.raidsDispatched, 1);
});

test("a raid goes for the structure and leaves mining wings alone", () => {
  let nowMs = 1_500_000;
  const { allianceState, deps } = boot(nowMs);
  const enemy = state.getAlliance(allianceState, SECOND.key);

  const plan = brain.planRaid(enemy);
  assert.equal(plan.systemID, enemy.homeSystemID);
  assert.equal(plan.structureID, enemy.fortizarStructureID);

  // And nothing in ten minutes of war ever points a fleet at an ore wing.
  // Every fleet is given hulls as it appears, because engageFleet is only
  // reached for wings that are on a grid -- an unobserved cycle would pass this
  // by never engaging anything at all.
  let nextHullID = 1;
  for (let index = 0; index < 120; index += 1) {
    nowMs += catalog.BRAIN_TICK_MS;
    for (const entry of state.listAlliances(allianceState)) {
      for (const fleet of state.listFleets(entry)) {
        if (fleet.state === FLEET_STATE.LOST || fleet.state === FLEET_STATE.TRANSITING) continue;
        if (fleet.materialized) continue;
        fleet.entityIDs = [nextHullID += 1, nextHullID += 1];
        fleet.materialized = true;
      }
    }
    brain.tick(allianceState, nowMs, deps);
  }
  for (const [, defenderFleetID, defenderRole] of deps.calls.engagedFleets) {
    assert.notEqual(
      defenderRole,
      catalog.ROLE.MINING,
      `a mining wing was engaged: ${defenderFleetID}`,
    );
  }
  assert.ok(deps.calls.transits.length > 0, "the cycle must actually have raided");
});

test("a wiped mining wing is replaced, but only after its cooldown", () => {
  let nowMs = 5_000_000;
  const { allianceState, deps } = boot(nowMs);
  const alliance = state.getAlliance(allianceState, FIRST.key);

  const victim = state.listFleets(alliance, catalog.ROLE.MINING)[0];
  state.markFleetLost(alliance, victim, nowMs);
  assert.equal(alliance.stats.fleetsLost, 1);

  nowMs += 5_000;
  brain.tick(allianceState, nowMs, deps);
  assert.equal(
    state.countLiveFleets(alliance, catalog.ROLE.MINING),
    catalog.FLEET_CAPS[catalog.ROLE.MINING] - 1,
    "no instant replacement",
  );

  nowMs += catalog.REPLACEMENT_COOLDOWN_MS[catalog.ROLE.MINING] + 5_000;
  brain.tick(allianceState, nowMs, deps);
  assert.equal(
    state.countLiveFleets(alliance, catalog.ROLE.MINING),
    catalog.FLEET_CAPS[catalog.ROLE.MINING],
    "the wing comes back once the cooldown expires",
  );
});

test("ore in the hold is lost with the wing that was carrying it", () => {
  const nowMs = 6_000_000;
  const { allianceState } = boot(nowMs);
  const alliance = state.getAlliance(allianceState, FIRST.key);
  const victim = state.listFleets(alliance, catalog.ROLE.MINING)[0];
  victim.cargo = { 1230: 5_000 };
  victim.cargoVolumeM3 = 500;

  state.markFleetLost(alliance, victim, nowMs);

  assert.deepEqual(victim.cargo, {});
  assert.equal(victim.cargoVolumeM3, 0);
  assert.equal(alliance.totalOreUnits, 0, "undelivered ore never reaches the alliance");
});

test("a home attack asks the persistent operation owner for defence without creating a POC fleet", () => {
  const now = 6000000;
  const { allianceState, deps } = boot(now);
  const alliance = state.getAlliance(allianceState, FIRST.key);
  deps.fleets.detectAggression = owner => owner === alliance ? { aggressorEntityID: 99 } : null;
  const report = brain.tick(allianceState, now + 1000, deps);
  assert.equal(deps.calls.defenceRequests.length, 1);
  assert.equal(deps.calls.defenceRequests[0].contact.aggressorEntityID, 99);
  assert.equal(state.listFleets(alliance, catalog.ROLE.DEFENCE).length, 0);
  assert.equal(report.defencesDispatched.length, 0, "no invented ships when the owner declines");
});

test("a raid uses the persistent defence projection for observed combat, without virtual settlement", () => {
  const now = 7000000;
  const { allianceState, deps } = boot(now);
  const alliance = state.getAlliance(allianceState, FIRST.key);
  const enemy = state.getAlliance(allianceState, SECOND.key);
  const raid = state.listFleets(alliance, catalog.ROLE.RAID)[0];
  const defence = { fleetID: "operation", persistent: true, role: catalog.ROLE.DEFENCE,
    systemID: enemy.homeSystemID, entityIDs: [], materialized: false };
  deps.defence.view = owner => owner === enemy ? defence : null;
  deps.combat.resolveVirtualEngagement = () => assert.fail("strategic losses must stay with LU");
  brain.tick(allianceState, now + catalog.TRANSIT_MS + 1, deps);
  brain.tick(allianceState, now + catalog.TRANSIT_MS + 2, deps);
  assert.equal(raid.state, FLEET_STATE.ENGAGING);
  raid.materialized = true; raid.entityIDs = [1];
  defence.materialized = true; defence.entityIDs = [2];
  brain.tick(allianceState, now + catalog.TRANSIT_MS + 3, deps);
  assert.ok(deps.calls.engagedFleets.some(([a, b]) => a === raid.fleetID && b === "operation"));
  deps.defence.view = () => null;
  brain.tick(allianceState, now + catalog.TRANSIT_MS + 4, deps);
  assert.equal(raid.state, FLEET_STATE.TRANSITING);
  brain.tick(allianceState, now + 2 * catalog.TRANSIT_MS + 5, deps);
  assert.equal(raid.state, FLEET_STATE.ACTIVE);
  assert.equal(raid.targetStructureID, 0);
  assert.equal(raid.targetFleetID, null);
});
