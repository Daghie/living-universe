"use strict";

// The gate in front of the manufacturing planner.
//
// Enforcement is off by default, because switching it on is a live behaviour
// change: production that succeeds today starts refusing. These cases pin both
// sides of the switch, and they pass stations with an explicit corporationID so
// nothing has to read the static universe -- fast lane.

require("./helpers/testEnv")({ blueprintOwnershipEnforced: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const industry = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingEconomyIndustry",
));
const config = require(path.join(repoRoot, "server/src/config"));

const { corporationMayManufacture } = industry._testing;

const HYASYODA = { stationID: 60000430, corporationID: 1000005 };
const REPUBLIC_FLEET = { stationID: 60004744, corporationID: 1000051 };
const UNDESCRIBED = { stationID: 60003760, corporationID: 1000045 };

// #296 (owner decision 3, 7 Oct 2026): the Bantam is flown by no Caldari pilot, so its original left the lists; the Kestrel (Caldari police) stands in.
const BANTAM = { typeID: 602, name: "Kestrel" };
const RIFTER = { typeID: 587, name: "Rifter" };
const BOUNDARY = { typeID: 5955, name: "100MN Monopropellant Enduring Afterburner" };
const TECH_TWO = { typeID: 2048, name: "Damage Control II" };

test("the enforcement gate reads the config entry", () => {
  assert.equal(config.livingEconomyBlueprintOwnershipEnforced, true);
  assert.equal(industry.getBlueprintAuthorityMetrics().enforced, true);
});

test("a corporation builds what it owns and refuses what it does not", () => {
  assert.equal(corporationMayManufacture(HYASYODA, BANTAM), true);
  assert.equal(corporationMayManufacture(HYASYODA, RIFTER), false);
  assert.equal(corporationMayManufacture(REPUBLIC_FLEET, RIFTER), true);
});

test("a boundary type is refused even to a corporation nobody described", () => {
  assert.equal(corporationMayManufacture(UNDESCRIBED, BOUNDARY), false);
});

// The rule that keeps 94% of the economy running. A corporation outside the
// library, and a tech II product no corporation holds an original of, are both
// cases the authority has no opinion on.
test("silence from the authority is not a refusal", () => {
  assert.equal(corporationMayManufacture(UNDESCRIBED, RIFTER), true);
  assert.equal(corporationMayManufacture(HYASYODA, TECH_TWO), true);
});

test("refusals are counted so a full scan does not flood the log", () => {
  const before = industry.getBlueprintAuthorityMetrics();
  corporationMayManufacture(HYASYODA, RIFTER);
  corporationMayManufacture(UNDESCRIBED, BOUNDARY);
  const after = industry.getBlueprintAuthorityMetrics();

  assert.equal(after.refusedNotTheOwner, before.refusedNotTheOwner + 1);
  assert.equal(after.refusedBoundaryType, before.refusedBoundaryType + 1);
});
