"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const custody = require("../src/space/npc/ambientTraffic/livingRetirementCustody");

test("returned history and an empty survivor fit do not block retirement or get deleted", () => {
  const actor = { actorID: "a", miningHold: { ore: [], volumeM3: 0 } };
  const flight = { lastMissionJourney: { ownerID: "mission", status: "returned", casualties: [] },
    journeyHullState: { a: { typeID: 100, condition: { armorDamage: 2 }, modules: [], cargo: [] } },
    miningManifest: { depositID: "credited", depositStatus: "delivered",
      ore: [{ typeID: 16265, quantity: 2000 }] } };
  const original = JSON.stringify({ actor, flight });
  assert.deepEqual(custody.blockers(flight, [actor]), []);
  assert.equal(JSON.stringify({ actor, flight }), original);
});

test("returned positive cargo or actor mining hold remains custody despite a credited manifest", () => {
  const actor = { actorID: "a", miningHold: { ore: [{ typeID: 16265, quantity: 2000 }], volumeM3: 2000 } };
  const flight = { lastMissionJourney: { status: "returned" },
    journeyHullState: { a: { cargo: [{ typeID: 16265, quantity: 2000 }], modules: [] } },
    miningManifest: { depositStatus: "credited" } };
  const blockers = custody.blockers(flight, [actor]);
  assert.ok(blockers.includes("journey-cargo-custody-pending"));
  assert.ok(blockers.includes("mining-hold-custody-pending:a"));
  assert.equal(flight.journeyHullState.a.cargo[0].quantity, 2000);
});

test("only module-linked charges accounted in surviving equipment may settle as fit", () => {
  const actor = { actorID: "a", shipEquipment: { charges: [{ flagID: 27, typeID: 300, quantity: 7 }] } };
  const flight = { lastMissionJourney: { status: "returned" }, journeyHullState: {
    a: { modules: [{ moduleID: 123, flagID: 27, typeID: 200 }],
      cargo: [{ moduleID: 123, typeID: 300, quantity: 7 }] },
  } };
  assert.deepEqual(custody.blockers(flight, [actor]), []);
  flight.journeyHullState.a.cargo.push({ moduleID: 123, typeID: 300, quantity: 1 });
  assert.ok(custody.blockers(flight, [actor]).includes("journey-cargo-custody-pending"));
});

test("unsettled mining manifests and unresolved journey histories remain blockers", () => {
  assert.ok(custody.blockers({ miningManifest: { depositStatus: "pending", ore: [] } })
    .includes("mining-manifest-settlement-pending"));
  assert.ok(custody.blockers({ lastMissionJourney: { status: "returning" } })
    .includes("journey-history-unresolved"));
  assert.deepEqual(custody.blockers({ lastMissionJourney: { status: "lost" },
    miningManifest: { depositStatus: "lost" } }), []);
});
