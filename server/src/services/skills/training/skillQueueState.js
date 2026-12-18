"use strict";

const {
  toInt,
} = require("../../../common/numbers");

const path = require("path");

// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "service:skills"; reads pass through unrestricted.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../../gameStore/tableRepository"));
const database = createTableRepository("service:skills", { strict: true });
const {
  buildFiletimeString,
  cloneValue,
} = require("./skillTrainingMath");

const SKILL_QUEUE_TABLE = "skillQueues";

let queueMutationVersion = 1;

function readQueueTable() {
  const result = database.read(SKILL_QUEUE_TABLE, "/");
  if (!result.success || !result.data || typeof result.data !== "object") {
    return {};
  }
  return result.data;
}

function writeQueueState(path, state) {
  const result = database.write(SKILL_QUEUE_TABLE, path, state);
  if (result && result.success) {
    queueMutationVersion += 1;
  }
  return result;
}

function normalizeQueueEntry(entry) {
  if (!entry || typeof entry !== "object") {
    return null;
  }

  const typeID = toInt(entry.typeID ?? entry.trainingTypeID, 0);
  const toLevel = toInt(entry.toLevel ?? entry.trainingToLevel, 0);
  if (typeID <= 0 || toLevel <= 0) {
    return null;
  }

  return {
    typeID,
    toLevel,
  };
}

function normalizeActiveFlag(value) {
  if (value === true || value === 1) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }

  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

function getQueueEntries(rawState) {
  if (Array.isArray(rawState.queue)) {
    return rawState.queue;
  }
  return Array.isArray(rawState.entries) ? rawState.entries : [];
}

function normalizeQueueState(rawState = {}) {
  return {
    queue: getQueueEntries(rawState).map(normalizeQueueEntry).filter(Boolean),
    active: normalizeActiveFlag(rawState.active),
    activeStartTime:
      rawState.activeStartTime !== undefined && rawState.activeStartTime !== null
        ? String(rawState.activeStartTime)
        : null,
    updatedAt: buildFiletimeString(rawState.updatedAt),
  };
}

function getCharacterQueueState(characterID) {
  const numericCharacterID = toInt(characterID, 0);
  if (numericCharacterID <= 0) {
    return normalizeQueueState({});
  }

  const result = database.read(SKILL_QUEUE_TABLE, `/${numericCharacterID}`);
  return normalizeQueueState(result.data || {});
}

function setCharacterQueueState(characterID, nextState) {
  const numericCharacterID = toInt(characterID, 0);
  if (numericCharacterID <= 0) {
    return {
      success: false,
      errorMsg: "INVALID_CHARACTER",
    };
  }

  return writeQueueState(`/${numericCharacterID}`, normalizeQueueState(nextState || {}));
}

function clearCharacterQueueState(characterID) {
  const numericCharacterID = toInt(characterID, 0);
  if (numericCharacterID <= 0) {
    return {
      success: false,
      errorMsg: "INVALID_CHARACTER",
    };
  }

  const table = readQueueTable();
  const characterKey = String(numericCharacterID);
  if (!Object.prototype.hasOwnProperty.call(table, characterKey)) {
    return {
      success: true,
      removed: false,
    };
  }

  const writeResult = database.remove(SKILL_QUEUE_TABLE, `/${characterKey}`);
  if (writeResult.success) {
    queueMutationVersion += 1;
  }
  return {
    ...(writeResult || { success: false, errorMsg: "WRITE_ERROR" }),
    removed: Boolean(writeResult && writeResult.success),
  };
}

function getQueueMutationVersion() {
  return queueMutationVersion;
}

function getAllQueueStates() {
  return cloneValue(readQueueTable());
}

function getActiveQueueCharacterIDs() {
  const characterIDs = [];
  for (const [key, state] of Object.entries(readQueueTable())) {
    const characterID = toInt(key, 0);
    if (
      characterID > 0 && state && normalizeActiveFlag(state.active) &&
      getQueueEntries(state).some(normalizeQueueEntry)
    ) {
      characterIDs.push(characterID);
    }
  }
  return characterIDs;
}

module.exports = {
  SKILL_QUEUE_TABLE,
  clearCharacterQueueState,
  getActiveQueueCharacterIDs,
  getAllQueueStates,
  getCharacterQueueState,
  getQueueMutationVersion,
  setCharacterQueueState,
};
