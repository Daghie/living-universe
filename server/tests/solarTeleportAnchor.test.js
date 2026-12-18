"use strict";

// Landing somewhere in particular, rather than at the system's first stargate.
//
// `/solar` built its spawn state from the system alone, which resolves to
// `stargates[0]` every time. That is the right answer for "put me in that
// system" and the wrong one for "put me where that mining wing is working": a
// belt is routinely hundreds of thousands of kilometres from the first gate, so
// the panel's "teleport me to this fleet" was indistinguishable from teleporting
// to a fixed starting point, however current the system it sent was.
//
// The anchor is an opinion about where in the system to arrive. An anchor that
// is not there is not an error -- the wing has moved on, which is what a mining
// wing does -- so the jump falls back to the system spawn rather than refusing
// and costing the trip.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const world = require("./helpers/referenceData").linkWorldData();
const transitions = require(path.join(repoRoot, "server/src/space/transitions"));
const worldData = require(path.join(repoRoot, "server/src/space/worldData"));

const { buildSolarSystemAnchorSpawnState, buildSolarSystemSpawnState } = transitions;

const MAURASI = 30_000_140;

const worldUnavailable = world.available
  ? false
  : (world.reason || "the static universe is not linked in");

function magnitude(vector) {
  return Math.sqrt((vector.x ** 2) + (vector.y ** 2) + (vector.z ** 2));
}

function distance(left, right) {
  return magnitude({ x: left.x - right.x, y: left.y - right.y, z: left.z - right.z });
}

test("an asteroid belt is a place you can be put", { skip: worldUnavailable }, () => {
  const belt = worldData.getAsteroidBeltsForSystem(MAURASI)[0];
  assert.ok(belt, "Maurasi has no belts to aim at");

  const spawn = buildSolarSystemAnchorSpawnState(MAURASI, belt.itemID);
  assert.ok(spawn, "a real belt in a real system did not resolve");
  assert.equal(Number(spawn.anchorID), Number(belt.itemID));

  // Beside it, not inside it. The floor is the same 5 km clearance the system
  // spawn gives a station, so arriving cannot put a hull in the rocks.
  const gap = distance(spawn.position, belt.position);
  assert.ok(gap >= 5_000, `landed ${Math.round(gap)} m from the belt centre`);
});

test("the belt is somewhere the default spawn would never have put you",
  { skip: worldUnavailable }, () => {
    // The point of the whole change, asserted as a distance: if these two landed
    // in the same place there would be nothing to fix.
    const belt = worldData.getAsteroidBeltsForSystem(MAURASI)[0];
    const atBelt = buildSolarSystemAnchorSpawnState(MAURASI, belt.itemID);
    const atDefault = buildSolarSystemSpawnState(MAURASI);

    assert.notEqual(Number(atBelt.anchorID), Number(atDefault.anchorID));
    assert.ok(
      distance(atBelt.position, atDefault.position) > 1_000_000,
      "the belt and the default gate are less than 1,000 km apart",
    );
  });

test("a station and a stargate are anchors too", { skip: worldUnavailable }, () => {
  // Not belt-specific by design: a duty anchor is a belt today, and the
  // generated ice and moon sites are celestials.
  const station = worldData.getStationsForSystem(MAURASI)[0];
  const gate = worldData.getStargatesForSystem(MAURASI)[0];

  assert.equal(
    Number(buildSolarSystemAnchorSpawnState(MAURASI, station.stationID).anchorID),
    Number(station.stationID),
  );
  assert.equal(
    Number(buildSolarSystemAnchorSpawnState(MAURASI, gate.itemID).anchorID),
    Number(gate.itemID),
  );
});

test("an anchor in another system is refused rather than approximated",
  { skip: worldUnavailable }, () => {
    // The caller falls back to the system spawn on null. Answering with a
    // position anyway would put somebody at a belt-shaped guess.
    const elsewhere = worldData.getAsteroidBeltsForSystem(30_000_144)[0];
    assert.ok(elsewhere, "Perimeter has no belts to borrow");
    assert.equal(buildSolarSystemAnchorSpawnState(MAURASI, elsewhere.itemID), null);
  });

test("nothing, zero and an unknown ID all resolve to no opinion",
  { skip: worldUnavailable }, () => {
    assert.equal(buildSolarSystemAnchorSpawnState(MAURASI, 0), null);
    assert.equal(buildSolarSystemAnchorSpawnState(MAURASI, null), null);
    assert.equal(buildSolarSystemAnchorSpawnState(MAURASI, "not a number"), null);
    assert.equal(buildSolarSystemAnchorSpawnState(MAURASI, 999_999_999), null);
  });

test("an anchor in a system that does not exist is refused", { skip: worldUnavailable }, () => {
  assert.equal(buildSolarSystemAnchorSpawnState(1, 40_008_922), null);
});
