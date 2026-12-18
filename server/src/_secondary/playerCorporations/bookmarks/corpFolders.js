"use strict";

// Corp-wide shared bookmark folders (step 3): the machinery under the salvage
// folders (lib/salvage/salvageBookmarks) and the explorers' site folders
// (lib/explore/siteBookmarks).
//
// Everything goes through eve.js's own bookmark layer
// (services/bookmark/bookmarkRuntimeState), so the folders and bookmarks are
// the ones the client shows. Folders are made once by the corp's CEO: admin
// and manage by a CEO access group, use and view by the corp's default group,
// so every member can add bookmarks. The mod adds the folders to no one's
// list: eve.js's addFolder puts them in the CEO's, as for any folder made, and
// nobody else's. Members file into a folder through their access alone, and
// the mod reads a folder directly. Another player who wants to watch one adds
// it from a link to it (eve.js answers GetFolderInfo and AddToKnownFolders for
// a folder their corp group may view); none appears in their admin search.
//
// A bookmark is deleted when its work is done (remove()); each one also
// carries eve.js's shortest expiry (4 hours) as the backstop. A bookmark names
// its site in metadata.playerCorp.siteKey, so a site is bookmarked once per
// folder, also across restarts.
//
// eve.js lets a character have only 3 shared folders active, and shows and
// warps only to bookmarks of active ones. The mod does not depend on that: it
// reads a folder directly (deps.access.listBookmarksForFolder), not through
// the CEO's active list, and a member never needs a folder active to file a
// bookmark. Folders an older version made and no longer wants are retired.
//
// eve.js's bookmark state calls never notify clients; its bookmark service
// does after each change. So every change here is followed by the matching
// bookmarkNotifications call, the way that service does it.

const EXPIRY_4_HOURS = 1; // eve.js bookmarkConstants BOOKMARK_EXPIRY_4HOURS
const PLAYER_CHARACTER_ID_MAX = 2_000_000_000;
const ADMIN_GROUP_NAME = "[Auto Corp] salvage admins"; // one group for all the corp's folders

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function errorText(error) {
  return (error && (error.errorMsg || error.code || error.message)) || String(error);
}

function metaOf(bookmark) {
  const metadata = bookmark && bookmark.metadata;
  return metadata && metadata.playerCorp ? metadata.playerCorp : {};
}

function siteKeyOf(bookmark) {
  return String(metaOf(bookmark).siteKey || "");
}

// deps: { bookmarks (bookmarkRuntimeState), getCorporationRecord,
//   notifications?, log?,
//   access? (bookmarkRuntimeAccess: listBookmarksForFolder(folderID)),
//   folders: [{ name, description }], retire?: [folder names an older
//   version made and the corp no longer uses], tag ("SalvageBookmarks"),
//   errorPrefix ("SALVAGE"), adminGroupDescription? }
function createCorpFolders(deps = {}) {
  const { bookmarks, getCorporationRecord } = deps;
  const tag = deps.tag || "CorpFolders";
  if (!bookmarks) throw new TypeError(`create${tag} requires bookmarks`);
  if (typeof getCorporationRecord !== "function") throw new TypeError(`create${tag} requires getCorporationRecord`);
  const folders = Array.isArray(deps.folders) ? deps.folders : [];
  if (folders.length === 0) throw new TypeError(`create${tag} requires folders`);
  const names = folders.map((folder) => folder.name);
  const errorPrefix = deps.errorPrefix || "CORP";
  const adminGroupDescription = deps.adminGroupDescription || "Dynamic Corp: who may manage the corp's shared folders";
  const access = deps.access && typeof deps.access.listBookmarksForFolder === "function" ? deps.access : null;
  const retire = Array.isArray(deps.retire) ? deps.retire : [];
  const notifications = deps.notifications || null;
  const log = deps.log || null;
  const folderIDsByCorp = new Map(); // corpID -> { [name]: folderID }

  function notify(name, ...args) {
    if (!notifications || typeof notifications[name] !== "function") return;
    try {
      notifications[name](...args);
    } catch (error) {
      if (log) log.warn(`[${tag}] ${name} failed: ${errorText(error)}`);
    }
  }

  // A player CEO only: an NPC corp has no shared folders to keep.
  function ceoOf(corporationID) {
    const ceoID = toPositiveInt((getCorporationRecord(corporationID) || {}).ceoID, 0);
    return ceoID > 0 && ceoID <= PLAYER_CHARACTER_ID_MAX ? ceoID : 0;
  }

  // adminGroupID: only a folder this group administers (one the mod made).
  function folderNamed(views, name, useGroupID, adminGroupID = 0) {
    const view = views.find((entry) => entry && entry.folder && !entry.folder.isPersonal &&
      entry.folder.folderName === name && toPositiveInt(entry.folder.useGroupID, 0) === useGroupID &&
      (!adminGroupID || toPositiveInt(entry.folder.adminGroupID, 0) === adminGroupID));
    return view ? toPositiveInt(view.folder.folderID, 0) : 0;
  }

  function findAdminGroup(ceoID) {
    const groups = typeof bookmarks.listGroupsForCharacter === "function" ? bookmarks.listGroupsForCharacter(ceoID) || [] : [];
    const found = groups.find((group) => group && group.name === ADMIN_GROUP_NAME && toPositiveInt(group.creatorID, 0) === ceoID);
    return found ? toPositiveInt(found.groupID, 0) : 0;
  }

  function adminGroupOf(ceoID) {
    const found = findAdminGroup(ceoID);
    if (found) return found;
    const created = bookmarks.createAccessGroup(ceoID, ADMIN_GROUP_NAME, adminGroupDescription);
    return toPositiveInt(created && created.groupID, 0);
  }

  // Folders an older version made that the corp no longer uses: deleted with
  // their bookmarks (eve.js drops every character's known record too). Only
  // the mod's own (administered by its admin group): a folder a player made
  // under the same name is theirs and kept.
  function retireOldFolders(ceoID, corpGroupID, views) {
    const adminGroupID = findAdminGroup(ceoID);
    if (!adminGroupID) return;
    for (const name of retire) {
      const folderID = folderNamed(views, name, corpGroupID, adminGroupID);
      if (!folderID) continue;
      try {
        // Who sees the folder now: deleting it drops their known records, so
        // they are captured first (as eve.js's own folder service does).
        const recipients = notifications && typeof notifications.captureFolderRecipients === "function"
          ? notifications.captureFolderRecipients([folderID], {})
          : undefined;
        bookmarks.deleteFolder(ceoID, folderID);
        notify("notifyFolderDeleted", folderID, recipients ? { recipients } : {});
        if (log) log.info(`[${tag}] CEO ${ceoID} deleted the retired shared folder "${name}" (${folderID})`);
      } catch (error) {
        if (log) log.warn(`[${tag}] retired folder "${name}" (${folderID}) not deleted: ${errorText(error)}`);
      }
    }
  }

  // { success, data: { [folder name]: folderID } }: the corp's folders, made
  // by its CEO the first time.
  function ensureFolders(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const cached = folderIDsByCorp.get(corpID);
    if (cached) return { success: true, data: { ...cached } };
    const ceoID = ceoOf(corpID);
    if (!ceoID) return { success: false, errorMsg: `${errorPrefix}_FOLDERS_NO_PLAYER_CEO` };
    try {
      const corpGroupID = toPositiveInt((bookmarks.ensureDefaultGroupForCorporation(corpID) || {}).groupID, 0);
      if (!corpGroupID) return { success: false, errorMsg: `${errorPrefix}_FOLDERS_NO_CORP_GROUP` };
      let views = bookmarks.listFolderViews(ceoID);
      if (retire.length > 0 && typeof bookmarks.deleteFolder === "function") {
        retireOldFolders(ceoID, corpGroupID, views);
        views = bookmarks.listFolderViews(ceoID);
      }
      const ids = {};
      for (const name of names) ids[name] = folderNamed(views, name, corpGroupID);
      if (names.some((name) => !ids[name])) {
        const adminGroupID = adminGroupOf(ceoID);
        for (const { name, description } of folders) {
          if (ids[name]) continue;
          const view = bookmarks.addFolder(ceoID, {
            isPersonal: false,
            folderName: name,
            description,
            adminGroupID,
            manageGroupID: adminGroupID,
            useGroupID: corpGroupID,
            viewGroupID: corpGroupID,
          });
          ids[name] = toPositiveInt(view && view.folder && view.folder.folderID, 0);
          if (log) log.info(`[${tag}] corp ${corpID}: CEO ${ceoID} made shared folder "${name}" (${ids[name]})`);
        }
      }
      if (names.some((name) => !ids[name])) return { success: false, errorMsg: `${errorPrefix}_FOLDERS_NOT_MADE` };
      folderIDsByCorp.set(corpID, ids);
      return { success: true, data: { ...ids } };
    } catch (error) {
      if (log) log.warn(`[${tag}] corp ${corpID} folders failed: ${errorText(error)}`);
      return { success: false, errorMsg: errorText(error) };
    }
  }

  // The bookmarks in one folder, read from the folder itself: whether the
  // CEO has it active (eve.js allows 3) makes no difference. Expired ones are
  // swept first. Without deps.access (tests) it reads the CEO's active list.
  function list(corporationID, folderName) {
    const ensured = ensureFolders(corporationID);
    if (!ensured.success || !ensured.data[folderName]) return [];
    const folderID = ensured.data[folderName];
    try {
      if (access) {
        if (typeof bookmarks.cleanupExpiredBookmarks === "function") bookmarks.cleanupExpiredBookmarks();
        const found = access.listBookmarksForFolder(folderID);
        return Array.isArray(found) ? found : (found && found.bookmarks) || [];
      }
      const all = bookmarks.getMyActiveBookmarks(ceoOf(corporationID));
      const entries = Array.isArray(all) ? all : (all && all.bookmarks) || [];
      return entries.filter((bookmark) => toPositiveInt(bookmark.folderID, 0) === folderID);
    } catch (error) {
      if (log) log.warn(`[${tag}] corp ${corporationID} "${folderName}" unread: ${errorText(error)}`);
      return [];
    }
  }

  // One bookmark per site key per folder, made by the member (which files the
  // folder like any corp member would). meta rides in metadata.playerCorp
  // next to the key. Returns { success, data: { bookmarkID, folderID, existing } }.
  function bookmarkSite({ corporationID, characterID, folderName, siteKey, systemID, position, memo, meta = {} } = {}) {
    const charID = toPositiveInt(characterID, 0);
    const key = String(siteKey || "").trim();
    if (!charID || !key || !position || !names.includes(folderName)) {
      return { success: false, errorMsg: `${errorPrefix}_BOOKMARK_INVALID` };
    }
    const ensured = ensureFolders(corporationID);
    if (!ensured.success) return ensured;
    const folderID = ensured.data[folderName];
    const existing = list(corporationID, folderName).find((bookmark) => siteKeyOf(bookmark) === key);
    if (existing) return { success: true, data: { bookmarkID: existing.bookmarkID, folderID, existing: true } };
    try {
      // No addKnownFolder for the member: filing a bookmark needs folder
      // access only, and a known folder would use up its 3 active slots.
      const created = bookmarks.createBookmark(charID, {
        folderID,
        itemID: null,
        typeID: null,
        locationID: toPositiveInt(systemID, 0),
        x: Number(position.x) || 0,
        y: Number(position.y) || 0,
        z: Number(position.z) || 0,
        memo: String(memo || folderName).slice(0, 100),
        expiryMode: EXPIRY_4_HOURS,
        metadata: { playerCorp: { ...meta, siteKey: key } },
      });
      const bookmark = created && created.bookmark;
      if (!bookmark) return { success: false, errorMsg: `${errorPrefix}_BOOKMARK_NOT_MADE` };
      notify("notifyBookmarksAdded", folderID, [bookmark], {});
      return { success: true, data: { bookmarkID: bookmark.bookmarkID, folderID, existing: false } };
    } catch (error) {
      if (log) log.warn(`[${tag}] site ${key} of ${charID} not bookmarked: ${errorText(error)}`);
      return { success: false, errorMsg: errorText(error) };
    }
  }

  // Moves bookmarks between two of the folders, keeping their expiry. The CEO
  // moves them (moving out of a folder takes manage access, which only the
  // admin group has).
  function move({ corporationID, from, to, bookmarkIDs } = {}) {
    const ids = (bookmarkIDs || []).map((id) => toPositiveInt(id, 0)).filter(Boolean);
    if (ids.length === 0) return { success: true, data: { moved: 0 } };
    const ensured = ensureFolders(corporationID);
    if (!ensured.success) return ensured;
    try {
      const result = bookmarks.moveBookmarks(ceoOf(corporationID), ensured.data[from], ensured.data[to], null, ids);
      const moved = (result && result.movedBookmarks) || [];
      notify("notifyBookmarksMoved", ensured.data[from], ensured.data[to], moved, {});
      return { success: true, data: { moved: moved.length } };
    } catch (error) {
      if (log) log.warn(`[${tag}] corp ${corporationID} move to ${to} failed: ${errorText(error)}`);
      return { success: false, errorMsg: errorText(error) };
    }
  }

  // Deletes bookmarks whose work is done. The CEO deletes them (the admin
  // group manages the folders). eve.js skips, without an error, a bookmark the
  // CEO may not delete (one already gone is fine), so the folder is read back.
  function remove({ corporationID, folderName, bookmarkIDs } = {}) {
    const ids = (bookmarkIDs || []).map((id) => toPositiveInt(id, 0)).filter(Boolean);
    if (ids.length === 0) return { success: true, data: { removed: 0 } };
    const ensured = ensureFolders(corporationID);
    if (!ensured.success) return ensured;
    const folderID = ensured.data[folderName];
    if (!folderID) return { success: false, errorMsg: `${errorPrefix}_BOOKMARK_INVALID` };
    try {
      const result = bookmarks.deleteBookmarks(ceoOf(corporationID), folderID, ids);
      // eve.js returns the array of the IDs it deleted.
      const deleted = Array.isArray(result) ? result : [];
      if (deleted.length > 0) notify("notifyBookmarksRemoved", folderID, deleted, {});
      const left = new Set(list(corporationID, folderName).map((bookmark) => toPositiveInt(bookmark.bookmarkID, 0)));
      const stuck = ids.filter((id) => left.has(id));
      if (stuck.length > 0) {
        if (log) log.warn(`[${tag}] corp ${corporationID} bookmark(s) ${stuck.join(", ")} in "${folderName}" not deleted: the CEO may not`);
        return { success: false, errorMsg: `${errorPrefix}_BOOKMARK_NOT_DELETED`, data: { removed: deleted.length } };
      }
      return { success: true, data: { removed: deleted.length } };
    } catch (error) {
      if (log) log.warn(`[${tag}] corp ${corporationID} remove from "${folderName}" failed: ${errorText(error)}`);
      return { success: false, errorMsg: errorText(error) };
    }
  }

  return Object.freeze({ ensureFolders, list, bookmarkSite, move, remove });
}

module.exports = { createCorpFolders, metaOf, siteKeyOf, EXPIRY_4_HOURS };
