#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { buildWormholeSelections } = require("./build-wormhole-policy");

function readRows(sde, name) {
  return fs.readFileSync(path.join(sde, `${name}.jsonl`), "utf8").trim()
    .split(/\r?\n/).map((line) => JSON.parse(line));
}

function rebuildStandings(sde, source, generatedAt, policy = require("./setupInputs/overrides/npcStandings.json")) {
  const corporations = readRows(sde, "npcCorporations");
  const factions = readRows(sde, "factions");
  const factionIDs = new Set(factions.map((row) => row._key));
  const factionsByID = new Map(factions.map((row) => [row._key, row]));
  const entries = policy.executiveRelations.map((relation) => {
    assert.ok(factionIDs.has(relation.fromID) && factionIDs.has(relation.toID), "Unknown executive faction");
    assert.ok(Number.isFinite(relation.standing) && Math.abs(relation.standing) <= 10, "Invalid executive standing");
    return { ...relation, propagationMultiplier: Math.sign(relation.standing),
      sourceLabel: relation.source.split("|").map(() => factionsByID.get(relation.fromID).name.en).join(" / ") };
  });
  const pairs = new Set();
  const factionRows = policy.factionRows.map(([fromID, toID, standing]) => {
    assert.ok(factionIDs.has(fromID) && factionIDs.has(toID), "Unknown authored standing faction");
    assert.ok(Number.isFinite(standing) && Math.abs(standing) <= 10, "Invalid authored faction standing");
    const pair = `${fromID}:${toID}`;
    assert.ok(!pairs.has(pair), `Repeated authored faction standing ${pair}`);
    pairs.add(pair);
    return { fromID, toID, standing };
  });
  const add = (fromID, toID, kind, standing) => {
    if (!(toID > 0) || fromID === toID) return;
    entries.push({ fromID, toID, standing, propagationMultiplier: Math.sign(standing),
      source: kind, sourceLabel: "" });
  };
  for (const row of corporations) {
    const id = row._key;
    const factionID = row.factionID;
    if (factionID) {
      assert.ok(factionIDs.has(factionID), `Corporation ${id} references unknown faction ${factionID}`);
      add(id, factionID, "corporationFaction", 2);
      add(factionID, id, "factionCorporation", 2);
    }
    add(id, row.enemyID, "enemyID", -1);
    add(id, row.friendID, "friendID", 1);
  }
  entries.sort((a, b) => a.fromID - b.fromID || a.toID - b.toID);
  const relationsByOwnerID = {};
  const sourceCounts = {};
  for (const { fromID, ...relation } of entries) {
    (relationsByOwnerID[fromID] ??= []).push(relation);
    for (const kind of relation.source.split("|")) sourceCounts[kind] = (sourceCounts[kind] || 0) + 1;
  }
  return {
    version: policy.version,
    generatedAt,
    source: { ...source, sourceTables: ["npcCorporations.jsonl", "factions.jsonl"],
      executiveRelations: "EveJS authored faction propagation assumptions" },
    counts: { ownerCount: Object.keys(relationsByOwnerID).length, relationCount: entries.length,
      corporationCount: corporations.length, factionCount: factions.length, sourceCounts },
    relationsByOwnerID,
    entries,
    clientNpcNpcStandings: { source: "EveJS authored faction standing assumptions",
      rowCount: factionRows.length, rows: factionRows },
  };
}

async function clientSystemFacts(folder) {
  const systems = new Map();
  let pending = "";
  const add = (line) => {
    if (!line.trim()) return;
    const { _key, solarSystemID, wormholeClassID, secondarySun } = JSON.parse(line);
    assert.equal(_key, solarSystemID, "Client system key differs from its ID");
    assert.ok(!systems.has(_key), `Repeated client solar system ${_key}`);
    systems.set(_key, { wormholeClassID, secondarySun });
  };
  for await (const chunk of fs.createReadStream(path.join(folder, "solarsystemcontent.jsonl"), { encoding: "utf8" })) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    lines.forEach(add);
  }
  add(pending);
  return systems;
}

async function rebuildWormholeUniverse(sde, source, base, generatedAt, clientRecords, itemTypes) {
  const regions = new Map(readRows(sde, "mapRegions").map((row) => [row._key, row]));
  const systems = new Map(readRows(sde, "mapSolarSystems").map((row) => [row._key, row]));
  const client = await clientSystemFacts(clientRecords);
  assert.equal(client.size, systems.size, "Client and SDE solar-system rosters differ");
  const { staticCodesBySolarSystemID, ...definitions } = base;
  for (const id of Object.keys(staticCodesBySolarSystemID)) {
    assert.ok(systems.has(Number(id)), `Static wormhole selection references missing system ${id}`);
  }
  const codes = new Map(base.codeTypes.map((row) => [row.code, row]));
  const wanderingProfiles = base.wanderingProfiles.map((profile) => {
    assert.ok(codes.has(profile.code), `Unknown wandering wormhole code ${profile.code}`);
    const { targetClassID, ...properties } = codes.get(profile.code);
    const destinationLabel = targetClassID >= 1 && targetClassID <= 6 ? `C${targetClassID}`
      : ({ 7: "Highsec", 8: "Lowsec", 9: "Nullsec" })[targetClassID] || `Class ${targetClassID}`;
    return { ...profile, destinationLabel, ...properties, destinationClassID: targetClassID };
  });
  const systemsByClass = {};
  const nameForType = (id) => {
    const type = itemTypes.get(id);
    assert.ok(type, `Missing environment type ${id}`);
    return type.name;
  };
  const systemRows = [...systems.values()].sort((a, b) => a._key - b._key).map((system) => {
    const solarSystemID = system._key;
    assert.ok(client.has(solarSystemID), `Client has no solar system ${solarSystemID}`);
    const { wormholeClassID: clientClass, secondarySun: sun } = client.get(solarSystemID);
    const region = regions.get(system.regionID);
    assert.ok(region, `Missing region ${system.regionID}`);
    // The client supplies system-specific classes; the SDE supplies regional
    // classes. Unclassified normal space uses the server's security bands.
    const wormholeClassID = clientClass ?? region.wormholeClassID
      ?? (system.securityStatus >= 0.45 ? 7 : system.securityStatus > 0 ? 8 : 9);
    (systemsByClass[wormholeClassID] ??= []).push(solarSystemID);
    const environmentName = sun ? nameForType(sun.typeID) : null;
    const staticSlots = (staticCodesBySolarSystemID[solarSystemID] || []).map((code, index) => {
      assert.ok(codes.has(code), `Unknown static wormhole code ${code} for system ${solarSystemID}`);
      return { slotKey: `${solarSystemID}:${index + 1}:${code}`, slotIndex: index + 1, ...codes.get(code) };
    });
    return { solarSystemID, solarSystemName: system.name.en, regionID: system.regionID,
      regionName: region.name.en, constellationID: system.constellationID,
      securityStatus: system.securityStatus, wormholeClassID, nebulaID: region.nebulaID,
      environmentFamily: environmentName?.replace(/ Star$/, "") ?? null,
      environmentTypeID: sun?.typeID || 0, environmentName,
      environmentPosition: sun ? Object.fromEntries(["x", "y", "z"].map((axis, i) => [axis, sun.position[i]])) : null,
      environmentEffectTypeID: sun?.effectBeaconTypeID || 0,
      environmentEffectTypeName: sun?.effectBeaconTypeID ? nameForType(sun.effectBeaconTypeID) : null,
      staticSlots };
  });
  const resource = JSON.parse(fs.readFileSync(path.join(clientRecords, "resources.json"), "utf8")).solarsystemcontent;
  return { ...definitions, generatedAt,
    source: { ...source, sourceTables: ["mapSolarSystems.jsonl", "mapRegions.jsonl", "types.jsonl", "typeDogma.jsonl"],
      clientSystemResource: resource, ...base.source },
    counts: { systemCount: systemRows.length, codeTypeCount: base.codeTypes.length,
      staticSlotCount: systemRows.reduce((sum, row) => sum + row.staticSlots.length, 0),
      environmentSystemCount: systemRows.filter((row) => row.environmentTypeID).length,
      systemClassCount: Object.keys(systemsByClass).length, wanderingProfileCount: wanderingProfiles.length },
    wanderingProfiles, systems: systemRows, systemsByClass };
}

async function main() {
  const { DEFAULT_BUILD, DEFAULT_CLIENT_BUILD } = require("./database-creator");
  const { values } = parseArgs({ options: { sde: { type: "string" }, "client-records": { type: "string" }, "table-root": { type: "string" },
    apply: { type: "boolean" } } });
  if (values.apply || values["table-root"]) {
    throw new Error("The standalone overlay writer is retired. Use CreateDatabase.bat /force or Docker maintenance refresh-static-data --force. This tool only validates matching source inputs.");
  }
  assert.ok(values.sde, "Pass --sde <CCP public JSONL directory>");
  assert.ok(values["client-records"], "Pass --client-records <matching client export directory>");
  require("./client-static-resources").validateClientRecords(values["client-records"], DEFAULT_CLIENT_BUILD);
  const [metadata] = readRows(values.sde, "_sde");
  assert.equal(metadata.buildNumber, DEFAULT_BUILD, "Public SDE build differs from DatabaseCreator");
  const source = { provider: "CCP public static-data JSONL",
    buildNumber: metadata.buildNumber, releaseDate: metadata.releaseDate };
  const generatedAt = new Date().toISOString();
  const types = readRows(values.sde, "types").map((row) => ({ ...row, typeID: row._key, name: row.name.en }));
  const itemTypes = new Map(types.map((row) => [row.typeID, row]));
  const { codeTypeIDs, ...wormholeSeed } = buildWormholeSelections();
  const { buildWormholeTypes, buildExplorationItems, buildExplorationBase } = require("./build-exploration-items");
  const authority = { types, typeByID: itemTypes, sdeMeta: metadata,
    dogmaByTypeID: new Map(readRows(values.sde, "typeDogma").map((row) => [String(row._key), row])),
    dogmaAttributes: Object.fromEntries(readRows(values.sde, "dogmaAttributes").map((row) => [row._key, row])),
    clientTypeLists: readRows(values.sde, "typeLists") };
  const generatedTypes = buildWormholeTypes(itemTypes, authority.dogmaByTypeID, codeTypeIDs);
  const nextWormholes = await rebuildWormholeUniverse(values.sde, source,
    { ...wormholeSeed, ...generatedTypes }, generatedAt, values["client-records"], itemTypes);
  const output = {
    npcStandingsAuthority: rebuildStandings(values.sde, source, generatedAt),
    explorationWormholeStatic: nextWormholes,
    explorationAuthority: buildExplorationItems(authority,
      buildExplorationBase(JSON.parse(fs.readFileSync(path.join(values["client-records"], "probe-contracts.json"), "utf8")), DEFAULT_CLIENT_BUILD),
      nextWormholes, generatedAt),
  };
  for (const name of Object.keys(output)) console.log(`Validated ${name} for build ${source.buildNumber}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { rebuildStandings, rebuildWormholeUniverse };
