"use strict";

// The corp bookmark folders the explorers and combat pilots share (step 3
// phase 5/6): "Combat Sites" holds combat signatures an explorer scanned out
// (for the corp's fleet ops); "To Hack" holds combat sites whose rats are dead
// but whose cans still need hacking; "Gas Sites" (ice and gas mining, step 3)
// holds gas sites an explorer scanned out, for the corp's gas miners, who
// never scan. With "To Salvage" (lib/salvage) the corp has 4 shared folders
// (To Salvage, Combat Sites, To Hack, Gas Sites). eve.js lets a player have
// only 3 shared folders active; the mod reads each folder directly, so it
// works whichever ones a player has active.
// All are lib/bookmarks/corpFolders: made once by the corp's CEO, usable by
// every member, read from the folder itself (not through anyone's active
// list), every bookmark with eve.js's shortest expiry as the backstop. A
// bookmark is deleted when its work is done. It names its site in
// metadata.playerCorp = { siteKey, siteID, instanceID }.
//
// The old "Wormholes" and "Salvaged" folders are retired by
// lib/salvage/salvageBookmarks; "Wormholes" comes back with a wormhole phase.

const { createCorpFolders, metaOf, siteKeyOf } = require("../bookmarks/corpFolders");

const FOLDER_COMBAT_SITES = "Combat Sites";
const FOLDER_TO_HACK = "To Hack";
const FOLDER_GAS_SITES = "Gas Sites";
const FOLDER_NAMES = Object.freeze([FOLDER_COMBAT_SITES, FOLDER_TO_HACK, FOLDER_GAS_SITES]);
const FOLDERS = Object.freeze([
  { name: FOLDER_COMBAT_SITES, description: "Combat sites the corp's explorers scanned out" },
  { name: FOLDER_TO_HACK, description: "Cleared combat sites whose cans need hacking" },
  { name: FOLDER_GAS_SITES, description: "Gas sites the corp's explorers scanned out" },
]);
// PR #34 (not released) marked To Hack bookmarks in Combat Sites with this.
const LEGACY_KIND_TO_HACK = "toHack";

function createSiteBookmarks(deps = {}) {
  const folders = createCorpFolders({ ...deps, folders: FOLDERS, tag: "SiteBookmarks", errorPrefix: "SITE" });
  const migrated = new Set(); // corpIDs whose legacy To Hack bookmarks were moved

  // To Hack bookmarks an earlier build filed in Combat Sites move to the To
  // Hack folder, once per corp per run (tried again while the folders cannot
  // be read or the move fails).
  function migrateLegacy(corporationID) {
    if (migrated.has(corporationID)) return;
    if (!folders.ensureFolders(corporationID).success) return;
    const legacy = folders.list(corporationID, FOLDER_COMBAT_SITES).filter((bookmark) => metaOf(bookmark).kind === LEGACY_KIND_TO_HACK);
    const moved = legacy.length === 0
      ? { success: true }
      : folders.move({ corporationID, from: FOLDER_COMBAT_SITES, to: FOLDER_TO_HACK, bookmarkIDs: legacy.map((bookmark) => bookmark.bookmarkID) });
    if (moved.success) migrated.add(corporationID);
  }

  // folderName: "Combat Sites" (signatures to fight), "To Hack" (cans left)
  // or "Gas Sites" (gas to harvest).
  function list(corporationID, folderName) {
    if (!FOLDER_NAMES.includes(folderName)) return [];
    migrateLegacy(corporationID);
    return folders.list(corporationID, folderName);
  }

  // site: { siteKey, siteID, instanceID, systemID, position {x,y,z}, name }.
  function bookmarkSite({ corporationID, characterID, folderName, site } = {}) {
    if (!site || !FOLDER_NAMES.includes(folderName)) return { success: false, errorMsg: "SITE_BOOKMARK_INVALID" };
    return folders.bookmarkSite({
      corporationID,
      characterID,
      folderName,
      siteKey: site.siteKey,
      systemID: site.systemID,
      position: site.position,
      memo: site.name,
      meta: { siteID: site.siteID || null, instanceID: site.instanceID || null },
    });
  }

  // Deletes the bookmarks of a site in one folder, found by siteKey (and so
  // also after a restart). { success, data: { removed } }.
  function removeSite({ corporationID, folderName, siteKey } = {}) {
    const key = String(siteKey || "");
    if (!key || !FOLDER_NAMES.includes(folderName)) return { success: false, errorMsg: "SITE_BOOKMARK_INVALID" };
    const ids = list(corporationID, folderName).filter((bookmark) => siteKeyOf(bookmark) === key).map((bookmark) => bookmark.bookmarkID);
    return folders.remove({ corporationID, folderName, bookmarkIDs: ids });
  }

  return Object.freeze({ ensureFolders: folders.ensureFolders, list, bookmarkSite, removeSite, move: folders.move });
}

module.exports = {
  createSiteBookmarks,
  metaOf,
  FOLDER_COMBAT_SITES,
  FOLDER_TO_HACK,
  FOLDER_GAS_SITES,
  FOLDER_NAMES,
};
