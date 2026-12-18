"use strict";

const CLOSED = new Set(["complete", "failed"]);
const AVAILABILITY = new Set([
  "NO_AVAILABLE_ICE_FLEET", "NO_AUTHORIZED_ICE_SUPPLIER", "NO_ICE_CAPABLE_FLEET",
  "ICE_KIT_NOT_IN_STOCK", "ICE_FLEET_NOT_SUPPLIED", "MINING_TIER_HULL_NOT_SUPPLIED",
]);
const SETTLED = new Set(["delivered", "credited", "empty", "lost"]);

// Give an actual home arrival to waiting ice before pirate ore/moon dispatch.
// Only this synchronous pass retains the eligible-wing sets. The mission store
// and native journey remain the owners; no second reservation ledger is added.
function createPirateIcePriority(d) {
  // T2 (b29 perf, measure only): the parts of this call in a tick profile; untimed, one call.
  // At 5k pilots the whole call was 37 ms (p50) / 168 ms (max), the largest single tick item.
  const profile = d.profile || ((_label, run) => run());
  return function prioritize(rows, nowMs) {
    const held = new Set();
    if (!d.enabled()) return held;
    const home = profile("pirateMining.icePriority.home", () => rows.filter(f => f.pirateMining && f.family === "miner" && f.phase === "docked" &&
      !f.materialized && !f.missionID && !f.missionJourney && !f.knownSpaceIceExpedition && !f.gasExpedition &&
      !f.encounterID && !f.freightJobID && !f.dutyRelocation && !f.retirementOperationID &&
      !(f.replacementDemandIDs || []).length &&
      (!f.lowsecExpedition || ["complete", "lost", "cancelled"].includes(f.lowsecExpedition.status)) &&
      (!f.miningManifest || SETTLED.has(f.miningManifest.depositStatus)) && !d.holdUnits(f) && d.home(f)));
    if (!home.length) return held;
    const byFaction = new Map();
    for (const flight of home) {
      if (!byFaction.has(flight.homeFactionID)) byFaction.set(flight.homeFactionID, []);
      byFaction.get(flight.homeFactionID).push(flight);
    }
    const store = d.store(), capabilityScope = new Map(), candidates = new Map();
    profile("pirateMining.icePriority.qualify", () => { for (const mission of store.listUnsettledMissions(CLOSED)) {
      if (mission.phase !== "planning" || mission.resourceFamily !== "ice" || mission.pendingFlightRelease ||
          mission.deliveredUnits >= mission.requestedUnits || Number(mission.capsuleerHold?.holdUntilMs) > nowMs) continue;
      // A newly docked, qualified crew can resolve an availability refusal now.
      // A real source/route refusal retains its normal retry backoff and lets
      // ore crews depart; bounded discovery keeps its available home wings.
      if (Number(mission.nextAssignmentAtMs) > nowMs && mission.lastError !== "ICE_DISCOVERY_BACKLOG" &&
          !AVAILABILITY.has(mission.lastError)) continue;
      const eligible = (byFaction.get(Number(mission.factionID)) || [])
        .filter(flight => d.qualify(flight, mission, capabilityScope)?.success);
      if (eligible.length) candidates.set(mission.missionID, eligible);
    } });
    if (!candidates.size) return held;
    const authority = d.authority(), planningMissionIDs = [...candidates.keys()];
    // The first bounded pass can durably book a field; the second may dispatch
    // that booking. Both retain the authority's existing per-pass work bounds.
    for (let pass = 0; pass < 2; pass++) {
      const selected = pass === 0 ? planningMissionIDs : planningMissionIDs.filter(id => {
        const mission = store.getMission(id);
        return mission?.phase === "planning" && (mission.iceClaim?.status === "active" ||
          !mission.lastError || mission.lastError === "ICE_DISCOVERY_BACKLOG");
      });
      if (!selected.length) break;
      profile("pirateMining.icePriority.authority", () => authority.tick({ nowMs, planningMissionIDs: selected, retryPlanning: true }));
    }
    for (const [id, eligible] of candidates) {
      const mission = store.getMission(id);
      if (mission?.phase !== "planning") continue;
      if (mission.iceClaim?.status === "active" && mission.icePlan?.flightID) held.add(mission.icePlan.flightID);
      else if (!mission.lastError || mission.lastError === "ICE_DISCOVERY_BACKLOG" || AVAILABILITY.has(mission.lastError)) {
        for (const flight of eligible) held.add(flight.flightID);
      }
    }
    return held;
  };
}

module.exports = { createPirateIcePriority };
