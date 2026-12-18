"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const roster = require("../src/space/npc/ambientTraffic/livingEmployerRosterMigration");

function state(corporationID = 98190101) {
  return {
    actors: { a: { actorID: "a", flightID: "f", corporationID, factionID: 500001 } },
    flights: { f: { flightID: "f", actorIDs: ["a"], homeCorporationID: corporationID,
      homeFactionID: 500001 } },
    corporateTerritories: { rules: { employerRegistryRevision: 1, hosting: [], exceptions: [] } },
    populationMigration: { employerRosterMigration: { revision: roster.REVISION, status: "complete" } }, retirements: {},
  };
}

test("roster chooses five registered empire employers and existing audited pirate employers", () => {
  const result = roster.inspect(state());
  assert.equal(result.factions.length, 9);
  for (const row of result.factions) {
    const nativeCounts = { 500010: 2, 500011: 4, 500012: 1, 500019: 2, 500020: 2 };
    assert.equal(row.targetCorporationIDs.length, row.factionID <= 500004 ? 5 : nativeCounts[row.factionID]);
    assert.ok(row.targetCorporationIDs.every(id => roster.allowed(id, row.factionID)));
  }
  assert.equal(roster.allowed(1000009, 500001), false);
  assert.equal(roster.allowed(98190101, 500002), false);
  assert.equal(roster.allowed(1000436, 500011), false, "Malakim registered HQ is Archangels-owned, not a hosting grant");
  assert.equal(roster.allowed(1000437, 500010), false, "Commando registered HQ is Guristas-owned, not a hosting grant");
});

test("new native employers retain busy ownership and stock without granting replacements", () => {
  const saved = state(1000133);
  saved.actors.a.factionID = saved.flights.f.homeFactionID = 500011;
  saved.flights.f.missionJourney = { missionID: "busy", cargoQuantity: 2000 };
  saved.flights.f.cargoManifest = [{ typeID: 1, quantity: 2000 }];
  saved.actors.a.stockGrantEligible = false;
  saved.deploymentStock = { station: { balance: 31 } };
  const before = JSON.stringify(saved);
  assert.equal(roster.allowed(1000133, 500011), true);
  assert.equal(roster.reusableFlight(saved, saved.flights.f), true);
  roster.inspect(saved);
  assert.equal(JSON.stringify(saved), before);
  saved.populationMigration.employerRosterMigration.revision = 1;
  assert.equal(roster.required(saved, 1000), true, "one-pirate roster checkpoint cannot suppress expanded roster planning");
});

test("legacy and off-roster worlds request migration without rewriting identity", () => {
  const saved = state(1000009);
  const before = JSON.stringify(saved);
  assert.equal(roster.required(saved, 1000), true);
  // Owner decision, 3 Oct: pilots keep their saved employer and role; a new
  // employer roster only authorizes new capacity, not replacement of this crew.
  assert.equal(roster.reusableFlight(saved, saved.flights.f), true);
  assert.equal(JSON.stringify(saved), before);
  const current = state();
  assert.equal(roster.required(current, 1000), false);
  delete current.corporateTerritories.rules.employerRegistryRevision;
  assert.equal(roster.required(current, 1000), true);
  assert.equal(roster.required(saved, 400), false, "unsupported tiny fixtures retain their planner");
});

test("roster conversion preserves the exact saved hosting allow-list and revocations", () => {
  const saved = { hosting: [{ corporationID: 98190101, stationID: 6001,
    ownerCorporationID: 1000009, reason: "explicit" }], exceptions: [], radius: 3,
    maxOutposts: 0, customRestriction: "preserved" };
  const converted = roster.targetPolicy(saved);
  assert.deepEqual(converted.hosting, saved.hosting);
  assert.equal(converted.hosting.length, 1, "no blanket grants added");
  assert.equal(converted.maxOutposts, 0);
  assert.equal(converted.customRestriction, "preserved");
  saved.hosting.length = 0;
  assert.deepEqual(roster.targetPolicy(saved).hosting, [], "a removed grant stays removed");
  assert.throws(() => roster.targetPolicy(null), /SAVED_TERRITORY_RULES_MISSING/);
});

test("mixed-flight employer disagreement and unsettled replacement keep migration pending", () => {
  const saved = state();
  saved.actors.b = { actorID: "b", flightID: "f", corporationID: 98190102, factionID: 500001 };
  saved.flights.f.actorIDs.push("b");
  assert.equal(roster.reusableFlight(saved, saved.flights.f), false);
  assert.equal(roster.receipt(saved, 100).status, "pending");
  saved.actors.b.corporationID = 98190101;
  saved.retirements.old = { state: "grounded_stock_shortage" };
  assert.equal(roster.receipt(saved, 101).status, "pending");
  saved.retirements.old.state = "replacement_activated";
  assert.equal(roster.receipt(saved, 102).status, "complete");
  assert.equal(roster.receipt(saved, 103, ["target-base-unavailable"]).status, "pending");
});

test("blocked roster planning retains a restart-safe thirty-second retry deadline", () => {
  const saved = state(1000009);
  const receipt = roster.blockedReceipt(saved, 1000, "employer-roster-plan-unavailable:no-base");
  const migration = JSON.parse(JSON.stringify({ employerRosterMigration: receipt }));
  assert.equal(roster.retryDue(migration, 1001), false);
  assert.equal(roster.retryDue(migration, 30999), false);
  assert.equal(roster.retryDue(migration, 31000), true);
  assert.equal(receipt.nextRetryAtMs, 31000);
  assert.deepEqual(receipt.offRosterActorIDs, ["a"]);
  assert.equal(roster.retryDue({ employerRosterMigration: roster.receipt(state(), 32000) }, 99999), false);
});
