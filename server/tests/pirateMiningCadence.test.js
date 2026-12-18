"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createPirateMining } = require("../src/_secondary/pirateMining");

function fixture() {
  const miner = { flightID: "miner", family: "miner", rung: 3, homeFactionID: 500020,
    homeCorporationID: 1000157, currentSystemID: 1, operationalBaseStationID: 10,
    phase: "mission_travel", pirateMining: { resource: "ore" } };
  const flights = { miner }, plans = [], starts = [];
  const d = { state: () => ({ flights }), mark() {}, holdUnits: () => 0, supplied: () => true,
    destinations: () => [{ systemID: 1, systemIDs: [1] }],
    supplyTargets(rows, nowMs) {
      plans.push({ nowMs, wings: rows.map(row => row.flightID) });
      return new Map(rows.map(row => [`${row.homeCorporationID}:${row.currentSystemID}`, [
        { systemID: 2, systemIDs: [1, 2], typeID: 17467, requestedUnits: 100,
          requiresEscort: false },
      ]]));
    },
    site: (systemID, _moon, typeID) => ({ systemID, anchorID: systemID * 100, typeID }),
    journeys: { assign(id, journey) {
      flights[id].missionJourney = journey;
      starts.push({ id, ...journey });
      return { success: true };
    } },
  };
  return { miner, flights, plans, starts, d, dispatch: createPirateMining(d) };
}

test("a pirate ore wing docking between supply passes waits for its shortage check before home fallback", () => {
  for (const arrival of [15_000, 30_000, 45_000]) {
    const f = fixture();
    f.dispatch(0);
    f.miner.phase = "docked";
    f.dispatch(arrival);
    assert.equal(f.starts.length, 0, `arrival at ${arrival}: no unplanned home trip`);
    assert.equal(f.plans.length, 1, "waiting adds no supply planning or source survey");
    f.dispatch(60_000);
    assert.equal(f.starts.length, 1);
    assert.equal(f.miner.lowsecExpedition.typeID, 17467);
    assert.equal(f.miner.lowsecExpedition.supply, true);
    assert.deepEqual(f.plans.at(-1).wings, ["miner"]);
  }
});

test("a checked pirate wing still takes home work when the supply pass has no usable offer", () => {
  const f = fixture();
  f.d.supplyTargets = () => new Map();
  f.dispatch = createPirateMining(f.d);
  f.dispatch(0);
  f.miner.phase = "docked";
  f.dispatch(15_000);
  assert.equal(f.starts.length, 0);
  f.dispatch(60_000);
  assert.equal(f.starts.length, 1);
  assert.equal(f.miner.lowsecExpedition.supply, undefined);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 1);
});

test("pirate moon dispatch and adapters without supply planning retain their ordinary cadence", () => {
  const f = fixture();
  f.dispatch(0);
  f.miner.phase = "docked";
  delete f.d.supplyTargets;
  f.dispatch = createPirateMining(f.d);
  f.dispatch(15_000);
  assert.equal(f.starts.length, 1);

  const moon = fixture();
  moon.miner.pirateMining.resource = "moon";
  moon.flights.escort = { ...moon.miner, flightID: "escort", family: "escort",
    phase: "docked", pirateMining: undefined, pirateMiningEscort: true };
  moon.dispatch(0);
  moon.miner.phase = "docked";
  moon.dispatch(15_000);
  assert.equal(moon.miner.lowsecExpedition.typeID, 0);
  assert.equal(moon.starts.length, 2);
});
