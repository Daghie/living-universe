"use strict";
// C5 (design sec 6): the police patrol's peacetime tour, pure module. Hold 30-60 s at a stop, 12-35 s at a busy gate (player on
// grid, or >= 3 LU flights through it in 10 min), the tour ends at the outgoing gate, a marked attacker drops it, maps stay bounded.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPoliceTour, HOLD_MS, BUSY_HOLD_MS, PLAYER_HOLD_MS, MOVE_MS, WAKE_MS, CLOAK_AFTER_MS, MAX_STOPS } = require("../src/_secondary/livingCombatPilots/policeTour");

const OUT = 900, BELT1 = 11, BELT2 = 12, GATE2 = 13, BELT3 = 14, BELT4 = 15;
function make(over = {}) {
  const lines = [], warps = [];
  const tour = createPoliceTour({
    eligible: f => f.family === "police", outgoing: () => OUT, stops: () => over.stops || [BELT1, BELT2],
    playerOnGrid: (f, id) => (over.player || new Set()).has(id),
    warp: (f, id) => { warps.push(id); return over.warpOk !== false; },
    unit: (id, salt) => { let h = 7; for (const c of `${id}${salt}`) h = (h * 31 + c.charCodeAt(0)) % 1000; return h / 1000; },
    log: l => lines.push(`${l.from}->${l.to} ${l.reason}`),
    ...(over.idle ? {
      idleMove: (f, stop, now, i) => over.idle.moves.push({ stop, now, i }),
      isMoving: (f, i) => (over.idle.moving || new Set()).has(i),
      idleEnd: () => { over.idle.ended += 1; },
    } : {}),
    ...(over.warpFn ? { warp: over.warpFn } : {}),
    ...(over.cloak ? {
      canCloak: (f, i) => (typeof over.cloak.can === "function" ? over.cloak.can(i) : over.cloak.can === true),
      cloak: (f, now, i) => { over.cloak.calls.push({ id: f.flightID, now, i }); return over.cloak.result !== false; },
      uncloak: (f, i) => { over.cloak.lifted.push(i); },
    } : {}),
  });
  return { tour, lines, warps };
}
const holdEnd = (tour, f) => tour._testing.tourOf(f.flightID).holdUntilMs;
const flight = (id = "f1") => ({ flightID: id, family: "police", currentSystemID: 30000001, entityIDs: [1], nextTransitionAtMs: 0 });

test("a patrol holds 30-60 s, walks its stops and ends at the outgoing gate", () => {
  const { tour, lines, warps } = make();
  const f = flight(); let now = 1_000_000;
  assert.equal(tour.dwell(f, now), true, "first landing: holds");
  assert.ok(holdEnd(tour, f) - now >= HOLD_MS[0] && holdEnd(tour, f) - now <= HOLD_MS[1], "30-60 s");
  assert.equal(tour.dwell(f, now + 1000), true, "still holding");
  assert.deepEqual(warps, []);
  now = holdEnd(tour, f);
  assert.equal(tour.dwell(f, now), true); assert.equal(warps.length, 1, "moves to the first stop");
  assert.equal(tour.dwell(f, now + 8000), true, "landed there: holds");
  now = holdEnd(tour, f); tour.dwell(f, now);
  assert.equal(warps.length, 2);
  tour.dwell(f, now + 8000); now = holdEnd(tour, f); tour.dwell(f, now);
  assert.equal(warps.at(-1), OUT, "the last stop is the outgoing gate");
  assert.equal(tour.dwell(f, now + 8000), false, "landed at the outgoing gate: the normal jump follows");
  assert.equal(tour._testing.tourSize(), 0);
  assert.ok(lines.includes("tour->hold next") && lines.includes("hold->tour next"), lines.join("|"));
});

test("a player on grid holds 12-35 s; a busy gate (>= 3 flights through it in 10 min) holds 12-35 s", () => {
  const a = make({ player: new Set([OUT]) }); const f = flight(); a.tour.dwell(f, 5_000_000);
  const hold = a.tour._testing.tourOf("f1").holdUntilMs - 5_000_000;
  assert.ok(hold >= PLAYER_HOLD_MS[0] && hold <= PLAYER_HOLD_MS[1], `player on grid ${hold}`);
  assert.ok(a.lines.some(l => l.endsWith("hold player")), a.lines.join("|"));
  const b = make(); const g = flight("f2"); const now = 9_000_000;
  for (let i = 0; i < 3; i++) b.tour.noteArrival(30000001, OUT, now - i * 60_000);
  b.tour.dwell(g, now);
  assert.ok(b.tour._testing.tourOf("f2").holdUntilMs - now >= BUSY_HOLD_MS[0], "3 recent flights");
  const c = make(); const h = flight("f3");
  for (let i = 0; i < 2; i++) c.tour.noteArrival(30000001, OUT, now - i * 60_000);
  c.tour.noteArrival(30000001, OUT, now - 11 * 60_000);
  c.tour.dwell(h, now);
  assert.ok(c.tour._testing.tourOf("f3").holdUntilMs - now <= HOLD_MS[1], "2 recent + 1 too old is not busy");
});

test("a marked attacker drops the tour and logs hold->watch->engage", () => {
  const { tour, lines } = make(); const f = flight();
  tour.dwell(f, 1_000);
  tour.engage(f);
  assert.equal(tour._testing.tourSize(), 0);
  assert.deepEqual(lines.slice(-2), ["hold->watch marked", "watch->engage marked"]);
});

test("a non-police flight, or a refused warp, ends the tour at once", () => {
  const { tour } = make();
  assert.equal(tour.dwell({ ...flight(), family: "hauler" }, 1), false);
  const bad = make({ warpOk: false }); const f = flight();
  bad.tour.dwell(f, 1_000);
  assert.equal(bad.tour.dwell(f, bad.tour._testing.tourOf("f1").holdUntilMs), false, "warp refused: jump on");
  assert.equal(bad.tour._testing.tourSize(), 0);
});

test("a tour visits at most MAX_STOPS stops before the outgoing gate", () => {
  const { tour, warps } = make({ stops: [BELT1, BELT2, GATE2, BELT3, BELT4] }); const f = flight(); let now = 0;
  for (let i = 0; i < 30; i++) { now = Math.max(now + 8000, f.nextTransitionAtMs); if (!tour.dwell(f, now)) break; }
  assert.equal(warps.length, MAX_STOPS + 1);
  assert.equal(warps.at(-1), OUT);
});

test("no growth: 600 patrols dropped leave nothing; arrivals are bounded", () => {
  const { tour } = make();
  for (let i = 0; i < 600; i++) { const f = flight(`f${i}`); tour.dwell(f, 1000); tour.drop(f.flightID); }
  assert.equal(tour._testing.tourSize(), 0);
  for (let i = 0; i < 1000; i++) tour.noteArrival(i % 400, OUT, 1000);
  assert.ok(tour._testing.arrivalSystems() <= 256);
  for (let i = 0; i < 1000; i++) tour.noteArrival(5, OUT, 2000 + i);
  assert.ok(tour._testing.arrivalSystems() <= 256);
});

// C19 (SPEC-journey-leave-holds-fire AMENDMENT 2): the next tour target is never the anchor the wing already holds at.
test("C19: a wing holding at its outgoing gate with no other stop does not warp to the gate it is at (the tour simply ends)", () => {
  const { tour, warps } = make({ stops: [] });
  const f = flight(); let now = 1_000_000;
  assert.equal(tour.dwell(f, now), true, "holds at the gate");
  now = holdEnd(tour, f);
  assert.equal(tour.dwell(f, now), false, "tour over: the normal jump follows");
  assert.deepEqual(warps, [], "no warp to the anchor it holds at (no WARP_DISTANCE_TOO_CLOSE)");
});

// The hold is woken every WAKE_MS and never sleeps past its own end.
function holdOut(tour, f, now) {   // wake the hold until it ends; returns the number of wakes
  let wakes = 0; const end = tour._testing.tourOf(f.flightID).holdUntilMs;
  while (now < end) { now = Math.min(end, f.nextTransitionAtMs); wakes++; if (!tour.dwell(f, now)) break; if (wakes > 500) throw new Error("runaway"); }
  return { now, wakes };
}

test("a holding wing wakes every WAKE_MS and every hull is ordered to move, each on its own timer", () => {
  const idle = { moves: [], ended: 0 };
  const { tour } = make({ idle, player: new Set([OUT]) });
  const f = { ...flight(), entityIDs: [1, 2, 3, 4] }; const t0 = 1_000_000;
  tour.dwell(f, t0);
  assert.ok(f.nextTransitionAtMs - t0 <= WAKE_MS, "wakes within WAKE_MS, not at the end of the hold");
  holdOut(tour, f, t0);
  const firsts = new Map(); for (const m of idle.moves) if (!firsts.has(m.i)) firsts.set(m.i, m.now);
  assert.equal(firsts.size, 4, "every hull gets an order");
  assert.ok(new Set(firsts.values()).size > 1, "hulls do not start in lockstep");
  assert.ok(idle.moves.every(m => m.stop === OUT));
  assert.equal(idle.ended, 1, "the hulls are handed back before the wing warps on");
});

test("a busy-traffic hold re-targets each hull on its own 20-45 s timer", () => {
  const idle = { moves: [], ended: 0 };
  const { tour } = make({ idle }); const f = flight(); const now = 9_000_000;
  for (let i = 0; i < 3; i++) tour.noteArrival(30000001, OUT, now - i * 1000);
  tour.dwell(f, now); holdOut(tour, f, now);
  const times = idle.moves.map(m => m.now);
  assert.ok(times.length >= 1, `orders over a 12-35 s busy hold (${times.length})`);
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    assert.ok(gap >= MOVE_MS[0] - WAKE_MS && gap <= MOVE_MS[1] + WAKE_MS, `gap ${gap}`);
  }
});

test("a player landing on the grid sets a still hull moving within 3 s; a hull already moving is left alone", () => {
  const idle = { moves: [], ended: 0, moving: new Set([1]) };
  const player = new Set();
  const { tour } = make({ idle, player });
  const f = { ...flight(), entityIDs: [1, 2] }; const t0 = 2_000_000;
  tour.dwell(f, t0);
  // let both hulls take their first order, then push the next one far out
  let now = t0 + 5_000; tour.dwell(f, now);
  const before = idle.moves.length;
  player.add(OUT);
  now += WAKE_MS; tour.dwell(f, now);          // the player is seen
  const hull2After = []; 
  for (let k = 0; k < 3; k++) { now += 1_000; tour.dwell(f, now); }
  const after = idle.moves.slice(before);
  assert.ok(after.some(m => m.i === 0 && m.now - (now - 3_000 - WAKE_MS) <= 3_000 + WAKE_MS), "the still hull (index 0) was ordered");
  assert.ok(!after.some(m => m.i === 1), "the hull already moving (index 1) was not re-ordered");
});

test("a tour warp that cannot be planned skips to the next stop; the tour ends only on an empty queue", () => {
  const tried = [];
  const { tour } = make({ stops: [BELT1, BELT2], warpFn: (f, id) => { tried.push(id); return tried.length >= 2; } });
  const f = flight(); let now = 1_000_000;
  tour.dwell(f, now);
  now = tour._testing.tourOf("f1").holdUntilMs;
  assert.equal(tour.dwell(f, now), true, "the first stop was refused, the second planned");
  assert.equal(tried.length, 2);
  assert.notEqual(tried[0], tried[1]);
  assert.equal(tour._testing.tourOf("f1").current, tried[1], "the tour continues from the stop it actually flew to");
});

test("engage hands the hulls back to the engine", () => {
  const idle = { moves: [], ended: 0 };
  const { tour } = make({ idle }); const f = flight();
  tour.dwell(f, 1_000); tour.engage(f);
  assert.equal(idle.ended, 1);
  assert.equal(tour._testing.tourSize(), 0);
});

// The gate dwell: a wing whose hulls ALL have a cloak cloaks 5-8 s after a player is seen, stands still, uncloaks when the hold ends.
function runWake(tour, f, from, until, step = WAKE_MS) {
  let now = from;
  while (now <= until) { if (!tour.dwell(f, now)) return { now, over: true }; now += step; }
  return { now, over: false };
}
const cloakOver = (can = true, result = true) => ({ calls: [], lifted: [], can, result });

test("an all-cloak wing cloaks 5-8 s after a player is seen, stands still, and uncloaks when the hold ends", () => {
  const cloak = cloakOver(); const idle = { moves: [], ended: 0 };
  const player = new Set();
  const { tour } = make({ cloak, idle, player, stops: [BELT1] });
  const f = flight(); const t0 = 1_000_000;
  tour.dwell(f, t0);
  runWake(tour, f, t0 + WAKE_MS, t0 + 3_000);
  assert.deepEqual(cloak.calls, [], "no player yet: no cloak");
  player.add(OUT);
  const seen = t0 + 4_000;
  runWake(tour, f, seen, seen + 6_000);
  assert.equal(cloak.calls.length, 1, "cloaked once, for the whole wing");
  const after = cloak.calls[0].now - seen;
  assert.ok(after >= CLOAK_AFTER_MS[0] && after <= CLOAK_AFTER_MS[1] + WAKE_MS, "cloaked " + after + " ms after the player was seen");
  const orders = idle.moves.length;
  runWake(tour, f, cloak.calls[0].now, tour._testing.tourOf("f1").holdUntilMs - 1);
  assert.equal(idle.moves.length, orders, "a cloaked wing stands still: no orbit orders");
  assert.deepEqual(cloak.lifted, [], "still cloaked inside the hold");
  tour.dwell(f, tour._testing.tourOf("f1").holdUntilMs);
  assert.deepEqual(cloak.lifted, [0], "uncloaked when the hold ends, before the wing warps on");
});

test("a wing that cannot all cloak never cloaks and keeps orbiting; no player means no cloak", () => {
  const mixed = cloakOver(false); const idle = { moves: [], ended: 0 };
  const a = make({ cloak: mixed, idle, player: new Set([OUT, BELT1, BELT2]) }); const f = flight();
  a.tour.dwell(f, 1_000); runWake(a.tour, f, 1_000 + WAKE_MS, 60_000);
  assert.deepEqual(mixed.calls, []);
  assert.ok(idle.moves.length > 0, "it orbits instead");
  const quiet = cloakOver(true);
  const b = make({ cloak: quiet }); const g = flight("f2");
  b.tour.dwell(g, 1_000); runWake(b.tour, g, 1_000 + WAKE_MS, 300_000);
  assert.deepEqual(quiet.calls, [], "nobody on the grid: nobody to hide from");
});

test("a cloak that cannot be applied is not retried every wake; a fight or a drop lifts the cloak", () => {
  const refused = cloakOver(true, false);
  const a = make({ cloak: refused, player: new Set([OUT, BELT1, BELT2]) }); const f = flight();
  a.tour.dwell(f, 1_000); runWake(a.tour, f, 1_000 + WAKE_MS, a.tour._testing.tourOf("f1").holdUntilMs - 1);
  assert.equal(refused.calls.length, 1, "asked once at that stop, not on every wake");
  const cloak = cloakOver(true);
  const b = make({ cloak, player: new Set([OUT, BELT1, BELT2]) }); const g = flight("f2");
  b.tour.dwell(g, 1_000); runWake(b.tour, g, 1_000 + WAKE_MS, 10_000);
  assert.equal(cloak.calls.length, 1);
  b.tour.engage(g);
  assert.deepEqual(cloak.lifted, [0], "a marked attacker: the hull decloaks to fight");
});

// PR #406 patch FIX 1: a tour cloak never outlives the hold. release() is how the runtime ends a hold the tour did not end itself
// (a help call, a combat pin): every cloaked hull uncloaks, the hulls go back to the engine, and the tour is gone.
test("release uncloaks every tour-cloaked hull, hands the hulls back and drops the tour", () => {
  const cloak = cloakOver(); const idle = { moves: [], ended: 0 };
  const { tour, lines } = make({ cloak, idle, player: new Set([OUT, BELT1, BELT2]) });
  const f = { ...flight(), entityIDs: [1, 2] };
  tour.dwell(f, 1_000); runWake(tour, f, 1_000 + WAKE_MS, 12_000);
  assert.equal(tour._testing.tourOf("f1").cloaked.size, 2, "both hulls cloaked inside the hold");
  assert.equal(tour.holding("f1"), true);
  tour.release(f, "called");
  assert.deepEqual([...cloak.lifted].sort(), [0, 1], "every cloaked hull uncloaks");
  assert.equal(idle.ended, 1, "the hulls go back to the engine");
  assert.equal(tour.holding("f1"), false);
  assert.equal(tour._testing.tourSize(), 0, "the tour is dropped");
  assert.ok(lines.some(l => /->release called$/.test(l)), lines.join("\n"));
});
