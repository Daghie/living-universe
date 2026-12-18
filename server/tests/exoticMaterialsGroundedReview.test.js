"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGroundedResearchReview } = require("../src/_secondary/exoticMaterials/groundedResearch");

test("the review orders only live own-faction requests and indexes delivered and receipted travelling cores once", () => {
  let requestReads = 0, flightReads = 0, operationReads = 0;
  const demands = {
    newer: { demandID: "newer", corporationID: 42, factionID: 1, createdAtMs: 20, status: "pending", requirements: [{ typeID: 10, quantity: 2 }] },
    older: { demandID: "older", corporationID: 42, factionID: 1, createdAtMs: 10, status: "pending", requirements: [{ typeID: 20, quantity: 1 }] },
    done: { demandID: "done", corporationID: 42, createdAtMs: 1, status: "fulfilled", requirements: [{ typeID: 30, quantity: 1 }] },
    staged: { demandID: "staged", corporationID: 42, createdAtMs: 2, status: "pending", requirements: [{ typeID: 30, quantity: 1 }], fulfilledQuantities: { 30: 1 } },
    foreign: { demandID: "foreign", corporationID: 43, factionID: 1, createdAtMs: 3, status: "pending", requirements: [{ typeID: 30, quantity: 1 }] },
  };
  const flights = {};
  for (let n = 0; n < 5000; n++) flights[`other-${n}`] = { flightID: `other-${n}` };
  flights.carrier = { manufacturerTrip: { factionID: 1, corporationID: 42, cargoToken: "trip" } };
  const view = createGroundedResearchReview({ state: {
    get replacementDemands() { requestReads++; return demands; },
    industryPilots: { a: { corporationID: 42, stationID: 100 }, b: { corporationID: 42, stationID: 200 } },
  }, livingState: { get flights() { flightReads++; return flights; } },
  goods: [10, 20, 30].map(typeID => ({ typeID, factionRecipe: { kind: "advanced" } })),
  recipeFor: good => ({ supported: true, datacores: [{ typeID: good.typeID, quantity: 2 }] }),
  factionOf: id => id === 42 ? 1 : 2,
  pool: { available: (_f, _t, station) => station === 100 ? 1 : station === 200 ? 2 : 0,
    getOperation: () => { operationReads++; return { status: "in-transit", items: [{ typeID: 20, quantity: 2 }] }; } },
  });
  const first = view.get(1, 100), second = view.get(1, 100);
  assert.deepEqual(first.bills.map(row => row.productTypeID), [20, 10]);
  assert.deepEqual(second.bills, first.bills);
  assert.equal(first.held.get(10), 3, "a staffed source is counted once");
  assert.equal(first.held.get(20), 5, "only receipted carried stock covers a journey");
  assert.equal(requestReads, 1); assert.equal(flightReads, 1); assert.equal(operationReads, 1);
});

test("a usable advanced copy or unresolved invention outcome holds priority until it is spent or fails", () => {
  const state = { replacementDemands: { a: { demandID: "a", corporationID: 42, status: "pending", requirements: [{ typeID: 10, quantity: 20 }] } },
    industryBlueprints: { a: { corporationID: 42, productTypeID: 10, original: false, runsRemaining: 1 } }, industryJobs: {} };
  const deps = { state, goods: [{ typeID: 10, factionRecipe: { kind: "advanced" } }],
    recipeFor: () => ({ supported: true, datacores: [{ typeID: 1, quantity: 2 }] }), factionOf: () => 1,
    pool: { available: () => 0 } };
  const bills = () => createGroundedResearchReview(deps).get(1, 100).bills;
  assert.equal(bills().length, 0);
  state.industryBlueprints.a.runsRemaining = 0;
  state.industryJobs.a = { corporationID: 42, productTypeID: 10, activity: "invention", status: "running" };
  assert.equal(bills().length, 0);
  state.industryJobs.a.status = "failed";
  assert.equal(bills().length, 1);
});
