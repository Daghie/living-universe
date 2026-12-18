"use strict";

// The part that does not exist anywhere else in this server.
//
// docs/AGENT-LAYER.md measured the stack and found three layers: Living
// Universe owns bodies, stock EveJS owns the mechanics, and nobody owns the
// politics -- "what is missing is not machinery, it is an agent that decides
// to use the machinery". This file is that agent, at proof-of-concept scale.
//
// Every collaborator arrives through `deps` so the decisions can be tested
// without a world. That is the whole reason the interesting logic lives here
// and not inside the spawn calls: `tick` against stubs is a unit test,
// `tick` against the real modules is the POC.

const path = require("path");

const catalog = require(path.join(__dirname, "allianceCatalog"));
const state = require(path.join(__dirname, "allianceState"));

const { FLEET_STATE } = state;

function defaultDeps(allianceState) {
  return {
    defence: require(path.join(__dirname, "allianceDefenceRuntime")).createDefenceRuntime(allianceState),
    fleets: require(path.join(__dirname, "allianceFleets")),
    combat: require(path.join(__dirname, "allianceCombat")),
    travel: require(path.join(__dirname, "allianceTravel")),
    home: require(path.join(__dirname, "allianceHome")),
    log: require(path.join(__dirname, "../../utils/logger")),
  };
}

// ---------------------------------------------------------------------------
// Standing fleets up
// ---------------------------------------------------------------------------

// Requirement: alliances hold the maximum fleets per role and replenish after
// a cooldown. A lost fleet keeps its slot until the cooldown clears, so a
// wiped mining wing does not reappear on the next tick.
function replenishFleets(allianceState, alliance, nowMs, deps) {
  const spawned = [];
  for (const role of catalog.ROLES) {
    // Defence is reactive by definition -- it stands up when something is
    // attacked at home, never on a timer.
    if (role === catalog.ROLE.DEFENCE) continue;
    if (!state.canReplenish(alliance, role, nowMs)) continue;

    // Fills to cap in one pass rather than one fleet per tick: an alliance
    // that trickles its mining wings out over three ticks looks like a bug
    // during the first ten seconds of a demo, and "spawn the maximum they
    // can" is the requirement.
    const cap = catalog.FLEET_CAPS[role] || 0;
    while (state.countLiveFleets(alliance, role) < cap) {
      const fleet = state.createFleetRecord({
        fleetID: state.nextFleetID(alliance),
        allianceKey: alliance.key,
        role,
        systemID: alliance.homeSystemID,
        nowMs,
      });

      if (role === catalog.ROLE.MINING) {
        // One wing per belt, so three wings do not stack on one rock. Counting
        // fleets rather than live ones keeps a replacement off the belt its
        // predecessor died on until that record is retired.
        const index = state.listFleets(alliance, role).length;
        const belt = deps.fleets.pickBelt(alliance.homeSystemID, index);
        fleet.targetBeltID = Number(belt && belt.itemID) || 0;
        fleet.nextDecisionAtMs = nowMs + catalog.MINING_CYCLE_MS;
      }

      state.addFleet(alliance, fleet);
      spawned.push(fleet);
    }
  }
  return spawned;
}

// Clears the replenishment block once every lost fleet of a role has been
// swept up, so the cap arithmetic above stays honest.
function retireLostFleets(alliance, nowMs) {
  const retired = [];
  for (const fleet of state.listFleets(alliance)) {
    if (fleet.state !== FLEET_STATE.LOST) continue;
    const cooldown = catalog.REPLACEMENT_COOLDOWN_MS[fleet.role] || 60_000;
    if (nowMs - fleet.lostAtMs < cooldown) continue;
    state.removeFleet(alliance, fleet.fleetID);
    retired.push(fleet.fleetID);
  }
  return retired;
}

// ---------------------------------------------------------------------------
// Mining
// ---------------------------------------------------------------------------

// Requirement: mining fleets go to belts, mine, and bring the ore home.
function tickMiningFleets(alliance, nowMs, elapsedMs, deps) {
  const delivered = [];
  for (const fleet of state.listFleets(alliance, catalog.ROLE.MINING)) {
    if (fleet.state === FLEET_STATE.LOST) continue;

    if (fleet.materialized) {
      // Real hulls: keep them on the rock, and take whatever is in the hold.
      deps.fleets.holdMiningGround(alliance, fleet);
      deps.fleets.collectMiningCargo(alliance, fleet);
    } else {
      deps.fleets.accrueVirtualOre(fleet, elapsedMs);
    }

    if (fleet.state === FLEET_STATE.RETURNING) {
      if (nowMs < fleet.nextDecisionAtMs) continue;
      const credited = deps.fleets.deliverCargo(alliance, fleet);
      if (credited) delivered.push({ fleetID: fleet.fleetID, ...credited });
      state.setFleetState(fleet, FLEET_STATE.ACTIVE, nowMs);
      fleet.nextDecisionAtMs = nowMs + catalog.MINING_CYCLE_MS;
      continue;
    }

    const holdFull = fleet.cargoVolumeM3 >= catalog.MINING_HAUL_THRESHOLD_M3;
    const cycleOver = nowMs >= fleet.nextDecisionAtMs;
    if (!holdFull && !cycleOver) continue;
    if (fleet.cargoVolumeM3 <= 0) {
      fleet.nextDecisionAtMs = nowMs + catalog.MINING_CYCLE_MS;
      continue;
    }

    // Home is in the same system, so the run to the fortizar is a short warp
    // rather than a journey. Modelled as a short delay either way.
    state.setFleetState(fleet, FLEET_STATE.RETURNING, nowMs);
    fleet.nextDecisionAtMs = nowMs + 20_000;
  }
  return delivered;
}

// ---------------------------------------------------------------------------
// Defence
// ---------------------------------------------------------------------------

// Requirement: a defence fleet spawns when an alliance ship is attacked in the
// home system, and goes after the aggressor.
//
// The trigger is the NPC controller's own record of who last shot it, which
// costs nothing to read and is true whether the attacker is a raid, a rat or a
// capsuleer. Only fleets sitting at home count -- a raid being killed in
// enemy space is not a home defence problem.
function detectHomeAggression(alliance, nowMs, deps) {
  const memberContact = deps.defence.detectAggression?.(alliance, nowMs);
  if (memberContact) return memberContact;
  for (const fleet of state.listFleets(alliance)) {
    if (fleet.state === FLEET_STATE.LOST) continue;
    if (fleet.systemID !== alliance.homeSystemID) continue;
    const contact = deps.fleets.detectAggression(alliance, fleet, nowMs);
    if (contact) return { fleet, ...contact };
  }
  return null;
}

// The other trigger, and the one the raid cycle rests on: an enemy raid wing
// standing on our fortizar.
//
// This is read off the enemy's own fleet records rather than off an NPC
// controller, which is what makes it work in an empty world. The aggression
// signal above needs a hull with a controller to have been shot, so it only
// ever fires while somebody is in the system watching; a raid that lands
// unobserved is answered here just the same.
function detectIncomingRaid(allianceState, alliance) {
  const enemy = state.getAlliance(
    allianceState,
    (catalog.getEnemyOf(alliance.key) || {}).key,
  );
  if (!enemy) return null;
  const raidFleet = state.listFleets(enemy, catalog.ROLE.RAID).find(
    (fleet) =>
      fleet.state === FLEET_STATE.ENGAGING &&
      fleet.systemID === alliance.homeSystemID,
  );
  return raidFleet ? { raidFleet } : null;
}

// What a defence fleet is answering. A raid is a whole wing and is addressed as
// one; a player or a rat is a single hull.
function dispatchDefence(alliance, contact, nowMs, deps) {
  const raised = deps.defence.request(alliance, contact, nowMs);
  if (raised) alliance.stats.defencesDispatched += 1;
  return raised;
}

// The enemy wing a fleet has been told to fight, if it is still a fleet.
function resolveTargetFleet(allianceState, fleet) {
  if (!fleet.targetFleetID || !fleet.targetAllianceKey) return null;
  const owner = state.getAlliance(allianceState, fleet.targetAllianceKey);
  const target = owner ? state.getFleet(owner, fleet.targetFleetID) : null;
  return target && target.state !== FLEET_STATE.LOST ? target : null;
}

function tickDefenceFleets(allianceState, alliance, nowMs, deps) {
  deps.defence.tick(alliance, nowMs);
}

// ---------------------------------------------------------------------------
// Raiding
// ---------------------------------------------------------------------------

// Requirement: raid fleets go out and attack the other alliance.
//
// The target is the enemy fortizar. That is a deliberate narrowing of what a
// raid used to do -- hunt whichever mining wing happened to be on a belt -- and
// it buys three things. A raid now has one destination that cannot move, dodge
// or be mined out, so where the fight happens is knowable in advance and a
// person can go and stand there. The defence wing has something to defend, so
// the reactive half of the POC fires on every raid instead of only when a wing
// was caught. And the fight is fleet against fleet at matched numbers rather
// than ten battleships against three unarmed Retrievers.
//
// Mining wings are left alone: they are the economy, and the war is fought over
// structures.
function planRaid(enemy) {
  if (!enemy) return null;
  if (!enemy.homeSystemID) return null;
  return {
    systemID: enemy.homeSystemID,
    // Zero when the bootstrap has not seeded the structure yet.
    // allianceFleets.structurePosition falls back to the catalog anchor, which
    // is where both alliances put their fortizar, so the raid still lands in
    // the right place.
    structureID: Number(enemy.fortizarStructureID) || 0,
  };
}

// The wing standing on an alliance's own fortizar, if one is up.
function findHomeDefence(alliance, deps) {
  return deps.defence.view(alliance);
}

function tickRaidFleets(allianceState, alliance, nowMs, deps) {
  const enemy = state.getAlliance(
    allianceState,
    (catalog.getEnemyOf(alliance.key) || {}).key,
  );

  for (const fleet of state.listFleets(alliance, catalog.ROLE.RAID)) {
    if (fleet.state === FLEET_STATE.LOST) continue;

    if (fleet.state === FLEET_STATE.TRANSITING) {
      if (!deps.travel.isTransitComplete(fleet, nowMs)) continue;
      // Where a trip ends decides what the fleet does next. A homebound raid
      // used to arrive in ENGAGING because this branch named one state for both
      // legs, so a wing that had already fought stood on its own fortizar
      // "engaging" for a full raid window before anyone noticed it was home.
      const arrivedHome = fleet.systemID === alliance.homeSystemID;
      deps.travel.completeTransit(
        fleet,
        nowMs,
        arrivedHome ? FLEET_STATE.ACTIVE : FLEET_STATE.ENGAGING,
      );
      fleet.nextDecisionAtMs = nowMs + (
        arrivedHome ? catalog.RAID_STAGING_MS : catalog.RAID_DURATION_MS
      );
      if (arrivedHome) clearRaidOrders(fleet);
      continue;
    }

    // Sitting at home with somewhere to be.
    if (fleet.state === FLEET_STATE.ACTIVE && fleet.systemID === alliance.homeSystemID) {
      // Staging pause between runs.
      if (nowMs < fleet.nextDecisionAtMs) continue;
      const plan = planRaid(enemy);
      if (!plan) continue;
      fleet.targetStructureID = plan.structureID;
      fleet.targetAllianceKey = enemy.key;
      fleet.targetFleetID = null;
      deps.travel.beginTransit(alliance, fleet, plan.systemID, nowMs);
      alliance.lastRaidDispatchMs = nowMs;
      alliance.stats.raidsDispatched += 1;
      continue;
    }

    if (fleet.state !== FLEET_STATE.ENGAGING) continue;

    // Whoever came out to meet it. Looked up fresh every tick rather than
    // remembered, because a defence wing that dies is replaced by another one
    // and a raid should find the replacement waiting.
    const defender = enemy ? findHomeDefence(enemy, deps) : null;

    if (defender) {
      fleet.targetFleetID = defender.fleetID;
      fleet.targetAllianceKey = enemy.key;

      // On grid: point the hulls at the defence wing and let the NPC engine do
      // the shooting.
      if (fleet.materialized && defender.materialized) {
        deps.combat.engageFleet(fleet, defender);
      }
    } else if (fleet.targetFleetID) {
      // There was a wing here and now there is not. The raid has won its fight
      // at the fortizar and has no reason to keep sitting on it.
      sendRaidHome(fleet, nowMs);
      continue;
    }

    // Unopposed, or the raid has outstayed its window.
    if (nowMs >= fleet.nextDecisionAtMs) sendRaidHome(fleet, nowMs);
  }

  // A raid on its way home.
  for (const fleet of state.listFleets(alliance, catalog.ROLE.RAID)) {
    if (fleet.state !== FLEET_STATE.RETURNING) continue;
    if (fleet.systemID === alliance.homeSystemID) {
      state.setFleetState(fleet, FLEET_STATE.ACTIVE, nowMs);
      clearRaidOrders(fleet);
      fleet.nextDecisionAtMs = nowMs + catalog.RAID_STAGING_MS;
      continue;
    }
    deps.travel.beginTransit(alliance, fleet, alliance.homeSystemID, nowMs);
    fleet.homeboundAtMs = nowMs;
  }
}

function sendRaidHome(fleet, nowMs) {
  state.setFleetState(fleet, FLEET_STATE.RETURNING, nowMs);
  fleet.nextDecisionAtMs = nowMs;
  return fleet;
}

// A raid at home holds no orders. Leaving the enemy structure ID on the record
// would put the next materialization of this fleet on the enemy's fortizar
// while the record says it is standing on its own.
function clearRaidOrders(fleet) {
  fleet.targetStructureID = 0;
  fleet.targetFleetID = null;
  fleet.targetAllianceKey = "";
  return fleet;
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

function tick(allianceState, nowMs, deps = defaultDeps(allianceState)) {
  const elapsedMs = allianceState.lastTickAtMs
    ? Math.max(0, nowMs - allianceState.lastTickAtMs)
    : 0;
  allianceState.lastTickAtMs = nowMs;

  const report = {
    spawned: [],
    delivered: [],
    defencesDispatched: [],
    presence: { materialized: 0, dematerialized: 0 },
  };

  if (!allianceState.bootstrapped) {
    deps.home.bootstrapAlliances(allianceState);
    if (!allianceState.bootstrapped) return report;
  }

  // Hulls first: everything below reasons about whether a fleet is real.
  report.presence = deps.fleets.syncPresence(allianceState, nowMs);

  for (const alliance of state.listAlliances(allianceState)) {
    for (const fleet of state.listFleets(alliance)) {
      if (fleet.state !== FLEET_STATE.LOST) {
        deps.fleets.reconcileFleetLosses(alliance, fleet, nowMs);
      }
    }

    retireLostFleets(alliance, nowMs);
    report.spawned.push(...replenishFleets(allianceState, alliance, nowMs, deps));
    report.delivered.push(...tickMiningFleets(alliance, nowMs, elapsedMs, deps));

    // An enemy raid on the fortizar first: it is the trigger that works whether
    // or not anyone is watching, and a wing raised for it is already carrying
    // the right target when the aggression check below finds the same fight.
    const contact = detectIncomingRaid(allianceState, alliance) ||
      detectHomeAggression(alliance, nowMs, deps);
    if (contact) {
      const raised = dispatchDefence(alliance, contact, nowMs, deps);
      if (raised) report.defencesDispatched.push(raised.fleetID);
    }
    tickDefenceFleets(allianceState, alliance, nowMs, deps);
    tickRaidFleets(allianceState, alliance, nowMs, deps);
  }

  return report;
}

module.exports = {
  defaultDeps,
  tick,
  replenishFleets,
  retireLostFleets,
  tickMiningFleets,
  detectHomeAggression,
  detectIncomingRaid,
  dispatchDefence,
  resolveTargetFleet,
  tickDefenceFleets,
  planRaid,
  findHomeDefence,
  tickRaidFleets,
};
