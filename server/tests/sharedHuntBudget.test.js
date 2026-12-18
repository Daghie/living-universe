"use strict";
// b22 B5 item 4 (SPEC-b22-B5-item4-r6): the shared hunt budget, pure state. Rows 1, 2, 3, 5, 6, 7, 9, 15.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const mod = require(path.join(__dirname, "../src/_secondary/livingCombatPilots/sharedHuntBudget"));
const { createSharedHuntBudget, DEFAULTS, normalizeConfig } = mod;
const MIN = 60_000;
const lease = (b, characterID, extra = {}) => {
  const p = b.prepare({ characterID, faction: 500001, reportID: `r${characterID}`, own: false, now: 0, ...extra });
  assert.equal(p.ok, true, JSON.stringify(p));
  return b.commit(p, { characterID, faction: 500001, huntID: `h${characterID}`, leaderFlightID: `L${characterID}`,
    leaderRole: "scout", leaderGen: 0, now: extra.now || 0 });
};

test("row 1 selector: 10,000 own inputs with BIG gates open -> SMALL 78-82%, replay identical", () => {
  const draw = () => {
    const b = createSharedHuntBudget();
    let small = 0; const modes = [];
    for (let i = 0; i < 10_000; i++) {
      const p = b.prepare({ characterID: 90_000_000 + i, faction: 1, reportID: `rep${i}`, own: true, bigGate: () => true, now: 0 });
      modes.push(p.mode); if (p.mode === "small") small++;
    }
    return { small, modes };
  };
  const a = draw(), c = draw();
  assert.ok(a.small >= 7800 && a.small <= 8200, `SMALL ${a.small}/10000`);
  assert.deepEqual(a.modes, c.modes);
});

test("row 1 same sighting retried -> same mode; config odds change -> distribution follows", () => {
  const b = createSharedHuntBudget();
  for (let i = 0; i < 200; i++) {
    const args = { characterID: 7000 + i, faction: 1, reportID: `x${i}`, own: true, bigGate: () => true, now: 0 };
    const first = b.prepare(args).mode;
    for (let k = 0; k < 5; k++) assert.equal(b.prepare(args).mode, first);
  }
  assert.equal(b.size, 0, "prepare stores nothing");
  const half = createSharedHuntBudget({ config: () => ({ smallPercent: 50 }) });
  let small = 0;
  for (let i = 0; i < 10_000; i++) if (half.prepare({ characterID: 5e6 + i, faction: 1, reportID: `h${i}`, own: true, bigGate: () => true, now: 0 }).mode === "small") small++;
  assert.ok(small >= 4800 && small <= 5200, `50% config gave ${small}`);
  const all = createSharedHuntBudget({ config: () => ({ smallPercent: 100 }) });
  for (let i = 0; i < 300; i++) assert.equal(all.prepare({ characterID: i + 1, faction: 1, reportID: `a${i}`, own: true, bigGate: () => true, now: 0 }).mode, "small");
});

test("row 1 MUTANT guard: re-draw per retry would differ (seed includes the report id, not a counter)", () => {
  const b = createSharedHuntBudget();
  const modes = new Set();
  for (let i = 0; i < 400; i++) modes.add(b.prepare({ characterID: 42, faction: 1, reportID: `n${i}`, own: true, bigGate: () => true, now: 0 }).mode);
  assert.equal(modes.size, 2, "different sightings may draw differently (disclosed limit)");
});

test("row 2 shared -> SMALL always; own BIG with a failed gate -> SMALL, gate not asked for SMALL draws", () => {
  const b = createSharedHuntBudget();
  let asked = 0;
  for (let i = 0; i < 500; i++) assert.equal(b.prepare({ characterID: i + 1, faction: 1, reportID: `s${i}`, own: false, bigGate: () => { asked++; return true; }, now: 0 }).mode, "small");
  assert.equal(asked, 0);
  let big = 0;
  for (let i = 0; i < 500; i++) if (b.prepare({ characterID: 9000 + i, faction: 1, reportID: `g${i}`, own: true, bigGate: () => false, now: 0 }).mode === "big") big++;
  assert.equal(big, 0, "gate closed -> never BIG");
  // BIG within 60 min of a BIG END -> SMALL
  const c = createSharedHuntBudget();
  let id = 0, found = null;
  while (!found) { id++; const p = c.prepare({ characterID: 77, faction: 1, reportID: `b${id}`, own: true, bigGate: () => true, now: 0 }); if (p.mode === "big") found = p; }
  const rec = c.commit(found, { characterID: 77, faction: 1, huntID: "hb", leaderFlightID: "L", leaderRole: "combat", leaderGen: 0, now: 0 });
  c.huntEnded(77, "hb"); assert.equal(c.tryEnd(77, 0, 10 * MIN), true);
  for (let i = 0; i < 300; i++) assert.equal(c.prepare({ characterID: 77, faction: 1, reportID: `z${i}`, own: true, bigGate: () => true, now: 10 * MIN + 1 }).mode, "small");
  assert.ok(rec.bigUntil > 0);
});

test("row 3 one hunt per player: second start refused while live and while closing", () => {
  const b = createSharedHuntBudget();
  lease(b, 11);
  for (const own of [true, false]) {
    const p = b.prepare({ characterID: 11, faction: 500002, reportID: "other", own, bigGate: () => true, now: 1 });
    assert.deepEqual([p.ok, p.reason], [false, "live"]);
  }
  b.huntEnded(11, "h11");   // coordinator ended, but 1 call still live -> closing
  assert.equal(b.tryEnd(11, 1, 5), false);
  assert.equal(b.prepare({ characterID: 11, faction: 1, reportID: "o2", own: true, bigGate: () => true, now: 6 }).reason, "live");
  assert.equal(b.tryEnd(11, 0, 7), true);
  assert.equal(b.prepare({ characterID: 11, faction: 1, reportID: "o3", own: true, bigGate: () => true, now: 8 }).ok, true);
});

test("row 6 END + cooldowns: SMALL shared 29:59 refused / 30:00 allowed; own sighting still allowed; BIG 59:59/60:00", () => {
  const b = createSharedHuntBudget();
  lease(b, 21);
  b.huntEnded(21, "h21");
  const endAt = 100 * MIN;
  assert.equal(b.tryEnd(21, 0, endAt), true);
  const sh = at => b.prepare({ characterID: 21, faction: 1, reportID: "s", own: false, now: at });
  assert.equal(sh(endAt + 30 * MIN - 1).reason, "cooldown");
  assert.equal(sh(endAt + 30 * MIN).ok, true);
  assert.equal(b.prepare({ characterID: 21, faction: 1, reportID: "own", own: true, bigGate: () => false, now: endAt + 1 }).ok, true, "own sighting during the SMALL cooldown allowed");
  // numeric rollback never shortens
  assert.equal(sh(endAt - 50 * MIN).reason, "cooldown");
  assert.ok(b.get(21).smallUntil === endAt + 30 * MIN);
  // BIG cooldown
  const c = createSharedHuntBudget();
  let n = 0, found;
  while (!found) { const p = c.prepare({ characterID: 31, faction: 1, reportID: `q${n++}`, own: true, bigGate: () => true, now: 0 }); if (p.mode === "big") found = p; }
  c.commit(found, { characterID: 31, faction: 1, huntID: "h31", leaderFlightID: "L", leaderRole: "combat", leaderGen: 0, now: 0 });
  c.huntEnded(31, "h31"); c.tryEnd(31, 0, 200 * MIN);
  const bigAt = at => { for (let i = 0; i < 400; i++) { if (c.prepare({ characterID: 31, faction: 1, reportID: `w${at}:${i}`, own: true, bigGate: () => true, now: at }).mode === "big") return true; } return false; };
  assert.equal(bigAt(200 * MIN + 60 * MIN - 1), false);
  assert.equal(bigAt(200 * MIN + 60 * MIN), true);
});

test("row 6 END needs coordinator end AND 0 live calls; a clock rollback never clears a live lease", () => {
  const b = createSharedHuntBudget();
  lease(b, 41);
  assert.equal(b.tryEnd(41, 0, 5), false, "coordinator not ended");
  b.huntEnded(41, "h41");
  assert.equal(b.tryEnd(41, 2, 10), false, "calls live");
  assert.equal(b.tryEnd(41, 0, -1e9), true, "ends on state, deadline compared not recomputed");
  assert.ok(b.get(41).smallUntil >= -1e9 + 30 * MIN);
  b.get(41).smallUntil = 500 * MIN;   // an earlier, longer deadline survives a second END with an earlier clock
  lease(b, 41, { own: true, now: 500 * MIN });
  b.huntEnded(41, "h41"); b.tryEnd(41, 0, 0);
  assert.equal(b.get(41).smallUntil, 500 * MIN);
});

test("row 7 capacity: 4096 keys full -> a NEW key refused, existing keys work, retirement <= 32 visits per pass", () => {
  const b = createSharedHuntBudget();
  for (let i = 1; i <= 4096; i++) lease(b, i);
  assert.equal(b.size, 4096);
  const p = b.prepare({ characterID: 999_999, faction: 1, reportID: "n", own: true, now: 0, bigGate: () => true });
  assert.deepEqual([p.ok, p.reason], [false, "capacity"]);
  b.huntEnded(5, "h5"); b.tryEnd(5, 0, 0);
  assert.equal(b.prepare({ characterID: 5, faction: 1, reportID: "again", own: true, now: 0, bigGate: () => true }).ok, true, "existing key works at cap");
  // end every lease, then retire: 32 visits per call
  for (let i = 1; i <= 4096; i++) { b.huntEnded(i, `h${i}`); b.tryEnd(i, 0, 0); }
  const later = 10_000 * MIN;
  let total = 0, passes = 0;
  while (b.size > 0 && passes < 200) { const v = b.retire(later, 32); assert.ok(v <= 32); total += v; passes++; }
  assert.equal(b.size, 0);
  assert.ok(passes >= 4096 / 32);
});

test("row 9 prepare consumes nothing: no lease, cooldown or key until commit", () => {
  const b = createSharedHuntBudget();
  for (let i = 0; i < 50; i++) b.prepare({ characterID: 61, faction: 1, reportID: `f${i}`, own: false, now: i });
  assert.equal(b.size, 0); assert.equal(b.liveLeases(), 0);
  lease(b, 62); b.huntEnded(62, "h62"); b.tryEnd(62, 0, 0);
  const until = b.get(62).smallUntil;
  b.prepare({ characterID: 62, faction: 1, reportID: "x", own: false, now: 1 });
  assert.equal(b.get(62).smallUntil, until);
});

test("row 5 slots: <=2 combat + 1 scout, a spent slot is never refilled, a new generation is not admitted", () => {
  const b = createSharedHuntBudget();
  const rec = lease(b, 71);   // leader = scout
  assert.deepEqual(b.free(rec), { combat: 2, scout: 0 });
  assert.equal(b.take(rec, "A", "combat", { a: 3 }, "o"), true);
  assert.equal(b.take(rec, "B", "combat", { b: 0 }, "o"), true);
  assert.equal(b.take(rec, "C", "combat", { c: 0 }, "o"), false, "third combat refused");
  assert.equal(b.take(rec, "S2", "scout", { s: 0 }, "o"), false, "second scout refused");
  b.spend(rec, "A");
  assert.equal(b.take(rec, "D", "combat", { d: 0 }, "o"), false, "no replacement for a spent slot");
  assert.equal(b.rejoin(rec, "A", { a: 3 }), false, "spent slot cannot rejoin");
  assert.equal(b.rejoin(rec, "B", { b: 0 }), true, "same hull same generation rejoins its own slot");
  assert.equal(b.rejoin(rec, "B", { b: 1 }), false, "recovered hull (new generation) is not admitted");
});

test("row 15 config: invalid values fall back to the documented defaults, one per key", () => {
  assert.deepEqual(DEFAULTS, { smallPercent: 80, smallCooldownMs: 30 * MIN, bigCooldownMs: 60 * MIN, bigMinGangPlayers: 2, bigMinClassRank: 2 });
  for (const [key, bad] of [["smallPercent", "abc"], ["smallPercent", 101], ["smallPercent", -1], ["smallCooldownMs", NaN], ["smallCooldownMs", -5],
    ["bigCooldownMs", undefined], ["bigCooldownMs", -1], ["bigMinGangPlayers", 0], ["bigMinGangPlayers", "x"], ["bigMinClassRank", 9], ["bigMinClassRank", null]]) {
    assert.equal(normalizeConfig({ [key]: bad })[key], DEFAULTS[key], `${key}=${bad}`);
  }
  assert.deepEqual(normalizeConfig({ smallPercent: 55, smallCooldownMs: 1000, bigCooldownMs: 2000, bigMinGangPlayers: 3, bigMinClassRank: 4 }),
    { smallPercent: 55, smallCooldownMs: 1000, bigCooldownMs: 2000, bigMinGangPlayers: 3, bigMinClassRank: 4 });
});

test("row 15 config schema: the five keys exist with the documented defaults and bounds", () => {
  const schema = require("../src/config/schema/xeve");
  const by = key => schema.find(e => e.key === key);
  const want = { livingUniverseHuntSmallPercent: [80, 0, 100], livingUniverseHuntSmallCooldownMinutes: [30, 0, undefined],
    livingUniverseHuntBigCooldownMinutes: [60, 0, undefined], livingUniverseHuntBigMinGangPlayers: [2, 1, undefined], livingUniverseHuntBigMinClassRank: [2, 0, 5] };
  for (const [key, [def, min, max]] of Object.entries(want)) {
    const e = by(key);
    assert.ok(e, key); assert.equal(e.defaultValue, def, key); assert.equal(e.minValue, min, key); assert.equal(e.maxValue, max, key);
  }
  assert.equal(DEFAULTS.smallPercent, by("livingUniverseHuntSmallPercent").defaultValue);
  assert.equal(DEFAULTS.smallCooldownMs, by("livingUniverseHuntSmallCooldownMinutes").defaultValue * MIN);
  assert.equal(DEFAULTS.bigCooldownMs, by("livingUniverseHuntBigCooldownMinutes").defaultValue * MIN);
});

const actor = (id, gen = 0) => ({ actorID: id, stockGeneration: gen });
const slotFor = (hulls, flightID = "G") => { const b = createSharedHuntBudget(); const rec = lease(b, 1); assert.equal(b.take(rec, flightID, "combat", mod.sortieClaim(hulls), "o"), true); return { b, rec }; };
const again = (b, rec, hulls, flightID = "G") => b.rejoin(rec, flightID, mod.sortieClaim(hulls));

test("5b/1d claim set: the claim is {actorID: stockGeneration} of the live hulls; ammo/drones/damage do not enter it", () => {
  const a = { ...actor("a", 1), shipEquipment: { ammo: 100 }, remainingDroneBay: [1] };
  const before = mod.sortieClaim([a, actor("b")]);
  a.shipEquipment.ammo = 0; a.remainingDroneBay = []; a.shipCondition = { damage: 0.7 };
  assert.deepEqual(mod.sortieClaim([a, actor("b")]), before);
  assert.deepEqual(before, { a: 1, b: 0 });
});
test("1d a1: 1 of 2 hulls dies, no live replacement -> slot KEPT (the survivor keeps fighting)", () => {
  const { b, rec } = slotFor([actor("a"), actor("b")]);
  assert.equal(again(b, rec, [actor("b")]), true);
  assert.equal(b.get(1).slots.find(s => s.flightID === "G").spent, false);
});
test("1d a2: a replacement hull goes live (stockGeneration + 1) -> SPENT, no refill", () => {
  const { b, rec } = slotFor([actor("a"), actor("b")]);
  assert.equal(again(b, rec, [actor("a", 1), actor("b")]), false);
  assert.equal(again(b, rec, [actor("b")]), false, "once spent, spent for good");
  assert.equal(b.take(rec, "H", "combat", mod.sortieClaim([actor("x")]), "o"), true, "the free slot of another gang is untouched");
  assert.equal(b.free(rec).combat, 0);
});
test("1d b1: a hull leaving the flight (actorIDs shrinks, no replacement) -> KEPT", () => {
  const { b, rec } = slotFor([actor("a"), actor("b"), actor("c")]);
  assert.equal(again(b, rec, [actor("a"), actor("c")]), true);
});
test("1d b2: a new pilot joins (actorIDs grows) -> SPENT", () => {
  const { b, rec } = slotFor([actor("a"), actor("b")]);
  assert.equal(again(b, rec, [actor("a"), actor("b"), actor("n")]), false);
});
test("1d H2 visit: endCheck spends a slot whose gang returned, or got a replacement hull, or a new pilot", () => {
  const b = createSharedHuntBudget(); const rec = lease(b, 1);
  b.take(rec, "R", "combat", { r: 0 }, "oR"); b.take(rec, "S", "combat", { s: 0 }, "oS");
  const now = { R: null, S: { s: 1 } };   // R returned home, S has a replacement hull
  b.endCheck(0, () => 0, () => true, slot => slot.flightID === "L1" ? { } : now[slot.flightID]);
  assert.equal(rec.slots.find(s => s.flightID === "R").spent, true);
  assert.equal(rec.slots.find(s => s.flightID === "S").spent, true);
  assert.equal(rec.slots.find(s => s.flightID === "L1").spent, false);
});
