"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();

const { stageCamp, atStage } = require("./helpers/npcHuntScenarios");
const { huntTargetEntityID } = require("../src/space/npc/ambientTraffic/pirateHuntTarget");

test("camp: virtual discovery", { skip: reference.available ? false : reference.reason }, (t) => {
  const { now, flights, leader } = atStage(t, stageCamp, "virtual-discovery");
  assert.ok(leader, "virtual gate observation must reach the production hunt coordinator");
  assert.equal(leader.pirateHunt.report.targetActorID, "prey");
  assert.equal(leader.pirateHunt.report.observedAtMs, now);
  assert.equal(leader.pirateHunt.phase, "stalking");
  assert.equal(flights.every(f => !f.materialized), true);
});

test("camp: support travel", { skip: reference.available ? false : reference.reason }, (t) => {
  const { leader, support } = atStage(t, stageCamp, "support-travel");
  assert.ok(leader.pirateHunt.supportIDs.length > 0);
  assert.notEqual(support.missionJourney.status, "arrived");
  assert.equal(leader.pirateHunt.phase, "stalking");
});

test("camp: virtual commitment", { skip: reference.available ? false : reference.reason }, (t) => {
  const { flights, leader } = atStage(t, stageCamp, "virtual-commitment");
  assert.equal(leader.pirateHunt.phase, "committed");
  assert.equal(flights.filter(f => f.family === "pirate" && !f.missionJourney).length, 1);
  assert.equal(flights.every(f => !f.materialized), true);
});

test("camp: materialized continuity", { skip: reference.available ? false : reference.reason }, (t) => {
  const { leader, support, huntID, prey, preyResult, state, first, second } = atStage(t, stageCamp, "materialized-continuity");
  assert.equal(preyResult.success, true, preyResult.errorMsg);
  assert.equal(leader.materialized, true, leader.lastError);
  assert.equal(support.materialized, true, support.lastError);
  assert.equal(leader.pirateHunt.id, huntID, "entering the system continues the same hunt");
  // The sighting still says what was seen off-grid; the live hull is resolved from the pilot at
  // the moment of the read, rather than patched over the report once a tick.
  assert.equal(leader.pirateHunt.report.targetActorID, "prey");
  assert.equal(huntTargetEntityID(leader.pirateHunt.report, state.actors), prey.itemID);
  assert.equal(leader.pirateHunt.phase, "committed");
  assert.ok(Math.hypot(first.position.x - second.position.x, first.position.y - second.position.y,
  first.position.z - second.position.z) >= first.radius + second.radius + 200,
  "independent mission projections must not stack at the hunt anchor");
});

test("camp: stale contact", { skip: reference.available ? false : reference.reason }, (t) => {
  const { leader } = atStage(t, stageCamp, "stale-contact");
  assert.equal(leader.pirateHunt.phase, "returning", "departed prey cannot refresh stale information");
});
