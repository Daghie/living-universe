"use strict";

// The hostile-wing hunt runtime, no combat probes (owner 2 Dec 2026). A hunt is: roll -> hidden timer ->
// SEARCH (the previous hunt logic: public destinations from a scan, a visit to each, the wing's own
// 250 km sensors) -> commit on a real sighting -> fight.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGankRuntime } = require("../src/_secondary/livingGank/gankRuntime");
const { settingsFromConfig, bandOf } = require("../src/_secondary/livingGank/gankRules");
const { pickWing, pruneBlocked, friendlyStanding, factionOfWing } = require("../src/_secondary/livingGank/gankEligibility");

const MIN = 60_000;
const HIDDEN = 10 * MIN;

function setup(overrides = {}) {
  const log = [];
  const flights = new Map();
  const player = { characterID: 7, shipID: 70, systemID: 100, present: true, docked: false, cloaked: false,
    capsule: false, position: { x: 0, y: 0, z: 0 }, bubbleID: "b1", warping: false, ...(overrides.player || {}) };
  const calls = { engage: 0, disengage: 0, claim: 0, release: 0, pod: [], moves: [], scans: 0 };
  let rolls = overrides.rolls || [0];
  let candidates = overrides.candidates || [{ anchorID: 11, position: { x: 1000, y: 0, z: 0 }, kind: "asteroidBelt" }];
  let sightedNow = overrides.sighted === true;
  let atCandidate = overrides.wingAt === true;
  const state = {};
  const settings = settingsFromConfig({ livingUniverseGankRollDebounceMinutes: 0, ...(overrides.config || {}) });
  const addFlight = (id, extra = {}) => {
    const flight = { flightID: id, ...extra };
    flights.set(id, flight);
    return flight;
  };
  const d = {
    settings: () => settings, enabled: () => overrides.enabled !== false,
    rng: () => (rolls.length > 1 ? rolls.shift() : rolls[0]),
    band: () => overrides.band === undefined ? "low" : overrides.band,
    player: id => (id === player.characterID ? player : null),
    wings: () => [...flights.values()].map(flight => ({ flight })),
    allFlights: () => [...flights.values()],
    stateKey: () => state,
    claim: () => { calls.claim += 1; return overrides.claim !== false; },
    scan: () => { calls.scans += 1; return typeof candidates === "function" ? candidates() : candidates; },
    moveTo: (flight, op, candidate) => { calls.moves.push(candidate.anchorID); return overrides.moveTo !== false; },
    wingAt: () => atCandidate,
    sighted: () => sightedNow,
    release: () => { calls.release += 1; },
    mark: () => {}, log: m => log.push(m),
    engage: () => { calls.engage += 1; }, disengage: () => { calls.disengage += 1; },
    ...(overrides.contact ? { contact: overrides.contact } : {}),
    ...(overrides.grounded ? { grounded: overrides.grounded } : {}),
    engaging: () => overrides.engaging !== false, allowPod: (f, op, at) => { calls.pod.push(at); },
    // Issue 603: the wiring's own guard over a fake standings port.
    ...(overrides.standing ? { friendly: (p, entry) => friendlyStanding(overrides.standing, p, factionOfWing(entry.flight)) } : {}),
    ...(overrides.friendly ? { friendly: overrides.friendly } : {}),
  };
  const runtime = createGankRuntime(d);
  return { runtime, player, calls, addFlight, flights, log, settings,
    setRolls: r => { rolls = r; }, setSighted: v => { sightedNow = v; }, setAtCandidate: v => { atCandidate = v; },
    setCandidates: v => { candidates = v; } };
}

test("rules: bands, chances and the search settings (no probe scan)", () => {
  assert.equal(bandOf(0.9), null);
  assert.equal(bandOf(0.3), "low");
  assert.equal(bandOf(-0.5), "null");
  assert.equal(bandOf(0.2, true), null);
  const s = settingsFromConfig({});
  assert.equal(s.lowChancePercent, 20);
  assert.equal(s.nullChancePercent, 30);
  assert.equal(s.hiddenMs, HIDDEN);
  assert.equal(s.searchMs, 10 * MIN);
  assert.equal(s.dwellMs, 20_000);
  assert.equal(s.scanIntervalMs, 10_000);
  assert.equal(s.candidateTimeoutMs, 90_000);
  assert.equal("scanMs" in s, false, "no probe scan duration");
});

test("eligibility: a wing already hunting or on cooldown is out; the pick is random", () => {
  const a = { flight: { flightID: "a" } };
  const b = { flight: { flightID: "b" } };
  assert.equal(pickWing([a], { characterID: 1 }, 0, () => 0), a);
  a.flight.gankOp = { id: "x" };
  assert.equal(pickWing([a], { characterID: 1 }, 0), null);
  a.flight.gankOp = undefined;
  a.flight.gankBlockedUntil = { 1: 100 };
  assert.equal(pickWing([a], { characterID: 1 }, 50), null);
  assert.equal(pickWing([a], { characterID: 1 }, 150), a);
  assert.equal(pruneBlocked(a.flight, 150), true);
  assert.equal(a.flight.gankBlockedUntil, undefined);
  assert.equal(pickWing([], { characterID: 1 }, 0), null);
});

test("one roll for many wings; a failed roll starts nothing", () => {
  const t = setup({ rolls: [0.99] });
  t.addFlight("w1"); t.addFlight("w2"); t.addFlight("w3");
  const out = t.runtime.checkPlayer({ characterID: 7 }, 0);
  assert.deepEqual([out.rolled, out.gank], [true, false]);
  assert.equal(t.runtime.stats.rolls, 1);
  assert.equal(t.calls.claim, 0);
});

test("a winning roll pulls exactly one wing, and nothing runs twice for the same player", () => {
  const t = setup({ rolls: [0] });
  t.addFlight("w1"); t.addFlight("w2");
  assert.equal(t.runtime.checkPlayer({ characterID: 7 }, 0).gank, true);
  assert.equal(t.runtime.active.size, 1);
  assert.equal(t.runtime.checkPlayer({ characterID: 7 }, 1).reason, "busy");
});

test("chance is 20 in low and 30 in null", () => {
  const low = setup({ rolls: [0.25], band: "low" });
  low.addFlight("w");
  assert.equal(low.runtime.checkPlayer({ characterID: 7 }, 0).gank, false);
  const nul = setup({ rolls: [0.25], band: "null" });
  nul.addFlight("w");
  assert.equal(nul.runtime.checkPlayer({ characterID: 7 }, 0).gank, true);
});

test("high sec and unknown bands never roll", () => {
  const t = setup({ band: null });
  t.addFlight("w");
  assert.equal(t.runtime.checkPlayer({ characterID: 7 }, 0).reason, "band");
});

test("hidden 10 minutes, then the SEARCH: public destinations, one at a time, then a sighting commits", () => {
  const t = setup({ rolls: [0, 0] });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  const op = flight.gankOp;
  assert.equal(op.phase, "hidden");
  assert.equal(op.searchStartsAtMs, HIDDEN);
  t.runtime.tick(HIDDEN - 1);
  assert.equal(op.phase, "hidden");
  assert.equal(t.calls.scans, 0, "no scan before the timer");
  t.runtime.tick(HIDDEN);
  assert.equal(op.phase, "searching");
  assert.equal(t.calls.scans, 1);
  assert.deepEqual(t.calls.moves, [11], "the wing is sent to the first public destination");
  assert.equal(op.candidates[0].anchorID, 11);
  assert.equal(t.calls.engage, 0, "no sighting yet");
  t.setSighted(true);
  t.runtime.tick(HIDDEN + 1000);
  assert.equal(op.phase, "engaging");
  assert.equal(t.calls.engage, 1);
  assert.ok(t.log.some(m => m.includes("sighted character 7")));
});

test("a player inside an ANOMALY is searched: the anomaly is a public destination and the wing is sent there", () => {
  const anomaly = { anchorID: 9100, position: { x: 2_000, y: 0, z: 0 }, kind: "universeAnomalySite" };
  const t = setup({ rolls: [0, 0], candidates: [anomaly] });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);
  assert.deepEqual(t.calls.moves, [9100], "the wing warps to the anomaly beacon");
  assert.equal(flight.gankOp.candidates[0].kind, "universeAnomalySite");
  t.setSighted(true);
  t.runtime.tick(HIDDEN + 1000);
  assert.equal(flight.gankOp.phase, "engaging");
});

test("the search walks every public destination; all visited and nobody seen = not found", () => {
  const t = setup({ rolls: [0, 0], wingAt: true, candidates: [
    { anchorID: 11, position: { x: 1_000, y: 0, z: 0 }, kind: "asteroidBelt" },
    { anchorID: 12, position: { x: 2_000, y: 0, z: 0 }, kind: "planet" },
  ] });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);
  const op = flight.gankOp;
  assert.equal(op.phase, "searching");
  assert.deepEqual(t.calls.moves, [11]);
  t.runtime.tick(HIDDEN + 21_000);
  assert.deepEqual(t.calls.moves, [11, 12], "dwelled at the first candidate and moved to the second");
  t.runtime.tick(HIDDEN + 42_000);
  assert.equal(flight.gankOp, undefined, "the last candidate was visited: the hunt gives up");
  assert.ok(t.log.some(m => m.includes("lost:not_found")));
  assert.equal(t.runtime.stats.notFound, 1);
  assert.equal(t.calls.release, 1);
});

test("a mark that leaves every public destination is lost (a safe spot has no candidate)", () => {
  const t = setup({ rolls: [0, 0], wingAt: true });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);
  assert.equal(flight.gankOp.phase, "searching");
  t.setCandidates([]);                         // the next scan finds nothing public
  t.runtime.tick(HIDDEN + 10_000);
  assert.equal(flight.gankOp, undefined);
  assert.ok(t.log.some(m => m.includes("left the public destinations")));
  assert.ok(t.log.some(m => m.includes("lost:not_found")));
});

for (const [name, patch, reason] of [
  ["docks", { docked: true }, "docked"],
  ["cloaks", { cloaked: true }, "cloaked"],
  ["leaves the system", { systemID: 200 }, "left"],
  ["logs out", { present: false }, "left"],
]) {
  test(`gives up when the player ${name}, and the wing is blocked for two hours`, () => {
    const t = setup({ rolls: [0] });
    const flight = t.addFlight("w");
    t.runtime.checkPlayer({ characterID: 7 }, 0);
    Object.assign(t.player, patch);
    t.runtime.tick(1000);
    assert.equal(flight.gankOp, undefined);
    assert.equal(t.runtime.active.size, 0);
    assert.equal(t.calls.release, 1);
    assert.ok(t.log.some(m => m.includes(`lost:${reason}`)));
    assert.equal(flight.gankBlockedUntil[7], 1000 + 2 * 60 * MIN);
    Object.assign(t.player, { docked: false, cloaked: false, systemID: 100, present: true });
    assert.equal(t.runtime.checkPlayer({ characterID: 7 }, 2000).reason, "no-wing");
  });
}

test("playerGone ends the op from an event", () => {
  const t = setup({ rolls: [0] });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.playerGone(7, 5, "jump");
  assert.equal(flight.gankOp, undefined);
});

test("low sec never takes the pod; null sec waits the delay first", () => {
  for (const [band, expectKill] of [["low", true], ["null", false]]) {
    const t = setup({ rolls: [0], band, sighted: true });
    const flight = t.addFlight("w");
    t.runtime.checkPlayer({ characterID: 7 }, 0);
    t.runtime.tick(HIDDEN);                       // the search starts
    t.runtime.tick(HIDDEN + 1000);                // sighted: the hunt commits
    const op = flight.gankOp;
    assert.equal(op.phase, "engaging");
    t.player.capsule = true;
    t.runtime.tick(HIDDEN + 2000);
    if (expectKill) assert.equal(flight.gankOp, undefined, "low sec ends the hunt at the pod");
    else {
      assert.equal(op.podAllowedAtMs, HIDDEN + 2000 + 5000);
      assert.deepEqual(t.calls.pod, [op.podAllowedAtMs]);
    }
  }
});

test("the roll debounce and the live-op cap hold", () => {
  const t = setup({ rolls: [0.99], config: { livingUniverseGankRollDebounceMinutes: 10 } });
  t.addFlight("w");
  assert.equal(t.runtime.checkPlayer({ characterID: 7 }, 0).rolled, true);
  assert.equal(t.runtime.checkPlayer({ characterID: 7 }, MIN).reason, "debounce");
  assert.equal(t.runtime.checkPlayer({ characterID: 7 }, 11 * MIN).rolled, true);
});

test("disabled does nothing, and cleanup ends every op", () => {
  const off = setup({ enabled: false });
  off.addFlight("w");
  assert.equal(off.runtime.checkPlayer({ characterID: 7 }, 0).reason, "disabled");
  assert.equal(off.runtime.tick(0), 0);
  const t = setup({ rolls: [0] });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.cleanup(5);
  assert.equal(flight.gankOp, undefined);
  assert.equal(t.calls.disengage, 1);
  assert.equal(t.calls.release, 1);
});

test("a warp during the hidden timer waits for the landing, then the search starts; a warp later waits too", () => {
  const t = setup({ rolls: [0, 0] });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  const op = flight.gankOp;
  t.player.warping = true;
  t.runtime.tick(HIDDEN - 1000);                 // warping before the timer is over: nothing
  assert.equal(op.phase, "hidden");
  t.runtime.tick(HIDDEN + 5000);                 // timer over, still in warp: wait
  assert.equal(op.phase, "hidden");
  assert.equal(t.calls.scans, 0);
  t.player.warping = false;
  t.runtime.tick(HIDDEN + 10_000);
  assert.equal(op.phase, "searching");
  t.player.warping = true;                       // a warp during the search: wait, no sighting, no give-up
  t.runtime.tick(HIDDEN + 20_000);
  assert.equal(op.phase, "searching");
  assert.equal(t.calls.engage, 0);
});

test("fail-over: no contact on the target's grid within a minute of committing ends the op and blocks the wing", () => {
  let onGrid = false;
  const t = setup({ rolls: [0, 0], sighted: true, contact: () => onGrid });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);                         // the search starts
  t.runtime.tick(HIDDEN + 1_000);                 // sighted: the hunt commits
  const op = flight.gankOp;
  assert.equal(op.phase, "engaging");
  t.runtime.tick(HIDDEN + 2_000);                 // no contact yet: wait for the landing
  assert.equal(flight.gankOp, op);
  onGrid = true;
  t.runtime.tick(HIDDEN + 3_000);
  assert.ok(op.contactAtMs);
  onGrid = false;
  t.runtime.tick(HIDDEN + 5 * MIN);               // contact was made once: no fail-over afterwards
  assert.equal(flight.gankOp, op);

  const u = setup({ rolls: [0, 0], sighted: true, contact: () => false });
  const lost = u.addFlight("w");
  u.runtime.checkPlayer({ characterID: 7 }, 0);
  u.runtime.tick(HIDDEN);
  u.runtime.tick(HIDDEN + 1_000);                 // sighted -> engaging
  u.runtime.tick(HIDDEN + 2_000);                 // grounded: the minute starts
  u.runtime.tick(HIDDEN + 63_000);
  assert.equal(lost.gankOp, undefined);
  assert.ok(u.log.some(m => m.includes("lost:no-contact")));
  assert.equal(lost.gankBlockedUntil[7], HIDDEN + 63_000 + 2 * 60 * MIN);
  assert.equal(u.calls.release, 1);
});

test("a wing that reached the target and then left the grid ends after a minute", () => {
  let onGrid = true;
  const t = setup({ rolls: [0, 0], sighted: true, contact: () => onGrid });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);                          // the search starts
  t.runtime.tick(HIDDEN + 1_000);                  // sighted: the hunt commits
  const op = flight.gankOp;
  t.runtime.tick(HIDDEN + 2_000);
  assert.ok(op.contactAtMs);
  onGrid = false;                                  // it warped away
  t.runtime.tick(HIDDEN + 10_000);
  t.runtime.tick(HIDDEN + 60_000);
  assert.equal(flight.gankOp, op);
  onGrid = true;                                   // back: the clock resets
  t.runtime.tick(HIDDEN + 65_000);
  onGrid = false;
  t.runtime.tick(HIDDEN + 70_000);
  t.runtime.tick(HIDDEN + 131_000);
  assert.equal(flight.gankOp, undefined);
  assert.ok(t.log.some(m => m.includes("ended: done")));
});

test("a fight that vanished without ever reaching the target ends as no-contact", () => {
  const t = setup({ rolls: [0, 0], sighted: true, contact: () => false, engaging: false });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);
  t.runtime.tick(HIDDEN + 1_000);                  // sighted -> engaging, then the fight is already gone
  t.runtime.tick(HIDDEN + 2_000);
  assert.equal(flight.gankOp, undefined);
  assert.ok(t.log.some(m => m.includes("lost:no-contact")));
});

test("a saved op in the hidden phase is adopted by a new runtime and carries on", () => {
  const t = setup({ rolls: [0] });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  const before = flight.gankOp;
  // What a save holds: the flight as JSON. A NEW runtime on a new state object must adopt it.
  const loaded = JSON.parse(JSON.stringify(flight));
  const calls = { engage: 0 };
  const second = createGankRuntime({
    settings: () => t.settings, enabled: () => true, rng: () => 0, band: () => "low",
    player: id => (id === 7 ? t.player : null), wings: () => [{ flight: loaded }], allFlights: () => [loaded],
    stateKey: () => ({}), claim: () => true, scan: () => [{ anchorID: 11, position: { x: 1, y: 0, z: 0 } }],
    moveTo: () => true, wingAt: () => true, sighted: () => true, release: () => {}, mark: () => {}, log: () => {},
    engage: () => { calls.engage += 1; }, disengage: () => {}, engaging: () => true, allowPod: () => {},
  });
  second.tick(5 * MIN);
  assert.equal(loaded.gankOp.phase, "hidden", "adopted, not restarted");
  assert.equal(loaded.gankOp.searchStartsAtMs, before.searchStartsAtMs);
  second.tick(HIDDEN);
  assert.equal(loaded.gankOp.phase, "searching");
  second.tick(HIDDEN + 1_000);
  assert.equal(loaded.gankOp.phase, "engaging");
  assert.equal(calls.engage, 1);
  assert.equal(second.describe().live, 1);
});

// ---- issue 603: no hunt on a player the wing's faction likes -------------------------------------------------------
const { isPositiveStanding } = require("../src/space/npc/ambientTraffic/standingSign");
const PIRATE = 500010;
// A fake raw-standings port: char[factionID] for the player, corp[factionID] for the player's corporation.
function standings(char = {}, corp = {}) {
  const port = { char, corp, reads: 0, positive: isPositiveStanding };
  port.character = (characterID, factionID) => { port.reads += 1; return port.char[factionID] ?? 0; };
  port.corporation = (corporationID, factionID) => { port.reads += 1; return port.corp[factionID] ?? 0; };
  return port;
}
const withCorp = { corporationID: 98000001 };

test("issue 603: a character standing above 0 with the wing's faction means no hunt", () => {
  const t = setup({ rolls: [0], standing: standings({ [PIRATE]: 0.5 }), player: withCorp });
  t.addFlight("w", { homeFactionID: PIRATE });
  const out = t.runtime.checkPlayer({ characterID: 7 }, 0);
  assert.deepEqual([out.rolled, out.reason], [false, "positive_standing"]);
  assert.equal(t.calls.claim, 0);
  assert.equal(t.runtime.active.size, 0);
  assert.equal(t.runtime.stats.positiveStanding, 1);
  assert.equal(t.runtime.stats.rolls, 0, "no roll is spent");
});

test("issue 603: a positive player-corporation standing refuses too; exact 0 and a float residue are fair game", () => {
  const corp = standings({ [PIRATE]: 0 }, {});
  corp.corp[PIRATE] = 0.3;
  const t = setup({ rolls: [0], standing: corp, player: withCorp });
  t.addFlight("w", { homeFactionID: PIRATE });
  assert.equal(t.runtime.checkPlayer({ characterID: 7 }, 0).reason, "positive_standing");
  const zero = standings({ [PIRATE]: 0 });
  const u = setup({ rolls: [0], standing: zero, player: withCorp });
  u.addFlight("w", { homeFactionID: PIRATE });
  assert.equal(u.runtime.checkPlayer({ characterID: 7 }, 0).gank, true, "0.0 is not friendly");
  const residue = standings({ [PIRATE]: 1e-16 });
  const v = setup({ rolls: [0], standing: residue, player: withCorp });
  v.addFlight("w", { homeFactionID: PIRATE });
  assert.equal(v.runtime.checkPlayer({ characterID: 7 }, 0).gank, true, "a float residue under epsilon is not friendly");
});

test("issue 603: the standing is read again at the search start and before the attack", () => {
  const port = standings({ [PIRATE]: 0 });
  const t = setup({ rolls: [0], standing: port, player: withCorp });
  t.addFlight("w", { homeFactionID: PIRATE });
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  const readsAtRoll = port.reads;
  t.runtime.tick(HIDDEN);
  const readsAtSearchStart = port.reads;
  assert.equal(readsAtSearchStart > readsAtRoll, true, "read at the search start");
  t.setSighted(true);
  port.char[PIRATE] = 0.5;                        // the standing turned positive during the search
  t.runtime.tick(HIDDEN + 1000);
  assert.equal(t.flights.get("w").gankOp, undefined);
  assert.ok(t.log.some(m => m.includes("aborted:positive_standing")));
  assert.equal(t.calls.engage, 0, "never attacked");
});

test("issue 603: an unreadable standing refuses, under its own reason", () => {
  const t = setup({ rolls: [0], friendly: () => "standing_read_failed" });
  t.addFlight("w");
  const out = t.runtime.checkPlayer({ characterID: 7 }, 0);
  assert.deepEqual([out.rolled, out.reason], [false, "standing_read_failed"]);
  assert.equal(t.runtime.stats.standingReadFailed, 1);
});
