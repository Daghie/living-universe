"use strict";
// Fighter escape (combat-w1 item 5): dock | warp | burnOut | stay, plans in memory only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFighterEscape, CELESTIAL_REUSE_MS } = require("../src/_secondary/livingCombatPilots/fighterEscape");

const PHASE = { WARPING_ACROSS_SYSTEM: "warping_across_system", ALIGNING: "aligning" };
const ship = (itemID, x = 0) => ({ itemID, position: { x, y: 0, z: 0 } });

function fixture(extra = {}) {
  const s = { logs: [], warps: [], docks: [], burns: [], replans: [], changes: [], landed: true, status: 0, timer: false,
    ships: [ship(1), ship(2)], stationReach: false, dockResult: { success: true }, now: 1_000_000, ...extra };
  const station = { itemID: 5001, radius: 1000, position: { x: s.stationReach ? 0 : 9_000_000, y: 0, z: 0 } };
  const celestials = [{ itemID: 7001, radius: 1e6, position: { x: 5e9, y: 0, z: 0 } }, { itemID: 7002, radius: 1e6, position: { x: -5e9, y: 0, z: 0 } }];
  s.escape = createFighterEscape({ PHASE,
    live: () => s.ships, landed: () => s.landed, scrambleStatus: () => s.status,
    hasWeaponsTimer: () => s.timer, stations: () => s.noStation ? [] : [station], celestials: () => celestials,
    unit: () => 0, warp: (...a) => { s.warps.push(a.slice(2, 4)); return { success: true }; },
    dock: (r, route, f, id) => { s.docks.push(id); return s.dockResult; },
    replan: () => s.replans.push(1), burn: (_scene, ships, from) => s.burns.push(from.length),
    attackers: () => s.attackersGone ? [] : (s.attackerAt ? [s.attackerAt] : [{ x: 1, y: 0, z: 0 }]),
    mark() { s.marks = (s.marks || 0) + 1; }, log: f => s.logs.push(f), callOpen: () => s.callOpen === true,
    onChange: (id, state, reason) => s.changes.push([state, reason]) });
  s.flight = { flightID: "f1", currentSystemID: 1, phase: PHASE.WARPING_ACROSS_SYSTEM };
  s.tick = () => s.escape.physical({}, { kind: "network" }, s.flight, {}, s.now);
  return s;
}
const reasons = s => s.logs.map(l => l.reason);

test("not pointed, no weapons timer: warp to an allowed station, then dock (reason=dock)", () => {
  const s = fixture();
  s.escape.order(s.flight, s.now);
  assert.equal(s.tick(), "done");
  assert.deepEqual(s.warps, [[5001, 2000]]);
  assert.deepEqual(reasons(s), ["dock"]);
  assert.equal(s.logs[0].to, "escape_dock");
  s.landed = false; assert.equal(s.tick(), "free", "the travel machine carries the warp");
  s.landed = true; assert.equal(s.tick(), "done");
  assert.deepEqual(s.docks, [5001]);
  assert.equal(s.escape.size(), 0, "plan gone once docked");
  assert.deepEqual(s.changes.map(c => c[0]), ["leaving", "ended"]);
});

test("a weapons timer forbids the dock: warp to a celestial instead (reason=warp), then carry on from there", () => {
  const s = fixture({ timer: true });
  s.escape.order(s.flight, s.now);
  s.tick();
  assert.deepEqual(reasons(s), ["warp"]);
  assert.equal(s.warps[0][0], 7001);
  s.attackersGone = true;                          // (AMENDMENT 2: the attacker is no longer on the grid it left)
  s.tick();                                        // landed
  assert.equal(s.replans.length, 1);
  assert.equal(s.escape.size(), 0);
});

test("the celestial just used is not used again for ten minutes", () => {
  const s = fixture({ timer: true });
  s.escape.order(s.flight, s.now); s.tick(); s.tick();
  s.escape.order(s.flight, s.now + 1000); s.now += 1000; s.tick();
  assert.equal(s.warps[1][0], 7002);
  s.tick();
  s.escape.order(s.flight, s.now + 1000); s.now += CELESTIAL_REUSE_MS; s.tick();
  assert.equal(s.warps[2][0], 7001, "the first one is free again after ten minutes");
});

test("pointed by a disruptor only: burn away (reason=burnOut), warp once the point drops", () => {
  const s = fixture({ status: 1 });
  s.escape.order(s.flight, s.now);
  assert.equal(s.tick(), "done");
  assert.deepEqual(s.burns, [1]);
  assert.deepEqual(reasons(s), ["burnOut"]);
  s.tick();
  assert.deepEqual(reasons(s), ["burnOut"], "one burnOut line, not one per tick");
  assert.equal(s.warps.length, 0);
  s.status = 0; s.tick();
  assert.equal(s.warps.length, 1);
  assert.deepEqual(reasons(s), ["burnOut", "dock"]);
});

test("scrambled: it stays and fights (reason=stay), and resumes leaving once the scram drops", () => {
  const s = fixture({ status: 2 });
  s.escape.order(s.flight, s.now);
  assert.equal(s.tick(), null, "null = the pin holds it on the grid");
  assert.deepEqual(reasons(s), ["stay"]);
  assert.deepEqual(s.changes.at(-1), ["staying", "stay"]);
  s.tick();
  assert.deepEqual(reasons(s), ["stay"]);
  assert.equal(s.warps.length, 0);
  s.status = 0; s.tick();
  assert.deepEqual(s.changes.at(-1), ["leaving", "scram-dropped"]);
  assert.equal(s.warps.length, 1);
});

test("already at the station door with no timer: dock where it stands", () => {
  const s = fixture({ stationReach: true });
  s.escape.order(s.flight, s.now);
  assert.equal(s.tick(), "done");
  assert.deepEqual(s.docks, [5001]);
  assert.equal(s.warps.length, 0);
});

test("a weapons timer at the station door waits instead of docking", () => {
  const s = fixture({ timer: true, noStation: true });
  s.escape.order(s.flight, s.now);
  s.tick(); // celestial warp
  s.landed = true;
  s.escape.cancel("f1");
  assert.equal(s.escape.size(), 0);
});

test("cancel and leaving the system end the plan; nothing is left in memory", () => {
  const s = fixture({ timer: true });
  s.escape.order(s.flight, s.now); s.tick();
  assert.equal(s.escape.size(), 1);
  s.flight.currentSystemID = 2;
  assert.equal(s.tick(), null);
  assert.equal(s.escape.size(), 0);
  s.escape.order(s.flight, s.now); s.escape.cancel("f1");
  assert.equal(s.escape.size(), 0);
  assert.equal(s.escape.recentSize(), 0);
  assert.equal(s.tick(), null, "no plan: the flight is untouched");
});

test("order is idempotent: a second order for a flight already leaving does nothing", () => {
  const s = fixture();
  assert.equal(s.escape.order(s.flight, s.now), true);
  assert.equal(s.escape.order(s.flight, s.now), false);
  assert.equal(s.escape.counters.ordered, 1);
});

test("the bounded escape map ends its evicted flight and logs the eviction once", () => {
  const s = fixture();
  s.escape.order(s.flight, s.now);
  for (let i = 0; i < 256; i++) s.escape.order({ ...s.flight, flightID: `other-${i}` }, s.now);
  assert.equal(s.escape.size(), 256);
  assert.equal(s.escape.active(s.flight.flightID), false);
  assert.equal(s.escape.active("other-0"), true, "only the oldest plan is evicted");
  assert.deepEqual(s.changes.filter(([state]) => state === "ended"), [["ended", "evicted"]]);
  assert.deepEqual(s.logs.filter(l => l.reason === "evicted"), [{ flightID: s.flight.flightID, entityID: 0,
    systemID: s.flight.currentSystemID, from: "leave", to: "escape_ended", reason: "evicted", involved: true }]);
  s.escape.cancel(s.flight.flightID);
  assert.equal(s.logs.filter(l => l.reason === "evicted").length, 1);
});

test("reset ends every live escape through its runtime notification, once per plan", () => {
  const s = fixture();
  s.escape.order(s.flight, s.now);
  s.escape.order({ ...s.flight, flightID: "f2" }, s.now);
  s.escape.reset();
  assert.equal(s.escape.size(), 0);
  assert.equal(s.escape.recentSize(), 0);
  assert.deepEqual(s.changes.filter(([state]) => state === "ended"), [["ended", "reset"], ["ended", "reset"]]);
  s.escape.reset();
  assert.equal(s.changes.filter(([state]) => state === "ended").length, 2);
});

test("a flight whose hunt became active is called off (hunt-exempt) and left alone", () => {
  const s = fixture({ timer: true });
  s.escape = createFighterEscape({ PHASE, live: () => s.ships, landed: () => true, scrambleStatus: () => 0,
    hasWeaponsTimer: () => true, stations: () => [], celestials: () => [], unit: () => 0, warp: () => ({ success: true }),
    dock: () => ({ success: false }), replan() {}, burn() {}, mark() {}, log() {}, exempt: () => true,
    onChange: (id, state, reason) => s.changes.push([state, reason]) });
  s.escape.order(s.flight, s.now);
  assert.equal(s.tick(), null);
  assert.equal(s.escape.size(), 0);
  assert.deepEqual(s.changes.at(-1), ["ended", "hunt-exempt"]);
});

test("movement lease: set on the hulls while leaving, cleared at once when the plan turns to staying or ends (CPL)", () => {
  const s = fixture();
  s.escape.order(s.flight, s.now);
  s.tick();                                                    // warps toward the station
  assert.ok(s.ships.every(h => h.flightEscapeUntilMs > s.now), "leaving: the flight owns the hulls");
  s.landed = false; s.tick();                                  // in its warp
  assert.ok(s.ships.every(h => h.flightEscapeUntilMs > s.now), "still leaving");
  s.status = 2; s.tick();                                      // scrambled: stays and fights
  assert.ok(s.ships.every(h => h.flightEscapeUntilMs === 0), "staying: the behaviour loop flies them again at once");
  s.status = 0; s.tick();
  assert.ok(s.ships.every(h => h.flightEscapeUntilMs > s.now), "leaving again");
  s.escape.cancel(s.flight.flightID); s.tick();
  assert.ok(s.ships.every(h => h.flightEscapeUntilMs === 0), "plan ended: cleared on the next pass");
});

test("a wing aligning for its escape warp is left to the travel machine; pointed by a disruptor while aligning it burns away, and warps when the point drops (CPL)", () => {
  const s = fixture();
  s.escape.order(s.flight, s.now);
  s.tick();                                                    // warp planned to the station
  assert.equal(s.warps.length, 1);
  s.flight.phase = PHASE.ALIGNING;                            // aligning for it (landed: not in warp yet)
  assert.equal(s.tick(), "free", "aligning: no re-plan, the travel machine carries the warp");
  assert.equal(s.warps.length, 1, "the warp is not planned again every pass");
  s.status = 1;                                                // a disruptor lands while it aligns
  assert.equal(s.tick(), "done");
  assert.ok(s.burns.length >= 1, "it burns away from the pointer");
  s.status = 0;                                                // the point drops while it still aligns
  assert.equal(s.tick(), "free", "point dropped: back to the travel machine, which issues the warp");
});

// ---- AMENDMENT 2 (SPEC-journey-leave-holds-fire, IPL F1-F7): no return to the left grid while the attacker is there ----------
const { leftGridHolds, LEFT_GRID_HOLD_MS, LEFT_GRID_CAP_MS } = require("../src/_secondary/livingCombatPilots/fighterEscape");
const MIN = 60_000;
// A police wing at its gate (0,0,0) that leaves with a weapons timer (celestial exit); its hulls fly to where they warp.
function shelterFixture(extra = {}) {
  const s = fixture({ timer: true, ...extra });
  const where = { 7001: { x: 5e9, y: 0, z: 0 }, 7002: { x: -5e9, y: 0, z: 0 } };
  const warp = s.escape;   // (keep the fixture's own escape)
  s.flyTo = id => { for (const h of s.ships) h.position = { ...where[id] }; };
  s.leave = () => {
    s.escape.order(s.flight, s.now);
    assert.equal(s.tick(), "done");
    assert.ok([7001, 7002].includes(s.warps.at(-1)[0]), "escape warp to a celestial");
    s.flyTo(s.warps.at(-1)[0]);
  };
  s.pass = (ms = 2_000) => { s.now += ms; return s.tick(); };
  void warp;
  return s;
}

test("leftGridHolds (pure): attacker on the left grid AND (< 3 min OR call open), never 10 min or more", () => {
  const left = { position: { x: 0, y: 0, z: 0 }, atMs: 0 };
  const there = [{ x: 9_000, y: 0, z: 0 }], gone = [], away = [{ x: 9e9, y: 0, z: 0 }];
  assert.equal(leftGridHolds(left, there, 1 * MIN), true);
  assert.equal(leftGridHolds(left, gone, 1 * MIN), false, "attacker gone: return at once (C17)");
  assert.equal(leftGridHolds(left, away, 1 * MIN), false, "attacker elsewhere in the system");
  assert.equal(leftGridHolds(left, there, LEFT_GRID_HOLD_MS), false, "3 min, call closed: resume (C18)");
  assert.equal(leftGridHolds(left, there, 5 * MIN, true), true, "call still open and attacker there: still held (C20)");
  assert.equal(leftGridHolds(left, there, LEFT_GRID_CAP_MS, true), false, "10 min hard cap");
  assert.equal(leftGridHolds(null, there, 0), false);
});

test("R4: a plan police wing that left (attacker stays at the gate) shelters at its celestial: 0 replans / warps back for 3 min, then it returns", () => {
  const s = shelterFixture();
  s.leave();
  s.marks = 0;
  assert.equal(s.pass(), "done", "landed at the celestial");
  assert.equal(s.replans.length, 0, "no replan back to the gate");
  assert.equal(s.escape.active("f1"), true, "the plan is kept (sheltering)");
  assert.equal(s.logs.filter(l => l.reason === "shelter").length, 1, "one shelter line");
  let passes = 1;
  while (s.now + 2_000 < 1_000_000 + LEFT_GRID_HOLD_MS) { s.pass(); passes += 1; }
  assert.equal(s.replans.length, 0, "0 replans while held");
  assert.equal(s.warps.length, 1, "0 warps while held");
  assert.ok(passes <= 92, `pick checks <= ~90 in 3 min (${passes})`);
  assert.equal(s.marks, 0, "no dirty mark while sheltering");
  assert.equal(s.logs.filter(l => l.reason === "shelter").length, 1, "<= 1 log line per shelter episode");
  assert.ok(s.flight.nextTransitionAtMs - s.now <= 2_000, "re-checked on the existing ~2 s pass");
  s.pass();
  assert.equal(s.replans.length, 1, "after 3 min the normal plan resumes");
  assert.equal(s.escape.size(), 0, "plan ended");
});

test("C17: the attacker leaves the left grid at +60 s -> the wing may return at once", () => {
  const s = shelterFixture();
  s.leave();
  s.pass();
  for (let i = 0; i < 29; i += 1) s.pass();
  assert.equal(s.replans.length, 0);
  s.attackersGone = true;
  s.pass();
  assert.equal(s.replans.length, 1, "returns on the next pass");
});

test("C18 + C20 + cap: after 3 min with the call closed it resumes; with the call open it stays held, but never past 10 min", () => {
  const open = shelterFixture({ callOpen: true });
  open.leave();
  while (open.now < 1_000_000 + 5 * MIN) open.pass();
  assert.equal(open.replans.length, 0, "call open + attacker there at 5 min: still held (C20)");
  while (open.now < 1_000_000 + LEFT_GRID_CAP_MS - 2_000) open.pass();
  assert.equal(open.replans.length, 0);
  open.pass(); open.pass();
  assert.equal(open.replans.length, 1, "10 min hard cap: resume");
  const closed = shelterFixture();
  closed.leave();
  while (closed.now < 1_000_000 + LEFT_GRID_HOLD_MS + 2_000) closed.pass();
  assert.equal(closed.replans.length, 1, "call closed: resume after 3 min");
});

test("C18 (loop): a second leave against the same attackers right after the return shelters 3 min again: no faster than 1 return per 3 min", () => {
  const s = shelterFixture();
  s.leave();
  while (s.replans.length === 0) s.pass();
  const firstReturn = s.now;
  for (const h of s.ships) h.position = { x: 0, y: 0, z: 0 };   // back at the gate, shot again, leaves again
  s.leave();
  while (s.replans.length === 1 && s.now < firstReturn + 20 * MIN) s.pass();
  assert.ok(s.now - firstReturn >= LEFT_GRID_HOLD_MS, `second return ${(s.now - firstReturn) / 1000} s after the first`);
});

test("C22: a help-call order (cancel 'call') during the shelter drops it: plan gone, lease off at once (F5)", () => {
  const s = shelterFixture();
  s.leave();
  s.pass(); s.pass();
  assert.ok(s.ships.every(h => h.flightEscapeUntilMs > s.now), "sheltering: the plan owns the hulls (they sit still)");
  s.escape.cancel("f1", "call");
  assert.equal(s.escape.active("f1"), false);
  s.pass();
  assert.ok(s.ships.every(h => h.flightEscapeUntilMs === 0), "lease cleared on the next pass");
  assert.equal(s.replans.length, 0, "the call order, not the replan, moves the wing");
});

test("F5: when the shelter ends the lease ends in the same pass (no 6 s lag)", () => {
  const s = shelterFixture();
  s.leave();
  s.pass();
  s.attackersGone = true;
  s.pass();
  assert.equal(s.escape.size(), 0);
  assert.ok(s.ships.every(h => h.flightEscapeUntilMs === 0));
});

test("C23 (F4): the attacker follows the wing to its shelter celestial -> it escapes again at once to another exit", () => {
  const s = shelterFixture();
  s.leave();
  s.pass();
  assert.equal(s.escape.active("f1"), true);
  s.attackerAt = { x: 5e9 + 20_000, y: 0, z: 0 };   // landed beside the wing
  s.pass();
  assert.equal(s.warps.length, 2, "a new exit warp");
  assert.equal(s.warps[1][0], 7002, "to another celestial (not the one just used)");
  assert.equal(s.replans.length, 0);
});

test("roaming control (b84502d3): a roaming gang never shelters; its plan ends at the landing, no route replan", () => {
  const s = shelterFixture();
  s.flight.roamingGroupID = "group";
  s.leave();
  assert.equal(s.pass(), "done");
  assert.equal(s.escape.size(), 0, "ended at the landing");
});
