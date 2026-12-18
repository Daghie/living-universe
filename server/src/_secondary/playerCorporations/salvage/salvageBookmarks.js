"use strict";

// Salvage bookmarks (step 3, phase 3). One corp-wide shared bookmark folder
// drives salvage work: "To Salvage" holds wrecks waiting for a salvager. A
// player who has the folder (the CEO, or one who added it) bookmarks sites
// with wrecks into it from the client; when members on
// grid clear a site where they left their own wrecks, one of them bookmarks
// that site there (one bookmark per site, never per wreck, and only once the
// last wave is dead). A salvager (phase 4) deletes the bookmark when the
// site's wrecks are done. The old "Salvaged" folder is retired (deleted).
//
// The folder is lib/bookmarks/corpFolders: eve.js's own bookmark layer, made
// once by the corp's CEO, usable by every member, every bookmark with eve.js's
// shortest expiry as the backstop, clients notified after each change.

const { createCorpFolders, EXPIRY_4_HOURS } = require("../bookmarks/corpFolders");

const FOLDER_TO_SALVAGE = "To Salvage";
const FOLDERS = Object.freeze([
  { name: FOLDER_TO_SALVAGE, description: "Wrecks waiting for a corp salvager" },
]);
// Made by an older version: "Salvaged" is not read by anything (a salvaged
// site's bookmark is deleted now), "Wormholes" has no producer yet. Retired
// here because every corp's To Salvage is checked once a minute.
const RETIRED_FOLDERS = Object.freeze(["Salvaged", "Wormholes"]);

function createSalvageBookmarks(deps = {}) {
  const folders = createCorpFolders({
    ...deps,
    folders: FOLDERS,
    retire: RETIRED_FOLDERS,
    tag: "SalvageBookmarks",
    errorPrefix: "SALVAGE",
    adminGroupDescription: "LU Corp: who may manage the salvage folders",
  });

  // { success, data: { toSalvage } }: the corp's folder ID, made by its CEO
  // the first time.
  function ensureFolders(corporationID) {
    const ensured = folders.ensureFolders(corporationID);
    if (!ensured.success) return ensured;
    return { success: true, data: { toSalvage: ensured.data[FOLDER_TO_SALVAGE] } };
  }

  // Members cleared a site where they left their own wrecks: one bookmark
  // for the whole site goes into To Salvage, made by the member whose wreck
  // came first. A site can hold a hundred rats in waves, so wrecks are never
  // bookmarked one by one. siteKey names the site (the op and its site, camp
  // or held spot); a site already in To Salvage is not bookmarked again, also
  // after a restart. position: where the wrecks are (the first wreck's).
  function bookmarkSite({ corporationID, characterID, systemID, position, name, siteKey } = {}) {
    return folders.bookmarkSite({
      corporationID, characterID, folderName: FOLDER_TO_SALVAGE, siteKey, systemID, position, memo: name || "Wrecks",
    });
  }

  // Wrecks done: their bookmarks are deleted from To Salvage.
  function markDone({ corporationID, bookmarkIDs } = {}) {
    return folders.remove({ corporationID, folderName: FOLDER_TO_SALVAGE, bookmarkIDs });
  }

  // The bookmarks waiting in To Salvage.
  function listToSalvage(corporationID) {
    return folders.list(corporationID, FOLDER_TO_SALVAGE);
  }

  return Object.freeze({ ensureFolders, bookmarkSite, markDone, listToSalvage });
}

module.exports = {
  createSalvageBookmarks,
  FOLDER_TO_SALVAGE,
  EXPIRY_4_HOURS,
};
