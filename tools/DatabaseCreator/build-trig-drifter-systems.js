"use strict";

const assert = require("node:assert/strict");

function buildTrigDrifterSystems(authority, generatedAt,
  policy = require("./setupInputs/overrides/trigDrifterSpawns.json")) {
  const systems = new Map(authority.solarSystems.map(row => [row.solarSystemID, row]));
  const selection = (ids, name) => {
    assert.equal(new Set(ids).size, ids.length, `Repeated system in ${name}`);
    for (const id of ids) assert.ok(systems.has(id), `Unknown ${name} system ${id}`);
    return [...ids].sort((a, b) => a - b);
  };
  const observatories = selection(policy.observatorySystemIDs, "observatory");
  const excluded = selection(policy.unidentifiedWormholeExclusionSystemIDs, "wormhole exclusion");
  assert.ok(excluded.every(id => observatories.includes(id)), "Wormhole exclusion is outside the observatory selection");
  const scopes = Object.fromEntries(Object.entries(policy.scopedSystemSelections)
    .map(([name, ids]) => [name, selection(ids, name)]));
  const drifterSystems = [...new Set(Object.entries(scopes)
    .filter(([key]) => key.startsWith("drifterSpace")).flatMap(([, ids]) => ids))].sort((a, b) => a - b);
  const pochven = authority.solarSystems.filter(row => row.regionID === policy.pochvenRegionID)
    .map(row => row.solarSystemID).sort((a, b) => a - b);
  assert.ok(pochven.length, "Missing selected Pochven region in the matching SDE");
  const systemLists = {
    knownSpaceJoveObservatorySystemIDs: observatories,
    knownSpaceUnidentifiedWormholeSystemIDs: observatories.filter(id => !excluded.includes(id)),
    pochvenSystemIDs: pochven,
    drifterSpaceSystemIDs: drifterSystems,
    ...scopes,
  };
  return { version: 1, generatedAt,
    source: { provider: "CCP public static-data JSONL and EveJS encounter policy",
      buildNumber: authority.sdeMeta.buildNumber, sourceFile: "mapSolarSystems.jsonl",
      policy: "trigDrifterSpawns.json", policyVersion: policy.version },
    counts: { systemListCount: Object.keys(systemLists).length,
      knownSpaceJoveObservatorySystemCount: observatories.length,
      knownSpaceUnidentifiedWormholeSystemCount: systemLists.knownSpaceUnidentifiedWormholeSystemIDs.length,
      pochvenSystemCount: pochven.length, drifterSpaceSystemCount: drifterSystems.length,
      drifterSpaceScopedSystemListCount: Object.keys(scopes).length },
    exclusions: { unidentifiedWormholeSystemNames: excluded.map(id => systems.get(id).solarSystemName).sort(),
      unidentifiedWormholeSystemIDs: excluded }, systemLists };
}

module.exports = { buildTrigDrifterSystems };
