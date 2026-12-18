"use strict";
// C4 fight flying (combat-w2): roles per group, the group's one primary, hold-fire until the point, range by weapon,
// prop hysteresis. Pure unit tests over _secondary/livingCombatPilots/fightRoles (no scene, no reference data).
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createFightRoles, pickRoles, rangePlan, LONG_RANGE_METERS, HOLD_RELEASE_MS, PROP_TOGGLE_MS,
} = require("../src/_secondary/livingCombatPilots/fightRoles");

const KEY = "30002813:guard:500001";
const hull = (entityID, extra = {}) => ({ entityID, flightID: "living_flight_1", mass: 1_000_000, rank: 0, speed: 400,
  tackleFit: false, designated: false, repairer: false, ...extra });

function fixture() {
  const s = { clock: 1_000_000, alive: new Set(), logs: [] };
  s.fr = createFightRoles({ now: () => s.clock, isAlive: id => s.alive.has(id), log: fields => s.logs.push(fields) });
  s.join = (id, extra) => { s.alive.add(id); return s.fr.join(KEY, { itemID: id }, hull(id, extra)); };
  s.hostile = (id, power) => { s.alive.add(id); s.fr.noteCandidate(KEY, id, power); };
  return s;
}

test("roles: tackler is the designated tackle-fit hull, logistics repair, heavy battleship class and up, damage the rest", () => {
  const out = pickRoles([
    hull(1, { tackleFit: true, designated: true, mass: 900_000 }),
    hull(2, { repairer: true, rank: 2 }),
    hull(3, { rank: 4 }),
    hull(4, { rank: 5 }),
    hull(5),
    hull(6, { tackleFit: true, rank: 2 }),     // tackle-fit but not designated while the designated one lives
  ]);
  assert.equal(out.roles.get(1), "tackler");
  assert.equal(out.roles.get(2), "logistics");
  assert.equal(out.roles.get(3), "heavy");
  assert.equal(out.roles.get(4), "heavy");
  assert.equal(out.roles.get(5), "damage");
  assert.equal(out.roles.get(6), "damage");
  assert.deepEqual([...out.tacklerIDs], [1]);
});

test("roles: a dead designated tackler is replaced only by a tackle-fit hull of its wing; last survivor keeps tackling", () => {
  const wing = [hull(2, { tackleFit: true, mass: 1_500_000 }), hull(3, { tackleFit: true, mass: 1_200_000, speed: 300 }), hull(4)];
  const out = pickRoles(wing);
  assert.deepEqual([...out.tacklerIDs], [3], "smallest tackle-fit hull, never the plain hull 4");
  assert.equal(pickRoles([hull(4), hull(5, { rank: 2 })]).tacklerIDs.size, 0, "no tackle-fit hull left: nobody tackles");
  const alone = pickRoles([hull(7, { tackleFit: true })]);
  assert.deepEqual([...alone.tacklerIDs], [7], "the last survivor tackles");
  const two = pickRoles([hull(1, { tackleFit: true, designated: true, flightID: "a" }), hull(2, { tackleFit: true, designated: true, flightID: "b" })]);
  assert.deepEqual([...two.tacklerIDs].sort(), [1, 2], "one tackler per wing");
});

test("roles: a hull that both repairs and carries a point is a tackler first; a damage hull with a repairer module is logistics", () => {
  const out = pickRoles([hull(1, { tackleFit: true, designated: true, repairer: true }), hull(2, { repairer: true, rank: 4 })]);
  assert.equal(out.roles.get(1), "tackler");
  assert.equal(out.roles.get(2), "logistics");
});

test("range by weapon: long-range keeps distance (follow), short-range orbits at 0.75 x range (min 500 m), heavy holds range", () => {
  assert.deepEqual(rangePlan({ rangeMeters: 30_000, role: "damage" }), { mode: "follow", distanceMeters: 30_000 });
  assert.equal(LONG_RANGE_METERS, 20_000);
  assert.deepEqual(rangePlan({ rangeMeters: 20_000, role: "damage" }), { mode: "follow", distanceMeters: 20_000 });
  assert.deepEqual(rangePlan({ rangeMeters: 19_999, role: "damage" }), { mode: "orbit", distanceMeters: 19_999 });
  assert.deepEqual(rangePlan({ rangeMeters: 3_000, role: "damage" }), { mode: "orbit", distanceMeters: 3_000 });
  assert.deepEqual(rangePlan({ rangeMeters: 120, role: "damage" }), { mode: "orbit", distanceMeters: 500 });
  assert.deepEqual(rangePlan({ rangeMeters: 5_000, role: "heavy" }), { mode: "follow", distanceMeters: 5_000 }, "heavies never orbit");
  assert.deepEqual(rangePlan({ rangeMeters: 140_000, role: "heavy" }), { mode: "follow", distanceMeters: 100_000 }, "capped at 100 km");
  assert.equal(rangePlan({ rangeMeters: 0, role: "damage" }), null, "a fit that cannot answer keeps the caller's range");
  assert.deepEqual(rangePlan({ rangeMeters: 8_000, repRangeMeters: 10_000, role: "logistics" }), { mode: "follow", distanceMeters: 7_000 },
    "logistics keep 0.7 x rep range");
});

test("primary: the first hostile that tackles a friend, else the highest-power hostile; switches only on death, leaving, or a NEW tackler", () => {
  const s = fixture();
  s.join(1); s.join(2);
  s.hostile(90, 5); s.hostile(91, 9);
  assert.equal(s.fr.primaryOf(KEY), 91, "highest power when nobody tackled a friend");
  s.hostile(92, 20);
  assert.equal(s.fr.primaryOf(KEY), 91, "a stronger newcomer does not switch the primary");
  s.alive.add(90);
  s.fr.noteHit(KEY, { friendID: 1, attackerID: 90, tackles: true });
  assert.equal(s.fr.primaryOf(KEY), 90, "a new hostile that tackles a friend becomes the primary");
  s.fr.noteHit(KEY, { friendID: 2, attackerID: 91, tackles: true });
  assert.equal(s.fr.primaryOf(KEY), 90, "a second tackler does not take it from a primary that already tackled");
  s.alive.delete(90);                                    // died / left the grid
  assert.equal(s.fr.primaryOf(KEY), 91, "next: the other tackler");
  s.alive.delete(91);
  assert.equal(s.fr.primaryOf(KEY), 92, "then the highest power left");
  s.alive.delete(92);
  assert.equal(s.fr.primaryOf(KEY), 0);
});

test("primary: a hostile that killed a friend counts as tackling one", () => {
  const s = fixture();
  s.join(1); s.join(2);
  s.hostile(90, 30); s.hostile(91, 2);
  assert.equal(s.fr.primaryOf(KEY), 90);
  s.alive.delete(90);
  s.fr.noteHit(KEY, { friendID: 1, attackerID: 91, tackles: false });
  s.alive.delete(1);                                     // friend 1 dies under 91's fire
  assert.equal(s.fr.primaryOf(KEY), 91);
  s.fr.announce(2);
  const logs = s.logs.filter(l => l.to === "primary");
  assert.ok(logs.length >= 1 && logs.every(l => l.from === "engage"), "a primary change is logged as engage->primary");
});

test("work count: roles and primary are computed once per event, not per think", () => {
  const s = fixture();
  s.join(1, { tackleFit: true, designated: true }); s.join(2); s.join(3, { repairer: true });
  s.hostile(90, 4);
  s.fr.primaryOf(KEY);                                    // the first hostile is one event: computed here
  const base = { ...s.fr.counters };
  for (let think = 0; think < 500; think += 1) {
    for (const id of [1, 2, 3]) { s.fr.join(KEY, { itemID: id }, hull(id)); s.fr.primaryOf(KEY); s.fr.roleOf(id); s.fr.isTackler(id); }
    s.fr.noteCandidate(KEY, 90, 4);
    s.fr.holdFire(KEY, 2, 90, s.clock);
  }
  assert.equal(s.fr.counters.primary, base.primary, "no recompute while nothing changed");
  assert.equal(s.fr.counters.roles, base.roles, "no role recompute while nothing changed");
  s.hostile(91, 6);                                      // one new hostile = one event
  s.fr.primaryOf(KEY);
  assert.ok(s.fr.counters.primary - base.primary <= 1);
  s.alive.delete(1);                                     // tackler died = one roles event
  s.fr.isTackler(1); s.fr.primaryOf(KEY); s.fr.primaryOf(KEY);
  assert.ok(s.fr.counters.roles - base.roles <= 1);
});

test("hold fire: damage hulls wait for the point; released when the point is on, when shot by the target, with no tackler, or after 20 s", () => {
  const s = fixture();
  s.join(1, { tackleFit: true, designated: true }); s.join(2);
  s.hostile(90, 4);
  assert.equal(s.fr.holdFire(KEY, 2, 90, s.clock), true, "no point yet: hold");
  assert.equal(s.fr.holdFire(KEY, 1, 90, s.clock), false, "the tackler is not held by this flag (its own rule gates its guns)");
  s.fr.notePoint(KEY, 1, 90, true);
  assert.equal(s.fr.holdFire(KEY, 2, 90, s.clock), false, "point on: open");
  s.fr.notePoint(KEY, 1, 90, false);
  assert.equal(s.fr.holdFire(KEY, 2, 90, s.clock), true, "point lost: hold again");
  s.fr.noteHit(KEY, { friendID: 2, attackerID: 90, tackles: false });
  assert.equal(s.fr.holdFire(KEY, 2, 90, s.clock), false, "shot by the primary: open at once");

  const t = fixture();
  t.join(2); t.hostile(90, 4);
  assert.equal(t.fr.holdFire(KEY, 2, 90, t.clock), false, "no live tackle-fit hull in the group: open at once");

  const u = fixture();
  u.join(1, { tackleFit: true, designated: true }); u.join(2); u.hostile(90, 4);
  assert.equal(u.fr.holdFire(KEY, 2, 90, u.clock), true);
  u.clock += HOLD_RELEASE_MS - 1;
  assert.equal(u.fr.holdFire(KEY, 2, 90, u.clock), true, "still inside the 20 s");
  u.clock += 2;
  assert.equal(u.fr.holdFire(KEY, 2, 90, u.clock), false, "target cannot be pointed for 20 s: open");
  assert.equal(HOLD_RELEASE_MS, 20_000);
  u.alive.delete(1);                                      // tackler dies: roles event, no tackle-fit hull left
  assert.equal(u.fr.holdFire(KEY, 2, 90, u.clock), false);
});

test("prop hysteresis: at most one toggle per 10 s per hull over a 2 minute fight", () => {
  const s = fixture();
  s.join(2);
  let toggles = 0;
  let on = false;
  // A hull riding the band edge: the wanted state flips every second.
  for (let second = 0; second < 120; second += 1) {
    s.clock += 1_000;
    const want = second % 2 === 0;
    if (want !== on && s.fr.propAllowed(2, s.clock)) { on = want; toggles += 1; s.fr.propToggled(2, s.clock); }
  }
  assert.ok(toggles <= Math.ceil(120_000 / PROP_TOGGLE_MS), `toggles=${toggles}`);
  assert.equal(PROP_TOGGLE_MS, 10_000);
  const t = fixture();
  t.join(2);
  assert.equal(t.fr.propAllowed(2, t.clock), true, "the first toggle is free");
  t.fr.propToggled(2, t.clock);
  assert.equal(t.fr.propAllowed(2, t.clock + 9_999), false);
  assert.equal(t.fr.propAllowed(2, t.clock + 10_000), true);
});

test("logs: one [LivingPilot] engage->tackle|logi line per role assignment, none while nothing changes", () => {
  const s = fixture();
  s.join(1, { tackleFit: true, designated: true }); s.join(3, { repairer: true });
  s.hostile(90, 4);
  assert.equal(s.logs.length, 0, "computing roles writes nothing");
  for (let i = 0; i < 50; i += 1) { s.fr.join(KEY, { itemID: 1 }, hull(1, { tackleFit: true, designated: true })); s.fr.primaryOf(KEY);
    s.fr.announce(1); s.fr.announce(3); }
  const lines = s.logs.map(l => `${l.entityID}:${l.from}->${l.to}:${l.reason}:${l.extra && l.extra.target}`);
  assert.equal(lines.filter(l => l.startsWith("1:engage->tackle")).length, 1);
  assert.equal(lines.filter(l => l.startsWith("3:engage->logi")).length, 1);
  assert.equal(s.logs.filter(l => l.to === "primary").length, 1);
  assert.ok(s.logs.every(l => l.extra && "target" in l.extra || l.to === "logi"));
});

test("memory: groups drop when their system empties, and dead members leave the index (100 cycles leave nothing)", () => {
  const s = fixture();
  for (let cycle = 0; cycle < 100; cycle += 1) {
    const key = `${1000 + cycle}:guard:1`;
    s.alive.add(cycle * 10 + 1);
    s.fr.join(key, { itemID: cycle * 10 + 1 }, hull(cycle * 10 + 1));
    s.fr.noteCandidate(key, 99999, 3);
    s.fr.dropSystem(1000 + cycle);
  }
  assert.equal(s.fr.size(), 0);
  assert.equal(s.fr.memberCount(), 0);
  assert.equal(s.fr.roleOf(1), null);
});

test("roles on a GROWN wing (repair-ship, 4 and 5 hulls): the added logistics hull is never the tackler, even as the smallest and fastest", () => {
  const logi = hull(9, { mass: 900_000, speed: 600, repairer: true, rank: 0 });
  for (const wing of [
    [hull(1, { tackleFit: true, mass: 1_200_000 }), hull(2, { rank: 2 }), hull(3, { rank: 2 }), logi],
    [hull(1, { tackleFit: true, mass: 1_200_000 }), hull(2, { rank: 2 }), hull(3, { rank: 2 }), hull(4, { rank: 2 }), logi],
  ]) {
    const out = pickRoles(wing);
    assert.deepEqual([...out.tacklerIDs], [1], "exactly one tackler, the tackle-fit hull");
    assert.equal(out.roles.get(9), "logistics");
  }
  // No point on the wing at all: nobody is a tackler, the logistics hull stays logistics.
  const none = pickRoles([hull(2, { rank: 2 }), hull(3, { rank: 2 }), hull(4, { rank: 2 }), logi]);
  assert.equal(none.tacklerIDs.size, 0);
  assert.equal(none.roles.get(9), "logistics");
});

test("#400 leave: the next tackle-fit mate takes over, stale points/camp/prop state clear, and the last leave removes the group", () => {
  const s = fixture();
  s.join(1, { tackleFit: true, designated: true });
  s.join(2, { tackleFit: true });
  s.join(3);
  s.hostile(90, 1);
  s.fr.setCampRole(1, "tackler");
  s.fr.notePoint(KEY, 1, 90, true);
  s.fr.propToggled(1);
  assert.equal(s.fr.isTackler(1), true);
  assert.equal(s.fr.isTackler(2), false);
  assert.equal(s.fr.holdFire(KEY, 3, 90), false, "old tackler holds a point");
  s.fr.leave(1);
  s.fr.leave(1); // repeated order-set cleanup is harmless
  assert.equal(s.fr.keyOf(1), null);
  assert.equal(s.fr.roleOf(1), null);
  assert.equal(s.fr.campRoleOf(1), null);
  assert.equal(s.fr.propCount(), 0);
  assert.equal(s.fr.isTackler(2), true, "remaining mate recomputes its slot");
  assert.equal(s.fr.holdFire(KEY, 3, 90), true, "departed tackler's point cannot release guns");
  s.fr.leave(2);
  assert.equal(s.fr.holdFire(KEY, 3, 90), false, "no tackler left: no hold");
  s.fr.leave(3);
  assert.equal(s.fr.memberCount(), 0);
  assert.equal(s.fr.size(), 0);
});
