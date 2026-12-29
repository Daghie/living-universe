"use strict";

// Wreck type resolution. Since EveJS 261223.2 stock looks names up exactly and remembers them itself
// (wreckUtils.js wreckLookupByCandidate); LU's own memo and its warm-up at spawn are gone.
//
// These tests pin that the answer is right, and that two different ships are never served each
// other's wreck.

// Must precede every product import: gameStore refuses to load in a node:test
// process that has not attested an isolated scratch store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const {
  resolveEntityWreckType,
} = require(path.join(repoRoot, "server/src/space/wreckUtils"));

// Hull type IDs taken from a live fleet fight's combat debug log.
const ROKH = 24688;
const HYPERION = 24690;
const VENTURE = 32880;
const RETRIEVER = 17478;

function wreckName(context) {
  const resolved = resolveEntityWreckType(context);
  return resolved ? String(resolved.name) : null;
}

// ---------------------------------------------------------------------------
// The answers themselves
// ---------------------------------------------------------------------------

test("a hull resolves to its own racial wreck", { skip }, () => {
  assert.equal(wreckName({ shipTypeID: ROKH }), "Caldari Battleship Wreck");
  assert.equal(wreckName({ shipTypeID: HYPERION }), "Gallente Battleship Wreck");
});

test("a hull with no racial wreck falls back by size, then to plain Wreck", { skip }, () => {
  assert.equal(wreckName({ shipTypeID: VENTURE }), "Frigate Wreck");
  assert.equal(wreckName({ shipTypeID: RETRIEVER }), "Wreck");
});

test("everything resolved is actually a wreck", { skip }, () => {
  for (const shipTypeID of [ROKH, HYPERION, VENTURE, RETRIEVER]) {
    const resolved = resolveEntityWreckType({ shipTypeID });
    assert.ok(resolved, `${shipTypeID} resolved to nothing`);
    assert.equal(String(resolved.groupName).toLowerCase(), "wreck");
  }
});

test("an unknown hull still leaves a generic wreck", { skip }, () => {
  // Every candidate list ends in a bare "Wreck", so a hull the registry cannot
  // identify still drops something lootable rather than nothing at all.
  assert.equal(wreckName({ shipTypeID: 0 }), "Wreck");
  assert.equal(wreckName({ shipTypeID: 999_999_999 }), "Wreck");
});

// ---------------------------------------------------------------------------
// Two ships must not be served each other's wreck
// ---------------------------------------------------------------------------

test("an NPC faction context outranks the plain hull answer", { skip }, () => {
  const plain = wreckName({ shipTypeID: ROKH });
  const serpentis = wreckName({
    shipTypeID: ROKH,
    nativeNpc: true,
    profileID: "serpentis-battleship",
    factionName: "Serpentis",
    groupName: "Battleship",
    itemName: "Rokh",
  });
  assert.equal(plain, "Caldari Battleship Wreck");
  assert.equal(serpentis, "Serpentis Large Wreck");
  assert.notEqual(plain, serpentis);
});

test("the faction field alone changes the key", { skip }, () => {
  const base = {
    shipTypeID: ROKH,
    nativeNpc: true,
    profileID: "rat",
    groupName: "Battleship",
    itemName: "Rokh",
  };
  const serpentis = wreckName({ ...base, factionName: "Serpentis" });
  const guristas = wreckName({ ...base, factionName: "Guristas" });
  assert.equal(serpentis, "Serpentis Large Wreck");
  assert.notEqual(serpentis, guristas);
});

test("adjacent name fields cannot collide into one key", { skip }, () => {
  // A space separator would make these two contexts share a cache entry.
  const split = resolveEntityWreckType({
    shipTypeID: ROKH,
    nativeNpc: true,
    factionName: "Serpentis",
    groupName: "Corp Battleship",
  });
  const joined = resolveEntityWreckType({
    shipTypeID: ROKH,
    nativeNpc: true,
    factionName: "Serpentis Corp",
    groupName: "Battleship",
  });
  // Whatever each resolves to, asking again must give each its own answer back
  // rather than whichever was asked first.
  assert.equal(resolveEntityWreckType({
    shipTypeID: ROKH,
    nativeNpc: true,
    factionName: "Serpentis",
    groupName: "Corp Battleship",
  }), split);
  assert.equal(resolveEntityWreckType({
    shipTypeID: ROKH,
    nativeNpc: true,
    factionName: "Serpentis Corp",
    groupName: "Battleship",
  }), joined);
});

// ---------------------------------------------------------------------------
// The work the cold resolve must not do
// ---------------------------------------------------------------------------

// A miss used to run
// a Levenshtein pass over every entry in the item registry to build a "did you
// mean" string that resolveWreckLookupByCandidate discards on ITEM_NOT_FOUND.
// Counting entries scored is the honest unit: each one runs up to three
// Levenshtein passes. Before the fix this test reads tens of thousands.
test("a cold wreck miss scores no registry entries for suggestions", { skip }, () => {
  const registry = require(
    path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"),
  );

  // Unique to this test: stock remembers names process-wide, so a shared one would be
  // served from an earlier test's entry, hiding the cold path entirely.
  const missContext = {
    shipTypeID: ROKH,
    nativeNpc: true,
    profileID: "work-count-probe-7e12",
    factionName: "Nonexistent Faction 7e12",
    groupName: "Nonexistent Group 7e12",
    itemName: "Nonexistent Item 7e12",
  };

  registry.__testing.resetFuzzyEntriesScored();
  const resolved = resolveEntityWreckType(missContext);
  const scored = registry.__testing.fuzzyEntriesScored();

  assert.ok(resolved, "the miss must still fall back to a nameable wreck");
  assert.equal(
    scored,
    0,
    `the wreck path scored ${scored} registry entries building suggestions it ` +
    "discards; it must ask for none",
  );
});

// The opt-out must not cost the chat resolver its suggestions, which is the one
// caller that genuinely shows them to a person.
test("the chat resolver still gets fuzzy suggestions", { skip }, () => {
  const {
    resolveItemByName,
    __testing,
  } = require(path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"));

  __testing.resetFuzzyEntriesScored();
  const lookup = resolveItemByName("Rokkh");

  assert.equal(lookup.success, false);
  // Stock 261115.2 computes a miss's suggestions when they are first read, so the
  // fuzzy pass runs on that read, not inside resolveItemByName.
  const suggestions = lookup.suggestions;
  assert.ok(
    __testing.fuzzyEntriesScored() > 0,
    "the default caller must still run the fuzzy pass",
  );
  assert.ok(
    suggestions.length > 0,
    "a near-miss must still suggest something to the player",
  );

  // And the opt-out changes only the suggestions, never the verdict.
  const quiet = resolveItemByName("Rokkh", { includeSuggestions: false });
  assert.equal(quiet.success, lookup.success);
  assert.equal(quiet.errorMsg, lookup.errorMsg);
  assert.deepEqual(quiet.suggestions, []);
});
