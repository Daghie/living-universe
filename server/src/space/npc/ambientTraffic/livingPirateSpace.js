"use strict";
// C32 (owner 21 Dec 2026): no pirate-FACTION pilot ever enters empire high-sec.
// This is the one shared rule. The identity key is the pilot's faction, not flight.family: a ship-fetch
// mover or a pirate-corp miner is family "traffic"/"miner" and is still a pirate pilot.
// Part 1 (journeys + encounters). Nothing here is saved; a flight that already stands in high-sec is left
// alone (data move home only through a journey's own return, see livingMissionJourney).
const path = require("path");
const corridors = require(path.join(__dirname, "livingLowsecCorridors"));
const securityBands = require(path.join(__dirname, "../../securityBands"));
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const PIRATE_FACTIONS = new Set(Object.values(corridors.PIRATE_FACTION_IDS));
const SUMMARY_MS = 60_000;

// homeFactionID first; some flights only carry factionID (livingRoamingDeployment reads both).
const factionOf = flight => Number(flight && (flight.homeFactionID || flight.factionID)) || 0;
const isPirateFlight = flight => PIRATE_FACTIONS.has(factionOf(flight));

const authority = world => corridors.forWorld(world);
const mayEnter = (world, systemID) => authority(world).pirateMayEnter(systemID);
// Every system of the path must be low/null: no exit prefix (a pirate standing in high-sec gets no
// high-sec leg at all). flight may be undefined -> false (the caller passes the flight).
const refusesPath = (flight, systemIDs, world) => isPirateFlight(flight) && Array.isArray(systemIDs) &&
  systemIDs.some(id => !mayEnter(world, id));
// The legal road, or null. Flight independent (the same road a pirate journey takes).
const piratePath = (world, from, to) => authority(world).piratePath(from, to);

// Encounters teleport the sides into the target system. A pirate flight that would be MOVED into a
// high-sec target is refused (one already standing there is not entering). Missing adapter = refuse.
function refusesTarget(flights, systemID, getSecurity) {
  const moved = (flights || []).filter(f => isPirateFlight(f) && Number(f.currentSystemID) !== Number(systemID));
  if (!moved.length) return false;
  if (typeof getSecurity !== "function") return true;
  return securityBands.isHighsecSecurityStatus(getSecurity(systemID));
}

// One counter, one summary line per sim minute: `[C32] refused kind=<k> n=<n> ... flightExample=<id> system=<s>`.
// Zero hits print nothing, so the world-run grep means something. Memory only.
const counts = { refused: {}, rerouted: 0, exitHome: 0 };
let example = null, lastSummaryAtMs = 0, pending = 0;
function note(kind, flight, systemID, nowMs = simNow(), log = null) {
  if (kind === "rerouted") counts.rerouted += 1;
  else if (kind === "exit-home") counts.exitHome += 1;
  else counts.refused[kind] = (counts.refused[kind] || 0) + 1;
  pending += 1;
  example = { flightID: flight && flight.flightID, systemID };
  if (!lastSummaryAtMs) lastSummaryAtMs = nowMs;
  if (nowMs - lastSummaryAtMs >= SUMMARY_MS) summary(nowMs, log);
}
function summary(nowMs = simNow(), log = null) {
  if (!pending) return null;
  const line = `[C32] refused ${Object.entries(counts.refused).map(([k, n]) => `kind=${k} n=${n}`).join(" ") || "n=0"}` +
    ` rerouted=${counts.rerouted} exit-home=${counts.exitHome} flightExample=${example && example.flightID} system=${example && example.systemID}`;
  pending = 0; lastSummaryAtMs = nowMs;
  try { (log || require(path.join(__dirname, "../../../utils/logger"))).info(line); } catch (error) { /* logging never breaks a tick */ }
  return line;
}
const totals = () => ({ refused: { ...counts.refused }, rerouted: counts.rerouted, exitHome: counts.exitHome });
function resetCounters() { counts.refused = {}; counts.rerouted = 0; counts.exitHome = 0; example = null; lastSummaryAtMs = 0; pending = 0; }

module.exports = { PIRATE_FACTIONS, isPirateFlight, mayEnter, refusesPath, refusesTarget, piratePath, note, summary, totals, resetCounters };
