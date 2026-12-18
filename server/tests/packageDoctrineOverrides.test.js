"use strict";

// Our corrections to the imported doctrine authority.
//
// The point of the override layer is that a newer candidate of
// `authority/current-doctrine-authority-v2.json` is a file swap that cannot
// silently revert a fix. What makes that true is not the layer itself but this
// file: `applyPackageOverrides` skips a correction whose precondition no longer
// holds rather than throwing, so the world keeps booting, and the skip is red
// **here** instead of being discovered when somebody notices a police frigate
// with no web again.
//
// So the first test below is the load-bearing one, and it is deliberately
// unhelpful about *why* a correction stopped applying: the reason string comes
// out of the correction's own `expect`, which is where the knowledge is.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const governancePath = path.join(repoRoot, "server", "src", "space", "npc", "governance");

const catalog = require(path.join(governancePath, "packageDoctrineCatalog"));
const overrides = require(path.join(governancePath, "packageDoctrineOverrides"));

// Seven fits gain a web, three keep their fit and lose the claim, and one is
// re-hulled -- and the re-hulled one is also one of the seven, so eleven
// corrections touch eleven records across ten package ids.
// The frozen drone update adds 46 declared corrections; 11 tackler variants
// inherit those bays from their corrected package parents.
const EXPECTED_CORRECTIONS = 57;

const WEBBED_PACKAGE_IDS = Object.freeze([
  "police-caldari-anti-pirate-response-entry",
  "police-caldari-anti-pirate-response-competent",
  "police-caldari-anti-pirate-response-experienced",
  "police-caldari-anti-pirate-response-specialist",
  "police-minmatar-anti-pirate-response-competent",
  "police-minmatar-anti-pirate-response-experienced",
  "police-minmatar-anti-pirate-response-specialist",
]);

// The three entry frigates that physically cannot carry one: a Rifter fills
// three of three mids, a Punisher two of two, and an Incursus is 8 CPU over.
const POINT_ONLY_PACKAGE_IDS = Object.freeze([
  "police-minmatar-anti-pirate-response-entry",
  "police-gallente-anti-pirate-response-entry",
  "police-amarr-anti-pirate-response-entry",
]);

const RE_HULLED_PACKAGE_ID = "police-caldari-anti-pirate-response-entry";

function doctrinesByPackageID() {
  return new Map(catalog.getPackageDoctrines().map((entry) => [entry.packageID, entry]));
}

test("every declared correction still applies to the authority file", { skip }, () => {
  catalog.getPackageDoctrines();
  const report = catalog.getOverrideReport();
  assert.ok(report, "the catalog built without running the override layer at all");
  assert.equal(report.declared, EXPECTED_CORRECTIONS);
  assert.deepEqual(
    report.skipped,
    [],
    "a correction no longer applies to the authority file. If the swap fixed it " +
      "upstream, delete the correction from packageDoctrineOverrides.js; if it " +
      "changed the record some other way, somebody has to look:\n  " +
      report.skipped.map((entry) => `${entry.packageID}: ${entry.reason}`).join("\n  "),
  );
  assert.equal(report.applied.length, EXPECTED_CORRECTIONS);
});

test("the seven tackle fits that promise a web carry one", { skip }, () => {
  const byPackageID = doctrinesByPackageID();
  for (const packageID of WEBBED_PACKAGE_IDS) {
    const doctrine = byPackageID.get(packageID);
    assert.ok(doctrine, `${packageID} is not in the catalog`);
    const webs = doctrine.modules.filter((entry) => entry.typeID === overrides.STASIS_WEBIFIER.typeID);
    assert.equal(webs.length, 1, `${packageID} carries ${webs.length} webs`);
    // In a mid slot, and only one of them, because a web in a high is a
    // correction that fitted itself somewhere the hull does not have.
    assert.deepEqual(webs[0].flagIDs.filter((flagID) => flagID >= 19 && flagID <= 26), webs[0].flagIDs);
    assert.ok(
      doctrine.gameplayNotes.includes(overrides.WEB_NOTE),
      `${packageID} was given a web and no longer promises one`,
    );
  }
});

test("the three entry frigates that cannot carry a web no longer promise one", { skip }, () => {
  const byPackageID = doctrinesByPackageID();
  for (const packageID of POINT_ONLY_PACKAGE_IDS) {
    const doctrine = byPackageID.get(packageID);
    assert.ok(doctrine, `${packageID} is not in the catalog`);
    assert.ok(
      !doctrine.gameplayNotes.includes(overrides.WEB_NOTE),
      `${packageID} still promises a web`,
    );
    assert.ok(
      doctrine.gameplayNotes.includes(overrides.POINT_ONLY_NOTE),
      `${packageID} lost the web claim and did not gain the point one`,
    );
    // The fit itself is untouched, which is the whole reason this correction is
    // to the note rather than to the mids.
    assert.equal(
      doctrine.modules.filter((entry) => entry.typeID === overrides.STASIS_WEBIFIER.typeID).length,
      0,
    );
  }
});

test("the Caldari entry tackle hull can launch what its note claims", { skip }, () => {
  const doctrine = doctrinesByPackageID().get(RE_HULLED_PACKAGE_ID);
  assert.ok(doctrine, `${RE_HULLED_PACKAGE_ID} is not in the catalog`);
  assert.equal(doctrine.hullName, "Kestrel");
  // The finding was "the note claims missiles and the fit mounts hybrids". A
  // Merlin has no launcher hardpoints at all, so this asserts the fix landed on
  // the hull rather than on the guns.
  const launchers = doctrine.modules.filter((entry) => /Missile Launcher/i.test(entry.name));
  assert.equal(launchers.length, 1);
  assert.equal(launchers[0].quantity, 4);
  assert.equal(
    doctrine.modules.filter((entry) => /Railgun/i.test(entry.name)).length,
    0,
  );
  // Its pilot was trained for turrets and now is not.
  const skillNames = new Set(doctrine.pilotSkills.map((entry) => entry.name || entry.skillName));
  assert.ok(!skillNames.has("Small Hybrid Turret"), "the pilot still trains hybrid turrets");
});

test("applying the overrides does not mutate the records handed in", { skip }, () => {
  const authority = require(catalog.AUTHORITY_PATH);
  const before = JSON.stringify(
    authority.records.find((record) => record.id === RE_HULLED_PACKAGE_ID),
  );
  const returned = overrides.applyPackageOverrides(authority.records);
  const after = JSON.stringify(
    authority.records.find((record) => record.id === RE_HULLED_PACKAGE_ID),
  );
  // The authority JSON is shared through the require cache with everything else
  // that reads it, so a correction that edited in place would re-apply itself on
  // every call and leak into readers that never asked for it.
  assert.equal(after, before, "applyPackageOverrides edited the authority records in place");
  assert.notEqual(returned, authority.records);
});

test("a correction whose precondition fails is skipped, not applied", { skip }, () => {
  // The Merlin correction refuses a record that is not a Merlin. Feeding it the
  // hull it produces is the cheapest proof that `expect` is reachable -- without
  // it, a precondition that always returned null would pass every test above.
  const authority = require(catalog.AUTHORITY_PATH);
  const alreadyCorrected = overrides.applyPackageOverrides(authority.records);
  overrides.applyPackageOverrides(alreadyCorrected);
  const report = overrides.getOverrideReport();
  assert.ok(
    report.skipped.length > 0,
    "re-applying the corrections to their own output changed nothing and reported nothing",
  );
  assert.ok(
    report.skipped.some((entry) => entry.packageID === RE_HULLED_PACKAGE_ID),
    "the re-hull correction applied twice",
  );
  // Leave the module's report describing the real build rather than this probe.
  overrides.applyPackageOverrides(authority.records);
});
