"use strict";

// Standing the two alliances up: a registry alliance each, a corporation to
// own it, and a Fortizar in the home system to fly back to.
//
// All three are idempotent. Every record is looked up by a founding operation
// ID before it is created, so a restart adopts what is already there instead
// of minting a second Otosela Compact -- and the fortizar, which the game
// store really does persist, is found by owner and system rather than rebuilt.
//
// Two things about the registry path are worth knowing before editing this:
//
//   createCustomAllianceForCorporation refuses an NPC corporation outright
//   ("CUSTOM_CORPORATION_REQUIRED"), so the owning corporations are written as
//   custom ones with setCorporationRecord. Its sibling createCustomCorporation
//   cannot be used: it ends in setCharacterAffiliation, which needs a real
//   character row, and these corporations have no CEO who exists.
//
//   The characterID the alliance call takes is only stamped onto the record as
//   creatorID. It is never looked up, which is the only reason a headless
//   alliance is possible at all.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

const catalog = require(path.join(__dirname, "allianceCatalog"));
const log = require(path.join(__dirname, "../../utils/logger"));

// Reserved so a POC record is recognisable in the tables, and so re-running
// the bootstrap cannot collide with a player corporation.
const CORPORATION_ID_BASE = 98_900_000;
const CREATOR_CHARACTER_ID_BASE = 98_900_500;

function lazy(modulePath) {
  let cached = null;
  return () => {
    if (!cached) cached = require(path.join(__dirname, modulePath));
    return cached;
  };
}

const getCorporationState = () => engine.corporationState;
const getStructureState = () => engine.structureState;
const getStructureConstants = () => engine.structureConstants;
const getSpaceRuntime = () => engine.space;

const getAllianceImageStore = () => engine.allianceImageStore;

// The alliance registry has no logo field: a badge is a PNG on disk or it is
// nothing, and until now it was nothing, so both blocs served the shared
// alliance-default.png. Asked for on every path including resume, because the
// registry row outlives the image file -- a store wiped of runtime images
// would otherwise never get one back.
function ensureAllianceBadge(allianceID) {
  const result = getAllianceImageStore().ensureGeneratedAllianceLogo(allianceID);
  if (!result || result.success !== true) {
    log.warn(
      `[AllianceAI] badge could not be stored for ${allianceID}: ` +
        `${(result && result.errorMsg) || "UNKNOWN"}`,
    );
  }
}

function foundingOperationID(definition, kind) {
  return `alliance-ai-poc:${definition.key}:${kind}`;
}

// A stable corporation ID per alliance, so a rerun finds the same row even if
// the corporation table was cleared underneath us.
function corporationIDFor(index) {
  return CORPORATION_ID_BASE + index;
}

function creatorCharacterIDFor(index) {
  return CREATOR_CHARACTER_ID_BASE + index;
}

function ensureCorporation(definition, index) {
  const corporationState = getCorporationState();
  const operationID = foundingOperationID(definition, "corp");

  const resumed = corporationState.findCorporationByFoundingOperationID(operationID);
  if (resumed) {
    return { success: true, corporationID: resumed.corporationID, created: false };
  }

  const byName = corporationState.findCorporationByName(definition.corporationName);
  if (byName) {
    return { success: true, corporationID: byName.corporationID, created: false };
  }

  const corporationID = corporationIDFor(index);
  const writeResult = corporationState.setCorporationRecord({
    corporationID,
    corporationName: definition.corporationName,
    tickerName: definition.corporationTicker,
    description: `Alliance AI proof of concept: ${definition.allianceName}.`,
    ceoID: creatorCharacterIDFor(index),
    creatorID: creatorCharacterIDFor(index),
    allianceID: null,
    stationID: null,
    solarSystemID: definition.homeSystemID,
    factionID: null,
    raceID: null,
    deleted: 0,
    shares: 1000,
    taxRate: 0,
    memberLimit: 200,
    // Not an NPC corporation: the alliance API rejects those, and these are
    // meant to behave like a player bloc rather than a faction.
    isNPC: false,
    hasPlayerPersonnelManager: false,
    foundingOperationID: operationID,
  });
  if (!writeResult || writeResult.success !== true) {
    return {
      success: false,
      errorMsg: (writeResult && writeResult.errorMsg) || "CORPORATION_WRITE_FAILED",
    };
  }
  return { success: true, corporationID, created: true };
}

function ensureAlliance(definition, index, corporationID) {
  const corporationState = getCorporationState();
  const operationID = foundingOperationID(definition, "alliance");

  const resumed = corporationState.findAllianceByFoundingOperationID(operationID);
  if (resumed) {
    ensureAllianceBadge(resumed.allianceID);
    return { success: true, allianceID: resumed.allianceID, created: false };
  }

  const byName = corporationState.findAllianceByExactName(definition.allianceName);
  if (byName) {
    ensureAllianceBadge(byName.allianceID);
    return { success: true, allianceID: byName.allianceID, created: false };
  }

  const result = corporationState.createCustomAllianceForCorporation(
    creatorCharacterIDFor(index),
    corporationID,
    definition.allianceName,
    {
      shortName: definition.allianceTicker,
      description: `Alliance AI proof of concept. Home: ${definition.homeSystemName}.`,
      foundingOperationID: operationID,
    },
  );
  if (!result || result.success !== true) {
    return {
      success: false,
      errorMsg: (result && result.errorMsg) || "ALLIANCE_CREATE_FAILED",
    };
  }
  ensureAllianceBadge(result.data.allianceID);
  return {
    success: true,
    allianceID: result.data.allianceID,
    created: result.duplicate !== true,
  };
}

function findExistingFortizar(definition, corporationID) {
  const structureState = getStructureState();
  const structures = structureState.listStructures({ refresh: false }) || [];
  return (
    structures.find(
      (structure) =>
        structure &&
        !structure.destroyedAt &&
        Number(structure.solarSystemID) === definition.homeSystemID &&
        Number(structure.ownerCorpID) === Number(corporationID) &&
        Number(structure.typeID) === catalog.FORTIZAR_TYPE_ID,
    ) || null
  );
}

function ensureFortizar(definition, corporationID, allianceID) {
  const structureState = getStructureState();

  const existing = findExistingFortizar(definition, corporationID);
  if (existing) {
    return { success: true, structureID: existing.structureID, created: false };
  }

  // seedStructureForSession only falls back to the session for owner and
  // location, so passing null and supplying both explicitly is the supported
  // headless path rather than a trick.
  const seedResult = structureState.seedStructureForSession(null, "fortizar", {
    name: definition.fortizarName,
    itemName: definition.fortizarName,
    ownerCorpID: corporationID,
    allianceID,
    solarSystemID: definition.homeSystemID,
    position: { ...catalog.FORTIZAR_OFFSET_METERS },
  });
  if (!seedResult || seedResult.success !== true) {
    return {
      success: false,
      errorMsg: (seedResult && seedResult.errorMsg) || "FORTIZAR_SEED_FAILED",
    };
  }

  const structureID = seedResult.data.structureID;
  // Seeding leaves the structure unanchored, which is invisible and cannot be
  // docked at. A home base has to be online and shootable from the first tick.
  const { STRUCTURE_STATE } = getStructureConstants();
  const onlineResult = structureState.updateStructureRecord(structureID, (current) => ({
    ...current,
    state: STRUCTURE_STATE.SHIELD_VULNERABLE,
    stateStartedAt: Date.now(),
    stateEndsAt: null,
    hasQuantumCore: true,
  }));
  if (!onlineResult || onlineResult.success !== true) {
    return {
      success: false,
      errorMsg: (onlineResult && onlineResult.errorMsg) || "FORTIZAR_ONLINE_FAILED",
    };
  }

  return { success: true, structureID, created: true };
}

// Structures only reach the client through the scene, and a scene that was
// built before the record existed has no idea about it.
function publishStructures(systemIDs) {
  const spaceRuntime = getSpaceRuntime();
  if (typeof spaceRuntime.syncStructureSceneState !== "function") return;
  for (const systemID of [...new Set(systemIDs)]) {
    try {
      spaceRuntime.syncStructureSceneState(systemID);
    } catch (error) {
      log.warn(`[AllianceAI] structure sync failed for ${systemID}: ${error.message}`);
    }
  }
}

// Brings every alliance in the catalog up to "has a corp, an alliance and a
// home". Writes the resulting IDs onto the runtime records in place.
function bootstrapAlliances(state) {
  const results = [];
  const touchedSystemIDs = [];

  for (let index = 0; index < catalog.ALLIANCES.length; index += 1) {
    const definition = catalog.ALLIANCES[index];
    const alliance = state.alliances.get(definition.key);
    if (!alliance) continue;

    const corporation = ensureCorporation(definition, index);
    if (!corporation.success) {
      results.push({ key: definition.key, success: false, stage: "corporation", errorMsg: corporation.errorMsg });
      continue;
    }
    alliance.corporationID = corporation.corporationID;

    const registered = ensureAlliance(definition, index, corporation.corporationID);
    if (!registered.success) {
      results.push({ key: definition.key, success: false, stage: "alliance", errorMsg: registered.errorMsg });
      continue;
    }
    alliance.allianceID = registered.allianceID;

    const home = ensureFortizar(definition, corporation.corporationID, registered.allianceID);
    if (!home.success) {
      results.push({ key: definition.key, success: false, stage: "fortizar", errorMsg: home.errorMsg });
      continue;
    }
    alliance.fortizarStructureID = home.structureID;
    touchedSystemIDs.push(definition.homeSystemID);

    results.push({
      key: definition.key,
      success: true,
      allianceID: registered.allianceID,
      corporationID: corporation.corporationID,
      fortizarStructureID: home.structureID,
      created: {
        corporation: corporation.created,
        alliance: registered.created,
        fortizar: home.created,
      },
    });
  }

  publishStructures(touchedSystemIDs);
  state.bootstrapped = results.every((entry) => entry.success);
  return results;
}

module.exports = {
  CORPORATION_ID_BASE,
  CREATOR_CHARACTER_ID_BASE,
  bootstrapAlliances,
  ensureCorporation,
  ensureAlliance,
  ensureFortizar,
  findExistingFortizar,
  foundingOperationID,
};
