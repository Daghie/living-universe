"use strict";

const path = require("path");

const gates = require(path.join(__dirname, "../../config/subsystemGates"));

function getDefaultConfig() {
  return require(path.join(__dirname, "../../config"));
}

function getDefaultBookmarkService() {
  const bookmarks = require("./industrialHirelingBookmarks");
  return {
    removeOperationBookmark: bookmarks.removeIndustrialOperationBookmark,
    syncOperationBookmark: bookmarks.syncIndustrialOperationBookmark,
  };
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function isEnabled(options = {}) {
  return gates.isEnabled("industrialHirelings.bookmarks", options.config || getDefaultConfig());
}

function skipped(reason) {
  return { success: true, data: { skipped: true, reason } };
}

// `skipped("disabled")` used to be the answer here, and it is the exact shape the
// tracker item called out: `{ success: true, skipped: true }` reports success, so
// the two callers below could not tell "no bookmark was needed" from "bookmarks
// are switched off". Both now check `disabled` before treating it as a failure.
function bookmarksDisabled(options = {}) {
  return gates.disabledResult(
    "industrialHirelings.bookmarks",
    options.config || getDefaultConfig(),
  );
}

// A belt's place is static world data the bookmark service reads itself. An
// ore anomaly is not in it: its place and name come from the site catalog.
function oreAnomalySiteFields(siteID, contract, options = {}) {
  try {
    const catalog = options.siteCatalog ||
      require("./industrialHirelingSites").getDefaultIndustrialMiningSiteCatalog();
    if (typeof catalog.isOreAnomalySite !== "function") return {};
    const anomaly = catalog.getSite(siteID, toPositiveInt(contract && contract.assignedSystemID, 0));
    return catalog.isOreAnomalySite(anomaly)
      ? { site: { itemID: anomaly.itemID, itemName: anomaly.itemName, solarSystemID: anomaly.solarSystemID, position: anomaly.position } }
      : {};
  } catch (_error) {
    return {};
  }
}

function syncContractBookmark(contract, options = {}) {
  if (!isEnabled(options)) return bookmarksDisabled(options);
  const ownerCharacterID = toPositiveInt(
    contract && (contract.ownerCharacterID || contract.characterID),
    0,
  );
  const contractID = String(contract && contract.contractID || "").trim();
  const assignedSiteID = toPositiveInt(contract && contract.assignedSiteID, 0);
  if (!ownerCharacterID || !contractID || !assignedSiteID) {
    return skipped("no_site_assignment");
  }
  try {
    const service = options.bookmarkService || getDefaultBookmarkService();
    return service.syncOperationBookmark({
      ...contract,
      characterID: ownerCharacterID,
      contractID,
      siteID: assignedSiteID,
      ...oreAnomalySiteFields(assignedSiteID, contract, options),
    });
  } catch (error) {
    return {
      success: false,
      errorMsg: String(error && error.code || "INDUSTRIAL_BOOKMARK_SYNC_FAILED"),
    };
  }
}

function removeContractBookmark(contract, options = {}) {
  if (!isEnabled(options)) return bookmarksDisabled(options);
  const ownerCharacterID = toPositiveInt(
    contract && (contract.ownerCharacterID || contract.characterID),
    0,
  );
  const contractID = String(contract && contract.contractID || "").trim();
  if (!ownerCharacterID || !contractID) {
    return skipped("contract_identity_missing");
  }
  try {
    const service = options.bookmarkService || getDefaultBookmarkService();
    return service.removeOperationBookmark({
      characterID: ownerCharacterID,
      contractID,
    });
  } catch (error) {
    return {
      success: false,
      errorMsg: String(error && error.code || "INDUSTRIAL_BOOKMARK_REMOVE_FAILED"),
    };
  }
}

function formatBookmarkMessage(result) {
  // Switched off is not "could not be updated". An operator who turned bookmarks
  // off does not want a warning about them on every order, which is what the
  // `success !== true` branch below would have produced once "off" stopped
  // reporting success.
  if (result && result.disabled === true) return "";
  if (!result || result.success !== true) {
    return "The operation is active, but its native bookmark could not be updated.";
  }
  const data = result.data || {};
  if (data.skipped === true || data.action === "unchanged" || data.action === "not_found") {
    return "";
  }
  if (data.fallbackFolder === true) {
    return "Its native operation bookmark was saved in an active personal folder.";
  }
  if (data.requiresClientFolderRefresh === true) {
    return "Its native bookmark is in Industrial Operations; reopen Locations once if the new folder is not visible yet.";
  }
  if (["created", "retargeted", "updated", "deduplicated"].includes(String(data.action || ""))) {
    return "Its native Industrial Operations bookmark is up to date.";
  }
  return "";
}

module.exports = {
  formatBookmarkMessage,
  isEnabled,
  removeContractBookmark,
  syncContractBookmark,
};
