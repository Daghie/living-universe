#!/usr/bin/env node
"use strict";
// Prints the lowsec corridor audit for the local static universe without importing the
// space runtime or touching a database. Reads JSON under _local/gameStore/data only.
//
//   node tools/lowsec-corridor-audit.js                 # one line per corridor
//   node tools/lowsec-corridor-audit.js --systems       # plus every admitted system and staging station
//   node tools/lowsec-corridor-audit.js --json out.json # full audit document
const fs = require("node:fs");
const path = require("node:path");

const DATA_DIR = path.join(__dirname, "../_local/gameStore/data");

function readTable(name) {
  const file = path.join(DATA_DIR, name, "data.json");
  if (!fs.existsSync(file)) throw new Error(`missing ${file}; generate the game store first (SetupEveJS.bat)`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function buildWorld() {
  const systems = readTable("solarSystems").solarSystems;
  const gates = readTable("stargates").stargates;
  const stations = readTable("stations").stations;
  const corporations = readTable("corporations").records || {};
  const gatesBySystem = new Map();
  for (const gate of gates) {
    const id = Number(gate.solarSystemID);
    if (!gatesBySystem.has(id)) gatesBySystem.set(id, []);
    gatesBySystem.get(id).push(gate);
  }
  const byID = new Map(systems.map(s => [Number(s.solarSystemID), s]));
  return {
    getSolarSystems: () => systems,
    getSolarSystemByID: id => byID.get(Number(id)) || null,
    getStargatesForSystem: id => gatesBySystem.get(Number(id)) || [],
    getStations: () => stations,
    getStationFactionID: station => Number(corporations[String(station.corporationID || station.ownerID)]?.factionID) || 0,
  };
}

function main(argv) {
  const corridors = require(path.join(__dirname, "../server/src/space/npc/ambientTraffic/livingLowsecCorridors"));
  const authority = corridors.createAuthority({ world: buildWorld() });
  const audit = authority.audit();
  const showSystems = argv.includes("--systems");
  const jsonIndex = argv.indexOf("--json");
  console.log(`lowsec corridor policy revision ${audit.revision}, build ${audit.build}: ` +
    `${audit.admittedSystemCount} admitted lowsec systems across ${audit.corridors.length} corridors, ` +
    `${audit.enrichedSystemCount} of them carrying the advanced families and the moon fields`);
  for (const corridor of audit.corridors) {
    const entries = new Map();
    for (const row of corridor.admitted) for (const entry of row.entries) entries.set(entry.factionID, (entries.get(entry.factionID) || 0) + 1);
    const jumps = corridor.admitted.map(a => a.pirateJumps);
    console.log(`\n${corridor.corridorID}: ${corridor.admittedCount} admitted, pirate jumps ` +
      `${jumps.length ? `${Math.min(...jumps)}-${Math.max(...jumps)}` : "n/a"}, ${corridor.campCount} boundary camps, ` +
      `${corridor.stagingCount} staging stations, home systems ${corridor.homeSystemCount}`);
    console.log(`  by region: ${JSON.stringify(corridor.admittedByRegion)} (quota ${corridor.limits.maxSystemsPerRegion} each, ` +
      `spacing ${corridor.limits.minimumSystemSpacing}); ${corridor.highsecCrossingCount} reached across highsec; ` +
      `${corridor.enrichedCount} carry the advanced ore (${corridor.limits.enrichedSystemsPerRegion} per region)`);
    console.log(`  entries by empire: ${JSON.stringify(Object.fromEntries(entries))}; rejected: ${JSON.stringify(corridor.rejectedByReason)}`);
    for (const warning of corridor.warnings) console.log(`  warning: ${warning}`);
    if (!showSystems) continue;
    for (const row of corridor.admitted) {
      console.log(`  ${row.systemName} (${row.systemID}) region ${row.regionID} sec ${row.security.toFixed(2)} ` +
        `pirate ${row.pirateJumps}j cost ${row.pirateCost}${row.highsecJumps ? ` (${row.highsecJumps} highsec)` : ""} empire ${row.empireJumps}j ` +
        `via ${row.entries.map(e => `${e.factionID}@${e.jumps}`).join(",")} path ${row.deploymentPath.map(id => authority.graph.has(id) ? id : "?").length - 1} hops`);
    }
    for (const station of corridor.staging) {
      console.log(`  staging ${station.stationName} [${station.permission}] ${station.jumps} jumps to lowsec`);
    }
    for (const station of corridor.stagingRejected.filter(s => s.reason !== "not-owned-or-hosted")) {
      console.log(`  staging rejected ${station.stationName}: ${station.reason}`);
    }
  }
  if (jsonIndex >= 0) {
    const out = argv[jsonIndex + 1];
    if (!out) throw new Error("--json needs an output path");
    fs.writeFileSync(out, JSON.stringify(audit, null, 2));
    console.log(`\nwrote ${out}`);
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { buildWorld };
