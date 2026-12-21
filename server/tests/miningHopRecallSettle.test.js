"use strict";
// 101 MN10/MN11: ore mined before a recall or a trip timeout during a belt hop is handed in exactly once.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningSiteJourney } = require("../src/_secondary/miningSiteJourney");
const { createMiningSiteContinuation } = require("../src/_secondary/miningSiteContinuation");

// As the economy: a record that is not closed cannot be deposited; a deposit happens once.
function deposits() {
  const log = [];
  return { log, settle(flight, _route, nowMs) {
    const m = flight.miningManifest;
    if (!m.completedAtMs || m.depositedAtMs) return;
    log.push((m.ore || []).reduce((s, r) => s + r.quantity, 0));
    m.depositStatus = "delivered"; m.depositedAtMs = nowMs; } };
}
// A wing that finished belt 1, reopened its record for belt 2 (continuation hop) and was then recalled.
function hopFlight() {
  return { flightID: "f1", family: "miner", missionID: "", routeID: "r1",
    miningManifest: { cycleID: "o1", siteSequence: 1, siteTravelPending: true, completedAtMs: 0,
      ore: [{ typeID: 1230, quantity: 700 }] },
    miningSiteTransition: { moving: true },
    miningSiteJourney: { ownerID: "o1", status: "outbound", homeRouteID: "r1" },
    lastMissionJourney: { ownerID: "o1", status: "returned" }, nextTransitionAtMs: 0 };
}
const journeyWith = bank => createMiningSiteJourney({ settle: bank.settle, clearSearch() {}, mark() {} });

test("(a) recall mid-hop: ore handed in once on arrival", () => {
  const bank = deposits(), site = journeyWith(bank), flight = hopFlight();
  site.tick({}, flight, 9000);
  assert.deepEqual(bank.log, [700], "ore of the finished belt handed in on arrival");
  assert.equal(flight.miningSiteJourney, undefined);
  site.tick({}, flight, 9500); // nothing left to settle
  assert.deepEqual(bank.log, [700], "never twice");
  assert.equal(flight.miningSiteTransition, undefined);
  assert.equal(flight.miningManifest.siteTravelPending, undefined);
});

test("(b) trip timeout mid-hop: manifest closed, ore handed in once", () => {
  const bank = deposits(), flight = hopFlight(); delete flight.lastMissionJourney;
  const { resume } = createMiningSiteContinuation({ expired: () => true, mark() {}, search: { clear() {} },
    dispatch: { use() { throw Error("unused"); } }, checkpoint: () => true });
  assert.equal(resume(flight, 5000), false);
  assert.ok(flight.miningManifest.completedAtMs > 0, "manifest not left reopened");
  assert.equal(flight.miningManifest.siteTravelPending, undefined);
  assert.equal(flight.miningSiteTransition, undefined);
  bank.settle(flight, "r1", 6000); bank.settle(flight, "r1", 6100);
  assert.deepEqual(bank.log, [700]);
});

test("(c) restart mid-hop (save + reload), then arrival: still exactly once", () => {
  const bank = deposits(), site = journeyWith(bank), flight = JSON.parse(JSON.stringify(hopFlight()));
  site.tick({}, flight, 9000); site.tick({}, flight, 9100);
  assert.deepEqual(bank.log, [700]);
});

test("a hop with no ore, or a closed record, is left alone", () => {
  const bank = deposits(), site = journeyWith(bank), flight = hopFlight();
  flight.miningManifest.ore = [];
  site.tick({}, flight, 9000);
  assert.equal(flight.miningManifest.completedAtMs, 0);
  assert.deepEqual(bank.log, []);
});
