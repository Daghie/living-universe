"use strict";

const assert = require("node:assert/strict");

const typeName = (type) => typeof type.name === "string" ? type.name : type.name.en;

function buildExplorationBase(raw, build, policy = require("./setupInputs/overrides/exploration.json")) {
  assert.equal(raw.source.build, build, "Scanning contracts are for a different client build");
  const constant = (name) => {
    const value = raw.constants[name];
    assert.ok(Number.isFinite(value), `Missing client scanning constant ${name}`);
    return value;
  };
  const probeScanGroups = Object.fromEntries(Object.entries({ signatures: "Signatures", anomalies: "Anomalies",
    structures: "Structures", ships: "Ships", drones: "Drones", charges: "Charges", npcs: "NPCs",
    orbitals: "Orbitals", deployables: "Deployable", sovereignty: "Sovereignty", abyssalTraces: "AbyssalTraces" })
    .map(([name, suffix]) => [name, constant("probeScanGroup" + suffix)]));
  const strengths = Object.fromEntries(Object.entries({ data: "Radar", gas: "Ladar", relic: "Magnetometric",
    ore: "Gravimetric", combat: "All", wormhole: "Wormhole" }).map(([name, suffix]) => {
    const id = raw.strengthAttributes[`attributeScan${suffix}Strength`];
    assert.ok(Number.isInteger(id) && raw.signatureStrengthAttributes.includes(id), `Missing client scan strength ${name}`);
    return [name, id];
  }));
  const probeFormations = Object.fromEntries(["SPREAD", "PINPOINT"].map((name) => {
    const id = raw.formationConstants[name + "_FORMATION"];
    const probes = raw.formations[id];
    assert.ok(Number.isInteger(id) && probes?.length, `Missing client formation ${name}`);
    const size = probes[0][1];
    assert.ok(probes.every(([position, range]) => position.length === 3
      && position.every(Number.isFinite) && range === size), `Invalid client formation ${name}`);
    return [id, { formationID: id, name: name.toLowerCase(), defaultSize: size,
      minimumProbeCount: probes.length, probes: probes.map(([offset, range]) => ({ offset, size: range })) }];
  }));
  assert.deepEqual(policy.liveSignatureFamilies, ["wormhole"], "Review exploration registrations for new signature families");
  return { version: 1, source: { clientContracts: raw.source },
    meta: { runtimeAuthority: "single", liveSignatureFamilies: policy.liveSignatureFamilies },
    scanContracts: {
      probeStates: Object.fromEntries(["Inactive", "Idle", "Moving", "Warping", "Scanning", "Returning"]
        .map((name) => [name.toLowerCase(), constant("probeState" + name)])),
      resultThresholds: Object.fromEntries(["Perfect", "Informative", "Good", "Unusable"]
        .map((name) => [name.toLowerCase(), constant("probeResult" + name)])),
      rangeStepCount: constant("scanProbeNumberOfRangeSteps"), baseProbeCount: constant("scanProbeBaseNumberOfProbes"),
      maxProbes: constant("MAX_PROBES"), auMeters: constant("AU"),
      maxProbeDistanceFromSunSquared: constant("MAX_PROBE_DIST_FROM_SUN_SQUARED"), probeScanGroups,
    },
    probeFormations,
    probeScanGroups: Object.fromEntries([["signatures", "Cosmic Signature"], ["anomalies", "Cosmic Anomaly"],
      ["structures", "Structure"]].map(([name, label]) => [name, { scanGroupID: probeScanGroups[name],
      inventoryGroupIDs: raw.probeScanGroups[probeScanGroups[name]], label }])),
    scanStrengthAttributes: strengths,
    signatureTypeDefinitions: { wormhole: { family: "wormhole", siteKind: "signature",
      scanGroupID: probeScanGroups.signatures, inventoryGroupID: raw.inventoryGroups.groupCosmicSignature,
      strengthAttributeID: strengths.wormhole } },
    explorationSiteTemplatesByID: {}, sensorOverlayTemplatesByDungeonOrArchetypeID: {}, gmAliases: policy.gmAliases };
}

function numericAttributes(dogmaByTypeID, typeID) {
  return Object.fromEntries((dogmaByTypeID.get(String(typeID))?.dogmaAttributes || [])
    .map(({ attributeID, value }) => [attributeID, value]));
}

function buildWormholeTypes(typeByID, dogmaByTypeID, typeIDs) {
  const presentation = (type) => ({ typeID: type.typeID ?? type._key, typeName: typeName(type),
    graphicID: type.graphicID || 0, radius: type.radius || 0 });
  const k162 = [...typeByID.values()].find((type) => type.groupID === 988 && typeName(type) === "Wormhole K162");
  assert.ok(k162, "Missing K162 wormhole type");
  const codeTypes = typeIDs.map((typeID) => {
    const type = typeByID.get(typeID);
    assert.ok(type?.groupID === 988, `Missing selected wormhole type ${typeID}`);
    const match = /^Wormhole ([A-Z]\d{3})$/.exec(typeName(type));
    assert.ok(match && match[1] !== "K162", `Invalid selected wormhole type ${typeID}`);
    const attributes = numericAttributes(dogmaByTypeID, typeID);
    assert.ok(Number.isInteger(attributes[1381]), `Wormhole ${typeID} lacks a target class`);
    for (const id of [1382, 1383, 1385]) {
      assert.ok(attributes[id] > 0, `Wormhole ${typeID} lacks required Dogma attribute ${id}`);
    }
    return { code: match[1], ...presentation(type), targetClassID: attributes[1381],
      lifetimeMinutes: attributes[1382], maxStableMass: attributes[1383],
      massRegeneration: attributes[1384] || 0, maxJumpMass: attributes[1385],
      distributionID: attributes[1457] || 0 };
  }).sort((a, b) => a.code.localeCompare(b.code));
  assert.equal(new Set(codeTypes.map((type) => type.code)).size, codeTypes.length,
    "Selected wormhole types have duplicate codes");
  return { k162Type: presentation(k162), codeTypes };
}

function buildExplorationItems(authority, base, wormholes, generatedAt) {
  const attributesFor = (typeID) => Object.fromEntries(Object.entries(numericAttributes(authority.dogmaByTypeID, typeID))
    .map(([id, value]) => [authority.dogmaAttributes[id].name, value]));
  const inGroup = (groupID) => authority.types.filter((type) => type.groupID === groupID)
    .sort((a, b) => a.typeID - b.typeID);
  const probes = inGroup(479).map((type) => {
    const attributes = attributesFor(type.typeID);
    assert.ok(type.volume > 0, `Probe ${type.typeID} lacks a positive volume`);
    assert.ok(attributes.baseScanRange > 0 && attributes.rangeFactor > 0,
      `Probe ${type.typeID} lacks scan range attributes`);
    return { typeID: type.typeID, typeName: typeName(type), groupID: type.groupID,
      volume: type.volume || 0, mass: type.mass || 0, radius: type.radius || 0,
      baseScanRange: attributes.baseScanRange, rangeFactor: attributes.rangeFactor,
      rangeSteps: Array.from({ length: base.scanContracts.rangeStepCount }, (_, i) =>
        attributes.baseScanRange * attributes.rangeFactor ** i * base.scanContracts.auMeters) };
  });
  assert.ok(probes.length, "Missing scanner probe types");
  // V24.02 academyships/common/const.py and dogma/ammoloadingUtils.py.
  const academy = authority.clientTypeLists.find((row) => row._key === 992);
  assert.ok(academy?.includedTypeIDs?.length, "Missing Academy type list 992");
  const academyTypes = new Set(academy.includedTypeIDs);
  const launchers = inGroup(481).map((type) => {
    const attributes = attributesFor(type.typeID);
    const chargeGroups = Array.from({ length: 5 }, (_, i) => attributes[`chargeGroup${i + 1}`] || 0)
      .filter((groupID) => groupID > 0);
    const capacity = type.capacity || 0;
    const chargeSize = attributes.chargeSize || 0;
    const capacityFor = (probe) => Math.floor(capacity / probe.volume + 1e-7);
    const compatible = probes.filter((probe) => chargeGroups.includes(probe.groupID)
      && (!academyTypes.has(probe.typeID) || academyTypes.has(type.typeID))
      && (chargeSize ? chargeSize === (attributesFor(probe.typeID).chargeSize || 0) : capacityFor(probe) > 0));
    return { typeID: type.typeID, typeName: typeName(type), groupID: type.groupID,
      metaGroupID: type.metaGroupID || 0, volume: type.volume || 0, radius: type.radius || 0,
      capacity, chargeGroups, chargeSize, durationMs: attributes.duration || 0,
      speedMs: attributes.speed || 0, reloadTimeMs: attributes.reloadTime || 0,
      baseScanRange: attributes.baseScanRange || 0, rangeFactor: attributes.rangeFactor || 0,
      compatibleChargeTypeIDs: compatible.map((probe) => probe.typeID),
      chargeCapacityByTypeID: Object.fromEntries(compatible.map((probe) => [probe.typeID, capacityFor(probe)])) };
  });
  assert.ok(launchers.length, "Missing probe launcher types");
  const byID = (rows) => Object.fromEntries(rows.map((row) => [row.typeID, row]));
  const definitions = byID(probes);
  return { ...base, generatedAt,
    source: { provider: "Matching CCP SDE and installed client scanning contracts", buildNumber: authority.sdeMeta.buildNumber,
      sourceTables: ["types.jsonl", "typeDogma.jsonl", "dogmaAttributes.jsonl", "typeLists.jsonl"],
      clientContracts: base.source.clientContracts },
    counts: { wormholeSystemCount: wormholes.counts.systemCount, wormholeCodeTypeCount: wormholes.counts.codeTypeCount,
      wormholeWanderingProfileCount: wormholes.counts.wanderingProfileCount, probeTypeCount: probes.length,
      probeLauncherTypeCount: launchers.length, signatureTypeCount: Object.keys(base.signatureTypeDefinitions).length },
    probeDefinitionsByTypeID: definitions, probeChargeDefinitionsByTypeID: definitions,
    probeLauncherDefinitionsByTypeID: byID(launchers),
    probeLauncherChargeCompatibility: Object.fromEntries(launchers.map((row) => [row.typeID, row.compatibleChargeTypeIDs])),
    probeLauncherDogmaProfilesByTypeID: Object.fromEntries(launchers.map((row) => [row.typeID,
      Object.fromEntries(["durationMs", "speedMs", "reloadTimeMs", "capacity", "chargeSize", "chargeGroups",
        "baseScanRange", "rangeFactor", "compatibleChargeTypeIDs"].map((key) => [key, row[key]]))])),
    wormholeAuthority: wormholes };
}

module.exports = { buildWormholeTypes, buildExplorationItems, buildExplorationBase };
