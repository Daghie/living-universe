"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHullClasses } = require("../src/_secondary/playerCorporations/centers/hullClasses");

// Type ID -> ship group name. The mining names are the ones eve.js uses
// (verified live, see the note in hullClasses.js), plus Mining Frigate.
const GROUPS = {
  1: "Mining Frigate", 2: "Expedition Frigate", 3: "Frigate", 4: "Mining Barge", 5: "Exhumer",
  6: "Industrial Command Ship", 7: "Capital Industrial Ship", 8: "Cruiser", 9: "Covert Ops", 10: "Battleship",
  11: "Industrial", 12: "Command Destroyer", 13: "Rookie Ship",
};
const { classOf } = createHullClasses({ groupNameOf: (typeID) => GROUPS[typeID] || null });
const miner = { careerRole: "miner" };
const fighter = { careerRole: "combat" };
const hull = (typeID, name) => ({ typeID, name });

test("requires groupNameOf", () => {
  assert.throws(() => createHullClasses({}), TypeError);
});

test("each mining group maps to its mining class", () => {
  const expected = [[1, "mining_frigate"], [2, "mining_frigate"], [3, "mining_frigate"], [4, "barge"], [5, "exhumer"], [6, "industrial_command"], [7, "industrial_command"]];
  for (const [typeID, hullClass] of expected) {
    assert.deepEqual(classOf(miner, hull(typeID)), { kind: "mining", hullClass, hullName: null }, GROUPS[typeID]);
  }
  assert.equal(classOf(miner, hull(4, "Retriever")).hullName, "Retriever");
});

test("combat pilots use the combat group table; covert ops count as a frigate", () => {
  assert.equal(classOf(fighter, hull(3)).hullClass, "frigate");
  assert.equal(classOf(fighter, hull(2)).hullClass, "frigate");
  assert.equal(classOf(fighter, hull(8)).hullClass, "cruiser");
  assert.equal(classOf(fighter, hull(10)).hullClass, "battleship");
  assert.equal(classOf(fighter, hull(12)).hullClass, "destroyer");
  assert.deepEqual(classOf(fighter, hull(9)), { kind: "combat", hullClass: "frigate", hullName: null });
  assert.equal(classOf(fighter, hull(4)), null, "a barge is not a combat hull");
});

test("explorers and salvagers (logistics) use the combat table (step 5)", () => {
  for (const careerRole of ["explorer", "logistics"]) {
    assert.deepEqual(classOf({ careerRole }, hull(3, "Heron")), { kind: "combat", hullClass: "frigate", hullName: "Heron" }, careerRole);
    assert.equal(classOf({ careerRole }, hull(9)).hullClass, "frigate", "covert ops count as a frigate");
    assert.equal(classOf({ careerRole }, hull(12)).hullClass, "destroyer");
    assert.equal(classOf({ careerRole }, hull(13)), null, "an unknown group has no class");
    assert.equal(classOf({ careerRole }, null), null);
  }
});

test("unknown group, no hull and other careers give null", () => {
  assert.equal(classOf(miner, hull(13)), null);
  assert.equal(classOf(miner, hull(11)), null);
  assert.equal(classOf(miner, hull(999)), null);
  assert.equal(classOf(miner, null), null);
  assert.equal(classOf(miner, { typeID: 0 }), null);
  assert.equal(classOf(fighter, hull(5)), null);
  for (const careerRole of ["hauler", "industrialist"]) {
    assert.equal(classOf({ careerRole }, hull(3)), null, careerRole);
  }
  const throwing = createHullClasses({ groupNameOf: () => { throw new Error("no registry"); } });
  assert.equal(throwing.classOf(miner, hull(1)), null);
});

test("mining destroyers: Pioneer, Pioneer Consortium Issue and Outrider class as mining frigates, for miners only", () => {
  // Group names from the server's itemTypes (2026-11-24).
  const groups = { 89240: "Destroyer", 89647: "Destroyer", 89649: "Command Destroyer", 89607: "Expedition Command Ship" };
  const real = createHullClasses({ groupNameOf: (typeID) => groups[typeID] || null });
  for (const typeID of [89240, 89647, 89649]) {
    assert.deepEqual(real.classOf(miner, hull(typeID, "Pioneer")), { kind: "mining", hullClass: "mining_frigate", hullName: "Pioneer" }, String(typeID));
  }
  assert.equal(real.classOf(miner, hull(89607)).hullClass, "industrial_command");
  // Combat pilots keep the combat table.
  assert.deepEqual(real.classOf(fighter, hull(89240)), { kind: "combat", hullClass: "destroyer", hullName: null });
  assert.equal(real.classOf(fighter, hull(89649)).hullClass, "destroyer");
});
