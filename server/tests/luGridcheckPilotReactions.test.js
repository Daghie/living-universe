"use strict";

// Gridcheck layer A: the fixture rows of LU pilot reactions after the hostile-wings change (OWNER ADDITION
// 2 Dec 2026). No server, no world, no DB: the ports are fakes, so these run in lu-tests.slice alone.
// Design: internal-docs/go1q-30-gridcheck-pilots-design-20261202.md (S1-S10).
// Flight half: tools/gridcheck-scenarios/g1-g4 and internal-docs/go1q-30-gridcheck-flights-runbook-20261202.md.
//
// Rows:
//   FR-1  a point-carrying combat wing may hunt; police and non-point wings never (red on 6b2ffaa6c:
//         the module does not exist; the old probe kit also demanded a launcher kit and a hull kind).
//   FR-2  the search re-scans: the current public destination is kept while present, the nearest current
//         one is taken when it is gone, and an empty set is lost (red on base: no search at all).
//   FR-3  dwell, then the 90 s candidate timeout, then the next destination; exhaustion = not found.
//   FR-4  a scan that throws invents no fix: 'scan failed', then lost:not_found.
//   FR-5  LU-vs-LU prey filter: a pirate hunt may sight miners/haulers, never pirates, shelters, materialized
//         or encounter flights (unchanged code: green on base, a labelled regression pin).
//   FR-6  the fight/leave line vocabulary the flights quote (livingPilotLog formatter; pin).
//   FR-7  the search candidate set the ore-anomaly flight relies on: anomalies in, signatures out, nearest first.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGankRuntime } = require("../src/_secondary/livingGank/gankRuntime");
const { settingsFromConfig } = require("../src/_secondary/livingGank/gankRules");
const hunterIntel = require("../src/space/npc/hunterIntel");
const { groupPreyBySystem } = require("../src/space/npc/ambientTraffic/virtualHunterIntel");
const { createPilotLog } = require("../src/_secondary/livingPilotLog/livingPilotLog");

const MIN = 60_000;
const HIDDEN = 10 * MIN;
const at = (x, y = 0, z = 0) => ({ x, y, z });

// The gank runtime over fake ports, the same seam gankRuntime.test.js uses, reduced to the search rows.
function setup(overrides = {}) {
  const log = [];
  const flights = new Map();
  const player = { characterID: 7, shipID: 70, systemID: 100, present: true, docked: false, cloaked: false,
    capsule: false, position: at(0), bubbleID: "b1", warping: false, ...(overrides.player || {}) };
  const calls = { engage: 0, disengage: 0, claim: 0, release: 0, moves: [], scans: 0 };
  let rolls = overrides.rolls || [0, 0];
  let candidates = overrides.candidates || [
    { anchorID: 11, position: at(1_000), kind: "asteroidBelt" },
    { anchorID: 12, position: at(2_000), kind: "planet" },
  ];
  let sightedNow = overrides.sighted === true;
  let atCandidate = overrides.wingAt === true;
  const state = {};
  const settings = settingsFromConfig({ livingUniverseGankRollDebounceMinutes: 0, ...(overrides.config || {}) });
  const addFlight = (id, extra = {}) => { const flight = { flightID: id, ...extra }; flights.set(id, flight); return flight; };
  const d = {
    settings: () => settings, enabled: () => overrides.enabled !== false,
    rng: () => (rolls.length > 1 ? rolls.shift() : rolls[0]),
    band: () => overrides.band === undefined ? "low" : overrides.band,
    player: id => (id === player.characterID ? player : null),
    wings: () => [...flights.values()].map(flight => ({ flight })),
    allFlights: () => [...flights.values()],
    stateKey: () => state,
    claim: () => { calls.claim += 1; return true; },
    scan: () => { calls.scans += 1; return typeof candidates === "function" ? candidates() : candidates; },
    moveTo: (flight, op, candidate) => { calls.moves.push(candidate.anchorID); return true; },
    wingAt: () => atCandidate,
    sighted: () => sightedNow,
    release: () => {},
    mark: () => {}, log: m => log.push(m),
    engage: () => { calls.engage += 1; }, disengage: () => { calls.disengage += 1; },
    engaging: () => true, allowPod: () => {},
  };
  const runtime = createGankRuntime(d);
  return { runtime, player, calls, addFlight, flights, log, settings,
    setCandidates: value => { candidates = value; }, setSighted: value => { sightedNow = value; } };
}

// FR-1 - which wings may hunt a player (S2b/S4/S10).
// RED on 6b2ffaa6c: livingGank/wingCapability.js does not exist there (the old probeKit chose a probe kit).
test("FR-1 capability: a point-carrying combat/pirate-tackler wing hunts; police and non-point wings never", () => {
  const { createWingCapability, POINT_NAME } = require("../src/_secondary/livingGank/wingCapability");
  const doctrines = new Map([
    ["d-point", { modules: [{ name: "Warp Scrambler II" }, { name: "200mm AutoCannon II" }] }],
    ["d-disrupt", { modules: [{ name: "Warp Disruptor I" }] }],
    ["d-nopoint", { modules: [{ name: "200mm AutoCannon II" }, { name: "50MN Microwarpdrive II" }] }],
  ]);
  const capability = createWingCapability({ doctrineOf: actor => doctrines.get(actor && actor.doctrineID) || null });
  const combat = { actorID: 1, role: "combat", doctrineID: "d-point" };
  const noPoint = { actorID: 2, role: "combat", doctrineID: "d-nopoint" };
  const miner = { actorID: 3, role: "miner", doctrineID: "d-point" };
  const pirateTackler = { actorID: 4, role: "tackler", loreFleetRole: "tackler", pirateFactionKey: "angel_cartel", doctrineID: "d-disrupt" };

  assert.deepEqual(capability.capable({ flightID: "w1", family: "pirate" }, [combat, miner]),
    { tacklerIDs: [1] }, "only the point-carrying combat hull flies the search");
  assert.deepEqual(capability.capable({ flightID: "w2", family: "pirate" }, [pirateTackler]),
    { tacklerIDs: [4] }, "a pirate tackler with a point is a hunter too");
  assert.equal(capability.capable({ flightID: "w3", family: "police" }, [combat]),
    null, "a police wing is on patrol duty: never a player hunt, whatever its fit");
  assert.equal(capability.capable({ flightID: "w4", family: "pirate" }, [noPoint, miner]),
    null, "no point (or a non-combat role) never hunts");
  assert.ok(POINT_NAME.test("Warp Scrambler II") && POINT_NAME.test("Warp Disruptor I"));
  assert.equal(POINT_NAME.test("50MN Microwarpdrive II"), false);
});

// FR-2 - retarget on the 10 s re-scan (S3/S4/S9).
// RED on 6b2ffaa6c: base has hidden -> scanning (probes) -> engaging; there is no scan/move/retarget.
test("FR-2 the search re-scans: keep the current destination while it exists, take the nearest when it is gone", () => {
  const t = setup();
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);
  const op = flight.gankOp;
  assert.equal(op.phase, "searching");
  assert.deepEqual(t.calls.moves, [11], "sent to the first public destination");
  assert.ok(t.log.some(line => line.includes("searching 2 public destination(s)")));

  // The mark moves: its old destination vanishes from the new scan. The wing takes the nearest current one.
  t.setCandidates([{ anchorID: 13, position: at(3_000), kind: "asteroidBelt" },
    { anchorID: 12, position: at(2_000), kind: "planet" }]);
  t.runtime.tick(HIDDEN + 10_000);
  assert.deepEqual(t.calls.moves, [11, 13], "re-scan dropped anchor 11: the wing retargets the nearest candidate");

  // Anchor 13 survives at another position in the list: the wing keeps looking there (no wasted move).
  t.setCandidates([{ anchorID: 12, position: at(2_000), kind: "planet" },
    { anchorID: 13, position: at(3_000), kind: "asteroidBelt" }]);
  t.runtime.tick(HIDDEN + 20_000);
  assert.deepEqual(t.calls.moves, [11, 13], "the current destination is kept when it is still public");

  // Nothing public left: the mark is at a safe spot and the hunt is lost.
  t.setCandidates([]);
  t.runtime.tick(HIDDEN + 30_000);
  assert.equal(flight.gankOp, undefined);
  assert.equal(t.runtime.stats.notFound, 1);
  assert.ok(t.log.some(line => line.includes("the mark left the public destinations and the wing lost it")));
  assert.ok(t.log.some(line => line.includes("ended: lost:not_found")));
  assert.equal(t.calls.engage, 0, "no sighting, no fight");
});

// FR-3 - dwell / candidate timeout / exhaustion (S9).
// RED on 6b2ffaa6c: no candidate walk (probes -> engaging).
test("FR-3 dwell, then the 90 s candidate timeout, then the next; all visited and nobody seen = not found", () => {
  const t = setup({ wingAt: false });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);
  assert.deepEqual(t.calls.moves, [11]);

  t.runtime.tick(HIDDEN + 21_000);
  assert.deepEqual(t.calls.moves, [11], "not dwelled (the wing is not there) and not yet timed out");
  t.runtime.tick(HIDDEN + 90_000);
  assert.deepEqual(t.calls.moves, [11, 12], "candidate timeout skips an unreachable destination");
  t.runtime.tick(HIDDEN + 180_000);
  assert.equal(flight.gankOp, undefined);
  assert.ok(t.log.some(line => line.includes("searched 2 public destination(s) and found nobody")));
  assert.ok(t.log.some(line => line.includes("ended: lost:not_found")));
  assert.equal(t.calls.engage, 0);
});

// FR-4 - a broken scan never becomes a fix (S3/S5).
// RED on 6b2ffaa6c: no scan port; the probes step fails instead.
test("FR-4 a scan that throws logs 'scan failed', invents no fix, and ends lost:not_found", () => {
  const t = setup({ candidates: () => { throw new Error("boom"); } });
  const flight = t.addFlight("w");
  t.runtime.checkPlayer({ characterID: 7 }, 0);
  t.runtime.tick(HIDDEN);
  assert.equal(flight.gankOp, undefined);
  assert.ok(t.log.some(line => line.includes("scan failed: boom")));
  assert.ok(t.log.some(line => line.includes("nothing public to search")));
  assert.ok(t.log.some(line => line.includes("ended: lost:not_found")));
  assert.equal(t.calls.engage, 0, "a failed scan is not a sighting");
  assert.equal(t.runtime.stats.notFound, 1);
});

// FR-5 - LU-vs-LU prey filter (S7). Unchanged by the hostile-wings change: green on base, a regression pin.
test("FR-5 a pirate hunt may sight miners and haulers, never pirates, shelters, materialized or encounter flights", () => {
  const flights = [
    { flightID: "miner", family: "miner", currentSystemID: 1 },
    { flightID: "hauler", family: "hauler", currentSystemID: 1 },
    { flightID: "pirate", family: "pirate", currentSystemID: 1 },
    { flightID: "shelter", family: "miner", currentSystemID: 1, fleeShelter: true },
    { flightID: "materialized", family: "miner", currentSystemID: 1, materialized: true },
    { flightID: "encounter", family: "miner", currentSystemID: 1, encounterID: "scheduled-encounter" },
    { flightID: "other-system", family: "miner", currentSystemID: 2 },
  ];
  const bySystem = groupPreyBySystem(flights);
  assert.deepEqual(bySystem.get(1).map(flight => flight.flightID), ["miner", "hauler"]);
  assert.deepEqual(bySystem.get(2).map(flight => flight.flightID), ["other-system"]);
});

// FR-6 - the line vocabulary the aggression/protection flights quote (S1/S8). Pin: green on base.
test("FR-6 the pilot log carries the fight/leave verdict, reason and own/hostile/n the flights quote", () => {
  const lines = [];
  const pilotLog = createPilotLog({ info: line => lines.push(line), now: () => 1_000, debugAll: () => false });
  pilotLog.logState({ involved: true, flightID: "living_flight_7", entityID: 4_100, systemID: 30_000_001,
    from: "idle", to: "leave", reason: "hunt-no-backup", extra: { own: "1.0", hostile: "5.0", n: 2 } });
  pilotLog.logState({ involved: true, flightID: "living_flight_7", entityID: 4_101, systemID: 30_000_001,
    from: "idle", to: "fight", reason: "call", extra: { own: "3.0", hostile: "1.0", n: 1 } });
  assert.deepEqual(lines, [
    "[LivingPilot] flight=living_flight_7 ship=4100 system=30000001 state=idle->leave reason=hunt-no-backup own=1.0 hostile=5.0 n=2",
    "[LivingPilot] flight=living_flight_7 ship=4101 system=30000001 state=idle->fight reason=call own=3.0 hostile=1.0 n=1",
  ]);
});

// FR-7 - the candidate set the ore-anomaly flight relies on (S3/S4, owner addendum 2 Dec).
// RED on 6b2ffaa6c: hunterIntel did not export scanCandidates and its publicCandidates had no anomaly kind.
// (gankPlayerSearch.test.js covers the same function in more detail; this row is the Gridcheck set's own.)
test("FR-7 the search candidate set: anomalies are public, signatures are not, nearest to the searcher first", () => {
  const AU = 149_597_870_700;
  const p = (x) => ({ x: x * AU, y: 0, z: 0 });
  const locations = [
    { itemID: 1, kind: "station", position: p(1) },
    { itemID: 2, kind: "planet", position: p(2) },
    { itemID: 3, kind: "asteroidBelt", position: p(3) },
    { itemID: 4, kind: "universeAnomalySite", position: p(2) },
    { itemID: 5, kind: "universeSignatureSite", position: p(2) },
  ];
  const rows = hunterIntel.scanCandidates(p(0), p(2), locations, { order: "distance" });
  assert.deepEqual(rows.map(row => row.id), [1, 2, 4, 3]);
  assert.equal(rows.find(row => row.id === 4).kind, "universeAnomalySite");
  assert.equal(rows.some(row => row.id === 5), false, "a signature needs a probe: never a candidate");
  assert.deepEqual(hunterIntel.scanCandidates(p(0), p(12), locations), [], "a safe spot has no public destination");
});
