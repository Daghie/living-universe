"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const NOW = 1_800_000_000_000;
let plan;
function worldPlan() {
  return plan ||= require("../src/space/npc/ambientTraffic/livingUniverseRuntime")
    .createLivingUniverseRuntime().plan.buildPopulationPlan(1000, NOW);
}

test("real Blood Raiders population cannot raid its own police, miners, haulers or convoys through any scheduler lane", { skip }, () => {
  const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
  const campaign = require("../src/space/npc/ambientTraffic/livingConflictCampaignCatalog").CAMPAIGNS[0];
  const base = worldPlan();
  const rows = Object.values(base.flights).filter(f => f.homeCorporationID === 1000134);
  assert.ok(rows.some(f => f.family === "pirate" && f.pirateRole !== "scout"));
  for (const family of ["police", "miner", "hauler", "convoy"]) {
    assert.ok(rows.some(f => f.family === family), `real Blood Raiders ${family} fixture exists`);
    for (const lane of ["ordinary", "campaign", "legacy", "operation"]) {
      const flights = structuredClone(rows.filter(f => f.family === "pirate" || f.family === family));
      for (const f of flights) { f.phase = "gate_dwell"; f.currentSystemID = 1; f.campaignID = campaign.campaignID; }
      const state = { ...base, encounters: {}, nextEncounterNumber: 1,
        flights: Object.fromEntries(flights.map(f => [f.flightID, f])) };
      const options = lane === "campaign" ? { campaignID: campaign.campaignID, forceMajor: true } :
        lane === "legacy" ? { legacy: true, preferCivilianDefender: true } : lane === "operation" ?
          { attackerFlightIDs: [flights.find(f => f.family === "pirate" && f.pirateRole !== "scout").flightID],
            defenderFlightIDs: [flights.find(f => f.family === family).flightID], sourceOperationID: "moon-escort-contact" } : {};
      const ports = { config: { livingConflictEnabled: true, livingConflictCampaignsEnabled: true },
        gateGraph: new Map([[1, []]]), isLegacyAttacker: () => true, isWingSupplied: () => true, permitsTarget: () => true };
      assert.equal(conflict.scheduleEncounter(state, NOW, ports, options), null, `${family}: ${lane}`);
      assert.equal(Object.keys(state.encounters).length, 0);
      assert.equal(state.nextEncounterNumber, 1);
      assert.ok(flights.every(f => !f.encounterID));
    }
  }
});

test("roaming hostility rejects an explicitly targeted patrol in the raider's employer faction", { skip }, () => {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const state = structuredClone(worldPlan());
  const attacker = Object.values(state.flights).find(f => f.homeCorporationID === 1000134 && f.family === "pirate" && f.pirateRole !== "scout");
  const defender = Object.values(state.flights).find(f => f.homeCorporationID === 1000134 && f.family === "police");
  attacker.hostileFactionIDs = [500012];
  attacker.hostileCorporationIDs = [1000134];
  const group = f => ({ groupID: f.flightID, memberFlightIDs: [f.flightID] });
  runtime._testing.setRuntimeStateForTest(state, NOW);
  assert.equal(runtime._testing.areRoamingGroupsHostile(group(attacker), group(defender)), false);
  defender.homeCorporationID = 1000127;
  attacker.hostileFactionIDs = [500010];
  assert.equal(runtime._testing.areRoamingGroupsHostile(group(attacker), group(defender)), true);
});

test("a real supplied Blood Raiders-only camp discovers no friendly convoy hunt", { skip }, t => {
  const { stageCamp } = require("./helpers/npcHuntScenarios");
  const scenario = stageCamp({ pirateCorporationID: 1000134, preyCorporationID: 1000134 });
  t.after(() => scenario.return());
  const { values: { flights, leader } } = scenario.next().value;
  assert.equal(leader, undefined);
  assert.ok(flights.every(f => !f.pirateHunt && !f.huntLeaderID && !f.missionJourney));
  assert.ok(flights.every(f => !f.huntReport), "friendly traffic supplies no virtual hunting evidence");
});

test("mixed real population wings exclude patrols of every attacker faction", { skip }, () => {
  const base = structuredClone(worldPlan());
  const affiliation = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations").getCorporationAffiliation;
  const pick = (factionID, family) => {
    const f = Object.values(base.flights).find(f => affiliation(f.homeCorporationID)?.factionID === factionID && f.family === family && f.pirateRole !== "scout");
    assert.ok(f, `real ${factionID} ${family} wing`);
    return f;
  };
  const attackers = [pick(500012, "pirate"), pick(500010, "pirate")];
  const friendly = [pick(500012, "police"), pick(500010, "police")];
  const foreign = pick(500001, "police");
  // C32 (owner 21 Dec): no pirate is moved into high-sec, so the contact is staged where the first attacker already is
  // (null-sec), and the adapters carry the security lookup every server caller passes.
  foreign.currentSystemID = attackers[0].currentSystemID;
  const world = require("../src/space/worldData");
  const getSecurity = id => world.getSolarSystemByID(id)?.security ?? 1;
  const encounter = require("../src/space/npc/ambientTraffic/livingConflictRuntime")
    .scheduleEncounter(base, NOW, { config: { livingConflictEnabled: true }, getSecurity }, {
      attackerFlightIDs: attackers.map(f => f.flightID),
      defenderFlightIDs: [foreign.flightID, ...friendly.map(f => f.flightID)], forceMajor: true,
    });
  assert.ok(encounter);
  assert.deepEqual(encounter.attackerFlightIDs, attackers.map(f => f.flightID));
  assert.deepEqual(encounter.defenderFlightIDs, [foreign.flightID]);
  assert.ok(friendly.every(f => !f.encounterID));
});
