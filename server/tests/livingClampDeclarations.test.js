"use strict";

// The clamp declarations, checked against the schema that owns the keys.
//
// This is the test the encounter-cap bug wanted. That bug was one config key read
// in two modules with two different literal defaults, so the cap was 2 or 4
// depending on which module asked first. Fixing the
// literal fixed one key on one day. What makes the whole class of bug impossible
// is the two assertions below:
//
//   1. A key is declared in exactly ONE clamp block. Two declarations of one key
//      is the bug, whether or not the numbers currently agree.
//   2. Every fallback, floor and ceiling equals the one in config/schema/xeve.js,
//      which is the authority. A literal that drifts from the schema fails here
//      rather than in a 100 ms tick.

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");

const schema = require(path.join(AMBIENT, "../../../config/schema/xeve.js"));
const { applyClamp, createClampReader } = require(path.join(AMBIENT, "./livingModuleHost"));

// Every clamp block in the mod, by the module that declares it. A new module with
// clamps adds a block there and inherits all of the checks below without touching
// this file.
const BLOCKS = require(path.join(AMBIENT, "./livingModuleClamps"));

const schemaByKey = new Map(schema.map((entry) => [entry.key, entry]));

function eachClamp(visit) {
  for (const [moduleID, block] of Object.entries(BLOCKS)) {
    for (const [name, spec] of Object.entries(block)) {
      visit(moduleID, name, spec);
    }
  }
}

test("every declared clamp names a key the schema actually defines", () => {
  eachClamp((moduleID, name, spec) => {
    assert.ok(
      schemaByKey.has(spec.key),
      `${moduleID}.${name} declares "${spec.key}", which is not in config/schema/xeve.js`,
    );
  });
});

test("every clamp fallback is the schema's shipped default", () => {
  eachClamp((moduleID, name, spec) => {
    const entry = schemaByKey.get(spec.key);
    assert.strictEqual(
      spec.fallback,
      entry.defaultValue,
      `${moduleID}.${name} falls back to ${spec.fallback} but the schema ships `
        + `${entry.defaultValue} for "${spec.key}"`,
    );
  });
});

test("every clamp floor and ceiling is the schema's own", () => {
  eachClamp((moduleID, name, spec) => {
    const entry = schemaByKey.get(spec.key);
    if (entry.minValue !== undefined) {
      assert.strictEqual(
        spec.min,
        entry.minValue,
        `${moduleID}.${name} floors at ${spec.min}, schema says ${entry.minValue}`,
      );
    }
    // A missing ceiling is the ambientTrafficConvoyCount defect: the schema
    // declared a maximum of 8 and the inline read carried no maximum at all.
    if (entry.maxValue !== undefined) {
      assert.strictEqual(
        spec.max,
        entry.maxValue,
        `${moduleID}.${name} has no ceiling but the schema caps "${spec.key}" `
          + `at ${entry.maxValue}`,
      );
    }
  });
});

test("no config key is declared by two clamps", () => {
  const seen = new Map();
  eachClamp((moduleID, name, spec) => {
    const where = `${moduleID}.${name}`;
    assert.ok(
      !seen.has(spec.key),
      `"${spec.key}" is declared by both ${seen.get(spec.key)} and ${where} — `
        + "that is the two-defaults bug, whether or not the numbers agree today",
    );
    seen.set(spec.key, where);
  });
});

test("a clamp resolves to one number whatever config object asks", () => {
  // On the livingConflict block since the conflict engine became a module of its
  // own; it sat on livingUniverse only because there was one descriptor for the
  // whole mod.
  const spec = BLOCKS.livingConflict.maxActiveEncounters;
  // The two readers that used to disagree now share this declaration, so an
  // empty config and the shipped config cannot produce different caps.
  assert.strictEqual(applyClamp(spec, {}), 4);
  assert.strictEqual(applyClamp(spec, { livingConflictMaxActiveEncounters: 4 }), 4);
});

test("applyClamp holds the floor, the ceiling and the fallback", () => {
  // On the livingConflict block since the conflict engine became a module of its
  // own; it sat on livingUniverse only because there was one descriptor for the
  // whole mod.
  const spec = BLOCKS.livingConflict.maxActiveEncounters;
  assert.strictEqual(applyClamp(spec, { livingConflictMaxActiveEncounters: 0 }), 1);
  assert.strictEqual(applyClamp(spec, { livingConflictMaxActiveEncounters: 999 }), 10);
  assert.strictEqual(applyClamp(spec, { livingConflictMaxActiveEncounters: "nope" }), 4);
  assert.strictEqual(applyClamp(spec, { livingConflictMaxActiveEncounters: 7.8 }), 7);
  assert.strictEqual(applyClamp(spec, {}), 4);
  assert.strictEqual(applyClamp(spec, undefined), 4);
});

test("the convoy count now honours the ceiling the schema declares", () => {
  const spec = BLOCKS.ambientTraffic.convoyCount;
  // Before the migration this read was Math.max(1, ...) with no upper bound, so
  // an injected 500 produced 500 convoys on a route the schema caps at 8.
  assert.strictEqual(applyClamp(spec, { ambientTrafficConvoyCount: 500 }), 8);
  assert.strictEqual(applyClamp(spec, { ambientTrafficConvoyCount: 0 }), 1);
});

test("the ambient route falls back to the stations the schema names", () => {
  // Both of these fell back to 0, which is not a station and simply failed the
  // route lookup with AMBIENT_TRAFFIC_ORIGIN_STATION_INVALID.
  assert.strictEqual(applyClamp(BLOCKS.ambientTraffic.originStationID, {}), 60_003_760);
  assert.strictEqual(applyClamp(BLOCKS.ambientTraffic.destinationStationID, {}), 60_005_203);
});

test("createClampReader rejects a bad declaration at require time", () => {
  assert.throws(
    () => createClampReader("bogus", { noFallback: { key: "someKey" } }),
    /needs a fallback/,
  );
  assert.throws(
    () => createClampReader("bogus", { inverted: { key: "k", fallback: 1, min: 5, max: 2 } }),
    /min 5 above max 2/,
  );
});

test("the conflict runtime's durations follow an injected config", () => {
  const conflict = require(path.join(AMBIENT, "./livingConflictRuntime"));
  const { getIntervalMs, getDurationMs, getInitialDelayMs } = conflict._testing;

  // The shipped defaults, which are the schema's -- the interval literal used to
  // be 2_700 here against a schema default of 1200.
  assert.strictEqual(getIntervalMs({}), 1_200_000);
  assert.strictEqual(getDurationMs({}), 600_000);
  assert.strictEqual(getInitialDelayMs({}), 90_000);

  // The floors, which are the schema's minValue rather than a hand-written one.
  assert.strictEqual(getIntervalMs({ livingConflictEncounterIntervalSeconds: 1 }), 60_000);
  assert.strictEqual(getDurationMs({ livingConflictEncounterDurationSeconds: 1 }), 60_000);
  assert.strictEqual(getInitialDelayMs({ livingConflictInitialDelaySeconds: 1 }), 10_000);
});

test("the off-grid multiplier divides the durations it is meant to", () => {
  const conflict = require(path.join(AMBIENT, "./livingConflictRuntime"));
  const { getIntervalMs, getOffGridActivityTimeMultiplier } = conflict._testing;

  assert.strictEqual(getOffGridActivityTimeMultiplier({}), 1);
  assert.strictEqual(
    getOffGridActivityTimeMultiplier({ livingUniverseOffGridActivityTimeMultiplier: 5_000 }),
    100,
  );
  assert.strictEqual(
    getIntervalMs({ livingUniverseOffGridActivityTimeMultiplier: 10 }),
    120_000,
  );
});
