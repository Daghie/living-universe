"use strict";

// Which systems carry which ore.
//
// CCP ships the answer as a static table -- `asteroidTypesBySolarSystemID`,
// 3,974 systems mapped to the 36 asteroid types each one carries, 24,071
// assignments in all. It has been in the tree since the database was first
// generated and exactly one thing read it: miningVisuals, in one direction
// (system -> ore types), to paint belts. Nothing could answer the other
// direction, so "send a miner where this ore is" was unanswerable and the
// mission layer had nothing to plan a route against.
//
// This module indexes it both ways at first read and answers three questions.
// It is arithmetic over a JSON blob plus one gameStore read, so it carries no
// dependency on the space runtime and runs in the fast lane.
//
// WHAT IT IS AND IS NOT
//
// It locates candidates; it never decides what is there. The static table says
// a system carries Veldspar -- it is a property of the system, not of any
// particular roid. Whether a roid of it exists right now is answered by the
// persisted runtime state (miningRuntimeState.js) and the generated site layout
// (miningResourceSiteService.js). Keeping that distinction is what stops a
// miner warping fourteen jumps to an empty belt and reporting success, so every
// return here is named "candidate" and the caller is expected to survey.

const path = require("path");

const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));

const ORE_TABLE = "asteroidTypesBySolarSystemID";

// The build the server targets, counted on 2026-08-29 against the installed
// copy under _local/gameStore/data/ -- the one repo.read actually opens, not
// the tools/ source it is generated from. A truncated or wrong-build file
// fails these immediately instead of silently mining a smaller universe.
//
// Deliberately NOT checked against the counts the file declares in its own
// header: a file that lies about its contents lies about its header too, and
// git is what tells us the file changed.
const EXPECTED_SYSTEM_COUNT = 3_974;
const EXPECTED_DISTINCT_TYPE_COUNT = 36;
const EXPECTED_ASSIGNMENT_COUNT = 24_071;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function getDefaultItemTypeRegistry() {
  return require(path.join(__dirname, "../inventory/itemTypeRegistry"));
}

function getDefaultLogger() {
  return require(path.join(__dirname, "../../utils/logger"));
}

// The table has been written three ways over its life. Accept all of them
// rather than making the reader guess which generator produced the install.
function normalizeOreMapPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  if (payload.systems && typeof payload.systems === "object") {
    return payload.systems;
  }
  if (payload.data && typeof payload.data === "object") {
    return payload.data;
  }
  return payload;
}

// A row is either a bare array of type IDs or a list of objects carrying one.
function extractTypeIDs(row) {
  if (!Array.isArray(row)) {
    return [];
  }
  const typeIDs = [];
  for (const entry of row) {
    const typeID = typeof entry === "object" && entry !== null
      ? toPositiveInt(entry.typeID ?? entry.asteroidTypeID ?? entry.type_id, 0)
      : toPositiveInt(entry, 0);
    if (typeID > 0) typeIDs.push(typeID);
  }
  return typeIDs;
}

function getDefaultResourcePolicy() {
  return require(path.join(__dirname, "lowsecResourcePolicy"));
}

function getDefaultIceSystemAuthority() {
  return require(path.join(__dirname, "iceSystemAuthority"));
}

function getDefaultIceSiteDefinitions(systemID) {
  return require(path.join(__dirname, "miningResourceSiteService"))
    .buildGeneratedResourceSiteDefinitionsForSystem(systemID);
}

function getDefaultCorridorSystemIDs() {
  const corridors = require(path.join(__dirname, "../../space/npc/ambientTraffic/livingLowsecCorridors"));
  const worldData = require(path.join(__dirname, "../../space/worldData"));
  return corridors.forWorld(worldData).admittedSystemIDs();
}

function getDefaultHomeSystemIDs() {
  const corridors = require("../../space/npc/ambientTraffic/livingLowsecCorridors");
  const world = require("../../space/worldData");
  return corridors.forWorld(world).corridors.flatMap(row => row.homeSystemIDs);
}

function createResourceIntelligenceService(options = {}) {
  const repo = options.repo || createTableRepository("service:mining", { strict: true });
  let itemTypeRegistry = options.itemTypeRegistry || null;
  let log = options.logger || null;
  // The effective view's inputs: the policy (pure), a per-system band resolver and the
  // corridor system list. All injectable, all lazy, so the static index above stays a
  // plain read of one table and the fast lane never builds a gate graph.
  let resourcePolicy = options.resourcePolicy || null;
  let iceAuthority = options.iceAuthority || null;
  const listIceSiteDefinitionsOption = options.listIceSiteDefinitions || null;
  const resolveBandOption = options.resolveBand || null;
  const listCorridorSystemIDsOption = options.listCorridorSystemIDs || null;
  const listHomeSystemIDs = options.listHomeSystemIDs || (listCorridorSystemIDsOption ? () => [] : getDefaultHomeSystemIDs);
  const homeBeltTypeIDs = options.homeBeltTypeIDs || (options.listHomeSystemIDs || listCorridorSystemIDsOption ? () => [] : systemID => {
    const world = require("../../space/worldData");
    if (!world.getAsteroidBeltsForSystem(systemID).length) return [];
    return require("../../space/asteroids/asteroidService").systemOreTypeIDs(systemID);
  });

  // One static belt pass per effective-index lifetime, including systems with
  // no legacy ore assignment. Only occupied belts advertise possible grades.
  const listBelts = options.listBelts || (options.repo ? () => [] : () => {
    const world = require("../../space/worldData");
    return world.getSolarSystems().flatMap(row => world.getAsteroidBeltsForSystem(row.solarSystemID));
  });

  function getPolicy() {
    if (!resourcePolicy) resourcePolicy = getDefaultResourcePolicy();
    return resourcePolicy;
  }

  function getTypes() {
    if (!itemTypeRegistry) itemTypeRegistry = getDefaultItemTypeRegistry();
    return itemTypeRegistry;
  }

  function getLog() {
    if (!log) log = getDefaultLogger();
    return log;
  }

  function getIceAuthority() {
    if (!iceAuthority) iceAuthority = getDefaultIceSystemAuthority();
    return iceAuthority;
  }

  let index = null;
  let iceIndex = null;

  function buildIndex() {
    const payload = normalizeOreMapPayload(
      [
        repo.read(ORE_TABLE, "/"),
        repo.read(ORE_TABLE, "/systems"),
        repo.read(ORE_TABLE, "/data"),
      ].reduce(
        (found, result) => (
          found || (result && result.success && result.data ? result.data : null)
        ),
        null,
      ),
    );

    const typeIDsBySystemID = new Map();
    const systemIDsByTypeID = new Map();
    let assignmentCount = 0;

    for (const key of Object.keys(payload || {})) {
      const systemID = toPositiveInt(key, 0);
      const typeIDs = extractTypeIDs(payload[key]);
      if (systemID <= 0 || typeIDs.length <= 0) continue;
      const sortedTypeIDs = [...new Set(typeIDs)].sort((left, right) => left - right);
      typeIDsBySystemID.set(systemID, sortedTypeIDs);
      assignmentCount += sortedTypeIDs.length;
      for (const typeID of sortedTypeIDs) {
        if (!systemIDsByTypeID.has(typeID)) systemIDsByTypeID.set(typeID, []);
        systemIDsByTypeID.get(typeID).push(systemID);
      }
    }
    for (const systemIDs of systemIDsByTypeID.values()) {
      systemIDs.sort((left, right) => left - right);
    }

    const state = {
      // The payload exactly as it was read. miningVisuals paints belts off the
      // per-entry metadata (weight, abundance) that the index throws away, so
      // the shared loader hands back the file rather than the index.
      payload: payload || {},
      typeIDsBySystemID,
      systemIDsByTypeID,
      systemCount: typeIDsBySystemID.size,
      distinctTypeCount: systemIDsByTypeID.size,
      assignmentCount,
      absent: payload === null || typeIDsBySystemID.size <= 0,
    };
    state.mismatch = !state.absent && (
      state.systemCount !== EXPECTED_SYSTEM_COUNT ||
      state.distinctTypeCount !== EXPECTED_DISTINCT_TYPE_COUNT ||
      state.assignmentCount !== EXPECTED_ASSIGNMENT_COUNT
    );

    // An install with no generated data used to paint no belts and never say
    // why. It says why now -- once, at first read, naming the table.
    if (state.absent) {
      getLog().warn(
        `[MiningResourceIntelligence] ${ORE_TABLE} is absent or empty. ` +
        "No system can be searched for ore and no belt will be painted. " +
        "Regenerate the game database (docs/RUNNING.md).",
      );
    } else if (state.mismatch) {
      getLog().error(
        `[MiningResourceIntelligence] ${ORE_TABLE} does not match build 3396210: ` +
        `systems=${state.systemCount} (expected ${EXPECTED_SYSTEM_COUNT}), ` +
        `types=${state.distinctTypeCount} (expected ${EXPECTED_DISTINCT_TYPE_COUNT}), ` +
        `assignments=${state.assignmentCount} (expected ${EXPECTED_ASSIGNMENT_COUNT}). ` +
        "The file is truncated or built against another client.",
      );
    }
    return state;
  }

  function getIndex() {
    if (!index) index = buildIndex();
    return index;
  }

  // Ice is not part of CCP's asteroid table. Candidate composition comes from
  // the same generated definitions that materialize live fields. The regional
  // authority remains useful metadata, and disagreements stay visible, but it
  // must not hide a rock that the live site service will actually create.
  function buildIceIndex() {
    let rows = [];
    try {
      const authority = getIceAuthority();
      rows = typeof authority.listIceSystemAuthorityRows === "function"
        ? authority.listIceSystemAuthorityRows()
        : [];
    } catch (error) {
      getLog().warn(
        "[MiningResourceIntelligence] ice authority unavailable; " +
        `no ice candidate systems will be returned: ${String(error && error.message || error)}`,
      );
    }
    const typeIDsBySystemID = new Map();
    const systemIDsByTypeID = new Map();
    const authorityTypeIDsBySystemID = new Map();
    const compositionMismatches = [];
    let fieldDefinitionCount = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      const systemID = toPositiveInt(row && row.solarSystemID, 0);
      const authorityTypeIDs = [...new Set(
        (Array.isArray(row && row.iceTypeIDs) ? row.iceTypeIDs : [])
          .map((typeID) => toPositiveInt(typeID, 0))
          .filter((typeID) => typeID > 0),
      )].sort((left, right) => left - right);
      if (systemID <= 0) continue;
      // Known space only: stock 261223.2 also lists the shattered wormholes' ice fields, and no LU
      // miner may be sent there (rankKnownSpaceIceSystem answers WORMHOLE_ICE_EXCLUDED).
      if (systemID >= 31_000_000 && systemID < 32_000_000) continue;
      authorityTypeIDsBySystemID.set(systemID, authorityTypeIDs);
      let definitions = [];
      try {
        definitions = (listIceSiteDefinitionsOption || getDefaultIceSiteDefinitions)(systemID) || [];
      } catch (error) {
        getLog().warn(
          `[MiningResourceIntelligence] generated ice definitions unavailable for ${systemID}: ` +
          String(error && error.message || error),
        );
      }
      const typeIDs = [...new Set(definitions.flatMap(definition =>
        Array.isArray(definition && definition.resourceTypeIDs)
          ? definition.resourceTypeIDs
          : (definition && definition.members || []).map(member => member && member.yieldTypeID))
        .map((typeID) => toPositiveInt(typeID, 0))
        .filter((typeID) => typeID > 0))].sort((left, right) => left - right);
      fieldDefinitionCount += definitions.length;
      if (typeIDs.length <= 0) continue;
      typeIDsBySystemID.set(systemID, typeIDs);
      if (JSON.stringify(typeIDs) !== JSON.stringify(authorityTypeIDs)) {
        compositionMismatches.push({ systemID, authorityTypeIDs, generatedTypeIDs: typeIDs });
      }
      for (const typeID of typeIDs) {
        if (!systemIDsByTypeID.has(typeID)) systemIDsByTypeID.set(typeID, []);
        systemIDsByTypeID.get(typeID).push(systemID);
      }
    }
    for (const systemIDs of systemIDsByTypeID.values()) {
      systemIDs.sort((left, right) => left - right);
    }
    return {
      typeIDsBySystemID,
      systemIDsByTypeID,
      authorityTypeIDsBySystemID,
      systemCount: typeIDsBySystemID.size,
      distinctTypeCount: systemIDsByTypeID.size,
      fieldDefinitionCount,
      compositionMismatchCount: compositionMismatches.length,
      compositionMismatches,
    };
  }

  function getIceIndex() {
    if (!iceIndex) iceIndex = buildIceIndex();
    return iceIndex;
  }

  function reload() {
    index = null;
    iceIndex = null;
    effective = null;
    candidate = null;
    return getIndex();
  }

  // THE EFFECTIVE VIEW
  //
  // The static table is what CCP shipped; the lowsec resource policy decides what a
  // system actually offers: highsec loses everything above the basic families, corridor
  // systems gain advanced ordinary deposits and anomaly ore; independent moon
  // belt geology follows the approved highsec/lowsec/nullsec tier bands. Missions plan
  // against this view so a miner is never sent for Omber to a highsec belt that no longer
  // spawns it. The static index above is left untouched, so its count checks still prove
  // the file is the right build.
  let effective = null, candidate = null;

  function resolveBandSafely(systemID) {
    try {
      const resolve = resolveBandOption || getPolicy().resolveSystemResourceBand;
      return resolve(systemID) || null;
    } catch (_error) {
      return null;
    }
  }

  function listCorridorSystemIDsSafely() {
    try {
      const list = listCorridorSystemIDsOption || getDefaultCorridorSystemIDs;
      return (list() || []).map((id) => toPositiveInt(id, 0)).filter((id) => id > 0);
    } catch (error) {
      getLog().warn(
        "[MiningResourceIntelligence] corridor systems unavailable; the effective view " +
        `covers static belt systems only: ${String(error && error.message || error)}`,
      );
      return [];
    }
  }

  function buildEffectiveIndex(scope = null) {
    const policy = getPolicy();
    const staticIndex = getIndex();
    const corridorSystemIDs = listCorridorSystemIDsSafely();
    // Anomaly-only homes (all Curse systems, for example) have no authored
    // belt row. Include the authority's finite home list without seeding rocks.
    const homeSystemIDs = listHomeSystemIDs();
    const homes = new Set(homeSystemIDs);
    const beltsBySystem = new Map();
    // A bounded consumer needs only its current destinations. Preserve the
    // injected catalogue in tests; the native world can read those belts by ID.
    const belts = scope && !options.listBelts && !options.repo
      ? [...scope].flatMap(id => require("../../space/worldData").getAsteroidBeltsForSystem(id))
      : listBelts();
    for (const belt of belts) {
      if (scope && !scope.has(Number(belt.solarSystemID))) continue;
      const systemID = Number(belt.solarSystemID);
      if (!beltsBySystem.has(systemID)) beltsBySystem.set(systemID, []);
      beltsBySystem.get(systemID).push(belt);
    }
    const systemIDs = new Set([...staticIndex.typeIDsBySystemID.keys(), ...corridorSystemIDs, ...homeSystemIDs, ...beltsBySystem.keys()]);
    const bySystem = new Map();
    const systemsByType = new Map();
    let unresolvedBandCount = 0;
    for (const systemID of [...systemIDs].filter(id => !scope || scope.has(id)).sort((left, right) => left - right)) {
      const staticTypeIDs = staticIndex.typeIDsBySystemID.get(systemID) || [];
      const band = resolveBandSafely(systemID);
      const systemBelts = beltsBySystem.get(systemID) || [];
      // R39: a lowsec system advertises a deep family only when one of its own belts rolled it
      // (the same per-belt roll the generator uses), never all three for every system.
      const deepBeltTypeIDs = band === policy.BANDS.LOWSEC
        ? [...new Set(systemBelts.flatMap(belt => {
          const family = policy.lowsecDeepFamilyForBelt(Number(belt.itemID), band);
          return family ? policy.FAMILIES[family].typeIDs.slice(0, policy.BELT_VARIANT_COUNT) : [];
        }))]
        : [];
      const described = band
        ? policy.describeSystemResources({ band, staticTypeIDs, deepBeltTypeIDs, moonBeltTypeIDs: systemBelts
          .some(belt => policy.moonBelts.occupied(Number(belt.itemID), band)) ? policy.moonBelts.typeIDs(band) : [] })
        : { band: null, beltTypeIDs: [...staticTypeIDs], anomalyTypeIDs: [], moonTypeIDs: [], typeIDs: [...staticTypeIDs] };
      // Nullsec's native thin-pool fallback predates the corridor policy.
      // Reuse that exact generator pool at home, once per index, without geology
      // changes or phantom belt sources in anomaly-only systems.
      if (band === "nullsec" && homes.has(systemID)) {
        const generated = homeBeltTypeIDs(systemID);
        described.beltTypeIDs = [...new Set([...described.beltTypeIDs, ...generated])].sort((a, b) => a - b);
        described.typeIDs = [...new Set([...described.typeIDs, ...generated])].sort((a, b) => a - b);
      }
      if (!band) unresolvedBandCount += 1;
      bySystem.set(systemID, described);
      for (const typeID of described.typeIDs) {
        if (!systemsByType.has(typeID)) systemsByType.set(typeID, []);
        systemsByType.get(typeID).push(systemID);
      }
    }
    return {
      bySystem,
      systemsByType,
      corridorSystemCount: corridorSystemIDs.length,
      unresolvedBandCount,
      policyVersion: policy.POLICY_VERSION,
    };
  }

  function getEffectiveIndex() {
    if (!effective) { effective = buildEffectiveIndex(); candidate = null; }
    return effective;
  }

  // What this system offers under the policy: belt families after filtering and
  // enrichment, anomaly ore families, and possible moon grades in occupied belts.
  function effectiveResourcesForSystem(systemID) {
    const numericSystemID = toPositiveInt(systemID, 0);
    const described = numericSystemID > 0 ? getEffectiveIndex().bySystem.get(numericSystemID) : null;
    return described ? JSON.parse(JSON.stringify(described)) : null;
  }

  // Every system whose effective resources include this ore. Still candidates: whether a
  // rock or an active site exists right now is the runtime's answer.
  function effectiveSystemsForAsteroidType(typeID) {
    const numericTypeID = toPositiveInt(typeID, 0);
    if (numericTypeID <= 0) return [];
    return [...(getEffectiveIndex().systemsByType.get(numericTypeID) || [])];
  }

  // This is the same static policy catalogue restricted to lawful destinations,
  // never ore presence or quantity. Keep one scope until reload or replacement;
  // every dispatch still proves live ore and claims through its native owner.
  // Reuse an existing global snapshot; otherwise avoid describing other systems.
  function createCandidateView(systemIDs) {
    const scope = new Set(systemIDs.map(id => toPositiveInt(id, 0)).filter(id => id > 0));
    const key = [...scope].sort((a, b) => a - b).join(":");
    if (!effective && candidate?.key !== key) candidate = { key, view: buildEffectiveIndex(scope) };
    const view = effective || candidate.view;
    return typeID => [...(view.systemsByType.get(toPositiveInt(typeID, 0)) || [])]
      .filter(id => scope.has(id));
  }

  // The same answer with the reason attached: which source (belt, ordinary anomaly, moon
  // deposit) advertises the ore in each system, so a planner can prefer a belt duty over a
  // site that may not be up.
  function candidateLocations(typeID) {
    const numericTypeID = toPositiveInt(typeID, 0);
    return effectiveSystemsForAsteroidType(numericTypeID).map((systemID) => {
      const described = getEffectiveIndex().bySystem.get(systemID);
      const sources = [];
      if (described.beltTypeIDs.includes(numericTypeID)) sources.push("belt");
      if (described.anomalyTypeIDs.includes(numericTypeID)) sources.push("anomaly");
      // Moon ore is ordinary belt geology; legacy active fields are surveyed
      // by the runtime, never advertised as a renewable anomaly source.
      return { systemID, band: described.band, sources };
    });
  }

  function systemsForIceType(typeID) {
    const numericTypeID = toPositiveInt(typeID, 0);
    if (numericTypeID <= 0) return [];
    return [...(getIceIndex().systemIDsByTypeID.get(numericTypeID) || [])];
  }

  function candidateIceLocations(typeID) {
    const numericTypeID = toPositiveInt(typeID, 0);
    return systemsForIceType(numericTypeID).map((systemID) => ({
      systemID,
      family: "ice",
      sources: ["generated-ice-definition"],
      authorityAdvertised: (getIceIndex().authorityTypeIDsBySystemID.get(systemID) || [])
        .includes(numericTypeID),
    }));
  }

  // One family-aware seam for planners. Ore keeps the effective lowsec policy;
  // ice uses generated field composition constrained to authority-listed slots.
  function systemsForResourceType(typeID, resourceFamily = "ore") {
    return String(resourceFamily || "ore").trim().toLowerCase() === "ice"
      ? systemsForIceType(typeID)
      : effectiveSystemsForAsteroidType(typeID);
  }

  function candidateResourceLocations(typeID, resourceFamily = "ore") {
    return String(resourceFamily || "ore").trim().toLowerCase() === "ice"
      ? candidateIceLocations(typeID)
      : candidateLocations(typeID);
  }

  function getIceLoadState() {
    const state = getIceIndex();
    return {
      systemCount: state.systemCount,
      distinctTypeCount: state.distinctTypeCount,
      fieldDefinitionCount: state.fieldDefinitionCount,
      compositionMismatchCount: state.compositionMismatchCount,
    };
  }

  function getEffectiveLoadState() {
    const state = getEffectiveIndex();
    return {
      systemCount: state.bySystem.size,
      corridorSystemCount: state.corridorSystemCount,
      unresolvedBandCount: state.unresolvedBandCount,
      distinctTypeCount: state.systemsByType.size,
      policyVersion: state.policyVersion,
    };
  }

  // Every system the static table says carries this ore. Candidates: whether a
  // roid of it exists right now is the runtime's answer, not this one.
  function systemsForAsteroidType(typeID) {
    const numericTypeID = toPositiveInt(typeID, 0);
    if (numericTypeID <= 0) return [];
    return [...(getIndex().systemIDsByTypeID.get(numericTypeID) || [])];
  }

  // Every ore this system carries.
  function asteroidTypesForSystem(systemID) {
    const numericSystemID = toPositiveInt(systemID, 0);
    if (numericSystemID <= 0) return [];
    return [...(getIndex().typeIDsBySystemID.get(numericSystemID) || [])];
  }

  // The full authorised set -- what an authoring or validation pass checks a
  // demanded ore against before anyone plans a route to it.
  function allAsteroidTypes() {
    return [...getIndex().systemIDsByTypeID.keys()].sort((left, right) => left - right);
  }

  function resolveTypeName(typeID) {
    const numericTypeID = toPositiveInt(typeID, 0);
    if (numericTypeID <= 0) return "";
    try {
      const record = getTypes().resolveItemByTypeID(numericTypeID);
      return String((record && record.name) || "");
    } catch (_error) {
      return "";
    }
  }

  // CLAUDE.md: never type a type ID. The table is type-ID keyed at rest, which
  // is CCP's data and fine, but anything leaving this module for authoring or
  // for a log line carries the name too.
  function describeAsteroidType(typeID) {
    const numericTypeID = toPositiveInt(typeID, 0);
    return {
      typeID: numericTypeID,
      name: resolveTypeName(numericTypeID) || `type ${numericTypeID}`,
    };
  }

  function describeAllAsteroidTypes() {
    return allAsteroidTypes().map(describeAsteroidType);
  }

  // The by-name entry point, so a caller can ask for "Veldspar" rather than
  // for 1230. Returns an empty candidate list for a name that is not an ore
  // the table knows, which is the same answer as an ore nowhere carries.
  function systemsForAsteroidName(name) {
    const wanted = String(name || "").trim();
    if (!wanted) return [];
    let record = null;
    try {
      record = getTypes().resolveItemByName(wanted) || null;
    } catch (_error) {
      record = null;
    }
    return systemsForAsteroidType(record && record.typeID);
  }

  function getLoadState() {
    const state = getIndex();
    return {
      absent: state.absent,
      mismatch: state.mismatch,
      systemCount: state.systemCount,
      distinctTypeCount: state.distinctTypeCount,
      assignmentCount: state.assignmentCount,
      expectedSystemCount: EXPECTED_SYSTEM_COUNT,
      expectedDistinctTypeCount: EXPECTED_DISTINCT_TYPE_COUNT,
      expectedAssignmentCount: EXPECTED_ASSIGNMENT_COUNT,
    };
  }

  // The hard form of the count check, for a verify script or a test that wants
  // a wrong table to be a failure rather than a log line. The module itself
  // never throws at load: a server whose database has not been generated yet
  // should still boot and say what is missing.
  function assertLoaded() {
    const state = getLoadState();
    if (state.absent) {
      throw new Error(`${ORE_TABLE} is absent or empty`);
    }
    if (state.mismatch) {
      throw new Error(
        `${ORE_TABLE} count mismatch: ` +
        `systems=${state.systemCount}/${EXPECTED_SYSTEM_COUNT} ` +
        `types=${state.distinctTypeCount}/${EXPECTED_DISTINCT_TYPE_COUNT} ` +
        `assignments=${state.assignmentCount}/${EXPECTED_ASSIGNMENT_COUNT}`,
      );
    }
    return true;
  }

  // miningVisuals painted belts off its own private copy of this read, with a
  // silent {} fallback. It reads through here now, so there is one loader, one
  // cache and one place that reports the table missing.
  function getSolarSystemOreMap() {
    return getIndex().payload;
  }

  return {
    ORE_TABLE,
    allAsteroidTypes,
    asteroidTypesForSystem,
    assertLoaded,
    candidateLocations,
    createCandidateView,
    candidateIceLocations,
    candidateResourceLocations,
    describeAllAsteroidTypes,
    describeAsteroidType,
    effectiveResourcesForSystem,
    effectiveSystemsForAsteroidType,
    getEffectiveLoadState,
    getIceLoadState,
    getLoadState,
    getSolarSystemOreMap,
    reload,
    systemsForAsteroidName,
    systemsForIceType,
    systemsForResourceType,
    systemsForAsteroidType,
  };
}

let defaultService = null;
function getDefaultResourceIntelligenceService() {
  if (!defaultService) defaultService = createResourceIntelligenceService();
  return defaultService;
}

module.exports = {
  EXPECTED_ASSIGNMENT_COUNT,
  EXPECTED_DISTINCT_TYPE_COUNT,
  EXPECTED_SYSTEM_COUNT,
  ORE_TABLE,
  createResourceIntelligenceService,
  getDefaultResourceIntelligenceService,
  _testing: {
    extractTypeIDs,
    normalizeOreMapPayload,
  },
};
