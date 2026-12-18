"use strict";
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { compileFunction } = require("node:vm");

const filename = path.resolve(__dirname, "../src/services/_shared/identityAllocator.js");
const loadSource = compileFunction(fs.readFileSync(filename, "utf8"),
  ["require", "module", "exports", "__dirname"], { filename });

// Run the real allocator with only its repository and logger replaced. Flushes form the saved tables used at restart.
function allocator(tables) {
  const saved = structuredClone(tables);
  const database = {
    read(table, location) {
      assert.equal(location, "/");
      return Object.hasOwn(tables, table) ? { success: true, data: tables[table] } : { success: false };
    },
    write(table, location, value) {
      assert.equal(location, "/");
      tables[table] = structuredClone(value);
      return { success: true };
    },
    flushTablesSync(names) {
      for (const name of names) saved[name] = structuredClone(tables[name]);
      return { success: true };
    },
  };
  const loaded = { exports: {} };
  loadSource(id => {
    if (id === "path") return path;
    if (id === path.resolve(path.dirname(filename), "../../gameStore/tableRepository")) {
      return { createTableRepository(owner, options) {
        assert.equal(owner, "service:_shared");
        assert.equal(options.strict, true);
        return database;
      } };
    }
    if (id === path.resolve(path.dirname(filename), "../../utils/logger")) return { warn() {} };
    // Stock 261115.2: the allocator clones rows with the shared pure clone helper.
    if (id === "../../common/clone") return require("../src/common/clone");
    throw new Error(`unexpected allocator dependency: ${id}`);
  }, loaded, loaded.exports, path.dirname(filename));
  return { ...loaded.exports, tables, saved };
}

function baseTables() {
  return {
    identityState: { version: 1, nextAccountID: 6, nextCharacterID: 140000006, nextItemID: 9988400001639 },
    characters: { 140000005: { characterID: 140000005, accountId: 5 } },
  };
}

test("player range row 1: an LU final-blow notification cannot raise the next player ID", () => {
  const a = allocator({ ...baseTables(), notifications: { boxes: { 2120003490: { notifications: [] } } } });
  assert.equal(a.reserveCharacterID(), 140000006);
  assert.equal(a.saved.identityState.nextCharacterID, 140000007);
});

test("player range row 2: a saved LU next ID and failed character row heal on the next reservation", () => {
  const tables = baseTables();
  tables.identityState.nextCharacterID = 2120003492;
  tables.characters[2120003491] = { characterID: 2120003491 };
  const a = allocator(tables);
  assert.equal(a.reserveCharacterID(), 140000006);
  assert.equal(a.saved.identityState.nextCharacterID, 140000007);
});

// Seed each scanned source alone: a larger ID in another source must not conceal a missing ceiling.
const characterSources = [
  ["characters", (t, id) => { t.characters[id] = {}; }],
  ["mail.mailboxes", (t, id) => { t.mail = { mailboxes: { [id]: {} } }; }],
  ["mail.messages.senderID", (t, id) => { t.mail = { messages: { 1: { senderID: id } } }; }],
  ["mail.messages.toCharacterIDs", (t, id) => { t.mail = { messages: { 1: { toCharacterIDs: [id] } } }; }],
  ["notifications.boxes", (t, id) => { t.notifications = { boxes: { [id]: {} } }; }],
  ["lpWallets.characterWallets", (t, id) => { t.lpWallets = { characterWallets: { [id]: {} } }; }],
  ["characterNotes.characters", (t, id) => { t.characterNotes = { characters: { [id]: {} } }; }],
  ["skillPlans", (t, id) => { t.skillPlans = { [id]: {} }; }],
  ["skillTradingState", (t, id) => { t.skillTradingState = { [id]: {} }; }],
  ["characterExpertSystems", (t, id) => { t.characterExpertSystems = { [id]: {} }; }],
  ["bookmarkKnownFolders.recordsByCharacterID", (t, id) => { t.bookmarkKnownFolders = { recordsByCharacterID: { [id]: {} } }; }],
  ["savedFittings.owners key", (t, id) => { t.savedFittings = { owners: { [id]: { scope: "character" } } }; }],
  ["savedFittings.ownerID", (t, id) => { t.savedFittings = { owners: { 140000002: { scope: "character", ownerID: id } } }; }],
  ["bookmarkFolders.creatorID", (t, id) => { t.bookmarkFolders = { records: { 1: { creatorID: id } } }; }],
  ["bookmarkSubfolders.creatorID", (t, id) => { t.bookmarkSubfolders = { records: { 1: { creatorID: id } } }; }],
  ["bookmarks.creatorID", (t, id) => { t.bookmarks = { records: { 1: { creatorID: id } } }; }],
  ["bookmarkGroups.creatorID", (t, id) => { t.bookmarkGroups = { records: { 1: { creatorID: id } } }; }],
  ["bookmarkGroups.admins", (t, id) => { t.bookmarkGroups = { records: { 1: { admins: [id] } } }; }],
  ["bookmarkGroups.members", (t, id) => { t.bookmarkGroups = { records: { 1: { members: [id] } } }; }],
  ["calendarEvents.creatorID", (t, id) => { t.calendarEvents = { events: { 1: { creatorID: id } } }; }],
  ["calendarEvents.ownerID", (t, id) => { t.calendarEvents = { events: { 1: { ownerID: id } } }; }],
  ["calendarEvents.inviteeCharacterIDs", (t, id) => { t.calendarEvents = { events: { 1: { inviteeCharacterIDs: [id] } } }; }],
  ["calendarResponses.characterID", (t, id) => { t.calendarResponses = { responses: { 1: { characterID: id } } }; }],
];

for (const [name, seed] of characterSources) {
  for (const id of [2120003490, 2140000500]) {
    test(`player range row 3: ${name} with LU ID ${id} cannot raise the mark`, () => {
      const tables = baseTables();
      seed(tables, id);
      assert.equal(allocator(tables).reserveCharacterID(), 140000006);
    });
  }
  test(`player range row 3b: a deleted player's reference in ${name} still raises the mark`, () => {
    const tables = baseTables();
    seed(tables, 140000050);
    assert.equal(allocator(tables).reserveCharacterID(), 140000051);
  });
}

test("player range row 4: a deleted player's notification still raises the mark beside an LU box", () => {
  const a = allocator({ ...baseTables(), notifications: { boxes: { 140000050: {}, 2120003490: {} } } });
  assert.equal(a.reserveCharacterID(), 140000051);
});

test("player range row 5: consecutive creates stay consecutive and persist the next player ID", () => {
  const a = allocator({ ...baseTables(), notifications: { boxes: { 2120003490: {} } } });
  const first = a.reserveCharacterID(), second = a.reserveCharacterID();
  assert.equal(first, 140000006);
  assert.equal(second, first + 1);
  assert.equal(a.saved.identityState.nextCharacterID, second + 1);
  assert.ok(a.saved.identityState.nextCharacterID <= 2_000_000_000);
});

test("player range row 6: item reservations above the player ceiling are unchanged", () => {
  const a = allocator({ ...baseTables(), items: { 9988400001638: { itemID: 9988400001638 } } });
  assert.deepEqual(a.reserveItemIDs(2), [9988400001639, 9988400001640]);
  assert.equal(a.saved.identityState.nextItemID, 9988400001641);
});

test("player range row 7: a new allocator over the saved tables continues in range with the LU box present", () => {
  const first = allocator({ ...baseTables(), notifications: { boxes: { 2120003490: {} } } });
  assert.equal(first.reserveCharacterID(), 140000006);
  const restarted = allocator(structuredClone(first.saved));
  assert.equal(restarted.reserveCharacterID(), 140000007);
  assert.equal(restarted.saved.identityState.nextCharacterID, 140000008);
});
