"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

// b28: when an off-grid fight resolves, each lost ship is recorded (victim, full fit, the other side) from what the
// runtime knew BEFORE the pilot's hull was swapped for its fallback, written once, never breaking the fight.

function fixture(options = {}) {
  let adapters;
  const writes = [], infos = [];
  const config = { ...require("../src/config"), livingUniverseCorporationStockEnabled: true };
  const loadouts = { fit: { modules: [{ typeID: 3001, quantity: 2, flagIDs: [27, 28] }, { typeID: 3002, quantity: 1, flagIDs: [19] }],
    charges: [{ typeID: 3003, quantityPerModule: 20, moduleFlagIDs: [27, 28] }], droneBay: [{ typeID: 3004, quantity: 2 }] } };
  const api = createLivingUniverseRuntime({ config,
    log: options.log || { info: line => infos.push(String(line)), warn() {}, debug() {}, error() {} },
    spaceRuntime: { scenes: new Map() },
    npcData: { getNpcProfile: () => ({ profileID: "fixture", shipTypeID: 50, loadoutID: "fit", combatStrength: 1 }),
      getNpcLoadout: id => options.noLoadout ? null : loadouts[id] || { modules: [], cargo: [] } },
    deploymentSupply: { resolveFit: () => ({ items: [{ typeID: 50, quantity: 1 }, { typeID: 3001, quantity: 2 }] }),
      canDepart: actors => actors.every(actor => actor.stockDrawn === true) },
    livingStateStore: { writeState: (_state, batch) => { writes.push(batch); return { success: true }; }, flushDurably: () => ({ success: true }) },
    worldData: { ...require("../src/space/worldData"), getStationByID: id => id === 100 ? { stationID: 100, solarSystemID: 1 } : null,
      getSolarSystemByID: () => ({ security: 0.8 }), getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] },
    capsuleerStorage: { list: () => ({}), put: (_c, _id, row) => structuredClone(row) },
    corporationStockLedger: { deployments: { lose: () => ({ success: true }),
      getIssue: (_corp, token) => ({ status: "lost", token, actorID: "a", stationID: 100, shipTypeID: 50,
        items: [{ typeID: 50, quantity: 1 }], lossSettlement: { receiptID: token } }) } },
    livingEconomyRuntime: { registerReplacementLoss: details => [details.encounterID], notifyCapsuleerCargoLoss: () => true,
      registerSalvageOpportunity() {}, getFlightCargo: () => [] },
    livingConflictRuntime: { tick(_state, _now, ports) { adapters = ports; return { changed: false }; } },
  });
  const victim = world.actor("a", { role: "hauler", flightID: "f", corporationID: 999, factionID: 500001, corporationName: "Victim Corp",
    pilot: { characterID: 2_120_000_042, characterName: "Victim Pilot" }, homeStationID: 100, homeSystemID: 1, currentSystemID: 3,
    shipTypeID: 50, profileID: "fixture", stockDrawn: true, stockReservationID: "original", stockGeneration: 0 });
  const survivor = world.actor("b", { ...victim, actorID: "b", pilot: { characterID: 2_120_000_043 }, stockReservationID: "survivor" });
  const att1 = world.actor("att1", { role: "highsec_pirate", flightID: "att", corporationID: 1, factionID: 500010, shipTypeID: 51,
    pilot: { characterID: 2_120_000_101, characterName: "Raider One" }, homeStationID: 100, homeSystemID: 1, currentSystemID: 3 });
  const att2 = world.actor("att2", { ...att1, actorID: "att2", shipTypeID: 52, pilot: { characterID: 2_120_000_102, characterName: "Raider Two" } });
  const defenders = world.flight("f", [victim, survivor], { family: "hauler", routeID: "r", homeStationID: 100, homeSystemID: 1,
    currentSystemID: 3, encounterID: "battle", phase: "virtual_transit", entityIDs: [] });
  const raiders = world.flight("att", [att1, att2], { family: "pirate", routeID: "r2", homeStationID: 100, homeSystemID: 1,
    currentSystemID: 3, encounterID: "battle", phase: "virtual_transit", entityIDs: [] });
  const encounter = { encounterID: "battle", kind: "pirate_interdiction", campaignName: "Camp", targetSystemID: 3,
    attackerFlightID: "att", attackerFlightIDs: ["att"], attackerActorIDs: ["att1", "att2"],
    defenderFlightID: "f", defenderActorIDs: ["a", "b"], victimActorIDs: ["a"], participantSnapshots: {},
    targetPosition: { x: 0, y: 0, z: 0 } };
  const { state } = world.installUniverse({ runtime: api, actors: [victim, survivor, att1, att2], flights: [defenders, raiders],
    encounters: { battle: encounter } });
  api.pass.dispatchConflict({ scenes: new Map() }, 1000);
  return { api, victim, state, encounter, adapters, writes, infos };
}

test("a ship lost in an off-grid fight is recorded with its slot-level fit and the attackers, from before the hull swap", () => {
  const f = fixture();
  assert.equal(f.adapters.prepareResolution(f.encounter, ["a"], 1000), true);
  f.adapters.finalizeEncounter(f.encounter, ["a"], 1000);
  const row = f.state.offgridKills["battle:a"];
  assert.ok(row, "one row for the one victim");
  assert.equal(row.source, "offgrid");
  assert.equal(row.victim.shipTypeID, 50, "the hull that died");
  assert.equal(row.victim.characterID, 2_120_000_042);
  assert.equal(row.victim.name, "Victim Pilot");
  assert.deepEqual(row.fit.items, [{ typeID: 3001, flag: 27, quantity: 1 }, { typeID: 3001, flag: 28, quantity: 1 },
    { typeID: 3002, flag: 19, quantity: 1 }]);
  assert.deepEqual(row.fit.charges, [{ typeID: 3003, quantity: 20, flags: [27, 28] }]);
  assert.deepEqual(row.fit.drones, [{ typeID: 3004, quantity: 2 }]);
  assert.equal(row.attackerCount, 2);
  assert.deepEqual(row.attackers.map(a => [a.actorID, a.characterID, a.shipTypeID]).sort(),
    [["att1", 2_120_000_101, 51], ["att2", 2_120_000_102, 52]]);
  assert.equal(row.encounterKind, "pirate_interdiction");
  assert.equal(row.systemID, 3);
  assert.deepEqual(f.infos.filter(line => line.startsWith("[OffgridKills]")),
    ["[OffgridKills] recorded kill=battle:a system=3 hull=50 items=3 attackers=2"], "one line for the one recorded loss");
  assert.ok(f.writes.some(batch => (batch.dirtyOffgridKillIDs || []).includes("battle:a")), "the row reaches a save as one dirty row");
});

test("a fight a player watched (materialized) writes no off-grid row: its losses have real killmails", () => {
  const f = fixture();
  f.encounter.materialized = true;
  f.adapters.prepareResolution(f.encounter, ["a"], 1000);
  f.adapters.finalizeEncounter(f.encounter, ["a"], 1000);
  assert.deepEqual(Object.keys(f.state.offgridKills || {}), []);
  assert.equal(f.victim.losses, 1, "the loss itself is booked as before");
  assert.equal(f.infos.filter(line => line.startsWith("[OffgridKills] recorded")).length, 0);
});

test("a second resolution of the same fight writes no second row", () => {
  const f = fixture();
  f.adapters.prepareResolution(f.encounter, ["a"], 1000);
  f.adapters.finalizeEncounter(f.encounter, ["a"], 1000);
  f.adapters.finalizeEncounter(f.encounter, ["a"], 2000);
  assert.deepEqual(Object.keys(f.state.offgridKills), ["battle:a"]);
  assert.equal(f.infos.filter(line => line.startsWith("[OffgridKills] recorded")).length, 1, "and one line, not two");
});

test("a victim on the attacking side is recorded against the defenders", () => {
  const f = fixture();
  f.encounter.victimActorIDs = ["att1"];
  f.adapters.prepareResolution(f.encounter, ["att1"], 1000);
  f.adapters.finalizeEncounter(f.encounter, ["att1"], 1000);
  const row = f.state.offgridKills["battle:att1"];
  assert.ok(row);
  assert.deepEqual(row.attackers.map(a => a.actorID).sort(), ["a", "b"]);
});

test("a failure while recording is logged and does not stop the fight from resolving", () => {
  const warnings = [];
  const f = fixture({ log: { info() {}, warn: line => warnings.push(line), debug() {}, error() {} } });
  f.state.offgridKills = Object.freeze({});
  f.adapters.prepareResolution(f.encounter, ["a"], 1000);
  assert.doesNotThrow(() => f.adapters.finalizeEncounter(f.encounter, ["a"], 1000));
  assert.equal(f.victim.losses, 1, "the loss itself was booked");
  assert.ok(warnings.some(line => /off-grid kill record failed/.test(line)));
});
