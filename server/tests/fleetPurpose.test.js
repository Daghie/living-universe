"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { installEconomy } = require("./helpers/livingWorld");
const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");

test("freight stays docked without its own loaded job, including with the economy disabled", () => {
  for (const enabled of [true, false]) {
    const runtime = createLivingEconomyRuntime({ config: { livingEconomyEnabled: enabled } });
    const job = { jobID: "cargo", assignedFlightID: "freight", status: "in_transit", quantity: 10 };
    installEconomy({ runtime, jobs: [job] });
    for (const family of ["hauler", "convoy"]) {
      const flight = { flightID: "freight", family };
      assert.equal(runtime.shouldHoldFreightFlight(flight), true);
      flight.freightJobID = "missing";
      assert.equal(runtime.shouldHoldFreightFlight(flight), true);
      flight.freightJobID = job.jobID;
      assert.equal(runtime.shouldHoldFreightFlight(flight), false);
      job.assignedFlightID = "another-fleet";
      assert.equal(runtime.shouldHoldFreightFlight(flight), true);
      job.assignedFlightID = flight.flightID;
      job.quantity = 0;
      assert.equal(runtime.shouldHoldFreightFlight(flight), true);
      job.quantity = 10;
      job.status = "delivered";
      assert.equal(runtime.shouldHoldFreightFlight(flight), true);
      job.status = "in_transit";
    }
  }
});

test("recorded pickup and estate return trips remain real freight work", () => {
  const runtime = createLivingEconomyRuntime();
  installEconomy({ runtime });
  assert.equal(runtime.shouldHoldFreightFlight({ flightID: "pickup", family: "hauler",
    freightReposition: { status: "enroute", targetStationID: 123 } }), false);
  assert.equal(runtime.shouldHoldFreightFlight({ flightID: "return", family: "convoy",
    estateReturnPending: true }), false);
});

test("the scripted demo cannot add filler beside Living Universe", () => {
  const config = require("../src/config");
  const previous = { livingUniverseEnabled: config.livingUniverseEnabled,
    ambientTrafficEnabled: config.ambientTrafficEnabled };
  try {
    config.livingUniverseEnabled = true;
    config.ambientTrafficEnabled = true;
    const demo = require("../src/space/npc/ambientTraffic/ambientTrafficRuntime");
    // No scene or world route is needed: suppression precedes route startup.
    assert.doesNotThrow(() => demo.runPass(null, 100));
    assert.equal(demo.getStatus(100).enabled, false);
  } finally {
    Object.assign(config, previous);
  }
});
