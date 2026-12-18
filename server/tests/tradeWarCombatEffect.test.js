"use strict";

// Market lane C measurement: the combat-effect counter and comparison rule (factionMarkets/combatEffect.js).
// The rule decides whether trade wars "limit combat a lot" (owner Q3, 7 Dec 2026); every row below is the
// rule BITING: each verdict is produced by numbers that should produce it, and a short or empty baseline
// is INCONCLUSIVE, never a pass.
//
// RED on dev before this lane: combatEffect.js does not exist there, so this file cannot load.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const combatEffect = require("../src/_secondary/factionMarkets/combatEffect");

const HOUR = 3_600_000, NOW = 500 * HOUR;

function livingState({ flights = { police: 40, pirate: 18 }, counters = {} } = {}) {
  const state = { flights: {}, metrics: {} };
  for (const [family, count] of Object.entries(flights)) {
    for (let index = 0; index < count; index += 1) {
      state.flights[`${family}-${index}`] = { flightID: `${family}-${index}`, family };
    }
  }
  Object.assign(state.metrics, counters);
  state.metrics.campaigns = { a: { shipLosses: 3 }, b: { shipLosses: 2 } };
  return state;
}

function sampleAt(hours, counters, war = {}) {
  const state = livingState({ counters });
  return combatEffect.sample({ nowMs: NOW + hours * HOUR, livingState: state,
    warSpend: { warsOpen: war.warsOpen ?? 0, warGoods: war.warGoods ?? 0, warSpendISK: war.warSpendISK ?? 0,
      warBudgetISK: war.warBudgetISK ?? 0, warScoreUnits: war.warScoreUnits ?? 0 } });
}

// A run of 30 hours with `perHour` events of each fight kind: one sample an hour, counters cumulative.
function run(perHour, { hours = 30, war = {} } = {}) {
  const samples = [];
  for (let hour = 0; hour <= hours; hour += 1) {
    samples.push(sampleAt(hour, {
      encountersScheduled: Math.round(perHour.scheduled * hour),
      encountersResolved: Math.round(perHour.resolved * hour),
      encountersCalledOff: Math.round(perHour.calledOff * hour),
      responsesDispatched: Math.round(perHour.responses * hour),
      responsesArrived: Math.round(perHour.responses * hour),
    }, war));
  }
  return combatEffect.summarizeRun(samples, "run");
}

test("C-effect-1 one sample reads the conflict counters, campaign hull losses and wing families", () => {
  const row = sampleAt(2, { encountersScheduled: 11, encountersResolved: 7, encountersCalledOff: 1,
    responsesDispatched: 9, responsesArrived: 8 });
  assert.equal(row.encountersScheduled, 11);
  assert.equal(row.encountersResolved, 7);
  assert.equal(row.encountersCalledOff, 1);
  assert.equal(row.responsesDispatched, 9);
  assert.equal(row.shipLosses, 5, "hull losses are summed from the per-campaign metrics");
  assert.equal(row.patrolFlights, 40);
  assert.equal(row.huntFlights, 18);
});

test("C-effect-2 rates are cumulative deltas per hour; standing counts are means", () => {
  const summary = run({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 }, { hours: 30 });
  assert.equal(summary.samples, 31);
  assert.equal(summary.hours, 30);
  assert.ok(Math.abs(summary.rates.encountersResolvedPerHour - 1) < 1e-9);
  assert.ok(Math.abs(summary.rates.responsesDispatchedPerHour - 0.5) < 1e-9);
  assert.equal(summary.means.patrolFlights, 40);
});

test("C-effect-3 equal combat in both runs is NO MATERIAL LIMIT", () => {
  const off = run({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 });
  const on = run({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 });
  const verdict = combatEffect.compareRuns(off, on);
  assert.equal(verdict.verdict, "NO MATERIAL LIMIT");
  assert.equal(Math.round(verdict.indexRatio * 100), 100);
});

test("C-effect-4 a 20% drop in the combined index is NOTICEABLE, not a pass and not a limit", () => {
  const off = run({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 });
  const on = run({ scheduled: 1.6, resolved: 0.8, calledOff: 0.1, responses: 0.4 });
  assert.equal(combatEffect.compareRuns(off, on).verdict, "NOTICEABLE");
});

test("C-effect-5 a 40% drop in the combined index LIMITS COMBAT A LOT", () => {
  const off = run({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 });
  const on = run({ scheduled: 1.2, resolved: 0.6, calledOff: 0.1, responses: 0.3 });
  const verdict = combatEffect.compareRuns(off, on);
  assert.equal(verdict.verdict, "LIMITS COMBAT A LOT");
  assert.match(verdict.reason, /combined combat index/);
});

test("C-effect-6 resolved fights under half the OFF rate LIMITS COMBAT A LOT even when the index holds", () => {
  const off = run({ scheduled: 4, resolved: 2, calledOff: 0.1, responses: 0.5 });
  const on = run({ scheduled: 4, resolved: 0.8, calledOff: 0.1, responses: 2.0 });
  const verdict = combatEffect.compareRuns(off, on);
  assert.equal(verdict.verdict, "LIMITS COMBAT A LOT");
  assert.match(verdict.reason, /resolved fights 40%/);
});

test("C-effect-7 a short run is INCONCLUSIVE, never a pass", () => {
  const short = run({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 }, { hours: 6 });
  assert.equal(combatEffect.compareRuns(short, short).verdict, "INCONCLUSIVE");
});

test("C-effect-8 an OFF baseline with no fights is INCONCLUSIVE, never a pass", () => {
  const none = run({ scheduled: 0, resolved: 0, calledOff: 0, responses: 0 });
  const on = run({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 });
  assert.equal(combatEffect.compareRuns(none, on).verdict, "INCONCLUSIVE");
});

test("C-effect-9 the war side travels in the same sample: open wars, goods, spend and score", () => {
  const row = sampleAt(1, {}, { warsOpen: 2, warGoods: 40, warSpendISK: 1234, warBudgetISK: 5000, warScoreUnits: 77 });
  assert.deepEqual({ warsOpen: row.warsOpen, warGoods: row.warGoods, warSpendISK: row.warSpendISK,
    warBudgetISK: row.warBudgetISK, warScoreUnits: row.warScoreUnits },
  { warsOpen: 2, warGoods: 40, warSpendISK: 1234, warBudgetISK: 5000, warScoreUnits: 77 });
});

// ---- per faction and per trade-war side (owner 9 Dec 2026 12:11) ----------------------------------
// RED on the base (d8fabf376): sample() has no lossesByFaction / lossesBySide / fightsPerHour fields and
// createLossTracker / sideOf do not exist.

const MIN = 60_000;
const CAIRN = 500001, GALL = 500004, AMARR = 500003; // any three distinct factionIDs
function loss(factionID, atMs, id) { return { lostAtMs: atMs, actorID: `a${id}`, factionID, cause: "conflict", encounterID: `e${id}` }; }
function war(attacker, defender, extra = {}) {
  return { id: `tw:${attacker}:${defender}`, factionID: attacker, enemyFactionID: defender, status: "open", openedAtMs: NOW - 10 * HOUR, ...extra };
}

test("C-side-1 two factions at war, losses on both sides: exact per-faction and per-side counts", () => {
  const tracker = combatEffect.createLossTracker();
  const campaigns = [war(CAIRN, GALL)];
  tracker.ingest([], campaigns); // baseline
  tracker.snapshot({ nowMs: NOW, encountersResolved: 10 });
  const log = [
    loss(CAIRN, NOW + 5 * MIN, 1), loss(CAIRN, NOW + 6 * MIN, 2), loss(CAIRN, NOW + 7 * MIN, 3),
    loss(GALL, NOW + 8 * MIN, 4), loss(GALL, NOW + 9 * MIN, 5),
    loss(AMARR, NOW + 10 * MIN, 6),
  ].reverse(); // the runtime keeps newest first
  tracker.ingest(log, campaigns);
  const row = combatEffect.sample({ nowMs: NOW + HOUR, livingState: livingState(),
    losses: tracker.snapshot({ nowMs: NOW + HOUR, encountersResolved: 16 }) });
  assert.deepEqual(row.lossesBySide, { warAttacker: 3, warDefender: 2, notInWar: 1 });
  assert.deepEqual(row.lossesByFaction, { [CAIRN]: 3, [GALL]: 2, [AMARR]: 1 });
  assert.deepEqual(row.lossesHourBySide, { warAttacker: 3, warDefender: 2, notInWar: 1 });
  assert.equal(row.fightsPerHour, 6, "6 fights resolved in 1 game hour");
});

test("C-side-2 a non-war loss is notInWar; a closed war covers only losses up to its close", () => {
  assert.equal(combatEffect.sideOf(AMARR, NOW, [war(CAIRN, GALL)]), "notInWar");
  assert.equal(combatEffect.sideOf(GALL, NOW, [war(CAIRN, GALL)]), "warDefender");
  assert.equal(combatEffect.sideOf(CAIRN, NOW, [war(CAIRN, GALL)]), "warAttacker");
  const closed = war(CAIRN, GALL, { status: "closed", closedAtMs: NOW - HOUR });
  assert.equal(combatEffect.sideOf(CAIRN, NOW - 2 * HOUR, [closed]), "warAttacker", "inside the war");
  assert.equal(combatEffect.sideOf(CAIRN, NOW, [closed]), "notInWar", "after the war closed");
  assert.equal(combatEffect.sideOf(0, NOW, [war(CAIRN, GALL)]), "notInWar", "no faction");
  const both = [war(CAIRN, GALL), war(GALL, AMARR)];
  assert.equal(combatEffect.sideOf(GALL, NOW, both), "warAttacker", "both sides counts once, as attacker");
});

test("C-side-3 the log backlog is only the baseline; a repeated row is never counted twice", () => {
  const tracker = combatEffect.createLossTracker();
  const old = [loss(CAIRN, NOW - HOUR, 1)];
  tracker.ingest(old, []);
  tracker.ingest(old, []);
  const fresh = [loss(CAIRN, NOW + MIN, 2), ...old];
  tracker.ingest(fresh, []);
  tracker.ingest(fresh, []);
  assert.deepEqual(tracker.snapshot({ nowMs: NOW, encountersResolved: 0 }).lossesByFaction, { [CAIRN]: 1 });
});

test("C-side-4 two losses in the same millisecond are both counted, once", () => {
  const tracker = combatEffect.createLossTracker();
  tracker.ingest([loss(CAIRN, NOW, 1)], []);
  tracker.ingest([loss(CAIRN, NOW, 2), loss(CAIRN, NOW, 1)], []);
  tracker.ingest([loss(CAIRN, NOW, 2), loss(CAIRN, NOW, 1)], []);
  assert.equal(tracker.snapshot({ nowMs: NOW }).lossesByFaction[CAIRN], 1);
});

test("C-side-5 a full log of new rows is flagged as a possible overflow", () => {
  const tracker = combatEffect.createLossTracker();
  tracker.ingest([], []);
  const full = Array.from({ length: 500 }, (_, i) => loss(CAIRN, NOW + (500 - i) * 1000, i));
  tracker.ingest(full, []);
  assert.equal(tracker.snapshot({ nowMs: NOW }).lossLogOverflows, 1);
});

test("C-side-6 summarizeRun and compareRuns report per-side and per-faction hull losses per hour", () => {
  const rows = [0, 10].map(hour => ({ ...sampleAt(hour, { encountersResolved: hour * 3 }),
    lossesBySide: { warAttacker: hour * 2, warDefender: hour, notInWar: 0 },
    lossesByFaction: { [CAIRN]: hour * 2, [GALL]: hour } }));
  const summary = combatEffect.summarizeRun(rows, "x");
  assert.deepEqual(summary.lossesBySidePerHour, { warAttacker: 2, warDefender: 1, notInWar: 0 });
  assert.deepEqual(summary.lossesByFactionPerHour, { [CAIRN]: 2, [GALL]: 1 });
  assert.equal(summary.rates.fightsPerHour, 3);
  const cmp = combatEffect.compareRuns(summary, summary);
  assert.equal(cmp.sides.bySide.find(r => r.side === "warAttacker").on, 2);
  assert.equal(cmp.sides.byFaction.length, 2);
});

test("C-side-7 the sample line without a tracker keeps the old fields and zero new ones", () => {
  const row = sampleAt(1, { encountersResolved: 3 });
  assert.equal(row.encountersResolved, 3);
  assert.deepEqual(row.lossesBySide, { warAttacker: 0, warDefender: 0, notInWar: 0 });
  assert.deepEqual(row.lossesByFaction, {});
  assert.equal(row.fightsPerHour, 0);
});
