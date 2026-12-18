"use strict";

const FACTIONS = Object.freeze([500010, 500011, 500012, 500019, 500020]);
// Report size only; dispatch has no trip-count cap (owner, 14 Oct 2026).
const MAX_REPORTED_TRIPS_PER_FACTION = 50;
const MODES = ["supply", "proactive"];
const BLOCKERS = Object.freeze({
  CREW: "MISSING_SUPPLIED_CREW", ESCORT: "MISSING_ESCORT", SITE: "NO_ADMITTED_SITE",
  PATH: "NO_LEGAL_PATH", OCCUPIED: "SITE_OCCUPIED", CAP: "CAP_REACHED",
  CLAIM: "JOURNEY_ASSIGNMENT_REFUSED",
});

// The existing dispatcher owns this snapshot. No observer walks the world or
// calls a planner. Retention is five factions, two last attempt batches and at
// most 50 active trips each. Each dispatch replaces the active-trip snapshot;
// an attempt batch survives until that mode is attempted again.
function createDispatchDiagnostics(state, nowMs) {
  const previous = state && state.pirateMiningSupply;
  const byFaction = Object.fromEntries(FACTIONS.map(factionID => [factionID, {
    attempts: Object.fromEntries(MODES.filter(mode => previous?.byFaction?.[factionID]?.attempts?.[mode])
      .map(mode => [mode, previous.byFaction[factionID].attempts[mode]])), rows: [], total: 0,
  }]));
  const batches = new Map();
  function attempt(miner, proactive, blocker, candidate = {}) {
    const factionID = Number(miner.homeFactionID), group = byFaction[factionID];
    if (!group) return;
    const mode = proactive ? "proactive" : "supply", key = `${factionID}:${mode}`;
    if (!batches.has(key)) {
      const batch = { mode, atMs: nowMs, launched: 0, blocked: 0, blockers: [],
        corporationID: Number(miner.homeCorporationID), flightID: miner.flightID,
        systemID: Number(candidate.systemID) || 0, typeID: Number(candidate.typeID) || 0 };
      batches.set(key, batch);
      group.attempts[mode] = batch;
    }
    const batch = batches.get(key);
    if (blocker) {
      batch.blocked++;
      if (!batch.blockers.includes(blocker)) batch.blockers.push(blocker);
    } else batch.launched++;
  }
  function observe(flight) {
    const op = flight.lowsecExpedition;
    const pending = ["complete", "lost"].includes(op?.status) && flight.miningManifest?.depositStatus === "pending";
    if (flight.family !== "miner" || !op?.pirate || !(op.supply || op.proactive) ||
        !pending && !["rendezvous", "outbound", "mining", "mined", "returning"].includes(op.status)) return;
    const group = byFaction[Number(flight.homeFactionID)];
    if (!group) return;
    group.total++;
    if (group.rows.length >= MAX_REPORTED_TRIPS_PER_FACTION) return;
    group.rows.push({
      ownerID: String(op.ownerID), flightID: flight.flightID, escortFlightID: op.escortFlightID || null,
      corporationID: Number(flight.homeCorporationID), factionID: Number(flight.homeFactionID),
      mode: op.proactive ? "proactive" : "supply", status: pending ? "awaiting_deposit" : op.status,
      typeID: Number(op.typeID) || 0, requestedQuantity: Number(op.requestedUnits) || 0,
      deliveredQuantity: Number(op.deliveredUnits) || 0, createdAtMs: Number(op.startedAtMs) || 0,
      sourceSystemID: Number(op.site?.systemID) || 0, destinationStationID: Number(op.homeStationID) || 0,
      rendezvousStationID: Number(op.rendezvousStationID) || 0,
      jumps: Math.max(0, (op.systemIDs?.length || 1) - 1), workDurationMs: Number(op.workDurationMs) || 0,
    });
  }
  return { attempt, observe, finish(options = {}) {
    // Owner, 14 Oct 2026: no faction or worldwide trip-count ceiling.
    for (const factionID of FACTIONS) byFaction[factionID].wingLimit = null;
    for (const [id, row] of Object.entries(state?.pirateHomeDeposits?.deposits || {}).slice(0, 22)) {
      const group = byFaction[row?.factionID || Number(id.split(":")[0])];
      if (!group) continue;
      group.deposits ||= [];
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        group.deposits.push({ depositID: id, status: "unavailable", lastError: "INVALID_DEPOSIT_ROW" });
        continue;
      }
      group.deposits.push({ depositID: row.depositID, typeID: row.typeID, systemID: row.systemID,
        stationID: row.stationID, siteID: row.siteID, instanceID: row.instanceID, generation: row.generation,
        originalVolumeM3: row.volumeM3, remainingVolumeM3: row.originalQuantity > 0
          ? Math.max(0, row.remainingQuantity / row.originalQuantity * row.volumeM3) : 0,
        remainingQuantity: row.remainingQuantity,
        status: row.lastError || row.checkpointPending ? "unavailable" : row.depletedAtOnlineMs === null ? "available" : "renewing",
        ...(row.lastError ? { lastError: row.lastError } : {}),
        renewInMs: row.depletedAtOnlineMs === null ? null : Math.max(0,
          row.depletedAtOnlineMs + require("./pirateHomeDeposits").RENEWAL_MS - require("./pirateHomeDeposits").clockOf(state.pirateHomeDeposits, nowMs)),
      });
    }
    if (state) state.pirateMiningSupply = {
      revision: (Number(previous?.revision) || 0) + 1, recordedAtMs: nowMs, byFaction,
      globalWingLimit: null,
      activeWings: FACTIONS.reduce((sum, factionID) => sum + byFaction[factionID].total, 0),
      work: options.work ? { ...options.work } : previous?.work || null,
    };
  } };
}

function readStatus(snapshot) {
  if (!snapshot || !snapshot.byFaction) return { available: false, revision: 0, factions: [] };
  return { available: true, revision: Number(snapshot.revision) || 0,
    recordedAtMs: Number(snapshot.recordedAtMs) || 0,
    globalWingLimit: Number(snapshot.globalWingLimit) || null, activeWings: Number(snapshot.activeWings) || 0,
    work: snapshot.work ? { ...snapshot.work } : null,
    factions: FACTIONS.map(factionID => {
      const group = snapshot.byFaction[factionID] || {};
      return { factionID, total: Number(group.total) || 0,
        wingLimit: Number(group.wingLimit) || null,
        deposits: (Array.isArray(group.deposits) ? group.deposits : []).slice(0, 5).map(row => ({ ...row })),
        attempts: MODES.map(mode => group.attempts?.[mode]).filter(Boolean)
          .map(row => ({ ...row, blockers: (Array.isArray(row.blockers) ? row.blockers : []).slice(0, 7) })),
        rows: (Array.isArray(group.rows) ? group.rows : []).slice(0, MAX_REPORTED_TRIPS_PER_FACTION)
          .map(row => ({ ...row })) };
    }) };
}

module.exports = { BLOCKERS, FACTIONS, MAX_REPORTED_TRIPS_PER_FACTION, createDispatchDiagnostics, readStatus };
