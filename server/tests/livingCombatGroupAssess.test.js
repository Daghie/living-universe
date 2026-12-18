"use strict";
// C1 measure (combat-w1): mass-only power, damage at assess time, unknown mass = class typical, fight iff own >= hostile.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGroupAssess, TYPICAL_MASS_BY_RANK } = require("../src/_secondary/livingCombatPilots/groupAssess");

const MERLIN = { typeID: 603, mass: 997_000 }, MUNINN = { typeID: 12015, mass: 11_000_000 };
const assess = createGroupAssess({ itemMass: id => ({ 603: 997_000, 12015: 11_000_000, 17619: 11_000_000 })[id],
  hullRank: id => ({ 603: 0, 12015: 2, 555: 4 })[id] ?? null });
const merlins = n => Array.from({ length: n }, () => ({ ...MERLIN }));

test("4 Merlins fight a Muninn; 2 Merlins leave", () => {
  assert.equal(assess.assess({ own: merlins(4), hostile: [MUNINN] }).verdict, "fight");
  const two = assess.assess({ own: merlins(2), hostile: [MUNINN] });
  assert.equal(two.verdict, "leave");
  assert.equal(two.n, 1);
  assert.ok(Math.abs(two.own - 2 * Math.sqrt(0.997)) < 1e-9);
});

test("2 Merlins plus a friendly wing of 3 on the grid fight the same Muninn", () => {
  assert.equal(assess.assess({ own: [...merlins(2), ...merlins(3)], hostile: [MUNINN] }).verdict, "fight");
});

test("T2 counts mass only: a hull is worth sqrt(mass/1e6), whatever its tech level", () => {
  const t1 = assess.hullPower({ typeID: 12015 }), t2 = assess.hullPower({ typeID: 17619 });
  assert.equal(t1, t2);
});

test("damage is read at assess time: max(structure, armor) damage scales the hull", () => {
  const full = assess.hullPower(MUNINN);
  assert.ok(Math.abs(assess.hullPower({ ...MUNINN, damage: 0.25, armorDamage: 0.5 }) - full * 0.5) < 1e-9);
  assert.equal(assess.hullPower({ ...MUNINN, damage: 1 }), 0);
});

test("unknown hostile mass counts as the typical mass of its hull class, never zero or unknown", () => {
  const bs = assess.hullPower({ typeID: 555 });
  assert.ok(Math.abs(bs - Math.sqrt(TYPICAL_MASS_BY_RANK[4] / 1e6)) < 1e-9);
  const nothing = assess.hullPower({});
  assert.ok(Math.abs(nothing - Math.sqrt(TYPICAL_MASS_BY_RANK[0] / 1e6)) < 1e-9, "no type at all: a frigate");
});

test("an empty hostile side is a fight; the per-type cache is per ship type, not per hull", () => {
  assert.equal(assess.assess({ own: merlins(1), hostile: [] }).verdict, "fight");
  const fresh = createGroupAssess({ itemMass: () => 1_000_000 });
  for (let i = 0; i < 500; i += 1) fresh.hullPower({ typeID: 603 });
  assert.equal(fresh._testing.basePowerSize(), 1);
});
