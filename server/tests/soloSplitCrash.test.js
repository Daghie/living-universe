"use strict";

// Solo split for existing worlds: crash test 9b (design 4.2/4.3, review M1). A split changes population
// rows; the economy is a second store. If the economy saved a job naming a split row and the population
// save of that split was lost (crash, kill -9), the restarted world would have a job for a flight that does
// not exist. The rows a change touched are held (soloSplitHeld) from every job writer until their save is
// durable, so an economy image taken at any point names only flights the pre-split population image has.
// Pure fake stores (the native faction logistics dispatcher over the dispatchFreight fixture); no world.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const { fixture, late, NOW } = require("./helpers/dispatchFreight");

// Late's crew "b" becomes a two-pilot wing at station 30, with freight waiting for it there.
function wingWorld() {
  const f = fixture();
  f.credit(late, 30, 34, 200);
  f.request(late, 40, 34, "grounded");
  f.livingState.actors.b2 = { ...structuredClone(f.livingState.actors.b), actorID: "b2", stockReservationID: "issue:b2" };
  f.livingState.flights.b.actorIDs = ["b", "b2"];
  return f;
}

// The split as the planner applies it to these rows: the parent keeps its first pilot, a new row takes
// the second, and both rows are held until the population save is durable.
function split(f, { held = true } = {}) {
  const parent = f.livingState.flights.b;
  f.livingState.flights.living_flight_0900 = { ...structuredClone(parent), flightID: "living_flight_0900", actorIDs: ["b2"] };
  f.livingState.actors.b2.flightID = "living_flight_0900";
  parent.actorIDs = ["b"];
  if (held) for (const row of [parent, f.livingState.flights.living_flight_0900]) row.soloSplitHeld = true;
}

const dispatch = async f => {
  const assigned = await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
  return { assigned, jobs: Object.values(f.state.jobs) };
};

test("control: without the hold, the dispatcher gives the new split row a job (the crash hole M1 closes)", async () => {
  const f = wingWorld();
  split(f, { held: false });
  f.livingState.flights.b.phase = "in_space";               // the parent is out; only the new row is free
  const { jobs } = await dispatch(f);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].assignedFlightID, "living_flight_0900", "a job names a row the crashed save never wrote");
});

test("crash 9b: an economy image taken while the split is not durable names only pre-split flights", async () => {
  const f = wingWorld();
  // The durable population image before the split: what a restart after a crash here reads back.
  const durablePopulation = structuredClone(f.livingState);
  split(f);
  const { assigned, jobs } = await dispatch(f);
  assert.equal(assigned, 0, "held rows take no job");
  // The economy store saves its pass; the population save of the split is lost (kill -9).
  const economyImage = structuredClone(f.state.jobs);
  for (const job of Object.values(economyImage)) {
    assert.ok(durablePopulation.flights[job.assignedFlightID], `${job.jobID} names ${job.assignedFlightID}, missing after restart`);
  }
  // Restart on the two images: every job's flight and every flight's pilots are where the images say.
  for (const flight of Object.values(durablePopulation.flights)) {
    for (const actorID of flight.actorIDs) assert.ok(durablePopulation.actors[actorID], `${flight.flightID}: ${actorID}`);
  }
  assert.equal(jobs.length, 0);
});

test("once the split's save is durable the hold is released and the solos take work", async () => {
  const f = wingWorld();
  split(f);
  assert.equal((await dispatch(f)).assigned, 0);
  for (const row of Object.values(f.livingState.flights)) delete row.soloSplitHeld;
  const { assigned, jobs } = await dispatch(f);
  assert.equal(assigned, 1);
  assert.ok(["b", "living_flight_0900"].includes(jobs[0].assignedFlightID), jobs[0].assignedFlightID);
});
