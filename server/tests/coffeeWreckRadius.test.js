"use strict";

// Wreck radius lookup. Every wreck build with no generic wreck graphic profile
// reaches the "<name> Wreckage" registry lookup twice (radius, then the
// structure-HP fallback). A miss with suggestions on scans the whole registry
// with Levenshtein each time. The registry is static, so the lookup runs once
// per wreck name and never asks for suggestions, because only the exact match's
// radius is read. Counts, not wall-clock times, are asserted.
// Fix and test contributed by Coffee (Coffee Edition, 7 Nov 2026).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const registry = require(path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"));

// wreckRadius destructures resolveItemByName when it loads, so the counting
// wrapper must be in place before it is required.
const realResolveItemByName = registry.resolveItemByName;
const lookups = [];
registry.resolveItemByName = (name, options) => {
  if (!/ Wreckage$/.test(String(name))) {
    return realResolveItemByName(name, options);
  }
  lookups.push({ name, options });
  if (name === "Coffee Test Wreckage") {
    return { success: true, match: { itemName: name, radius: 500 } };
  }
  return { success: false, match: null };
};
const wreckRadius = require(path.join(repoRoot, "server/src/services/inventory/wreckRadius"));

test.after(() => {
  registry.resolveItemByName = realResolveItemByName;
});

test("a wreck name hits the registry once, without suggestions, and keeps the same radius", () => {
  lookups.length = 0;
  const itemType = { itemName: "Coffee Test Wreck", radius: 0 };

  const radius = wreckRadius.resolveRuntimeWreckRadius(itemType);
  const hp = wreckRadius.resolveRuntimeWreckStructureFallbackHP(itemType);
  const radiusAgain = wreckRadius.resolveRuntimeWreckRadius(itemType);

  assert.equal(radius, 500);
  assert.equal(radiusAgain, 500);
  assert.equal(hp, 500);
  assert.equal(lookups.length, 1, `registry lookups: ${JSON.stringify(lookups)}`);
  assert.equal(lookups[0].name, "Coffee Test Wreckage");
  assert.equal(lookups[0].options && lookups[0].options.includeSuggestions, false);
});

test("a name with no wreckage type is looked up once and still falls back to the default radius", () => {
  lookups.length = 0;
  const itemType = { itemName: "Coffee Missing Wreck", radius: 0 };

  const first = wreckRadius.resolveRuntimeWreckRadius(itemType);
  const second = wreckRadius.resolveRuntimeWreckRadius(itemType);
  const hp = wreckRadius.resolveRuntimeWreckStructureFallbackHP(itemType);

  assert.equal(first, wreckRadius.DEFAULT_RUNTIME_WRECK_RADIUS_METERS);
  assert.equal(second, first);
  assert.equal(hp, first);
  assert.equal(lookups.length, 1, `registry lookups: ${JSON.stringify(lookups)}`);
  assert.equal(lookups[0].options && lookups[0].options.includeSuggestions, false);
});

test("each distinct wreck name gets its own lookup, and a name that is not a wreck never does", () => {
  lookups.length = 0;
  wreckRadius.resolveRuntimeWreckRadius({ itemName: "Coffee Other Wreck", radius: 0 });
  wreckRadius.resolveRuntimeWreckRadius({ itemName: "Coffee Other Wreck", radius: 0 });
  wreckRadius.resolveRuntimeWreckRadius({ itemName: "Coffee Third Wreck", radius: 0 });
  wreckRadius.resolveRuntimeWreckRadius({ itemName: "Coffee Not A Hull", radius: 0 });
  assert.deepEqual(lookups.map((entry) => entry.name), [
    "Coffee Other Wreckage",
    "Coffee Third Wreckage",
  ]);
});
