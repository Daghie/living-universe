"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const {
  createConfigContract,
  getDefaultConfigContract,
} = require(path.join(__dirname, "../scripts/lib/configContract"));

// The three verify scripts that used to carry their own copy of this could not be
// tested, because every copy reached the real schema and the real config by
// require. Both are seams now, so the contract itself gets covered here and the
// scripts only carry their pins.

const SCHEMA = [
  { key: "tunableMs", defaultValue: 1_000, minValue: 250, maxValue: 5_000 },
  { key: "unbounded", defaultValue: 7 },
  { key: "gateEnabled", defaultValue: false },
];

function contract(config = {}) {
  return createConfigContract({ schema: SCHEMA, config });
}

test("a key the schema does not declare fails rather than reading undefined", () => {
  assert.throws(
    () => contract().getSchemaDefault("neverShipped"),
    /neverShipped must exist in the xeve config schema/,
  );
});

test("getSchemaDefault reads the shipped default, not the live value", () => {
  const { getSchemaDefault } = contract({ tunableMs: 4_000 });
  assert.equal(getSchemaDefault("tunableMs"), 1_000);
  assert.equal(getSchemaDefault("gateEnabled"), false);
});

test("assertShippedDefault passes on the schema value and names the key when it moves", () => {
  const { assertShippedDefault } = contract();
  assertShippedDefault("tunableMs", 1_000);
  assert.throws(
    () => assertShippedDefault("tunableMs", 2_000),
    /tunableMs ships a different default than the port expects/,
  );
});

// The whole point of the split: tuning a setting away from its shipped default is
// legal and must not read as a port failure.
test("a tuned value inside the schema bounds passes", () => {
  const { readConfiguredNumber, assertShippedDefault } = contract({ tunableMs: 4_000 });
  assertShippedDefault("tunableMs", 1_000);
  assert.equal(readConfiguredNumber("tunableMs"), 4_000);
});

test("a value outside the schema bounds fails and says which bound", () => {
  assert.throws(
    () => contract({ tunableMs: 100 }).readConfiguredNumber("tunableMs"),
    /tunableMs is below its schema minimum 250, got 100/,
  );
  assert.throws(
    () => contract({ tunableMs: 9_000 }).readConfiguredNumber("tunableMs"),
    /tunableMs is above its schema maximum 5000, got 9000/,
  );
});

test("the bounds are checked only where the schema declares them", () => {
  const { readConfiguredNumber } = contract({ unbounded: -50_000 });
  assert.equal(readConfiguredNumber("unbounded"), -50_000);
});

test("a non-numeric value fails with what it actually got", () => {
  assert.throws(
    () => contract({ tunableMs: "soon" }).readConfiguredNumber("tunableMs"),
    /tunableMs must be a number, got soon/,
  );
  assert.throws(
    () => contract({}).readConfiguredNumber("tunableMs"),
    /tunableMs must be a number, got undefined/,
  );
});

test("the default contract is a memoized singleton over the real schema", () => {
  const first = getDefaultConfigContract();
  assert.equal(first, getDefaultConfigContract());
  // Reaching the real schema is the point -- this is the key the encounter-cap
  // divergence was about, so it is a live check that the shipped default exists.
  assert.equal(typeof first.getSchemaDefault("livingConflictMaxActiveEncounters"), "number");
});
