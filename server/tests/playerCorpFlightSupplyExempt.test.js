"use strict";

// Rally batch 1 B4 (owner playtest 15 Dec; server.log 04:31:17Z "[LivingMaterialize] refused flight=corp:2129000067 reason=SUPPLY"):
// a corp member's flight is drawn from the member's OWN hull (corpHulls, BC1), never from the NPC deployment-supply
// stock. The NPC supply gate must not refuse it, or the pilot stays virtual and an op never sees its hull.
// RED on 7545cd5ef: canMaterialize answers false (SUPPLY) for corp:<id>. The plain NPC flight stays refused (the gate still bites).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const P = require("./helpers/presenceWorld");

const skip = !reference.available && reference.reason;

function flightOf(f, id) {
  return f.makeFlight(id, { phase: "virtual_crossing", currentSystemID: P.B, currentNodeIndex: 1, ships: 1 });
}

test("B4 a corp member's flight is not refused SUPPLY; an NPC flight with no issued hull still is", { skip }, (t) => {
  const f = P.createPresenceWorld(t, { config: { livingUniverseCorporationStockEnabled: true } });
  const npc = flightOf(f, "plain");
  const corp = flightOf(f, "corp:2129000067");
  const wing = flightOf(f, "corp_wing:2129000043");
  f.install();
  assert.equal(f.runtime.machines.canMaterialize(npc), false, "control: the NPC stock gate refuses a flight with no issued hull");
  assert.equal(f.runtime.machines.canMaterialize(corp), true, "a corp member flies its own hull");
  assert.equal(f.runtime.machines.canMaterialize(wing), true, "a corp wing too");
});
