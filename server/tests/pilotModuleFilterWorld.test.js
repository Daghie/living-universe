"use strict";
// The Pilots tab's module search, over the real Living Universe plan: the names a pilot's doctrine puts on its hull.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

test("a pirate tackler's fit reads as carrying a Warp Scrambler, and a hauler's does not", { skip, timeout: 170000 }, () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const economy = { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [], actorCarriesFreight: () => false,
    getFlightCargo: () => [], registerReplacementLoss: () => [], registerSalvageOpportunity() {} };
  const config = { ...require("../src/config"), livingUniverseCorporationStockEnabled: true, livingConflictEnabled: false };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy, config });
  const state = runtime.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const seams = { npcData: require("../src/space/npc/npcData"), itemTypes: require("../src/services/inventory/itemTypeRegistry"), space: { scenes: new Map() } };
  const { pilotModuleNames } = require("../src/_secondary/luMonitor/server").__testing;

  const actors = Object.values(state.actors);
  const tackler = actors.find(a => /^package_pirate_.*_tackler$/.test(String(a.doctrineID)));
  const hauler = actors.find(a => a.role === "hauler");
  assert.ok(tackler && hauler, "the plan has both");
  const tacklerNames = pilotModuleNames(seams, tackler, state.flights[tackler.flightID]);
  const haulerNames = pilotModuleNames(seams, hauler, state.flights[hauler.flightID]);
  console.log("tackler modules:", tacklerNames.join(", "), "| hauler modules:", haulerNames.join(", "));
  assert.ok(tacklerNames.some(n => n.includes("warp scrambler")), "the tackler carries a scrambler: " + tacklerNames.join(", "));
  assert.ok(!haulerNames.some(n => n.includes("warp scrambler")), "the hauler does not");
});
