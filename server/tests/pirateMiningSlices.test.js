"use strict";
// L14 / #274 (PLAN-perf-scale 19 Nov 2026): a pirate mining pass cut into time slices.
// Each launch attempt costs simulated time on an injected clock; the pass may spend
// livingUniversePirateMiningSliceMs before it hands the rest to resume() a second later.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createPirateMining } = require("../src/_secondary/pirateMining");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");

// `count` ready ore wings in system 1; `belts` free belts per home system (systems 1-3).
function fixture({ count = 8, sliceMs = 0, attemptMs = 10, belts = 4, supply = true } = {}) {
  const flights = {}, starts = [], calls = { site: 0, plans: 0, release: 0, ice: 0, markMeta: 0 };
  let now = 0;
  for (let i = 0; i < count; i++) {
    flights[`w${i}`] = { flightID: `w${i}`, family: "miner", rung: 3, homeFactionID: 500020 + (i % 2),
      homeCorporationID: 1000157, currentSystemID: 1, operationalBaseStationID: 10, phase: "docked",
      actorIDs: [i, i + 100], pirateMining: { resource: "ore" } };
  }
  const state = { flights };
  const beltList = id => Array.from({ length: belts }, (_, b) => ({ itemID: id * 100 + b, position: { x: b, y: 0, z: 0 } }));
  const dispatchBelts = createMiningBeltDispatch({ flights: () => flights, belts: id => [1, 2, 3].includes(Number(id)) ? beltList(id) : [],
    mineables: ({ systemID }) => beltList(systemID).map(b => ({ beltID: b.itemID, remainingQuantity: 5, yieldTypeID: 1230 })),
    snapshots: () => [{ typeID: 1230 }], compatible: (s, r) => s.typeID === r.yieldTypeID });
  const d = { state: () => state, mark() {}, holdUnits: () => 0, supplied: () => true, beltDispatch: dispatchBelts,
    clock: () => now, sliceMs: () => sliceMs,
    releaseOrdinaryOrder: () => { calls.release++; },
    prioritizeIce: () => { calls.ice++; return null; },
    markMeta: () => { calls.markMeta++; },
    destinations: () => [1, 2, 3].map(systemID => ({ systemID, systemIDs: [1, systemID] })),
    site(systemID, _moon, typeID, selection) {
      calls.site++; now += attemptMs;
      const picked = selection.pass.select(selection.miner, { systemID, resourceFamily: "ore", kind: "duty" },
        selection.nowMs, { first: true, pirate: true });
      selection.reason = picked.reason;
      return picked.belt && { systemID, anchorID: picked.belt.itemID, dutyAnchorID: picked.belt.itemID,
        resourceFamily: "ore", kind: "duty", typeID };
    },
    journeys: { assign(id, journey) { flights[id].missionJourney = journey; starts.push({ id, ...journey }); return { success: true }; } },
  };
  if (supply) d.supplyTargets = rows => { calls.plans++; return new Map(); };
  const dispatch = createPirateMining(d);
  return { flights, state, starts, calls, d, dispatch, get now() { return now; }, set now(value) { now = value; } };
}

const launched = f => Object.values(f.flights).filter(w => w.lowsecExpedition)
  .map(w => `${w.flightID}@${w.lowsecExpedition.site.systemID}:${w.lowsecExpedition.site.anchorID}`).sort();

test("a cut pass launches the rest of its wings in later slices, each within the slice budget", () => {
  const f = fixture({ count: 8, sliceMs: 25, attemptMs: 10 });
  f.dispatch(0);
  const first = f.starts.length;
  assert.ok(first >= 1 && first <= 3, `first slice launched ${first}`);
  assert.equal(f.dispatch.pending(), true);
  let second = 1_000, slices = 1;
  while (f.dispatch.pending() && slices < 20) {
    const before = f.now;
    assert.equal(f.dispatch.resume(second), true);
    // The budget is checked before each attempt, so a slice ends at most one attempt past it.
    assert.ok(f.now - before <= 25 + 10, `slice ${slices} spent ${f.now - before} ms`);
    second += 1_000; slices++;
  }
  assert.equal(f.starts.length, 8, "every ready wing launched within the pass");
  assert.ok(slices >= 3, `spread over ${slices} slices`);
  const metrics = f.dispatch.metrics();
  assert.equal(metrics.passes, 1);
  assert.equal(metrics.lastPass.launches, 8);
  assert.equal(metrics.open, false);
  assert.equal(f.dispatch.resume(second), false, "nothing open: resume does nothing");
});

test("a sliced pass makes the same launches as one unbounded pass", () => {
  const whole = fixture({ count: 10, sliceMs: 0, belts: 3 });
  whole.dispatch(0);
  assert.equal(whole.dispatch.pending(), false, "0 keeps the one-pass behaviour");
  const sliced = fixture({ count: 10, sliceMs: 15, belts: 3 });
  sliced.dispatch(0);
  for (let t = 1_000; sliced.dispatch.pending() && t < 60_000; t += 1_000) sliced.dispatch.resume(t);
  assert.deepEqual(launched(sliced), launched(whole));
  assert.equal(launched(whole).length, 9, "three systems x three belts; the tenth wing finds them occupied");
});

test("plan, releases and ice priority run once per pass, not once per slice", () => {
  const f = fixture({ count: 6, sliceMs: 15 });
  f.dispatch(0);
  for (let t = 1_000; f.dispatch.pending(); t += 1_000) f.dispatch.resume(t);
  assert.ok(f.dispatch.metrics().slices >= 3);
  assert.equal(f.calls.plans, 1);
  assert.equal(f.calls.ice, 1);
  assert.equal(f.calls.release, 6, "one ordinary-order release check per flight per pass");
  assert.equal(f.state.pirateMiningSupply.revision, 1, "the trip report is written once, when the pass finishes");
});

test("a pass coming due while one is open finishes the open one first, then starts", () => {
  const f = fixture({ count: 30, sliceMs: 15, belts: 12 });
  f.dispatch(0);
  f.dispatch.resume(1_000);
  assert.equal(f.dispatch.pending(), true);
  const plansBefore = f.calls.plans;
  f.dispatch(1_000);
  assert.equal(f.dispatch.metrics().slices, 2, "no second slice in the same second");
  f.dispatch(15_000);
  assert.equal(f.calls.plans, plansBefore, "the due pass does not re-plan while one is open");
  for (let t = 16_000; f.dispatch.metrics().passes < 2 && t < 100_000; t += 1_000) f.dispatch.resume(t);
  assert.equal(f.dispatch.metrics().passes, 2, "the due pass started once the open one finished");
});

test("an open pass older than a minute rolls over: report written, unreached wings go first in a fresh pass", () => {
  const old = fixture({ count: 12, sliceMs: 15, belts: 12 });
  old.dispatch(0);
  const unreached = Object.values(old.flights).filter(w => !w.lowsecExpedition).map(w => w.flightID);
  assert.ok(unreached.length >= 8);
  assert.equal(old.state.pirateMiningSupply, undefined, "no report while the pass is open");
  old.now = 0;
  old.dispatch.resume(61_000);
  const metrics = old.dispatch.metrics();
  assert.equal(metrics.rolledPasses, 1);
  assert.equal(metrics.droppedPasses, 0);
  assert.equal(old.state.pirateMiningSupply.revision >= 1, true, "the rolled pass wrote its trip report");
  assert.equal(metrics.passes, 2, "a fresh pass with a new plan started at once");
  assert.equal(old.calls.plans, 2);
  const firstLaunchesOfNewPass = old.starts.slice(-2).map(start => start.id);
  for (const id of firstLaunchesOfNewPass) assert.ok(unreached.includes(id), `${id} had waited`);
});

test("a pass needing more than a minute of slices finishes instead of being re-planned", () => {
  const f = fixture({ count: 150, sliceMs: 15, attemptMs: 10, belts: 50 });
  f.dispatch(0);
  let at = 0;
  while (f.dispatch.pending() && at < 400_000) { at += 1_000; f.dispatch.resume(at); }
  const metrics = f.dispatch.metrics();
  assert.ok(metrics.slices >= 70, `${metrics.slices} slices (> 60 s at one a second)`);
  assert.equal(metrics.rolledPasses, 0, "the age limit grew with the work left");
  assert.equal(metrics.passes, 1);
  assert.equal(f.calls.plans, 1);
  assert.equal(f.starts.length, 150);
});

test("a wing cut in the middle of its candidates resumes with the untried ones only", () => {
  // No free site anywhere: each slice affords one attempt; the wing tries each home system once.
  const f = fixture({ count: 1, sliceMs: 5, attemptMs: 50, belts: 0 });
  f.dispatch(0);
  for (let at = 1_000; f.dispatch.pending() && at < 20_000; at += 1_000) f.dispatch.resume(at);
  assert.equal(f.calls.site, 3, "three home systems, three attempts, none repeated");
  assert.equal(f.dispatch.metrics().slices, 3);
  assert.equal(f.dispatch.pending(), false);
});

test("resuming a wing cannot expand its original eight domestic candidates", () => {
  const f = fixture({ count: 1, sliceMs: 5, attemptMs: 50, belts: 0 });
  f.d.destinations = () => Array.from({ length: 9 }, (_, i) => ({ systemID: i + 1, systemIDs: [1, i + 1] }));
  f.dispatch(0);
  for (let at = 1_000; f.dispatch.pending() && at < 20_000; at += 1_000) f.dispatch.resume(at);
  assert.equal(f.dispatch.pending(), false);
  assert.equal(f.calls.site, 8, "resuming cannot promote the ninth system after a visit changes the ranking");
});

test("an open pass is dropped when the population is replaced", () => {
  const replaced = fixture({ count: 12, sliceMs: 15 });
  replaced.dispatch(0);
  replaced.state.flights = {};
  assert.equal(replaced.dispatch.resume(1_000), false);
  assert.equal(replaced.dispatch.metrics().droppedPasses, 1);
});

test("one slow attempt still runs: every slice makes progress", () => {
  const f = fixture({ count: 3, sliceMs: 5, attemptMs: 50 });
  f.dispatch(0);
  assert.equal(f.starts.length, 1);
  f.dispatch.resume(1_000);
  f.dispatch.resume(2_000);
  assert.equal(f.starts.length, 3);
});

test("the runtime wires the slice setting and resumes only an open pass", t => {
  let ports = null, pending = false;
  const calls = [];
  const fake = Object.assign(nowMs => calls.push(["dispatch", nowMs]), {
    pending: () => pending, resume: nowMs => { calls.push(["resume", nowMs]); return true; },
    metrics: () => ({ slices: 7 }) });
  t.mock.method(require("../src/space/npc/ambientTraffic/livingLowsecExpeditions"), "createExpeditions", () => ({}));
  t.mock.method(require("../src/_secondary/pirateMining"), "createPirateMining", d => { ports = d; return fake; });
  t.mock.method(require("../src/space/npc/ambientTraffic/livingEconomyReprocessing"), "listOreGoods", () => []);
  const runtime = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionRuntime").createExpeditionRuntime({
    world: { getAsteroidBeltsForSystem: () => [] }, state: () => ({ flights: {} }), pirateMiningSliceMs: () => 25 });
  assert.equal(ports.sliceMs(), 25);
  assert.equal(runtime.resumePirates(1_000), false);
  runtime.dispatchPirates(2_000);
  pending = true;
  assert.equal(runtime.resumePirates(3_000), true);
  assert.deepEqual(calls, [["dispatch", 2_000], ["resume", 3_000]]);
  assert.deepEqual(runtime.pirateMiningMetrics(), { slices: 7 });
  const descriptor = require("../src/space/npc/ambientTraffic/livingModules/pirateMiningSlices");
  const main = require("../src/space/npc/ambientTraffic/livingModules/pirateMining");
  assert.equal(descriptor.gateKey, main.gateKey);
  assert.ok(descriptor.order < main.order && descriptor.tickIntervalMs === 1000);
});

test("the slice setting is declared once, matches the schema and defaults to 10 ms", () => {
  const schema = require("../src/config/schema/xeve.js").find(row => row.key === "livingUniversePirateMiningSliceMs");
  const { applyClamp } = require("../src/space/npc/ambientTraffic/livingModuleHost");
  const spec = require("../src/space/npc/ambientTraffic/livingModuleClamps").pirateMining.sliceMs;
  assert.equal(schema.defaultValue, 10);
  assert.equal(applyClamp(spec, {}), 10);
  assert.equal(applyClamp(spec, { livingUniversePirateMiningSliceMs: 0 }), 0);
  assert.equal(applyClamp(spec, { livingUniversePirateMiningSliceMs: 5000 }), 1000);
});
