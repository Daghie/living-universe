"use strict";

// The client's people search finds Living Universe pilots.
//
// Owner report, 28 Oct 2026 (Fresh Bundle 11): searching "Reiluvovin Adezo"
// never listed the pilot. Character search (search.Query / QuickQuery, and
// lookupSvc.LookupCharacters) read only the stock characters table, and LU
// pilots live only in the pilot directory behind syntheticPilotAuthority. The
// fix searches that directory through a name index the directory keeps a
// revision for, so a keystroke reads the index rather than every pilot.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const authority = require(path.join(
  repoRoot,
  "server/src/services/_shared/syntheticPilotAuthority",
));
const nameIndex = require(path.join(
  repoRoot,
  "server/src/services/_shared/syntheticPilotNameIndex",
));
const SearchService = require(path.join(
  repoRoot,
  "server/src/services/_other/searchService",
));
const LookupService = require(path.join(
  repoRoot,
  "server/src/services/corporation/lookupSvcService",
));
const directory = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniversePilotDirectory",
));

const CHARACTER_GROUP = 2;
const FIRST_ID = 2_120_000_001;

function plainList(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  return [];
}

function dictValue(value, key) {
  const entries = value && Array.isArray(value.entries) ? value.entries : [];
  const entry = entries.find(([entryKey]) => Number(entryKey) === key);
  return entry ? plainList(entry[1]) : [];
}

function keyValField(row, field) {
  const entries = row && row.args && Array.isArray(row.args.entries)
    ? row.args.entries
    : row && Array.isArray(row.entries) ? row.entries : [];
  const entry = entries.find(([key]) => String(key) === field);
  return entry ? entry[1] : undefined;
}

// A directory standing in for the LU one, with names the test chooses and a
// read counter, so work per keystroke is counted rather than timed.
function countingDirectory(names) {
  const pilots = new Map(names.map((name, place) => [
    FIRST_ID + place,
    { characterID: FIRST_ID + place, characterName: name, corporationID: 1000035, typeID: 1373, gender: 1 },
  ]));
  const reads = { listPilots: 0, listPilotNames: 0, getPilotRecord: 0 };
  let revision = 1;
  return {
    reads,
    rename(characterID, name) {
      pilots.get(characterID).characterName = name;
      revision += 1;
    },
    remove(characterID) {
      pilots.delete(characterID);
      revision += 1;
    },
    isSyntheticPilot: (characterID) => pilots.has(characterID),
    getPilotRecord(characterID) {
      reads.getPilotRecord += 1;
      const pilot = pilots.get(characterID);
      return pilot ? { ...pilot } : null;
    },
    listPilots() {
      reads.listPilots += 1;
      return [...pilots.values()].map((pilot) => ({ ...pilot }));
    },
    getPilotNamesRevision: () => revision,
    listPilotNames() {
      reads.listPilotNames += 1;
      return [...pilots.values()].map((pilot) => ({
        characterID: pilot.characterID,
        characterName: pilot.characterName,
      }));
    },
  };
}

function quickQuery(search, exact = 0) {
  return plainList(new SearchService().Handle_QuickQuery(
    [search, [CHARACTER_GROUP]],
    null,
    { exact },
  ));
}

function query(search, exact = 0) {
  return dictValue(new SearchService().Handle_Query(
    [search, [CHARACTER_GROUP]],
    null,
    { exact },
  ), CHARACTER_GROUP);
}

function lookupCharacters(search, exact = 0) {
  return plainList(new LookupService().Handle_LookupCharacters([search, exact]));
}

test("a pilot is found by full name and by part of a name in every character search", (t) => {
  const fake = countingDirectory(["Reiluvovin Adezo", "Kaito Arikoma", "Rei Tovil"]);
  authority.registerPilotDirectory(fake);
  t.after(() => {
    authority.unregisterPilotDirectory();
    nameIndex._testing.reset();
  });
  const id = FIRST_ID;

  assert.ok(quickQuery("Reiluvovin Adezo").includes(id), "QuickQuery full name");
  assert.ok(quickQuery("reiluv").includes(id), "QuickQuery start of the first name");
  assert.ok(quickQuery("ade").includes(id), "QuickQuery start of the family name");
  assert.ok(quickQuery("Reiluvovin Adezo", 3).includes(id), "QuickQuery exact name");
  assert.ok(query("Reiluvovin Adezo").includes(id), "Query full name");
  assert.ok(query("Adez").includes(id), "Query part of a name");
  assert.deepEqual(query("adez rei"), [id], "Query terms in any order, every term must match");
  assert.deepEqual(query("Rei", 1), [FIRST_ID + 2], "exact terms: Rei is a whole word of only Rei Tovil");
  assert.deepEqual(quickQuery("nobody here"), []);

  const rows = lookupCharacters("Reiluvovin");
  const row = rows.find((entry) => keyValField(entry, "characterID") === id);
  assert.ok(row, "LookupCharacters lists the pilot");
  assert.equal(keyValField(row, "characterName"), "Reiluvovin Adezo");
  assert.equal(keyValField(row, "corporationID"), 1000035);
  assert.ok(lookupCharacters("luvov").some((entry) => keyValField(entry, "characterID") === id),
    "LookupCharacters matches any part of the name, as it does for players");
  assert.ok(lookupCharacters("reiluvovin adezo", 3).some((entry) => keyValField(entry, "characterID") === id),
    "LookupCharacters exact name");
  for (const method of ["Handle_LookupOwners", "Handle_LookupPCOwners"]) {
    const owners = plainList(new LookupService()[method](["Reiluvovin Adezo", 0]));
    assert.ok(owners.some((entry) => keyValField(entry, "ownerID") === id), `${method} lists the pilot`);
  }
});

test("a renamed or removed pilot is searched by what the directory holds now", (t) => {
  const fake = countingDirectory(["Reiluvovin Adezo", "Kaito Arikoma"]);
  authority.registerPilotDirectory(fake);
  t.after(() => {
    authority.unregisterPilotDirectory();
    nameIndex._testing.reset();
  });

  assert.deepEqual(quickQuery("kaito"), [FIRST_ID + 1]);
  fake.rename(FIRST_ID + 1, "Mina Tennen");
  assert.deepEqual(quickQuery("kaito"), []);
  assert.deepEqual(quickQuery("tennen"), [FIRST_ID + 1]);
  fake.remove(FIRST_ID);
  assert.deepEqual(quickQuery("reiluvovin"), []);
});

test("five thousand pilots: the names are indexed once and a keystroke reads only its candidates", (t) => {
  const names = [];
  for (let place = 0; place < 5_000; place += 1) {
    names.push(`Given${place} Family${place % 250}x${place}`);
  }
  const fake = countingDirectory(names);
  authority.registerPilotDirectory(fake);
  t.after(() => {
    authority.unregisterPilotDirectory();
    nameIndex._testing.reset();
  });
  nameIndex._testing.reset();

  // Typing a name, one keystroke at a time, in both services.
  const typed = "Given4321 Family71x4321";
  for (let length = 3; length <= typed.length; length += 1) {
    quickQuery(typed.slice(0, length));
    lookupCharacters(typed.slice(0, length));
  }
  assert.deepEqual(quickQuery(typed), [FIRST_ID + 4321]);
  assert.deepEqual(query("given4321", 1), [FIRST_ID + 4321]);

  const stats = nameIndex._testing.getStats();
  assert.equal(fake.reads.listPilotNames, 1, "the names are read once while the roster is unchanged");
  assert.equal(fake.reads.listPilots, 0, "no search clones every pilot record");
  assert.equal(stats.builds, 1, "the index is built once");
  // "giv" and "Given4" legitimately match many pilots; from "Given43" on a
  // keystroke's candidates are a few hundred at most, never the roster. The
  // whole typing run stays well under one full read per keystroke.
  const keystrokes = 2 * (typed.length - 2) + 2;
  assert.ok(
    stats.candidatesChecked < keystrokes * names.length / 4,
    `checked ${stats.candidatesChecked} candidates over ${keystrokes} searches`,
  );
  const before = nameIndex._testing.getStats().candidatesChecked;
  quickQuery("Given4321 Family71x4321", 3);
  assert.ok(nameIndex._testing.getStats().candidatesChecked - before <= 2,
    "an exact full name checks only the pilots carrying its words");

  fake.rename(FIRST_ID, "Reiluvovin Adezo");
  assert.deepEqual(quickQuery("reiluvovin"), [FIRST_ID]);
  assert.equal(nameIndex._testing.getStats().builds, 2, "a rename rebuilds the index once");
});

test("the real pilot directory: a synced pilot is found, and the names revision moves only with names", (t) => {
  directory.clear();
  nameIndex._testing.reset();
  t.after(() => {
    directory.clear();
    nameIndex._testing.reset();
  });
  // The real directory registers itself at load; a test above may have
  // replaced it.
  authority.registerPilotDirectory(directory);

  directory.syncActors([
    { actorID: "traffic-actor-1", role: "traffic", currentSystemID: 30_000_142 },
    { actorID: "traffic-actor-2", role: "traffic", currentSystemID: 30_000_142 },
  ]);
  const pilot = directory.getPilotRecord(FIRST_ID);
  assert.ok(pilot && pilot.characterName, "the synced pilot has a name");

  assert.ok(quickQuery(pilot.characterName).includes(FIRST_ID));
  assert.ok(quickQuery(pilot.characterName.split(" ")[0]).includes(FIRST_ID));
  assert.ok(lookupCharacters(pilot.characterName, 3)
    .some((row) => keyValField(row, "characterID") === FIRST_ID));

  const revision = directory.getPilotNamesRevision();
  // A presence move changes the record, not the name.
  directory.syncActorChanges([
    { actorID: "traffic-actor-1", role: "traffic", currentSystemID: 30_002_187 },
  ]);
  assert.equal(directory.getPilotNamesRevision(), revision, "moving does not invalidate names");
  directory.removePilots([FIRST_ID]);
  assert.notEqual(directory.getPilotNamesRevision(), revision, "a removal does");
  assert.ok(!quickQuery(pilot.characterName).includes(FIRST_ID), "a removed pilot is no longer found");
});
