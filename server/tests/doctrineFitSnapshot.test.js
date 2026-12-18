"use strict";

// "The same fits fly the same ships" as a test rather than a claim about how
// careful somebody was.
//
// `npcDoctrineFitIntegrity.test.js` beside this file proves every doctrine is a
// **legal** fit, and legal is not the guarantee a refactor needs -- a fit can
// change completely while staying legal. This one holds a committed baseline of
// what every doctrine actually flies and fails when a ship moves without the
// baseline being re-blessed.
//
// What "changed" means is deliberately narrow: hull, modules and their slots,
// ammo and which modules it loads into, drones, defence flights and the pilot's
// derived skills. A metadata field appearing or disappearing is reported and
// does not fail, because a doctrine gaining a `heritage` key is not a doctrine
// flying a different ship.
//
// Re-blessing is `node tools/doctrine-fit/snapshotDoctrineFits.js --bless
// --reason "<why>"`, and the reason is required -- see the header of that file
// for why the update path is shaped the way it is.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const toolPath = path.join(repoRoot, "tools", "doctrine-fit");

const {
  BASELINE_PATH,
  buildCurrentSnapshot,
  readBaseline,
} = require(path.join(toolPath, "doctrineFitBaseline"));
const {
  describeDiff,
  diffSnapshots,
  normalizeDoctrineFit,
} = require(path.join(toolPath, "normalizeDoctrineFit"));

const blessCommand =
  'node tools/doctrine-fit/snapshotDoctrineFits.js --bless --reason "<why>"';

test("every doctrine flies the ship the baseline recorded", { skip }, () => {
  const baseline = readBaseline();
  assert.ok(
    baseline,
    `no fit baseline at ${BASELINE_PATH}. Take one with: ${blessCommand}`,
  );

  const current = buildCurrentSnapshot();
  assert.ok(current.available, `reference data went away mid-test: ${current.reason}`);
  assert.equal(
    current.duplicates.length,
    0,
    `doctrine IDs authored twice, so the baseline cannot key on them:\n  ` +
      current.duplicates.join("\n  "),
  );
  assert.ok(
    Object.keys(current.fits).length > 0,
    "no doctrines were built -- this test would pass vacuously",
  );

  const diff = diffSnapshots(baseline, current);
  assert.equal(
    diff.fitChanged,
    false,
    `${diff.changed.length} doctrine(s) changed ship, ${diff.added.length} appeared, ` +
      `${diff.removed.length} vanished:\n${describeDiff(diff)}\n\n` +
      `If every one of those is deliberate, re-bless the baseline:\n  ${blessCommand}`,
  );
});

// The baseline is only worth anything if the normal form ignores what it claims
// to ignore. Without this, a normalizer that quietly compared whole doctrine
// objects would pass the test above on an unchanged tree and cry wolf on every
// refactor afterwards -- which is the failure mode that gets a fixture deleted.
test("the normal form ignores key order, quantity spelling and metadata", () => {
  const spelledOut = normalizeDoctrineFit({
    doctrineID: "probe",
    shipTypeID: 621,
    hullName: "Caracal",
    modules: [
      { typeID: 2404, quantity: 1 },
      { typeID: 2404, quantity: 1 },
      { typeID: 2404, quantity: 1 },
    ],
    charges: [{ typeID: 209, quantityPerModule: 100, moduleTypeIDs: [2404] }],
    droneBay: [],
    defenseFlights: [],
    pilotSkills: [{ typeID: 3319, level: 4, name: "Caldari Cruiser" }],
    bounty: 12000,
  });
  const collapsed = normalizeDoctrineFit({
    // Same ship: one row of three rather than three rows of one, the fields in
    // a different order, an extra metadata key, and skill provenance recorded.
    weight: 3,
    pilotSkills: [{ typeID: 3319, level: 4, sources: ["role:escort"] }],
    charges: [{ typeID: 209, quantity: 100, moduleTypeID: 2404 }],
    modules: [{ typeID: 2404, quantity: 3 }],
    hullName: "Caracal",
    shipTypeID: 621,
    doctrineID: "probe",
    bounty: 12000,
  });

  assert.deepEqual(collapsed.modules, spelledOut.modules);
  assert.deepEqual(collapsed.charges, spelledOut.charges);
  assert.deepEqual(collapsed.pilotSkills, spelledOut.pilotSkills);
  assert.equal(collapsed.hullName, spelledOut.hullName);
  // The one difference, and it is in the bucket that does not fail a build.
  assert.deepEqual(spelledOut.metadataKeys, ["bounty"]);
  assert.deepEqual(collapsed.metadataKeys, ["bounty", "weight"]);
});

test("a changed ship is a failure and a changed metadata key is not", () => {
  const before = {
    fits: {
      alpha: normalizeDoctrineFit({
        doctrineID: "alpha",
        shipTypeID: 621,
        modules: [{ typeID: 2404, quantity: 3 }],
      }),
      beta: normalizeDoctrineFit({
        doctrineID: "beta",
        shipTypeID: 622,
        modules: [{ typeID: 2404, quantity: 3 }],
      }),
    },
  };
  const after = {
    fits: {
      // Same ship, one new field beside it.
      alpha: normalizeDoctrineFit({
        doctrineID: "alpha",
        shipTypeID: 621,
        modules: [{ typeID: 2404, quantity: 3 }],
        heritage: "caldari",
      }),
      // A fourth launcher. Still a legal fit, and not the same ship.
      beta: normalizeDoctrineFit({
        doctrineID: "beta",
        shipTypeID: 622,
        modules: [{ typeID: 2404, quantity: 4 }],
      }),
    },
  };

  const diff = diffSnapshots(before, after);
  assert.equal(diff.fitChanged, true);
  assert.deepEqual(diff.changed.map((entry) => entry.doctrineID), ["beta"]);
  assert.deepEqual(diff.metadataOnly.map((entry) => entry.doctrineID), ["alpha"]);
  assert.deepEqual(diff.metadataOnly[0].addedKeys, ["heritage"]);

  // And the metadata drift on its own does not fail anything.
  const metadataOnly = diffSnapshots(
    { fits: { alpha: before.fits.alpha } },
    { fits: { alpha: after.fits.alpha } },
  );
  assert.equal(metadataOnly.fitChanged, false);
  assert.equal(metadataOnly.metadataOnly.length, 1);
});
