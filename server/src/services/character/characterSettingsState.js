"use strict";

const path = require("path");

// Phase 0 / 0.C: character-domain settings via the strict character repository.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const repo = createTableRepository("service:character", { strict: true });
const { noteCharacterRecordInputChanged } = require("./characterRecordInputs");

function toCharacterID(value) {
  const numeric = Number(value) || 0;
  return numeric > 0 ? Math.trunc(numeric) : 0;
}

function normalizeSettingKey(settingKey) {
  return String(settingKey || "").trim();
}

function getSettingsPath(characterID) {
  return `/${toCharacterID(characterID)}/characterSettings`;
}

function getSettingPath(characterID, settingKey) {
  return `${getSettingsPath(characterID)}/${normalizeSettingKey(settingKey)}`;
}

function isSerializedBuffer(value) {
  return Boolean(
    value &&
    typeof value === "object" &&
    value.type === "Buffer" &&
    Array.isArray(value.data),
  );
}

function decodeBufferLike(value) {
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }

  if (isSerializedBuffer(value)) {
    return Buffer.from(value.data).toString("utf8");
  }

  return value;
}

function normalizeCharacterSettingValue(value) {
  return decodeBufferLike(value);
}

function normalizeSettingsRecord(settings) {
  const source = settings && typeof settings === "object" ? settings : {};
  const normalized = {};
  let mutated = false;

  for (const [settingKey, settingValue] of Object.entries(source)) {
    const normalizedValue = normalizeCharacterSettingValue(settingValue);
    normalized[settingKey] = normalizedValue;
    if (
      Buffer.isBuffer(settingValue) ||
      isSerializedBuffer(settingValue) ||
      normalizedValue !== settingValue
    ) {
      mutated = true;
    }
  }

  return {
    normalized,
    mutated,
  };
}

function cloneSettings(settings) {
  return { ...(settings && typeof settings === "object" ? settings : {}) };
}

function getCharacterSettings(characterID) {
  const numericCharacterID = toCharacterID(characterID);
  if (!numericCharacterID) {
    return {};
  }

  const readResult = repo.read("characters", getSettingsPath(numericCharacterID));
  if (!readResult.success || !readResult.data || typeof readResult.data !== "object") {
    return {};
  }

  const { normalized, mutated } = normalizeSettingsRecord(readResult.data);
  if (mutated) {
    const written = repo.write("characters", getSettingsPath(numericCharacterID), normalized);
    if (written && written.success) noteCharacterRecordInputChanged(numericCharacterID);
  }

  return cloneSettings(normalized);
}

function getCharacterSetting(characterID, settingKey, fallback = null) {
  const normalizedKey = normalizeSettingKey(settingKey);
  if (!normalizedKey) {
    return fallback;
  }

  const settings = getCharacterSettings(characterID);
  return Object.prototype.hasOwnProperty.call(settings, normalizedKey)
    ? settings[normalizedKey]
    : fallback;
}

function setCharacterSetting(characterID, settingKey, value) {
  const numericCharacterID = toCharacterID(characterID);
  const normalizedKey = normalizeSettingKey(settingKey);
  if (!numericCharacterID || !normalizedKey) {
    return false;
  }

  const normalizedValue = normalizeCharacterSettingValue(value);

  const writeResult = repo.write(
    "characters",
    getSettingPath(numericCharacterID, normalizedKey),
    normalizedValue,
  );
  if (writeResult && writeResult.success) noteCharacterRecordInputChanged(numericCharacterID);
  return Boolean(writeResult && writeResult.success);
}

function deleteCharacterSetting(characterID, settingKey) {
  const numericCharacterID = toCharacterID(characterID);
  const normalizedKey = normalizeSettingKey(settingKey);
  if (!numericCharacterID || !normalizedKey) {
    return false;
  }

  const removeResult = repo.remove(
    "characters",
    getSettingPath(numericCharacterID, normalizedKey),
  );
  if (removeResult && removeResult.success) noteCharacterRecordInputChanged(numericCharacterID);
  return Boolean(
    removeResult &&
    (removeResult.success || removeResult.errorMsg === "ENTRY_NOT_FOUND"),
  );
}

/**
 * Drop a deleted character's whole settings record.
 *
 * Character deletion's purge, owned here rather than executed against the
 * `characters` table from the deletion runtime -- the settings path shape is
 * this module's, so removing it is too. Idempotent.
 */
function purgeCharacterSettings(characterID) {
  const numericCharacterID = toCharacterID(characterID);
  if (!numericCharacterID) {
    return { success: false, errorMsg: "INVALID_CHARACTER_ID", removed: false };
  }

  const removeResult = repo.remove("characters", getSettingsPath(numericCharacterID));
  const removed = Boolean(removeResult && removeResult.success);
  const missing = Boolean(
    removeResult &&
    (removeResult.errorMsg === "ENTRY_NOT_FOUND" || removeResult.errorMsg === "TABLE_NOT_FOUND"),
  );
  return {
    success: removed || missing,
    errorMsg:
      removed || missing ? undefined : (removeResult && removeResult.errorMsg) || "REMOVE_FAILED",
    removed,
  };
}

module.exports = {
  getCharacterSettings,
  purgeCharacterSettings,
  getCharacterSetting,
  setCharacterSetting,
  deleteCharacterSetting,
  normalizeCharacterSettingValue,
};
