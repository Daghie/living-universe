"use strict";

const {
  cloneValue,
} = require("../../common/clone");

const path = require("path");

const config = require(path.join(__dirname, "../../config"));
// The character domain's own repository. Deletion writes `characters` and
// flushes; every other domain's rows are cleared by that domain's own purge
// command, which is why this is strict and why nothing here names another
// domain's table.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const database = createTableRepository("service:character", { strict: true });
const log = require(path.join(__dirname, "../../utils/logger"));
const { throwWrappedUserError } = require(path.join(
  __dirname,
  "../../common/machoErrors",
));
const characterControlRuntime = require(path.join(
  __dirname,
  "../online/characterControlRuntime",
));
const worldData = require(path.join(__dirname, "../../space/worldData"));
const { getStructureByID } = require(path.join(
  __dirname,
  "../structure/structureState",
));
const characterState = require(path.join(__dirname, "./characterState"));
const { noteCharacterRecordInputChanged } = require("./characterRecordInputs");
const {
  currentFileTime,
  normalizeBigInt,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const {
  clearCharacterPortraits,
} = require(path.join(__dirname, "./portraitImageStore"));
const {
  getCorporationRecord,
  setCharacterAffiliation,
} = require(path.join(__dirname, "../corporation/corporationState"));
const {
  findItemById,
  listOwnedItems,
  removeInventoryItem,
  updateInventoryItem,
} = require(path.join(__dirname, "../inventory/itemStore"));
const {
  clearCharacterSkills,
} = require(path.join(__dirname, "../skills/skillState"));
const {
  scheduleExpertSystemExpiry,
} = require(path.join(
  __dirname,
  "../skills/expertSystems/expertSystemExpiryScheduler",
));
const {
  clearCharacterQueueState,
} = require(path.join(__dirname, "../skills/training/skillQueueState"));
const {
  clearCharacterPlanState,
} = require(path.join(__dirname, "../skills/plans/skillPlanState"));
const {
  clearCharacterSkillTradingState,
} = require(path.join(__dirname, "../skills/trading/skillTradingState"));
const missionRuntimeState = require(path.join(
  __dirname,
  "../agent/missionRuntimeState",
));
const researchRuntimeState = require(path.join(
  __dirname,
  "../agent/researchRuntimeState",
));
const probeRuntimeState = require(path.join(
  __dirname,
  "../exploration/probes/probeRuntimeState",
));
const mapTelemetryState = require(path.join(
  __dirname,
  "../map/mapTelemetryState",
));
const {
  purgeCharacterBookmarkData,
} = require(path.join(__dirname, "../bookmark/bookmarkRuntimeState"));
const {
  purgeCharacterCalendar,
} = require(path.join(__dirname, "../calendar/calendarStore"));
const {
  purgeOwnerFittings,
} = require(path.join(__dirname, "../../_secondary/fitting/fittingStore"));
const { purgeCharacterMail } = require(path.join(__dirname, "../mail/mailState"));
const {
  purgeCharacterNotifications,
} = require(path.join(__dirname, "../notifications/notificationState"));
const {
  purgeCharacterWallet,
} = require(path.join(__dirname, "../corporation/lpWalletState"));
const {
  purgeCharacterNotes,
} = require(path.join(__dirname, "./characterNoteState"));
const {
  purgeCharacterSettings,
} = require(path.join(__dirname, "./characterSettingsState"));
const {
  purgeCharacterExpertSystems,
} = require(path.join(__dirname, "../skills/expertSystems/expertSystemState"));

const DOOMHEIM_CORPORATION_ID = 1000001;
const CORPORATION_DELIVERIES_FLAG_ID = 62;
const DEFAULT_HOME_STATION_ID = 60003760;
const FILETIME_MINUTE = 60n * 10000000n;
const FLUSH_TABLES = Object.freeze([
  "characters",
  "items",
  "mail",
  "notifications",
  "characterNotes",
  "lpWallets",
  "skillQueues",
  "skillPlans",
  "skillTradingState",
  "skills",
  "characterExpertSystems",
  "bookmarkRuntimeState",
  "bookmarks",
  "bookmarkFolders",
  "bookmarkSubfolders",
  "bookmarkKnownFolders",
  "bookmarkGroups",
  "savedFittings",
  "calendarEvents",
  "calendarResponses",
  "missionRuntimeState",
  "researchRuntimeState",
  "probeRuntimeState",
  "mapTelemetry",
]);

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = toInt(value, fallback);
  return numeric > 0 ? numeric : fallback;
}

function toFiletimeString(value, fallback = "0") {
  const normalized = normalizeBigInt(value, 0n);
  return normalized > 0n ? normalized.toString() : String(fallback || "0");
}

function throwDeletionUserError(info) {
  throwWrappedUserError("CustomInfo", {
    info: String(info || "Character deletion failed."),
  });
}

function getCharacterDeletePrepareDateTime(record) {
  if (!record || typeof record !== "object") {
    return null;
  }
  const normalized = normalizeBigInt(record.deletePrepareDateTime, 0n);
  return normalized > 0n ? normalized.toString() : null;
}

function isCharacterQueuedForDeletion(record) {
  return Boolean(getCharacterDeletePrepareDateTime(record));
}

function getDeletionDelayMinutes() {
  return Math.max(1, toInt(config.characterDeletionDelayMinutes, 600));
}

function calculateDeleteReadyAtFiletime(nowFiletime = currentFileTime()) {
  return nowFiletime + (BigInt(getDeletionDelayMinutes()) * FILETIME_MINUTE);
}

function assertCharacterOwnedByAccount(characterID, accountID) {
  const characterRecord = characterState.getCharacterRecord(characterID);
  if (!characterRecord) {
    throwDeletionUserError("That character no longer exists.");
  }

  const numericAccountID = toPositiveInt(accountID, 0);
  if (numericAccountID <= 0) {
    throwDeletionUserError("Character deletion requires a valid authenticated account.");
  }

  if (toPositiveInt(characterRecord.accountId, 0) !== numericAccountID) {
    throwDeletionUserError("That character is not available on this account.");
  }

  return characterRecord;
}

function assertCharacterOffline(characterID) {
  let control;
  try {
    control = characterControlRuntime.getCharacterControlSnapshot(characterID);
  } catch {
    throwDeletionUserError(
      "Character control is temporarily unavailable; deletion remains disabled.",
    );
  }
  if (!control || control.controlState !== "offline" || control.online !== false) {
    throwDeletionUserError("That character is currently online and cannot be deleted.");
  }
}

// A player corporation needs a living CEO. Biomassing the CEO would leave a
// Doomheim character in charge, with nobody able to appoint a successor.
function isPlayerCorporationCeo(characterRecord, characterID) {
  const corporation = getCorporationRecord(
    toPositiveInt(characterRecord && characterRecord.corporationID, 0),
  );
  return Boolean(
    corporation &&
    corporation.isNPC !== true &&
    toPositiveInt(corporation.ceoID, 0) === characterID
  );
}

function resolveDeliveryFallbackLocation(characterRecord) {
  const candidateIDs = [
    characterRecord && characterRecord.homeStationID,
    characterRecord && characterRecord.cloneStationID,
    characterRecord && characterRecord.stationID,
    DEFAULT_HOME_STATION_ID,
  ];
  for (const candidateID of candidateIDs) {
    const numericCandidateID = toPositiveInt(candidateID, 0);
    if (!numericCandidateID) {
      continue;
    }
    if (worldData.getStationByID(numericCandidateID) || getStructureByID(numericCandidateID)) {
      return numericCandidateID;
    }
  }
  return DEFAULT_HOME_STATION_ID;
}

function resolveDeliveryLocationForRootItem(characterRecord, item) {
  const locationID = toPositiveInt(item && item.locationID, 0);
  if (locationID > 0 && (worldData.getStationByID(locationID) || getStructureByID(locationID))) {
    return locationID;
  }
  return resolveDeliveryFallbackLocation(characterRecord);
}

function listCharacterOwnedRootItems(characterID) {
  const ownedItems = listOwnedItems(characterID).sort((left, right) => (
    toPositiveInt(left && left.itemID, 0) - toPositiveInt(right && right.itemID, 0)
  ));
  const ownedItemIDs = new Set(ownedItems.map((item) => toPositiveInt(item && item.itemID, 0)));
  return ownedItems.filter((item) => !ownedItemIDs.has(toPositiveInt(item && item.locationID, 0)));
}

function collectOwnedItemTree(ownerID, rootItemID) {
  const numericOwnerID = toPositiveInt(ownerID, 0);
  const numericRootItemID = toPositiveInt(rootItemID, 0);
  if (numericOwnerID <= 0 || numericRootItemID <= 0) {
    return [];
  }

  const ownedItems = listOwnedItems(numericOwnerID);
  const childIDsByLocationID = new Map();
  for (const item of ownedItems) {
    const locationID = toPositiveInt(item && item.locationID, 0);
    if (!childIDsByLocationID.has(locationID)) {
      childIDsByLocationID.set(locationID, []);
    }
    childIDsByLocationID.get(locationID).push(toPositiveInt(item && item.itemID, 0));
  }

  const visited = new Set();
  const orderedItemIDs = [];
  const pending = [numericRootItemID];
  while (pending.length > 0) {
    const currentItemID = pending.shift();
    if (currentItemID <= 0 || visited.has(currentItemID)) {
      continue;
    }
    visited.add(currentItemID);
    orderedItemIDs.push(currentItemID);
    const childIDs = childIDsByLocationID.get(currentItemID) || [];
    for (const childItemID of childIDs) {
      if (!visited.has(childItemID)) {
        pending.push(childItemID);
      }
    }
  }

  return orderedItemIDs;
}

function transferOwnedItemTree(
  rootItemID,
  destinationOwnerID,
  destinationLocationID,
  destinationFlagID,
) {
  const rootItem = findItemById(rootItemID);
  if (!rootItem) {
    return {
      success: false,
      errorMsg: "ITEM_NOT_FOUND",
    };
  }

  const sourceOwnerID = toPositiveInt(rootItem.ownerID, 0);
  const treeItemIDs = collectOwnedItemTree(sourceOwnerID, rootItemID);
  if (treeItemIDs.length === 0) {
    return {
      success: false,
      errorMsg: "ITEM_NOT_FOUND",
    };
  }

  const rootUpdateResult = updateInventoryItem(rootItemID, (item) => ({
    ...item,
    ownerID: destinationOwnerID,
    locationID: destinationLocationID,
    flagID: destinationFlagID,
  }));
  if (!rootUpdateResult.success) {
    return rootUpdateResult;
  }

  for (const itemID of treeItemIDs.slice(1)) {
    const updateResult = updateInventoryItem(itemID, (item) => ({
      ...item,
      ownerID: destinationOwnerID,
    }));
    if (!updateResult.success) {
      return updateResult;
    }
  }

  return {
    success: true,
    data: {
      movedItemIDs: treeItemIDs,
    },
  };
}

function transferCharacterAssetsToCorporation(characterID, characterRecord, corporationID) {
  const roots = listCharacterOwnedRootItems(characterID);
  const transferredRootItemIDs = [];

  for (const rootItem of roots) {
    const transferResult = transferOwnedItemTree(
      rootItem.itemID,
      corporationID,
      resolveDeliveryLocationForRootItem(characterRecord, rootItem),
      CORPORATION_DELIVERIES_FLAG_ID,
    );
    if (!transferResult.success) {
      throwDeletionUserError(
        `Failed to move assets into corporation deliveries for ${characterRecord.characterName || characterRecord.characterID}.`,
      );
    }
    transferredRootItemIDs.push(rootItem.itemID);
  }

  return {
    transferredRootItemIDs,
    rootCount: transferredRootItemIDs.length,
  };
}

function destroyCharacterAssets(characterID) {
  const destroyedRootItemIDs = [];
  const removedRootIDs = new Set();

  while (true) {
    const roots = listCharacterOwnedRootItems(characterID);
    if (roots.length === 0) {
      break;
    }

    for (const rootItem of roots) {
      const rootItemID = toPositiveInt(rootItem && rootItem.itemID, 0);
      if (rootItemID <= 0 || removedRootIDs.has(rootItemID)) {
        continue;
      }

      const removeResult = removeInventoryItem(rootItemID, {
        removeContents: true,
      });
      if (!removeResult.success) {
        throwDeletionUserError(
          `Failed to destroy assets for character ${characterID}.`,
        );
      }
      removedRootIDs.add(rootItemID);
      destroyedRootItemIDs.push(rootItemID);
    }
  }

  return {
    destroyedRootItemIDs,
    rootCount: destroyedRootItemIDs.length,
  };
}

function purgePrivateCharacterState(characterID) {
  const numericCharacterID = toPositiveInt(characterID, 0);

  // One command per owning domain. Each of these used to be a raw remove or a
  // root rewrite against a table this service does not own, which meant a
  // domain could change its row layout without the purge that clears it
  // changing too. Now the purge lives beside the rows, and the only table named
  // in this file is `characters`.
  purgeCharacterMail(numericCharacterID);
  purgeCharacterNotifications(numericCharacterID);
  purgeCharacterWallet(numericCharacterID);
  purgeCharacterNotes(numericCharacterID);
  // Living Universe: purgeCharacterSettings owns the settings path, so the
  // record-input stamp stock EveJS 261028 puts beside the raw remove goes here.
  if (purgeCharacterSettings(numericCharacterID).removed) {
    noteCharacterRecordInputChanged(numericCharacterID);
  }

  clearCharacterQueueState(numericCharacterID);
  clearCharacterPlanState(numericCharacterID);
  clearCharacterSkillTradingState(numericCharacterID);
  clearCharacterSkills(numericCharacterID);
  // clearCharacterExpertSystems empties the record and leaves it in place,
  // which is what a living character wants; the purge takes the record too.
  purgeCharacterExpertSystems(numericCharacterID);
  scheduleExpertSystemExpiry(numericCharacterID);

  missionRuntimeState.resetCharacterState(numericCharacterID);
  researchRuntimeState.resetCharacterState(numericCharacterID);
  // Was: read every probe id back and remove them one by one, then remove the
  // record raw. The owner's purge does both, and it does not need the caller to
  // enumerate what it is about to delete.
  probeRuntimeState.purgeCharacterProbeState(numericCharacterID);

  mapTelemetryState.clearCharacterVisits(numericCharacterID);

  // Was: getOwnerFittings(...).fittings, which is always undefined -- the
  // function returns a map keyed by fitting id, not a { fittings } wrapper -- so
  // deleteManyFittings was never reached and the raw remove behind it did the
  // whole job. The owner's purge removes the record, which is what was meant.
  purgeOwnerFittings(numericCharacterID, "character");
  clearCharacterPortraits(numericCharacterID);

  const bookmarkSummary = purgeCharacterBookmarkData(numericCharacterID);
  const calendarSummary = purgeCharacterCalendar(numericCharacterID);

  return {
    bookmarkSummary,
    calendarSummary,
  };
}

function prepareCharacterForDelete(characterID, accountID) {
  const numericCharacterID = toPositiveInt(characterID, 0);
  const characterRecord = assertCharacterOwnedByAccount(numericCharacterID, accountID);
  assertCharacterOffline(numericCharacterID);
  if (isPlayerCorporationCeo(characterRecord, numericCharacterID)) {
    throwWrappedUserError("CanNotDeleteCEO", {});
  }

  const existingDeletePrepareDateTime = getCharacterDeletePrepareDateTime(characterRecord);
  if (existingDeletePrepareDateTime) {
    return existingDeletePrepareDateTime;
  }

  const deletePrepareDateTime = calculateDeleteReadyAtFiletime();
  const updateResult = characterState.updateCharacterRecord(numericCharacterID, (record) => ({
    ...record,
    deletePrepareDateTime: deletePrepareDateTime.toString(),
  }));
  if (!updateResult.success) {
    throwDeletionUserError("Failed to queue that character for deletion.");
  }

  database.flushTablesSync(["characters"]);
  return deletePrepareDateTime.toString();
}

function cancelCharacterDeletePrepare(characterID, accountID) {
  const numericCharacterID = toPositiveInt(characterID, 0);
  const characterRecord = assertCharacterOwnedByAccount(numericCharacterID, accountID);
  assertCharacterOffline(numericCharacterID);

  if (!isCharacterQueuedForDeletion(characterRecord)) {
    return null;
  }

  const updateResult = characterState.updateCharacterRecord(numericCharacterID, (record) => ({
    ...record,
    deletePrepareDateTime: null,
  }));
  if (!updateResult.success) {
    throwDeletionUserError("Failed to cancel the deletion queue for that character.");
  }

  database.flushTablesSync(["characters"]);
  return null;
}

function deleteCharacter(characterID, accountID) {
  const numericCharacterID = toPositiveInt(characterID, 0);
  const characterRecord = assertCharacterOwnedByAccount(numericCharacterID, accountID);
  assertCharacterOffline(numericCharacterID);

  const deletePrepareDateTime = normalizeBigInt(
    getCharacterDeletePrepareDateTime(characterRecord),
    0n,
  );
  if (deletePrepareDateTime <= 0n) {
    throwDeletionUserError("That character is not in the biomass queue.");
  }

  const nowFiletime = currentFileTime();
  if (deletePrepareDateTime > nowFiletime) {
    throwDeletionUserError("That character is still waiting for the biomass timer to expire.");
  }
  // The character may have become CEO after it was queued.
  if (isPlayerCorporationCeo(characterRecord, numericCharacterID)) {
    return { success: false, errorMsg: "CanNotDeleteCEO" };
  }

  // A pilot's private tutorial sites would keep the void system from everyone else.
  if (characterRecord.authoredAirTutorial?.encounter?.voidSystemID) {
    try {
      const airEncounter = require("../npe/airEncounterRuntime");
      airEncounter.retireSites(numericCharacterID);
      airEncounter.leaveVoidSystem(numericCharacterID, { force: true });
    } catch {
      throwDeletionUserError("Failed to clear that character's tutorial sites.");
    }
  }
  try {
    require("../activity/voidSystems").forgetCharacter(numericCharacterID);
  } catch {
    throwDeletionUserError("Failed to free that character's void system.");
  }
  // A deleted character's shares no longer vote. A corporation vote whose
  // deadline has passed records its weights first, so this cannot change it.
  require(path.join(__dirname, "../corporation/voteRuntimeState")).freezeClosedVoteCases();

  const originalCorporationID = toPositiveInt(characterRecord.corporationID, 0);
  const originalCorporation = getCorporationRecord(originalCorporationID);
  const assetSummary =
    originalCorporation && originalCorporation.isNPC !== true
      ? transferCharacterAssetsToCorporation(
          numericCharacterID,
          characterRecord,
          originalCorporationID,
        )
      : destroyCharacterAssets(numericCharacterID);

  const deletedAt = nowFiletime.toString();
  const updateResult = characterState.writeCharacterRecord(numericCharacterID, {
    ...characterRecord,
    accountId: null,
    deletePrepareDateTime: null,
    deletedAt,
    deletedByAccountId: toPositiveInt(accountID, 0),
    isDeleted: true,
    shipID: null,
    shipTypeID: characterRecord.shipTypeID || 670,
    shipName: characterRecord.shipName || "Capsule",
    structureID: null,
    worldSpaceID: 0,
    tutorialFirstLoginHandoff: "none",
    tutorialEntryMode:
      characterRecord.tutorialEntryMode || "disabled",
    nesIntroState: 0,
    airNpeRevealOnFirstLogin: false,
  });
  if (!updateResult.success) {
    throwDeletionUserError("Failed to finalize that character deletion.");
  }

  const affiliationResult = setCharacterAffiliation(
    numericCharacterID,
    DOOMHEIM_CORPORATION_ID,
    null,
  );
  if (!affiliationResult || !affiliationResult.success) {
    throwDeletionUserError("Failed to move that deleted character into the graveyard corporation.");
  }

  const privateStateSummary = purgePrivateCharacterState(numericCharacterID);
  if (originalCorporation && originalCorporation.isNPC === true) {
    destroyCharacterAssets(numericCharacterID);
  }

  const flushResult = database.flushTablesSync(FLUSH_TABLES);
  if (!flushResult.success) {
    throwDeletionUserError("Character deletion completed in memory but failed to flush cleanly to disk.");
  }

  log.info(
    `[CharacterDeletion] Deleted char=${numericCharacterID} corp=${originalCorporationID || 0} ` +
    `npcCorp=${originalCorporation && originalCorporation.isNPC === true} assets=${assetSummary.rootCount || 0} ` +
    `deletedAt=${deletedAt}`,
  );

  return {
    success: true,
    deletedAt,
    assetSummary,
    privateStateSummary,
  };
}

module.exports = {
  DOOMHEIM_CORPORATION_ID,
  calculateDeleteReadyAtFiletime,
  cancelCharacterDeletePrepare,
  deleteCharacter,
  getCharacterDeletePrepareDateTime,
  getDeletionDelayMinutes,
  isCharacterQueuedForDeletion,
  prepareCharacterForDelete,
};
