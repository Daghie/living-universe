"use strict";
// The C1 brain (combat-w1): immediate first assess, flips only on landing events, coalescing, call wing never leaves
// is the engine's job (livingCombatPilotsEngine tests); here: verdict records, work counts, no growth.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGroupAssess } = require("../src/_secondary/livingCombatPilots/groupAssess");
const { createCombatPilots, QUIET_MS, COALESCE_MS } = require("../src/_secondary/livingCombatPilots/combatPilots");

const MERLIN = { typeID: 603, mass: 997_000 }, MUNINN = { typeID: 12015, mass: 11_000_000 };
const merlins = n => Array.from({ length: n }, () => ({ ...MERLIN }));

function fixture(own, hostile) {
  const state = { own, hostile, applied: [], clock: 1_000_000, timers: [] };
  const brain = createCombatPilots({
    assessor: createGroupAssess({}),
    now: () => state.clock,
    schedule: (ms, fn) => { const t = { ms, fn, cancelled: false }; state.timers.push(t); return () => { t.cancelled = true; }; },
    snapshot: ({ mode }) => ({ own: state.own, hostile: mode === "start" ? state.hostile : state.hostile }),
    apply: change => state.applied.push(change),
  });
  state.brain = brain;
  state.fireTimers = () => { for (const t of state.timers.splice(0)) if (!t.cancelled) t.fn(); };
  return state;
}
const hit = (s, extra = {}) => s.brain.hit({ systemID: 1, factionID: 10, aggressor: 77, nowMs: s.clock, ...extra });

test("the first hit is assessed at once: 4 Merlins fight a Muninn, 2 leave", () => {
  const a = fixture(merlins(4), [MUNINN]);
  assert.equal(hit(a), "fight");
  assert.equal(a.applied.length, 1);
  assert.deepEqual([a.applied[0].previous, a.applied[0].verdict, a.applied[0].n], [null, "fight", 1]);
  const b = fixture(merlins(2), [MUNINN]);
  assert.equal(hit(b), "leave");
});

test("later hits do not re-judge the fight; only a landing can flip fight -> leave", () => {
  const s = fixture(merlins(4), [MUNINN]);
  hit(s);
  s.hostile = [MUNINN, MUNINN];            // a stronger force arrives
  s.clock += 5_000; hit(s);
  assert.equal(s.brain.counters.assess, 1, "repeat hits by the same attacker do not assess again");
  assert.equal(s.brain.verdictOf(1, 10), "fight");
  s.clock += 1; s.brain.landing(1, s.clock);
  assert.equal(s.brain.verdictOf(1, 10), "leave");
  assert.equal(s.applied.at(-1).previous, "fight");
  assert.equal(s.applied.at(-1).trigger, "landing");
});

test("a friendly wing landing flips leave -> fight", () => {
  const s = fixture(merlins(2), [MUNINN]);
  assert.equal(hit(s), "leave");
  s.own = [...merlins(2), ...merlins(3)];
  s.clock += 2_000; s.brain.landing(1, s.clock);
  assert.equal(s.brain.verdictOf(1, 10), "fight");
});

test("coalescing: 30 landings in one second cost at most 2 assesses for the group", () => {
  const s = fixture(merlins(4), [MUNINN]);
  hit(s);
  s.hostile = [MUNINN, MUNINN];
  for (let i = 0; i < 30; i += 1) { s.clock += 30; s.brain.landing(1, s.clock); }
  s.clock = 1_000_000 + COALESCE_MS + 1;
  s.fireTimers();
  assert.ok(s.brain.counters.assess <= 2, `assess count ${s.brain.counters.assess}`);
  assert.equal(s.brain.verdictOf(1, 10), "leave", "the trailing assess saw the last state");
});

test("a second fight after a quiet minute is judged again (R1)", () => {
  const s = fixture(merlins(4), [MUNINN]);
  hit(s);
  s.clock += QUIET_MS + 1;
  hit(s);
  assert.equal(s.brain.counters.assess, 2);
  assert.equal(s.applied.length, 2, "idle -> fight is applied again for the new fight");
});

test("a new aggressor on an engaged group is a coalesced re-assess", () => {
  const s = fixture(merlins(4), [MUNINN]);
  hit(s);
  s.hostile = [MUNINN, MUNINN];
  s.clock += 10; hit(s, { aggressor: 88, nowMs: s.clock });
  s.clock = 1_000_000 + COALESCE_MS + 1; s.fireTimers();
  assert.equal(s.brain.verdictOf(1, 10), "leave");
});

test("pirate start check: asks once per second, 'hold' when weaker, flips after a landing clears the cache", () => {
  const s = fixture(merlins(2), [MUNINN]);
  assert.equal(s.brain.startCheck({ systemID: 1, factionID: 10, nowMs: s.clock }), false);
  s.brain.startCheck({ systemID: 1, factionID: 10, nowMs: s.clock + 10 });
  assert.equal(s.brain.counters.assess, 1);
  assert.equal(s.applied[0].kind, "start");
  assert.equal(s.applied[0].verdict, "hold");
  s.own = merlins(5); s.clock += 50; s.brain.landing(1, s.clock);
  assert.equal(s.brain.startCheck({ systemID: 1, factionID: 10, nowMs: s.clock }), true);
  assert.equal(s.applied.at(-1).verdict, "start");
});

test("no growth: 100 grids opened and closed leave the maps empty; an emptied grid drops its record", () => {
  const s = fixture(merlins(4), [MUNINN]);
  for (let i = 1; i <= 100; i += 1) {
    s.brain.hit({ systemID: i, factionID: 10, aggressor: 1, nowMs: s.clock });
    s.brain.landing(i, s.clock);        // schedules a trailing assess in some cases
    s.brain.dropGrid(i);
  }
  assert.equal(s.brain.size(), 0);
  assert.equal(s.brain.systems(), 0);
  assert.equal(s.timers.filter(t => !t.cancelled).length, 0, "no timer left armed");
  const empty = fixture([], [MUNINN]);
  empty.brain.hit({ systemID: 5, factionID: 10, aggressor: 1, nowMs: empty.clock });
  assert.equal(empty.brain.size(), 0, "no group hulls on the grid: no record");
});

test("a hit on a hull the last assessment did not know is judged afresh (the group changed)", () => {
  const s = fixture(merlins(4), [MUNINN]);
  s.own = s.own.map((h, i) => ({ ...h, entityID: 100 + i }));
  s.brain.hit({ systemID: 1, factionID: 10, aggressor: 77, hullID: 100, nowMs: s.clock });
  assert.equal(s.brain.verdictOf(1, 10), "fight");
  s.own = merlins(2).map((h, i) => ({ ...h, entityID: 200 + i }));     // different hulls now
  s.clock += 1_000;
  s.brain.hit({ systemID: 1, factionID: 10, aggressor: 77, hullID: 200, nowMs: s.clock });
  assert.equal(s.brain.verdictOf(1, 10), "leave");
});

test("the snapshot is anchored on the hull that was hit, and on the later re-assess after a landing", () => {
  const seen = [];
  const brain = createCombatPilots({ assessor: createGroupAssess({}), now: () => 1_000_000, schedule: () => () => {},
    snapshot: args => { seen.push([args.mode, args.anchorEntityID]); return { own: merlins(4).map((h, i) => ({ ...h, entityID: 100 + i })), hostile: [MUNINN] }; },
    apply: () => {} });
  brain.hit({ systemID: 1, factionID: 10, aggressor: 77, hullID: 101, nowMs: 1_000_000 });
  brain.landing(1, 1_005_000);
  assert.deepEqual(seen, [["fight", 101], ["fight", 101]]);
  brain.startCheck({ systemID: 2, factionID: 10, anchorEntityID: 555, nowMs: 1_000_000 });
  assert.deepEqual(seen.at(-1), ["start", 555]);
});

test("start check cache: a new aggressor (hit) clears the cached start answers; dropGrid removes the group's cache", () => {
  const { createCombatPilots } = require("../src/_secondary/livingCombatPilots/combatPilots");
  let hostile = 0;
  const calls = [];
  const brain = createCombatPilots({
    now: () => 1_000_000,
    snapshot: () => { calls.push(1); return { own: [{ entityID: 1 }], hostile: [] }; },
    assessor: { assess: () => ({ verdict: hostile > 0 ? "leave" : "fight", own: 1, hostile, n: 1 }) },
    apply() {},
  });
  assert.equal(brain.startCheck({ systemID: 1, factionID: 2, nowMs: 1_000_000 }), true);
  assert.equal(brain.startCheck({ systemID: 1, factionID: 2, nowMs: 1_000_100 }), true);
  assert.equal(calls.length, 1, "coalesced");
  hostile = 5;
  brain.hit({ systemID: 1, factionID: 2, aggressor: 77, hullID: 1, nowMs: 1_000_200 });
  const before = calls.length;
  assert.equal(brain.startCheck({ systemID: 1, factionID: 2, nowMs: 1_000_300 }), false, "the new aggressor is weighed, not the cached answer");
  assert.ok(calls.length > before);
  brain.dropGrid(1);
  assert.equal(brain.startCheck({ systemID: 1, factionID: 2, nowMs: 1_000_400 }), false);
});

test("start check log: two targets (one allowed, one held) asked alternately across many windows write one line per target, not one per flip", () => {
  const { createCombatPilots, COALESCE_MS } = require("../src/_secondary/livingCombatPilots/combatPilots");
  const applied = [];
  const brain = createCombatPilots({
    now: () => 1_000_000,
    snapshot: ({ extraHostile }) => ({ own: [{ entityID: 1 }], hostile: [], big: Boolean(extraHostile && extraHostile[0].big) }),
    assessor: { assess: snap => ({ verdict: snap.big ? "leave" : "fight", own: 1, hostile: snap.big ? 5 : 0, n: 1 }) },
    apply: change => applied.push(change.verdict),
  });
  const small = [{ characterID: 1 }], big = [{ characterID: 2, big: true }];
  for (let i = 0; i < 20; i += 1) {
    const nowMs = 1_000_000 + i * (COALESCE_MS + 10);        // every ask is a fresh assess
    brain.startCheck({ systemID: 1, factionID: 2, nowMs, extraHostile: i % 2 ? big : small });
  }
  assert.deepEqual(applied.slice().sort(), ["hold", "start"], `one line per target: ${applied}`);
});

// ---- SPEC-wing-reassess-F1c (owner F1, 3 Nov 2026): a fighting group re-judges as it is worn down ----------------------------------
// While the verdict is FIGHT, a hit by the same aggressor re-judges the group only when its own power is at least 25 % below the own
// power of the last verdict, read at most once per 10 s. Fight -> leave only.
const worn = (hulls, damage) => hulls.map(h => ({ ...h, damage }));
test("U11: a fight worn down by 25 %+ below the attacker re-judges to leave on a hit 10 s on (trigger damage); inside 10 s or under 25 % it does not", () => {
  const s = fixture(merlins(4), [MUNINN]);
  assert.equal(hit(s), "fight");
  s.own = worn(merlins(4), 0.5);                // own 4.0 -> 2.0, below the Muninn's 3.3
  s.clock += 5_000; hit(s);
  assert.equal(s.brain.verdictOf(1, 10), "fight", "inside 10 s: no re-judge");
  assert.equal(s.brain.counters.assess, 1, "inside 10 s a hit costs no read");
  s.clock += 5_000; hit(s);
  assert.equal(s.brain.verdictOf(1, 10), "leave", "10 s after the verdict the worn group re-judges");
  assert.deepEqual([s.applied.at(-1).previous, s.applied.at(-1).verdict, s.applied.at(-1).trigger], ["fight", "leave", "damage"]);

  const light = fixture(merlins(4), [MUNINN]);
  hit(light);
  light.own = worn(merlins(4), 0.2);            // a 20 % drop (3.2, already below 3.3): not enough to re-judge
  light.clock += 10_000; hit(light);
  assert.equal(light.brain.verdictOf(1, 10), "fight", "under 25 %: no re-judge");
  assert.equal(light.applied.length, 1);
});
test("U12: worn by 25 % but still stronger stays fight (no apply) and moves the baseline; a leaving group is not re-judged", () => {
  const s = fixture(merlins(6), [MUNINN]);      // own 6.0 vs 3.3
  hit(s);
  s.own = worn(merlins(6), 0.3);                // 4.2: 30 % down, still stronger
  s.clock += 10_000; hit(s);
  assert.equal(s.brain.verdictOf(1, 10), "fight");
  assert.equal(s.applied.length, 1, "a re-judge that still says fight writes nothing");
  s.own = worn(merlins(6), 0.4);                // 3.6: 14 % below the NEW baseline 4.2 -> no re-judge
  s.clock += 10_000; hit(s);
  const reads = s.brain.counters.assess;
  assert.equal(s.brain.verdictOf(1, 10), "fight");
  s.own = worn(merlins(6), 0.55);               // 2.7: 36 % below 4.2 and below the Muninn
  s.clock += 10_000; hit(s);
  assert.equal(s.brain.verdictOf(1, 10), "leave", "a further 25 % from the new baseline re-judges");
  assert.ok(s.brain.counters.assess > reads);

  const l = fixture(merlins(2), [MUNINN]);
  assert.equal(hit(l), "leave");
  l.own = worn(merlins(2), 0.9);
  l.clock += 10_000; hit(l);
  assert.equal(l.brain.counters.assess, 1, "a leaving group is never re-judged on a hit");
  assert.equal(l.brain.verdictOf(1, 10), "leave");
});
test("U13 (cost): one group hit every 100 ms for 30 s by the same aggressor, verdict fight: own-power reads + assesses <= 4", () => {
  const s = fixture(merlins(4), [MUNINN]);
  for (let i = 0; i < 300; i += 1) { hit(s); s.clock += 100; }
  assert.equal(s.brain.verdictOf(1, 10), "fight");
  assert.ok(s.brain.counters.assess <= 4, `assess+reads ${s.brain.counters.assess}`);
  assert.equal(s.timers.length, 0, "no schedule while the group stays fight");
});
