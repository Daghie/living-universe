"use strict";
const path = require("path");
const { EMPIRES, EMPLOYERS } = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const territories = require(path.join(__dirname, "livingTerritories"));

// Operator-only projection. Counts describe recorded deployment and custody;
// planned territory is never presented as observed coverage or available stock.
// LU JOB M4d (20 Nov 2026): the loop over every flight pauses every SUMMARY_WALK_SLICE flights, so the Monitor's sliced
// /territory read (listTerritorialActivitySteps) has no second whole-flight walk in one piece. `summarize` drains the steps and
// returns what it always returned. The flights are listed at the start; one that changes during a pause is read as it is then.
const SUMMARY_WALK_SLICE = 200;

function summarize(state) {
  const steps = summarizeSteps(state);
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
}

function* summarizeSteps(state) {
  const plan = territories.forState(state);
  const rows = EMPLOYERS.map(e => {
    const corporation = plan.corporation(e.corporationID);
    return { factionID: e.factionID, corporationID: e.corporationID, corporationName: e.corporationName,
      specialty: e.specialty, pilots: 0, available: 0, committed: 0, grounded: 0, flights: 0,
      patrols: 0, escorts: 0, responses: 0, returning: 0, shortagePilots: 0,
      unservedSystemIDs: corporation?.geography?.unservedSystemIDs || [],
      bases: (corporation?.bases || []).map(b => ({ stationID: b.stationID, systemID: b.systemID,
        flights: 0, pilots: 0, grounded: 0, committed: 0, available: 0 })),
      shortageHulls: {},
    };
  });
  const byID = new Map(rows.map(r => [r.corporationID, r]));
  let walked = 0;
  for (const f of Object.values(state?.flights || {})) {
    if (++walked % SUMMARY_WALK_SLICE === 0) yield "territory-factions";
    const row = byID.get(Number(f.homeCorporationID));
    if (!row) continue;
    const actors = (f.actorIDs || []).map(id => state.actors?.[id]).filter(Boolean);
    const waiting = actors.filter(a => Number(a.awaitingStockShipTypeID) > 0);
    const grounded = waiting.length > 0 || f.protectionSupplyHold === true || Boolean(f.lastError?.includes("TERRITORY"));
    const committed = Boolean(f.missionJourney || f.encounterID || f.securityAssignment || f.freightJobID);
    const bucket = grounded ? "grounded" : committed ? "committed" : "available";
    row.flights++; row.pilots += actors.length; row[bucket]++;
    row.shortagePilots += waiting.length;
    for (const a of waiting) row.shortageHulls[a.awaitingStockShipTypeID] = (row.shortageHulls[a.awaitingStockShipTypeID] || 0) + 1;
    const base = row.bases.find(b => b.stationID === Number(f.operationalBaseStationID));
    if (base) { base.flights++; base.pilots += actors.length; base[bucket]++; }
    const journey = f.missionJourney;
    if (journey?.status === "returning" || journey?.pending?.returning) row.returning++;
    else if (journey?.kind === "traffic_escort") row.escorts++;
    else if (journey?.kind === "security_response") row.responses++;
    else if (row.specialty === "patrol" && !grounded && !journey && f.phase !== "docked") row.patrols++;
  }
  return EMPIRES.map(empire => {
    const specialties = rows.filter(r => r.factionID === empire.factionID);
    const geography = specialties.map(r => plan.corporation(r.corporationID)?.geography).filter(Boolean);
    const served = new Set(geography.flatMap(g => g.servedSystemIDs || []));
    const result = { factionID: empire.factionID, factionName: empire.factionName, specialties,
      industryWorkersIncluded: false,
      unservedSystemIDs: [...new Set(geography.flatMap(g => g.claimedSystemIDs || []))].filter(id => !served.has(id)),
      unstaffedBases: specialties.reduce((n, r) => n + r.bases.filter(b => !b.flights).length, 0) };
    for (const key of ["pilots", "flights", "available", "committed", "grounded", "patrols", "escorts", "responses", "returning", "shortagePilots"]) {
      result[key] = specialties.reduce((n, r) => n + r[key], 0);
    }
    return result;
  });
}
module.exports = { summarize, summarizeSteps, SUMMARY_WALK_SLICE };
