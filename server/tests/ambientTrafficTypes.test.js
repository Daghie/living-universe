"use strict";

// The two hand-typed type IDs in `ambientTraffic/`, held to the same standard
// as the governance directory beside it.
//
// Every hull, module, charge and drone under `npc/governance/` is authored by
// name, because `validateDoctrine` proves a fit is legal and never that it is
// the fit you meant. These two cannot join that rule: they are unpublished SDE
// entity types, and `itemTypeIDByName` refuses an unpublished row on purpose.
// So they get the other half of the guarantee -- the number has to still be the
// item the constant claims -- which is what `checkTypeConstantNames` is for.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const {
  checkTypeConstantNames,
} = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/doctrineAuthoring",
));
const {
  AMBIENT_TRAFFIC_TYPES,
  AMBIENT_TRAFFIC_TYPE_NAMES,
} = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/ambientTrafficNpcCatalog",
));

test("the ambient convoy's two type IDs are the items they claim", { skip }, () => {
  const problems = checkTypeConstantNames(AMBIENT_TRAFFIC_TYPES, AMBIENT_TRAFFIC_TYPE_NAMES);
  assert.deepEqual(
    problems,
    [],
    `ambient traffic type constants that do not describe their item:\n${problems
      .map((entry) => `  ${entry.constantName} = ${entry.typeID} is "${entry.actualName}"`)
      .join("\n")}`,
  );
});

test("every pinned name is a constant, and every constant is pinned", { skip }, () => {
  // A pin nothing points at is a pin that has silently stopped checking
  // anything, which is the failure mode of an override map.
  assert.deepEqual(
    Object.keys(AMBIENT_TRAFFIC_TYPE_NAMES).sort(),
    Object.keys(AMBIENT_TRAFFIC_TYPES).sort(),
  );
});
