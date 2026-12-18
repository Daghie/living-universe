"use strict";

// Wreck type resolution, and the memo in front of it.
//
// `resolveEntityWreckType` runs on the destruction path, once per ship that
// dies. It tries up to a dozen candidate names through `resolveItemByName`,
// which is the chat resolver: on a miss that scans every type in the registry
// for a substring and then runs a Levenshtein pass over the whole registry to
// build a suggestion string this caller discards. In a fleet fight it measured
// 18.7 s, 4.1% of the tick profile, and it is now memoized.
//
// The memo is only safe because the answer is a pure function of the context
// fields and the static item registry. These tests pin both halves: that the
// answer is still right, and that the key is fine-grained enough that two
// different ships cannot be served each other's wreck.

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
// The cache key: two ships must not be served each other's wreck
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
// The memo itself
// ---------------------------------------------------------------------------

test("a repeated lookup is served from the memo, misses included", { skip }, () => {
  // A miss is the answer that tries every candidate name, so it is the one worth
  // timing. Since EveJS 261028 the lookup is exact-name only (no Levenshtein
  // pass), so even a cold miss is cheap: the memo is measured per lookup.
  const missContext = {
    shipTypeID: ROKH,
    nativeNpc: true,
    profileID: "no-such-profile-9c3f",
    factionName: "Nonexistent Faction 9c3f",
    groupName: "Nonexistent Group 9c3f",
    itemName: "Nonexistent Item 9c3f",
  };

  const coldStart = process.hrtime.bigint();
  const cold = resolveEntityWreckType(missContext);
  const coldMs = Number(process.hrtime.bigint() - coldStart) / 1e6;

  const REPEATS = 500;
  const warmStart = process.hrtime.bigint();
  for (let index = 0; index < REPEATS; index += 1) {
    assert.equal(resolveEntityWreckType(missContext), cold);
  }
  const warmMs = Number(process.hrtime.bigint() - warmStart) / 1e6;

  assert.ok(
    warmMs / REPEATS < coldMs,
    `a memoized lookup (${(warmMs / REPEATS * 1000).toFixed(2)} µs, over ${REPEATS}) must cost ` +
    `less than the uncached one (${coldMs.toFixed(3)} ms)`,
  );
});

// ---------------------------------------------------------------------------
// The spawn-time warm
// ---------------------------------------------------------------------------

// warmNativeNpcWreckType() exists to move the cold resolve off the tick, and it
// only works if it lands on the same memo key the death path later reads. The
// two share buildNativeNpcWreckContext(), so this pins the thing that would
// actually break: the context that function builds drifting away from the nine
// fields the cache key is made of. If it drifts, the warm stops landing and the
// timing assertion below fails.
test("warming at spawn lands on the key the death path reads", { skip }, () => {
  const {
    warmNativeNpcWreckType,
  } = require(path.join(repoRoot, "server/src/space/npc/nativeNpcWreckService"));

  // A faction with no wreck of its own, so resolution falls all the way through
  // to plain-hull naming -- the slow path the warm exists to relocate.
  const entityRecord = {
    profileID: "warm-probe-4a71",
    slimGroupName: "Mining Barge",
    factionName: "Nonexistent Faction 4a71",
    npcEntityType: "npc",
    capitalNpc: false,
    capitalClassID: "",
  };
  const shipEntity = {
    typeID: RETRIEVER,
    itemName: "Retriever",
    capitalNpc: false,
    capitalClassID: "",
  };

  const warmStart = process.hrtime.bigint();
  warmNativeNpcWreckType(entityRecord, shipEntity);
  const warmMs = Number(process.hrtime.bigint() - warmStart) / 1e6;

  // Exactly what destroyNativeNpcEntityWithWreck asks for, built independently.
  const deathContext = {
    nativeNpc: true,
    profileID: entityRecord.profileID,
    shipTypeID: shipEntity.typeID,
    itemName: shipEntity.itemName,
    groupName: entityRecord.slimGroupName,
    classID: entityRecord.capitalClassID || shipEntity.capitalClassID,
    factionName: entityRecord.factionName,
    npcEntityType: entityRecord.npcEntityType,
    capitalNpc: entityRecord.capitalNpc === true || shipEntity.capitalNpc === true,
  };

  const deathStart = process.hrtime.bigint();
  const resolved = resolveEntityWreckType(deathContext);
  const deathMs = Number(process.hrtime.bigint() - deathStart) / 1e6;

  assert.ok(resolved, "the death path must still get a wreck type");
  // An absolute ceiling, not "faster than the warm". A mismatched key leaves
  // both calls paying the full cold resolve, and the warm one is the slower of
  // the two anyway -- so a relative comparison passes while the warm buys
  // nothing. A memo hit is ~0.0002 ms and a cold resolve is hundreds of ms, so
  // anything in between is a comfortable place to draw the line.
  const MEMO_HIT_CEILING_MS = 5;
  assert.ok(
    deathMs < MEMO_HIT_CEILING_MS,
    `the death-path lookup took ${deathMs.toFixed(3)} ms, over the ` +
    `${MEMO_HIT_CEILING_MS} ms that says it came from the memo (the warm took ` +
    `${warmMs.toFixed(3)} ms) -- the warm is building a different cache key ` +
    "and buys nothing",
  );
});

// ---------------------------------------------------------------------------
// The work the cold resolve must not do
// ---------------------------------------------------------------------------

// The memo makes the cold resolve rare; this makes it cheap. A miss used to run
// a Levenshtein pass over every entry in the item registry to build a "did you
// mean" string that resolveWreckLookupByCandidate discards on ITEM_NOT_FOUND.
// Counting entries scored is the honest unit: each one runs up to three
// Levenshtein passes. Before the fix this test reads tens of thousands.
test("a cold wreck miss scores no registry entries for suggestions", { skip }, () => {
  const registry = require(
    path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"),
  );

  // Unique to this test: the memo is process-wide and a shared context would be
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

test("warming never stops a ship spawning", { skip }, () => {
  const {
    warmNativeNpcWreckType,
  } = require(path.join(repoRoot, "server/src/space/npc/nativeNpcWreckService"));
  assert.doesNotThrow(() => warmNativeNpcWreckType(null, null));
  assert.doesNotThrow(() => warmNativeNpcWreckType(undefined, { typeID: "junk" }));
  assert.doesNotThrow(() => warmNativeNpcWreckType({}, {}));
});
