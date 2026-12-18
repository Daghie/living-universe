"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
test("the integration opponent crosses the pirate's permitted lowsec work area", { skip: reference.available ? false : reference.reason }, () => {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    config: { livingConflictEnabled: true, livingConflictRoamingEnabled: true },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false },
  });
  const kernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");
  const { stageCrossingFixture } = require("../scripts/verifyLivingRoamingIntegration");
  const now = 1800000000000, state = universe.plan.buildPopulationPlan(400, now);
  stageCrossingFixture(state, now);
  const defender = state.roamingConflict.groups.roaming_integration_escort;
  const aggressor = state.roamingConflict.groups[defender.hostileGroupIDs[0]];
  const roaming = kernel.createState({ seed: 1 });
  for (const group of [aggressor, defender]) kernel.upsertTaskGroup(roaming, group, now);
  const contacts = [];
  for (let second = 0; second <= 14400; second++) {
    contacts.push(...kernel.tick(roaming, now + second * 1000).intersections);
  }
  assert.ok(contacts.length, JSON.stringify({ route: aggressor.route.systemIDs, work: aggressor.metadata.offensiveSystemIDs,
    metrics: roaming.metrics }));
  assert.ok(contacts.every(c => aggressor.metadata.offensiveSystemIDs.includes(c.location.systemID)));
  universe._testing.setRuntimeStateForTest(state, now);
  let scheduled = 0, rejected = 0;
  for (let second = 0; second <= 14400; second++) {
    const result = universe.machines.tickRoamingConflict({ scenes: new Map() }, now + second * 1000);
    scheduled += result.scheduled; rejected += result.rejected;
  }
  assert.ok(scheduled, JSON.stringify({ scheduled, rejected, metrics: state.roamingConflict.metrics,
    attacker: state.flights[aggressor.memberFlightIDs[0]], defender: state.flights[defender.memberFlightIDs[0]] }));
});
