"use strict";

// The last hole in the NPC hold ceiling, closed at the point it is made.
//
// `resolveNpcAvailableVolumeM3` caps an NPC cycle at its hull's real capacity,
// except for one case: a hull whose capacity resolves to zero -- no
// `generalMiningHoldCapacity`, no `cargoCapacity`, no fleet hangar, no registry
// `capacity` -- falls back to an infinite hold and mines the way every NPC did
// before the ceiling landed. Clamping that unknown to zero stops the miner dead,
// and picking a number is a number somebody typed, so neither is the fix.
//
// The fix is that the gap stops being invisible. This sweep runs every
// mining-capable doctrine in the registry through the exact resolution chain the
// cycle uses, and a hull that cannot answer becomes a failing test at the moment
// somebody authors it rather than a silent overfill in flight.
//
// Fast lane: capacity is a dogma attribute, so the item types, dogma and skills
// have to be linked in, but no scene is built.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const audit = require(path.join(
  repoRoot,
  "server/src/services/mining/miningHullCapacityAudit",
));

test("every mining hull in the registry resolves a hold", { skip }, () => {
  const result = audit.auditMiningHullCapacities();
  assert.ok(
    result.miningCapable > 0,
    `the registry should contain mining doctrines, found ${result.miningCapable} of ${result.checked}`,
  );
  assert.deepEqual(
    result.unresolved,
    [],
    "these mining doctrines fly a hull with no resolvable cargo capacity, so their " +
    "miners mine without a ceiling:\n" +
    result.unresolved
      .map((row) => `  ${row.catalog}/${row.doctrineID} hull ${row.shipTypeID}`)
      .join("\n"),
  );
});

test("the sweep catches a hull that cannot answer", { skip }, () => {
  // Type 0 resolves to nothing anywhere in the chain, which is exactly the shape
  // of the gap. Without this case a sweep that silently matched nothing would
  // pass forever.
  const result = audit.auditMiningHullCapacities({
    doctrines: [
      {
        catalog: "test",
        doctrine: {
          doctrineID: "hull_with_no_capacity",
          shipTypeID: 0,
          role: "miner",
          modules: [],
          pilotSkills: [],
        },
      },
    ],
  });
  assert.equal(result.miningCapable, 1);
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].doctrineID, "hull_with_no_capacity");
});

test("a combat doctrine is not swept and a fitted mining laser is", { skip }, () => {
  const doctrines = audit.listRegistryDoctrines();
  assert.ok(doctrines.length > 500, `expected the whole registry, got ${doctrines.length}`);

  const miners = doctrines.filter(({ doctrine }) => (
    String(doctrine.role || "") === "miner"
  ));
  assert.ok(miners.length > 0, "the registry should carry miner doctrines");
  for (const { doctrine } of miners) {
    assert.equal(
      audit.isMiningCapableDoctrine(doctrine, []),
      true,
      `${doctrine.doctrineID} declares role miner and must be swept`,
    );
  }

  // A doctrine with no mining role, no mining profile and no mining module is
  // out of scope: sweeping every combat hull would turn this into a slow test
  // that proves nothing about mining.
  assert.equal(
    audit.isMiningCapableDoctrine(
      { doctrineID: "some_frigate", role: "tackle", modules: [] },
      [],
    ),
    false,
  );
});
