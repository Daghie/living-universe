"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const { run } = require("./helpers/protectionScenario");

// Recorded on 4d6a8f4e, before pirate police began to patrol (#329): the same
// seeded empire / plain-corporation scenario gave this exact list of assignments,
// journeys, responses and releases. Pirate changes must leave every line alone.
// Re-blessed by owner order (28 Oct 2026, guard reach): a patrolling empire Patrol Corps wing
// now answers help calls too, so it can answer a distress beacon ahead of a Defence wing
// (nearest, then strongest). Only the e3/e5 responses and their journey lines moved.
// Old sha cd0b96f7a65ef1f3c8e54dd2d7c007c8e38440bd3d0233733c6d95e7ece623bb.
const BEFORE_329 = { lines: 186, sha256: "f246d10f858f13bd81d77e3dbf0a1050563d50892e61547c052103d5740c8f14" };

test("empire, escort, employer and plain-corporation guards make the same assignments as before pirate patrols", () => {
  const log = run(createProtection);
  for (const kind of ["security_response", "security_standby", "shipment_escort", "traffic_escort"]) {
    assert.ok(log.some(line => line.startsWith("assign ") && line.includes(` ${kind} `) || line.startsWith("handoff ") && line.endsWith(` ${kind}`)),
      `the scenario exercises ${kind}`);
  }
  assert.ok(log.some(line => /^response e\d f\d+$/.test(line)), "a live distress call is answered");
  assert.equal(log.length, BEFORE_329.lines);
  assert.equal(crypto.createHash("sha256").update(log.join("\n")).digest("hex"), BEFORE_329.sha256);
  assert.deepEqual(run(createProtection), log, "a rerun on the same seed is identical");
});
