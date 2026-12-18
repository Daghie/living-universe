"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  DEFAULT_CATALOG_PATH,
  EVENT_TYPES,
  createCatalog,
  validateDefinition,
} = require(path.join(__dirname, "../src/space/liveEvents/liveEventCatalog"));

// The catalog is the gate between hand-authored live-event JSON and the
// runtime: every definition is validated once, at build time, and a bad one
// takes the whole catalog down rather than being quietly skipped. These tests
// hand createCatalog raw objects directly, so no game data is read.
//
// getDefaultCatalog is deliberately never called here - it reads the real
// definitions off disk. Nothing below touches fs or space/runtime.js, so this
// runs in the five-second lane.

function definition(overrides = {}) {
  return {
    definitionID: "sample.event",
    eventType: "noop",
    revision: 1,
    name: "Sample Event",
    enabled: true,
    ...overrides,
  };
}

function catalog(overrides = {}) {
  return {
    schemaVersion: 1,
    definitions: [definition()],
    ...overrides,
  };
}

test("the default catalog path points at the live-event definitions table", () => {
  assert.ok(DEFAULT_CATALOG_PATH.includes("liveEventDefinitions"));
  assert.ok(DEFAULT_CATALOG_PATH.endsWith(".json"));
});

test("the supported event types are a fixed, named set", () => {
  assert.deepEqual(
    [...EVENT_TYPES].sort(),
    ["battle_aftermath", "industrial_mining", "noop", "simulated_battle"],
  );
});

test("a minimal well-formed catalog builds and answers lookups", () => {
  const subject = createCatalog(catalog());

  assert.equal(subject.schemaVersion, 1);
  assert.equal(subject.hasDefinition("sample.event"), true);
  assert.equal(subject.getDefinition("sample.event").name, "Sample Event");
  assert.deepEqual(
    subject.listDefinitions().map((entry) => entry.definitionID),
    ["sample.event"],
  );
});

test("an unknown definitionID looks up to null rather than undefined", () => {
  const subject = createCatalog(catalog());

  assert.equal(subject.getDefinition("no.such.event"), null);
  assert.equal(subject.getDefinition(""), null);
  assert.equal(subject.hasDefinition("no.such.event"), false);
});

test("lookups trim their argument, so trailing whitespace in a config does not miss", () => {
  const subject = createCatalog(catalog());

  assert.equal(subject.hasDefinition("  sample.event  "), true);
  assert.equal(subject.getDefinition("  sample.event  ").revision, 1);
});

test("listing hides disabled definitions unless they are explicitly asked for", () => {
  const subject = createCatalog(catalog({
    definitions: [
      definition({ definitionID: "on.event" }),
      definition({ definitionID: "off.event", enabled: false }),
    ],
  }));

  assert.deepEqual(
    subject.listDefinitions().map((entry) => entry.definitionID),
    ["on.event"],
  );
  assert.deepEqual(
    subject.listDefinitions({ includeDisabled: true }).map((entry) => entry.definitionID),
    ["off.event", "on.event"],
  );
});

test("anything other than a literal true leaves a definition disabled", () => {
  const subject = createCatalog(catalog({
    definitions: [definition({ enabled: "true" })],
  }));

  assert.equal(subject.getDefinition("sample.event").enabled, false);
  assert.deepEqual(subject.listDefinitions(), []);
});

test("listing is sorted by definitionID, so a catalog reorder cannot change runtime order", () => {
  const subject = createCatalog(catalog({
    definitions: [
      definition({ definitionID: "zulu.event" }),
      definition({ definitionID: "alpha.event" }),
      definition({ definitionID: "mike.event" }),
    ],
  }));

  assert.deepEqual(
    subject.listDefinitions().map((entry) => entry.definitionID),
    ["alpha.event", "mike.event", "zulu.event"],
  );
});

test("a schemaVersion of zero is refused, because an unversioned catalog cannot be migrated", () => {
  assert.throws(
    () => createCatalog(catalog({ schemaVersion: 0 })),
    /catalog\.schemaVersion must be a positive integer/,
  );
  assert.throws(
    () => createCatalog(catalog({ schemaVersion: -1 })),
    /catalog\.schemaVersion must be a positive integer/,
  );
  assert.throws(
    () => createCatalog(catalog({ schemaVersion: "one" })),
    /catalog\.schemaVersion must be a positive integer/,
  );
});

test("an empty catalog is refused rather than shipping a live-event system with nothing in it", () => {
  assert.throws(
    () => createCatalog({ schemaVersion: 1, definitions: [] }),
    /catalog must contain at least one valid definition/,
  );
  assert.throws(() => createCatalog(), /catalog must contain at least one valid definition/);
});

test("two definitions sharing an ID are refused, and the error names the ID", () => {
  assert.throws(
    () => createCatalog(catalog({
      definitions: [definition(), definition({ name: "Second" })],
    })),
    /duplicate definitionID: sample\.event/,
  );
});

test("an unsupported eventType is refused and the error names the offending index", () => {
  // The index is the only thing that gets an author back to the right entry in
  // a hand-written JSON array, so it is worth pinning.
  assert.throws(
    () => createCatalog(catalog({
      definitions: [
        definition({ definitionID: "good.event" }),
        definition({ definitionID: "bad.event", eventType: "space_kraken" }),
      ],
    })),
    /definition\[1\]\.eventType is unsupported: space_kraken/,
  );
});

test("a missing eventType is reported as empty rather than as the word undefined", () => {
  assert.throws(
    () => createCatalog(catalog({
      definitions: [definition({ eventType: undefined })],
    })),
    /definition\[0\]\.eventType is unsupported: <empty>/,
  );
});

test("an eventType is matched case-insensitively and stored lowercase", () => {
  const subject = createCatalog(catalog({
    definitions: [definition({ eventType: "  NOOP  " })],
  }));

  assert.equal(subject.getDefinition("sample.event").eventType, "noop");
});

test("every validation failure in a catalog is collected, not just the first", () => {
  let thrown = null;
  try {
    createCatalog({
      schemaVersion: 0,
      definitions: [definition({ definitionID: "BAD", eventType: "nope", revision: 0, name: "" })],
    });
  } catch (error) {
    thrown = error;
  }

  assert.ok(thrown instanceof Error);
  assert.ok(Array.isArray(thrown.validationErrors));
  assert.equal(thrown.validationErrors.length, 6);
  assert.match(thrown.message, /^Invalid live-event catalog:/);
});

test("a definitionID must be lowercase and at least two characters long", () => {
  // ID_PATTERN is /^[a-z][a-z0-9_.-]{1,63}$/ - a leading lowercase letter plus
  // one to sixty-three more, which makes a single character too short.
  const refused = ["A", "Alpha", "a", "1abc", "_abc", "a b", "a!", "", "  "];
  for (const definitionID of refused) {
    const result = validateDefinition(definition({ definitionID }));
    assert.equal(result.success, false, `expected ${JSON.stringify(definitionID)} to be refused`);
    assert.ok(result.errors.some((message) => message.includes("definitionID")));
  }
});

test("a definitionID of sixty-four characters is accepted and sixty-five is not", () => {
  const atLimit = `a${"b".repeat(63)}`;
  const overLimit = `a${"b".repeat(64)}`;
  assert.equal(atLimit.length, 64);
  assert.equal(overLimit.length, 65);

  assert.equal(validateDefinition(definition({ definitionID: atLimit })).success, true);

  const tooLong = validateDefinition(definition({ definitionID: overLimit }));
  assert.equal(tooLong.success, false);
  assert.ok(tooLong.errors.some((message) => message.includes("definitionID")));
});

test("digits, dots, dashes and underscores are all legal inside a definitionID", () => {
  const result = validateDefinition(definition({ definitionID: "a0._-z" }));
  assert.equal(result.success, true);
  assert.equal(result.definition.definitionID, "a0._-z");
});

test("a revision must be a positive integer, so an unversioned definition cannot ship", () => {
  for (const revision of [0, -1, "abc", undefined, 0.5]) {
    const result = validateDefinition(definition({ revision }));
    assert.equal(result.success, false, `expected revision ${revision} to be refused`);
    assert.ok(result.errors.some((message) => message.includes("revision must be a positive integer")));
  }
  assert.equal(validateDefinition(definition({ revision: 2.9 })).definition.revision, 2);
});

test("a definition with no name is refused, because operators read the name in tooling", () => {
  const result = validateDefinition(definition({ name: "   " }), 4);
  assert.equal(result.success, false);
  assert.deepEqual(result.errors, ["definition[4].name is required"]);
});

test("a negative lifecycle duration is refused and the error names the offending field", () => {
  const result = validateDefinition(definition({
    lifecycle: { windUpMs: 1000, cooldownMs: -1 },
  }));

  assert.equal(result.success, false);
  assert.deepEqual(result.errors, ["definition[0].lifecycle.cooldownMs must be non-negative"]);
});

test("a non-numeric lifecycle value is refused too", () => {
  const result = validateDefinition(definition({ lifecycle: { windUpMs: "soon" } }));
  assert.equal(result.success, false);
  assert.match(result.errors[0], /lifecycle\.windUpMs must be non-negative/);
});

test("a validated definition is frozen, along with its lifecycle, limits and discovery blocks", () => {
  const result = validateDefinition(definition({
    lifecycle: { windUpMs: 10 },
    limits: { maxConcurrent: 2 },
    discovery: { radiusKm: 5 },
  }));

  assert.equal(result.success, true);
  const built = result.definition;
  assert.ok(Object.isFrozen(built));
  assert.ok(Object.isFrozen(built.lifecycle));
  assert.ok(Object.isFrozen(built.limits));
  assert.ok(Object.isFrozen(built.discovery));
  assert.throws(() => {
    "use strict";
    built.revision = 99;
  }, TypeError);
});

test("lifecycle, limits and discovery default to empty objects when the author omits them", () => {
  const built = validateDefinition(definition()).definition;

  assert.deepEqual(built.lifecycle, {});
  assert.deepEqual(built.limits, {});
  assert.deepEqual(built.discovery, {});
});

test("a validated definition is a copy, so mutating the source JSON afterwards cannot leak in", () => {
  const source = definition({ limits: { maxConcurrent: 2 } });
  const built = validateDefinition(source).definition;

  source.name = "Renamed";
  source.limits.maxConcurrent = 999;

  assert.equal(built.name, "Sample Event");
  assert.equal(built.limits.maxConcurrent, 2);
});

test("a built catalog is frozen, so a caller cannot swap out its lookup methods", () => {
  const subject = createCatalog(catalog());
  assert.ok(Object.isFrozen(subject));
});

test("sourceRevision defaults to one when the raw catalog does not declare it", () => {
  assert.equal(createCatalog(catalog()).sourceRevision, 1);
  assert.equal(createCatalog(catalog({ sourceRevision: 0 })).sourceRevision, 1);
  assert.equal(createCatalog(catalog({ sourceRevision: 12 })).sourceRevision, 12);
});

test("a definitions field that is not an array is treated as absent, not as a crash", () => {
  assert.throws(
    () => createCatalog({ schemaVersion: 1, definitions: { first: definition() } }),
    /catalog must contain at least one valid definition/,
  );
});
