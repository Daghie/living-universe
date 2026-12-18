"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createSalvageBookmarks, EXPIRY_4_HOURS } = require("../src/_secondary/playerCorporations/salvage/salvageBookmarks");

const CORP = 98000001;
const CEO = 140000005;
const PLAYER = 140000006;
const MEMBER = 2129000109;

// A small stand-in for eve.js's bookmarkRuntimeState: folders, known folders,
// groups, bookmarks, with the access rules the module relies on.
function fakeBookmarks() {
  let nextID = 1;
  const groups = new Map();
  const folders = new Map();
  const known = new Map(); // characterID -> Set(folderID)
  const inactive = new Set(); // "characterID:folderID"
  const bookmarks = new Map();
  const corpGroups = new Map();
  const calls = [];
  const corpOf = (id) => (id === CEO || id === PLAYER || id === MEMBER ? CORP : 0);
  const access = (characterID, folder) => {
    const inGroup = (groupID) => {
      const group = groups.get(groupID);
      return Boolean(group && (group.members.includes(characterID) || group.members.includes(corpOf(characterID))));
    };
    if (inGroup(folder.adminGroupID)) return 5;
    if (inGroup(folder.manageGroupID)) return 4;
    if (inGroup(folder.useGroupID)) return 3;
    if (inGroup(folder.viewGroupID)) return 2;
    return 0;
  };
  const view = (characterID, folderID) => {
    const folder = folders.get(folderID);
    return folder ? { folder, accessLevel: access(characterID, folder), isActive: !inactive.has(`${characterID}:${folderID}`) } : null;
  };
  const knownOf = (id) => {
    if (!known.has(id)) known.set(id, new Set());
    return known.get(id);
  };
  return {
    calls,
    folders,
    bookmarks,
    inactive,
    updateKnownFolderState(characterID, folderID, isActive) {
      calls.push(["updateKnownFolderState", characterID, folderID, isActive]);
      if (isActive) inactive.delete(`${characterID}:${folderID}`);
      else inactive.add(`${characterID}:${folderID}`);
    },
    deleteBookmarks(characterID, folderID, ids) {
      calls.push(["deleteBookmarks", characterID, folderID]);
      if (access(characterID, folders.get(folderID)) < 4) throw new Error("FolderAccessDenied");
      const deleted = ids.filter((id) => bookmarks.get(id) && bookmarks.get(id).folderID === folderID);
      for (const id of deleted) bookmarks.delete(id);
      return deleted;
    },
    deleteFolder(characterID, folderID) {
      calls.push(["deleteFolder", characterID, folderID]);
      folders.delete(folderID);
      for (const [id, bookmark] of bookmarks) if (bookmark.folderID === folderID) bookmarks.delete(id);
      for (const set of known.values()) set.delete(folderID);
    },
    cleanupExpiredBookmarks() {},
    listBookmarksForFolder(folderID) {
      return [...bookmarks.values()].filter((bookmark) => bookmark.folderID === folderID);
    },
    ensureDefaultGroupForCorporation(corpID) {
      if (!corpGroups.has(corpID)) {
        const groupID = nextID++;
        groups.set(groupID, { groupID, creatorID: corpID, name: "corp", members: [corpID] });
        corpGroups.set(corpID, groupID);
      }
      return groups.get(corpGroups.get(corpID));
    },
    createAccessGroup(characterID, name) {
      calls.push(["createAccessGroup", characterID, name]);
      const groupID = nextID++;
      const group = { groupID, creatorID: characterID, name, members: [characterID] };
      groups.set(groupID, group);
      return group;
    },
    listGroupsForCharacter(characterID) {
      return [...groups.values()].filter((group) => group.members.includes(characterID));
    },
    addFolder(characterID, options) {
      calls.push(["addFolder", characterID, options.folderName]);
      const folderID = nextID++;
      folders.set(folderID, { folderID, creatorID: characterID, isPersonal: false, ...options });
      knownOf(characterID).add(folderID);
      return view(characterID, folderID);
    },
    addKnownFolder(characterID, folderID) {
      calls.push(["addKnownFolder", characterID, folderID]);
      if (access(characterID, folders.get(folderID)) < 2) throw new Error("FolderAccessDenied");
      knownOf(characterID).add(folderID);
      return { folder: view(characterID, folderID) };
    },
    listFolderViews(characterID) {
      return [...knownOf(characterID)].map((folderID) => view(characterID, folderID));
    },
    createBookmark(characterID, data) {
      const folder = folders.get(data.folderID);
      if (access(characterID, folder) < 3) throw new Error("FolderAccessDenied");
      const bookmark = { bookmarkID: nextID++, creatorID: characterID, ...data };
      bookmarks.set(bookmark.bookmarkID, bookmark);
      return { bookmark, folder };
    },
    moveBookmarks(characterID, oldFolderID, newFolderID, subfolderID, ids) {
      if (access(characterID, folders.get(oldFolderID)) < 4) throw new Error("FolderAccessDenied");
      const movedBookmarks = [];
      for (const id of ids) {
        const bookmark = bookmarks.get(id);
        if (!bookmark || bookmark.folderID !== oldFolderID) continue;
        bookmark.folderID = newFolderID;
        movedBookmarks.push(bookmark);
      }
      return { movedBookmarks, oldFolderID, newFolderID };
    },
    getMyActiveBookmarks(characterID) {
      const mine = knownOf(characterID);
      return { bookmarks: [...bookmarks.values()].filter((bookmark) => mine.has(bookmark.folderID)) };
    },
  };
}

function setup(overrides = {}) {
  const bookmarks = fakeBookmarks();
  const notes = [];
  const salvage = createSalvageBookmarks({
    bookmarks,
    notifications: {
      notifyBookmarksAdded: (...args) => notes.push(["added", ...args]),
      notifyBookmarksMoved: (...args) => notes.push(["moved", ...args]),
      notifyBookmarksRemoved: (...args) => notes.push(["removed", ...args]),
      notifyFolderDeleted: (...args) => notes.push(["folderDeleted", ...args]),
      captureFolderRecipients: () => ["session"],
    },
    access: overrides.noAccess ? null : bookmarks,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: overrides.ceoID ?? CEO } : null),
  });
  return { bookmarks, notes, salvage };
}

const SITE = { corporationID: CORP, characterID: MEMBER, systemID: 30000146, position: { x: 1, y: 2, z: 3 }, name: "Guristas Forlorn Hideaway", siteKey: "98000001-5:site:5380000146001" };

test("the CEO makes To Salvage once; no player gets it pushed into their list", () => {
  const { bookmarks, salvage } = setup();
  const first = salvage.ensureFolders(CORP);
  assert.equal(first.success, true);
  const again = salvage.ensureFolders(CORP);
  assert.deepEqual(again.data, first.data);
  const made = bookmarks.calls.filter(([name]) => name === "addFolder").map(([, by, folderName]) => [by, folderName]);
  assert.deepEqual(made, [[CEO, "To Salvage"]]);
  const toSalvage = bookmarks.folders.get(first.data.toSalvage);
  assert.equal(toSalvage.isPersonal, false);
  assert.notEqual(toSalvage.adminGroupID, toSalvage.useGroupID, "only the admin group manages");
  assert.deepEqual(bookmarks.listFolderViews(PLAYER), []);
  assert.deepEqual(bookmarks.calls.filter(([name]) => name === "addKnownFolder"), []);
});

test("existing folders are found again after a restart, not made twice", () => {
  const { bookmarks, salvage } = setup();
  const first = salvage.ensureFolders(CORP);
  const restarted = createSalvageBookmarks({
    bookmarks,
    getCorporationRecord: () => ({ ceoID: CEO }),
  });
  assert.deepEqual(restarted.ensureFolders(CORP).data, first.data);
  assert.equal(bookmarks.calls.filter(([name]) => name === "addFolder").length, 1);
  assert.equal(bookmarks.calls.filter(([name]) => name === "createAccessGroup").length, 1);
});

test("members' wrecks at a site make one site bookmark in To Salvage, with the 4 hour expiry", () => {
  const { bookmarks, notes, salvage } = setup();
  const result = salvage.bookmarkSite(SITE);
  assert.equal(result.success, true);
  assert.equal(result.data.existing, false);
  const bookmark = bookmarks.bookmarks.get(result.data.bookmarkID);
  assert.equal(bookmark.creatorID, MEMBER);
  assert.equal(bookmark.folderID, result.data.folderID);
  assert.equal(bookmark.itemID, null, "a place, not a wreck");
  assert.equal(bookmark.locationID, 30000146);
  assert.deepEqual([bookmark.x, bookmark.y, bookmark.z], [1, 2, 3]);
  assert.equal(bookmark.expiryMode, EXPIRY_4_HOURS);
  assert.equal(bookmark.memo, "Guristas Forlorn Hideaway");
  assert.deepEqual(notes.map(([kind, folderID]) => [kind, folderID]), [["added", result.data.folderID]]);
  // More wrecks at the same site, or after a restart: still one bookmark.
  const again = salvage.bookmarkSite({ ...SITE, characterID: 2129000110, position: { x: 9, y: 9, z: 9 } });
  assert.equal(again.data.existing, true);
  assert.equal(again.data.bookmarkID, result.data.bookmarkID);
  const restarted = createSalvageBookmarks({ bookmarks, getCorporationRecord: () => ({ ceoID: CEO }) });
  assert.equal(restarted.bookmarkSite(SITE).data.bookmarkID, result.data.bookmarkID);
  assert.equal(bookmarks.bookmarks.size, 1);
  assert.deepEqual(salvage.listToSalvage(CORP).map((entry) => entry.bookmarkID), [result.data.bookmarkID]);
});

test("a salvaged site's bookmark is deleted, and the client told", () => {
  const { bookmarks, notes, salvage } = setup();
  const made = salvage.bookmarkSite(SITE);
  const done = salvage.markDone({ corporationID: CORP, bookmarkIDs: [made.data.bookmarkID] });
  assert.equal(done.success, true);
  assert.equal(done.data.removed, 1);
  assert.equal(bookmarks.bookmarks.size, 0);
  const folders = salvage.ensureFolders(CORP).data;
  assert.deepEqual(notes.at(-1), ["removed", folders.toSalvage, [made.data.bookmarkID], {}]);
  assert.deepEqual(salvage.listToSalvage(CORP), []);
});

test("the mod reads To Salvage from the folder, whatever the CEO has active", () => {
  const { bookmarks, salvage } = setup();
  const made = salvage.bookmarkSite(SITE);
  const folders = salvage.ensureFolders(CORP).data;
  bookmarks.updateKnownFolderState(CEO, folders.toSalvage, false);
  assert.deepEqual(salvage.listToSalvage(CORP).map((entry) => entry.bookmarkID), [made.data.bookmarkID]);
});

test("a member filing a bookmark does not take one of its active folder slots", () => {
  const { bookmarks, salvage } = setup();
  salvage.bookmarkSite(SITE);
  assert.deepEqual(bookmarks.calls.filter(([name, id]) => name === "addKnownFolder" && id === MEMBER), []);
});

test("folders an older version made (Salvaged, Wormholes) are deleted once, the others kept", () => {
  const { bookmarks, notes, salvage } = setup();
  salvage.ensureFolders(CORP);
  const { createCorpFolders } = require("../src/_secondary/playerCorporations/bookmarks/corpFolders");
  const old = createCorpFolders({
    bookmarks, getCorporationRecord: () => ({ ceoID: CEO }),
    folders: [{ name: "Salvaged", description: "" }, { name: "Wormholes", description: "" }], tag: "Old",
  });
  old.ensureFolders(CORP);
  const { bookmarkSite } = old;
  bookmarkSite({ corporationID: CORP, characterID: MEMBER, folderName: "Salvaged", siteKey: "x", systemID: 1, position: {} });
  assert.equal(bookmarks.folders.size, 3);
  const fresh = createSalvageBookmarks({
    bookmarks, access: bookmarks, getCorporationRecord: () => ({ ceoID: CEO }),
    notifications: { notifyFolderDeleted: (...args) => notes.push(["folderDeleted", ...args]), captureFolderRecipients: () => ["session"] },
  });
  assert.equal(fresh.ensureFolders(CORP).success, true);
  assert.deepEqual([...bookmarks.folders.values()].map((folder) => folder.folderName), ["To Salvage"]);
  assert.equal(bookmarks.bookmarks.size, 0, "deleting a folder takes its bookmarks");
  const deleted = notes.filter(([kind]) => kind === "folderDeleted");
  assert.equal(deleted.length, 2);
  assert.deepEqual(deleted[0].slice(2), [{ recipients: ["session"] }], "told the sessions that saw it");
});

test("a player's own folder list is never read or changed: a folder they added stays as they set it", () => {
  const { bookmarks, salvage } = setup();
  const reads = [];
  const listFolderViews = bookmarks.listFolderViews;
  bookmarks.listFolderViews = (characterID) => { reads.push(characterID); return listFolderViews(characterID); };
  const folders = salvage.ensureFolders(CORP).data;
  assert.ok(reads.length > 0 && reads.every((id) => id === CEO), "the first pass reads only the CEO's list");
  // The player adds the corp folder themselves, switched off.
  bookmarks.addKnownFolder(PLAYER, folders.toSalvage, false);
  bookmarks.updateKnownFolderState(PLAYER, folders.toSalvage, false);
  const changesBefore = bookmarks.calls.filter(([name]) => name === "addKnownFolder" || name === "updateKnownFolderState").length;
  reads.length = 0;
  for (let n = 0; n < 5; n += 1) salvage.ensureFolders(CORP);
  bookmarks.listFolderViews = listFolderViews;
  assert.deepEqual(reads, [], "no folder list is read on the cached path");
  assert.equal(bookmarks.calls.filter(([name]) => name === "addKnownFolder" || name === "updateKnownFolderState").length, changesBefore);
  assert.equal(bookmarks.listFolderViews(PLAYER)[0].isActive, false, "the player's choice is kept");
});

test("a folder named like a retired one that a player made is kept", () => {
  const { bookmarks, salvage } = setup();
  salvage.ensureFolders(CORP);
  const corpGroupID = bookmarks.ensureDefaultGroupForCorporation(CORP).groupID;
  // The CEO's own "Wormholes" folder, administered by the corp group, not the mod's admin group.
  bookmarks.addFolder(CEO, { isPersonal: false, folderName: "Wormholes", adminGroupID: corpGroupID, manageGroupID: corpGroupID, useGroupID: corpGroupID, viewGroupID: corpGroupID });
  const fresh = createSalvageBookmarks({
    bookmarks, access: bookmarks, getCorporationRecord: () => ({ ceoID: CEO }),
    notifications: { notifyFolderDeleted() {}, captureFolderRecipients: () => [] },
  });
  assert.equal(fresh.ensureFolders(CORP).success, true);
  assert.deepEqual([...bookmarks.folders.values()].map((folder) => folder.folderName).sort(), ["To Salvage", "Wormholes"]);
});

test("a retired folder is deleted also without notifications", () => {
  const { bookmarks, salvage } = setup();
  salvage.ensureFolders(CORP);
  const { createCorpFolders } = require("../src/_secondary/playerCorporations/bookmarks/corpFolders");
  createCorpFolders({ bookmarks, getCorporationRecord: () => ({ ceoID: CEO }), folders: [{ name: "Salvaged", description: "" }], tag: "Old" }).ensureFolders(CORP);
  const fresh = createSalvageBookmarks({ bookmarks, access: bookmarks, getCorporationRecord: () => ({ ceoID: CEO }) });
  assert.equal(fresh.ensureFolders(CORP).success, true);
  assert.deepEqual([...bookmarks.folders.values()].map((folder) => folder.folderName), ["To Salvage"]);
});

test("a bookmark the CEO may not delete is reported, not counted as done", () => {
  const { bookmarks, salvage } = setup();
  const made = salvage.bookmarkSite(SITE);
  const skipping = Object.create(bookmarks);
  skipping.deleteBookmarks = () => []; // eve.js skips what the caller may not delete
  const blocked = createSalvageBookmarks({ bookmarks: skipping, access: bookmarks, getCorporationRecord: () => ({ ceoID: CEO }) });
  const done = blocked.markDone({ corporationID: CORP, bookmarkIDs: [made.data.bookmarkID] });
  assert.equal(done.success, false);
  assert.equal(done.errorMsg, "SALVAGE_BOOKMARK_NOT_DELETED");
  // one already gone is fine
  assert.equal(salvage.markDone({ corporationID: CORP, bookmarkIDs: [made.data.bookmarkID] }).success, true);
  assert.equal(salvage.markDone({ corporationID: CORP, bookmarkIDs: [made.data.bookmarkID] }).success, true);
});

test("no player CEO: no folders, and a kill is not bookmarked", () => {
  const { salvage } = setup({ ceoID: 0 });
  assert.equal(salvage.ensureFolders(CORP).errorMsg, "SALVAGE_FOLDERS_NO_PLAYER_CEO");
  assert.equal(salvage.bookmarkSite(SITE).success, false);
});

test("the explorers' site folders sit beside To Salvage under one admin group: 4 folders in all", () => {
  const { createSiteBookmarks } = require("../src/_secondary/playerCorporations/explore/siteBookmarks");
  const { bookmarks, salvage } = setup();
  salvage.ensureFolders(CORP);
  const sites = createSiteBookmarks({ bookmarks, access: bookmarks, getCorporationRecord: () => ({ ceoID: CEO }) });
  const made = sites.bookmarkSite({
    corporationID: CORP, characterID: MEMBER, folderName: "Combat Sites",
    site: { siteKey: "s1", siteID: "s1", instanceID: 7, systemID: 30000146, position: { x: 1, y: 2, z: 3 }, name: "Combat site" },
  });
  assert.equal(made.success, true);
  const bookmark = bookmarks.bookmarks.get(made.data.bookmarkID);
  assert.deepEqual(bookmark.metadata, { playerCorp: { siteID: "s1", instanceID: 7, siteKey: "s1" } });
  assert.equal(sites.bookmarkSite({ corporationID: CORP, characterID: MEMBER, folderName: "Combat Sites", site: { siteKey: "s1", position: {} } }).data.existing, true);
  assert.equal(bookmarks.calls.filter(([name]) => name === "createAccessGroup").length, 1);
  // No player gets them pushed: the mod reads folders directly, and members
  // file through their access.
  assert.deepEqual(bookmarks.listFolderViews(PLAYER), []);
  const hack = sites.bookmarkSite({ corporationID: CORP, characterID: MEMBER, folderName: "To Hack", site: { siteKey: "to-hack:7", instanceID: 7, position: {} } });
  assert.equal(hack.success, true);
  assert.notEqual(hack.data.folderID, made.data.folderID, "To Hack is its own folder");
  assert.deepEqual(sites.list(CORP, "To Hack").map((entry) => entry.metadata.playerCorp.siteKey), ["to-hack:7"]);
  assert.deepEqual(sites.list(CORP, "Combat Sites").map((entry) => entry.metadata.playerCorp.siteKey), ["s1"]);
  assert.equal(sites.bookmarkSite({ corporationID: CORP, characterID: MEMBER, folderName: "To Hack", site: { siteKey: "to-hack:7", instanceID: 7, position: {} } }).data.existing, true);
  assert.equal(sites.bookmarkSite({ corporationID: CORP, characterID: MEMBER, folderName: "Nope", site: { siteKey: "x", position: {} } }).errorMsg, "SITE_BOOKMARK_INVALID");
});

test("a site's bookmark is deleted by its key; an earlier build's toHack marker moves to To Hack", () => {
  const { createSiteBookmarks } = require("../src/_secondary/playerCorporations/explore/siteBookmarks");
  const { bookmarks } = setup();
  const sites = createSiteBookmarks({ bookmarks, access: bookmarks, getCorporationRecord: () => ({ ceoID: CEO }) });
  const scanned = sites.bookmarkSite({ corporationID: CORP, characterID: MEMBER, folderName: "Combat Sites", site: { siteKey: "s1", siteID: "s1", position: {} } });
  const legacy = sites.bookmarkSite({ corporationID: CORP, characterID: MEMBER, folderName: "Combat Sites", site: { siteKey: "to-hack:7", instanceID: 7, position: {} } });
  bookmarks.bookmarks.get(legacy.data.bookmarkID).metadata.playerCorp.kind = "toHack";
  const restarted = createSiteBookmarks({ bookmarks, access: bookmarks, getCorporationRecord: () => ({ ceoID: CEO }) });
  assert.deepEqual(restarted.list(CORP, "To Hack").map((entry) => entry.bookmarkID), [legacy.data.bookmarkID]);
  assert.deepEqual(restarted.list(CORP, "Combat Sites").map((entry) => entry.bookmarkID), [scanned.data.bookmarkID]);
  assert.equal(restarted.removeSite({ corporationID: CORP, folderName: "Combat Sites", siteKey: "s1" }).data.removed, 1);
  assert.equal(restarted.removeSite({ corporationID: CORP, folderName: "To Hack", siteKey: "to-hack:7" }).data.removed, 1);
  assert.equal(bookmarks.bookmarks.size, 0);
});
