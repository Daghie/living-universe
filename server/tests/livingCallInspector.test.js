"use strict";
// combat-w3: the Monitor/inspector must not read "nobody helps" for a victim whose attacker has a live help call (memory only,
// nothing on the saved row): it reads like an escort order -- enroute, then on station -- with the call's wings as its guards.
const test = require("node:test");
const assert = require("node:assert/strict");
const inspector = require("../src/space/npc/ambientTraffic/livingUniverseInspector");
const { calls } = require("../src/_secondary/livingCombatPilots/calls");
const { createCallManager } = require("../src/_secondary/livingCombatPilots/callManager");

const NOW = 1_770_000_000_000;

function manager(wingsArrived) {
  const ops = {
    attackerProfile: () => ({ strength: 2, cls: null }), highestClass: l => l.filter(Boolean)[0] || null,
    session: () => ({ online: true, shipID: 7, systemID: 1, inSpace: true }), isLawful: () => false, neighbors: () => [],
    pilotsOfFaction: () => 0, anchorNear: () => 1000, hullOf: () => 0,
    pickWings: () => ["f-guard"], wingPos: () => ({ systemID: 1, materialized: false, arrived: wingsArrived }),
    weaponsTimerLeftMs: () => 0, routeOk: () => true, redirect: () => true, returnHome() {}, owned: () => true,
    engage() {}, clearOrders() {}, attackerShips: () => [], npcAttackers: () => [], jumpsTo: () => 1, gates: () => [], rejoin: () => false,
  };
  return createCallManager({ now: () => NOW, log: null, ops, fleetOf: () => 0 });
}
const flights = () => ({ "f-victim": { flightID: "f-victim", homeCorporationID: 1000002, currentSystemID: 1, securityReports: [] } });

test("a victim with a live call is not 'uncovered' once a wing is on station, and says 'enroute' before", () => {
  for (const [arrived, status, uncovered] of [[false, "protection-enroute", 1], [true, "protection-on-station", 0]]) {
    const m = manager(arrived);
    calls.bind({ manager: m });
    try {
      m.report({ factionID: 500011, victimFlightID: "f-victim", victimRole: "hauler", attackerCharacterID: 42, systemID: 1 });
      const activity = inspector.listTerritorialActivity({ actors: {}, flights: flights(), shipLossLog: [] }, {}, NOW);
      assert.equal(activity.protection.length, 1, "the victim is in the protection list");
      const row = activity.protection[0];
      assert.equal(row.status, status);
      assert.equal(row.assigned, true);
      assert.deepEqual(row.guardFlightIDs, ["f-guard"]);
      assert.match(row.callID, /^call-\d+$/);
      assert.equal(activity.uncoveredCount, uncovered);
    } finally { calls.bind({ manager: null }); }
  }
});

test("with no call the same victim is tracked and uncovered, as before; the read writes nothing on the row", () => {
  calls.bind({ manager: manager(true) });
  const state = { actors: {}, flights: flights(), shipLossLog: [] };
  state.flights["f-victim"].securityReports = [{ id: "e", source: "witness", systemID: 1, corporationID: 1000002,
    observedAtMs: NOW - 1000, expiresAtMs: NOW + 1000, strength: 2 }];
  const before = JSON.stringify(state);
  const activity = inspector.listTerritorialActivity(state, {}, NOW);
  assert.equal(activity.uncoveredCount, 1);
  assert.equal(JSON.stringify(state), before);
  calls.bind({ manager: null });
});
