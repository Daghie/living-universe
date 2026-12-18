"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const policy = require("../src/_secondary/moonBeltPolicy");
const { createDeposits } = require("../src/_secondary/moonBeltDeposits");

test("cold moon surveys skip an exhausted first belt and prepare no new baselines", t => {
  const belts = Array.from({ length: 1000 }, (_, i) => ({ itemID: 40000001 + i, position: { x: i, y: 0, z: 0 } }))
    .filter(belt => policy.occupied(belt.itemID, "lowsec"));
  const typeID = policy.definitions(belts[0], "lowsec")[0].typeID;
  const second = belts.slice(1).find(belt => policy.definitions(belt, "lowsec").some(rock => rock.typeID === typeID));
  assert.ok(second);
  const mining = require("../src/services/mining/miningRuntimeState");
  const authority = require("../src/services/mining/lowsecResourcePolicy");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
  const intelligence = require("../src/services/mining/miningResourceIntelligence");
  const anomalies = require("../src/services/mining/lowsecAnomalyResources");
  const { createExpeditionRuntime } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionRuntime");
  const systemID = 30001721;
  t.mock.method(authority, "resolveSystemResourceBand", () => "lowsec");
  t.mock.method(corridors, "forWorld", () => ({ admittedSystemIDs: () => [systemID] }));
  t.mock.method(permission, "plan", () => [1, systemID]);
  // #510: expedition picks call planAvoidingIncursion, which calls the module's own plan() (not the export).
  t.mock.method(permission, "planAvoidingIncursion", () => [1, systemID]);
  t.mock.method(intelligence, "getDefaultResourceIntelligenceService", () => ({ effectiveSystemsForAsteroidType: () => [systemID] }));
  t.mock.method(anomalies, "list", () => []);
  t.mock.method(mining, "readMoonBeltSlot", (_system, beltID) => beltID === belts[0].itemID
    ? { phase: "ready", generation: 1, depletedAtOnlineMs: 0 } : null);
  t.mock.method(mining, "isMoonBeltRenewalDue", () => false);
  let prepared = 0;
  const state = { flights: { miner: { family: "miner", rung: 3, tier: "experienced", homeCorporationID: 10,
    phase: "docked", currentSystemID: 1, actorIDs: ["pilot"] } }, corporateTerritories: { corporations: [
    { corporationID: 10, factionID: 500003, specialty: "mining" }] } };
  const runtime = createExpeditionRuntime({ state: () => state, holdUnits: () => 0,
    world: { getAsteroidBeltsForSystem: () => [belts[0], second] },
    offGrid: () => ({ listOffGridMineables(options) { if (options.seedBaselines !== false) prepared++; return []; } }) });
  const found = runtime.listSites(typeID, 10);
  assert.equal(found.length, 1); assert.equal(found[0].dutyAnchorID, second.itemID);
  assert.equal(prepared, 0);

  t.mock.method(mining, "readMoonBeltSlot", () => ({ phase: "ready", generation: 1, depletedAtOnlineMs: 0 }));
  assert.deepEqual(runtime.listSites(typeID, 10), []);
  t.mock.method(mining, "isMoonBeltRenewalDue", () => true);
  const nextType = policy.definitions(belts[0], "lowsec", 2)[0].typeID;
  const due = runtime.listSites(nextType, 10);
  assert.equal(due.length, 1); assert.equal(due[0].dutyAnchorID, belts[0].itemID);
  assert.equal(prepared, 0, "a due candidate is reconciled only by the supplied claim");
});

// REPLACED statement (13 Oct 2026): real, absolute clock; due 24 hours after its stamp.
test("a cold renewal candidate becomes due only after its complete 24-hour interval", () => {
  let elapsed = 0;
  const owner = createDeposits({ nowMs: () => elapsed,
    read: key => key === "/moonBeltClock" ? { onlineMs: 1000 }
      : { phase: "ready", depletedAtOnlineMs: 1000 } });
  assert.equal(owner.renewalDue(1, 2), false);
  elapsed = 1000 + policy.RENEWAL_MS - 1; assert.equal(owner.renewalDue(1, 2), false);
  elapsed = 1000 + policy.RENEWAL_MS; assert.equal(owner.renewalDue(1, 2), true);
});
