"use strict";

// Courier jobs on the real engine (world lane, EVEJS_TEST_WORLD=1):
//   - each job offers, accepts and records what the encounters read (drop-off system, cargo, rush window);
//   - every ambush hull spawns passive, with no bounty and no loot, and the guns it really carries stay within
//     the escape limits.

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const world = referenceData.linkWorldData();
const needsWorld = {
  skip: world.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false
    : world.reason || reference.reason || "agent or mission reference table absent",
};

const engine = require("../src/modApi");
const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework, SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");
const { createCourierJobs, JOBS, ROUTE_JOBS, jobOfContentID } = require("../src/_secondary/luMissions/courierJobs");
const encounters = require("../src/_secondary/luMissions/courierEncounters");
const courierRoutes = require("../src/_secondary/luMissions/courierRoutes");
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");

const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
const volumeOf = (typeID) => require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID).volume;
let framework = null;
let nextCharacterID = 140002001;

test.before(() => {
  if (needsWorld.skip) return;
  content.registerContent({ missionAuthority, templateRegistry });
  const index = createAgentIndex({ listAgents: () => agentAuthority.listAgentsAsBuilt(), securityBandOf: () => "highsec",
    pirateKeyOf: () => "guristas" });
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  framework.addGenerator(createCourierJobs({ agentIndex: index, itemVolume: volumeOf,
    settings: () => ({ sharePercent: 100 }),
    rewardsFor: (agentRecord, mission) => runtime.buildMissionRewards(agentRecord, false, mission, null, null,
      mission.missionID),
    rewardMultiplier: () => runtime.resolveMissionRewardMultiplier() }));
  framework.install();
});
test.after(() => {
  if (framework) framework.uninstall();
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
});

// Ask, and decline, until the offer is a job not seen yet (where the rotation starts depends on pilot and day).
function requestUnseen(characterID, agent, seen) {
  for (let n = 0; n < 60; n += 1) {
    if (n > 0) runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_DECLINE);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    const offered = jobOfContentID(runtime.getMissionRecord(characterID, agent.agentID)?.contentID);
    if (offered && !seen.has(offered.key)) return;
  }
}

test("each courier job accepts through the stock runtime and the encounters can read it", needsWorld, () => {
  const agent = agentAuthority.listAgentsAsBuilt().find((row) => row.missionKind === "courier" && row.level === 1 &&
    !row.isInSpace && row.stationID > 0);
  const ports = encounters.createEnginePorts({ engine, agentIndex: { get: () => null }, log: { warn() {} } });
  const seen = new Set();
  // One accepted job per pilot, until all three are covered.
  for (let attempt = 0; attempt < JOBS.length; attempt += 1) {
    const characterID = nextCharacterID++;
    assert.equal(character.writeCharacterRecord(characterID, {
      characterID, characterName: `Courier ${characterID}`, corporationID: 1000009, homeStationID: agent.stationID,
      cloneStationID: agent.stationID, stationID: agent.stationID, solarSystemID: agent.solarSystemID,
      balance: 0, implants: [], boosters: [],
    }).success, true);
    requestUnseen(characterID, agent, seen);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    const record = runtime.getMissionRecord(characterID, agent.agentID);
    assert.equal(record.runtimeStatus, "accepted", JSON.stringify(record));
    const job = jobOfContentID(record.contentID);
    assert.ok(job, `a courier job was offered (content ${record.contentID})`);
    seen.add(job.key);
    if (job.key === "rush") assert.equal(record.rewards.bonusTimeIntervalMinutes, 20, "the short bonus window");
    assert.ok(record.rewards.isk > 0 && record.rewards.bonusIsk > 0);

    const [mission] = ports.missions(characterID);
    assert.equal(mission.agentID, agent.agentID);
    assert.equal(mission.contentID, record.contentID);
    assert.ok(mission.dropoffSystemID > 0, "the drop-off system");
    assert.equal(mission.cargo.typeID, job.typeID);
    assert.ok(mission.cargo.quantity * volumeOf(job.typeID) <= 100, "fits a frigate");

    // The cargo, moved from the hangar into a ship's hold, is what the encounters count.
    const shipID = 990000000 + characterID;
    for (const item of itemStore.listContainerItems(characterID, agent.stationID, HANGAR)
      .filter((row) => Number(row.typeID) === job.typeID)) {
      assert.equal(itemStore.moveItemToLocation(item.itemID, shipID, itemStore.ITEM_FLAGS.CARGO_HOLD).success, true);
    }
    assert.equal(ports.cargoAboard(characterID, shipID, job.typeID), mission.cargo.quantity);
  }
  assert.deepEqual([...seen].sort(), ["hot", "rush", "tail"]);
});

test("ambush hulls spawn passive, pay and drop nothing, and their real guns stay escapable", needsWorld, () => {
  const space = require("../src/space/runtime");
  const npcRegistry = require("../src/space/npc/npcRegistry");
  const nativeNpcStore = require("../src/space/npc/nativeNpcStore");
  const npcEquipment = require("../src/space/npc/npcEquipment");
  const systemID = 30000142;
  const scene = space.ensureScene(systemID);
  const warnings = [];
  const ports = encounters.createEnginePorts({ engine, agentIndex: { get: () => null },
    log: { warn: (message) => warnings.push(message) } });

  const measured = new Map();
  const profileIDs = new Set(Object.values(encounters.FRIGATE_PAIRS).flat(2));
  let slot = 0;
  for (const profileID of profileIDs) {
    slot += 1;
    const entityID = ports.spawn(systemID, profileID, { x: slot * 1e7, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
    assert.ok(entityID > 0, `${profileID} spawned (${warnings.join("; ")})`);
    const entity = scene.getEntityByID(entityID);
    assert.ok(entity, `${profileID} is on grid`);
    assert.equal(Number(entity.bounty) || 0, 0, "no bounty");
    assert.equal(nativeNpcStore.getNativeEntity(entityID).lootTableID, null, "no loot");
    const controller = npcRegistry.getControllerByEntityID(entityID);
    assert.equal(controller.behaviorOverrides.autoActivateWeapons, false, "weapons off until the hold-fire ends");

    // Turrets are fitted (synthetic) modules; an NPC missile launcher is its own source. Count both.
    const shots = npcEquipment.getNpcWeaponModules(entity)
      .map((moduleItem) => npcEquipment.buildNpcWeaponModuleSnapshot(entity, moduleItem));
    shots.push(npcEquipment.getNpcEntityMissileWeaponSource(entity));
    const guns = shots.filter((shot) => shot && shot.rawShotDamage && shot.durationMs > 0);
    assert.ok(guns.length > 0, `${profileID} has a gun`);
    const dps = guns.reduce((sum, shot) => sum +
      Object.values(shot.rawShotDamage).reduce((total, value) => total + value, 0) / (shot.durationMs / 1000), 0);
    measured.set(profileID, dps);

    ports.attack(entityID, 1);
    assert.equal(npcRegistry.getControllerByEntityID(entityID).behaviorOverrides.autoActivateWeapons, true);
    ports.despawn(entityID);
    assert.equal(scene.getEntityByID(entityID), null, "despawned");
  }

  for (const [pirate, tiers] of Object.entries(encounters.FRIGATE_PAIRS)) {
    tiers.forEach((pair, tier) => {
      const dps = pair.reduce((sum, profileID) => sum + measured.get(profileID), 0);
      console.log(`${pirate} tier ${tier}: ${dps.toFixed(1)} dps`);
      const [low, high] = tier === 0 ? [6, 10] : [13, 17];
      assert.ok(dps >= low && dps <= high, `${pirate} tier ${tier} real dps ${dps.toFixed(1)}`);
    });
  }
});

test("a spawned rat holds fire until ordered, then really shoots", needsWorld, () => {
  const space = require("../src/space/runtime");
  const scene = space.ensureScene(30000142);
  const ports = encounters.createEnginePorts({ engine, agentIndex: { get: () => null }, log: { warn() {} } });
  const at = { x: 5e8, y: 5e8, z: 0 };
  const rat = ports.spawn(30000142, "parity_gistii_raider", at, { x: 1, y: 0, z: 0 });
  // Another pirate family as the stand-in target.
  const target = ports.spawn(30000142, "parity_pithi_plunderer", { ...at, x: at.x + 3000 }, { x: -1, y: 0, z: 0 });
  const health = () => JSON.stringify(scene.getEntityByID(target).conditionState);
  let now = Date.now();
  const run = (seconds) => {
    for (let step = 0; step < seconds * 10; step += 1) {
      now += 100;
      scene.tick(now);
    }
  };
  run(2);
  const untouched = health();
  run(20);
  assert.equal(health(), untouched, "no shot before the order");
  ports.attack(rat, target);
  run(30);
  assert.notEqual(health(), untouched, "it fires once ordered");
  ports.despawn(rat);
  ports.despawn(target);
});

test("distance jobs on the real gate map: a high-sec agent reaches far stations and a null-sec hub", needsWorld, () => {
  const ports = courierRoutes.createEnginePorts({ engine });
  const routes = courierRoutes.createCourierRoutes(ports);
  const jita = 30000142;
  // The headquarters come from the living universe's territory records, through its inspector.
  const bases = [{ kind: "headquarters", stationID: 60012568, systemID: engine.worldData.getStationByID(60012568).solarSystemID },
    { kind: "outpost", stationID: 1, systemID: jita }];
  const hq = courierRoutes.createCourierRoutes(courierRoutes.createEnginePorts({ engine: { ...engine,
    securityBands: engine.securityBands, worldData: engine.worldData,
    livingUniverseRuntime: { inspect: { getCorporateTerritories: () =>
      ({ corporations: [{ pirateFactionKey: "guristas", bases }, { bases }] }) } } } }));
  const toHQ = hq.headquartersRun(jita, 3);
  assert.equal(toHQ.stationID, 60012568, "H-PA29, the Guristas headquarters");
  assert.ok(toHQ.jumps > 0 && toHQ.jumps <= courierRoutes.HQ_MAX_JUMPS, `${toHQ.jumps} jumps`);
  console.log(`Jita to H-PA29: ${toHQ.jumps} jumps`);
  assert.ok(ports.nullHubs().length > 0, "the economy has null-sec regional hubs");
  for (let roll = 0; roll < 20; roll += 1) {
    const long = routes.longHaul(jita, roll * 977);
    assert.ok(long.jumps >= courierRoutes.LONG_MIN_JUMPS && long.jumps <= courierRoutes.LONG_MAX_JUMPS);
    const station = engine.worldData.getStationByID(long.stationID);
    assert.notEqual(ports.bandOf(station.solarSystemID), "nullsec");
    const run = routes.blockadeRun(jita, roll);
    assert.ok(run, "a hub within reach of Jita");
    assert.equal(ports.bandOf(engine.worldData.getStationByID(run.stationID).solarSystemID), "nullsec");
  }
});

test("a level 3 agent offers all five jobs, and the distance ones keep their destination and pay", needsWorld, () => {
  const agent = agentAuthority.listAgentsAsBuilt().find((row) => row.missionKind === "courier" && row.level === 3 &&
    !row.isInSpace && row.stationID > 0 && engine.securityBands.getSecurityBand(row.solarSystemID) === "highsec");
  const routes = courierRoutes.createCourierRoutes(courierRoutes.createEnginePorts({ engine }));
  const courier = createCourierJobs({
    agentIndex: { get: () => ({ agentID: agent.agentID, kind: "courier", level: 3, band: "highsec",
      solarSystemID: agent.solarSystemID }) },
    itemVolume: volumeOf, settings: () => ({ sharePercent: 100, nullRunPercent: 30 }), routes,
  });
  framework.uninstall();
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  framework.addGenerator(courier);
  framework.install();
  const seen = new Set();
  for (let attempt = 0; attempt < JOBS.length + ROUTE_JOBS.length; attempt += 1) {
    const characterID = nextCharacterID++;
    assert.equal(character.writeCharacterRecord(characterID, {
      characterID, characterName: `Hauler ${characterID}`, corporationID: 1000009, homeStationID: agent.stationID,
      cloneStationID: agent.stationID, stationID: agent.stationID, solarSystemID: agent.solarSystemID,
      balance: 0, implants: [], boosters: [],
    }).success, true);
    requestUnseen(characterID, agent, seen);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    const record = runtime.getMissionRecord(characterID, agent.agentID);
    const job = jobOfContentID(record.contentID);
    assert.ok(job, `a courier job was offered (content ${record.contentID})`);
    seen.add(job.key);
    if (job.find) {
      const station = engine.worldData.getStationByID(record.dropoffLocation.locationID);
      const band = engine.securityBands.getSecurityBand(station.solarSystemID);
      assert.equal(band === "nullsec", job.key === "null", `${job.key} goes to ${band}`);
      const jumps = record.rewards.isk / (job.perJump[3] * runtime.resolveMissionRewardMultiplier());
      assert.ok(Number.isInteger(Math.round(jumps * 1000) / 1000), `pay by the jump: ${jumps}`);
      assert.equal(record.rewards.bonusTimeIntervalMinutes, 30 + 3 * Math.round(jumps));
    }
  }
  assert.deepEqual([...seen].sort(), ["hot", "long", "null", "rush", "tail"]);
});

test("gate camp hulls spawn for every pirate; only the scramblers scramble, and their web is off", needsWorld, () => {
  const camps = require("../src/_secondary/luMissions/courierCamps");
  const npcEquipment = require("../src/space/npc/npcEquipment");
  const scene = require("../src/space/runtime").ensureScene(30000142);
  const ports = encounters.createEnginePorts({ engine, agentIndex: { get: () => null }, log: { warn() {} } });
  let slot = 0;
  for (const [pirate, hulls] of Object.entries(camps.HULLS)) {
    for (const [role, profileID] of Object.entries(hulls)) {
      slot += 1;
      const noWeb = role === "scrambler";
      const entityID = ports.spawn(30000142, profileID, { x: slot * 1e7, y: 1e9, z: 0 }, { x: 1, y: 0, z: 0 }, { noWeb });
      assert.ok(entityID > 0, `${pirate} ${role} ${profileID}`);
      const families = npcEquipment.getNpcHostileModules(scene.getEntityByID(entityID))
        .map((entry) => entry.definition.family);
      const scrambles = families.some((family) => family === "warpScrambler" || family === "warpDisruptor");
      assert.equal(scrambles, noWeb, `${profileID}: ${families.join(",") || "no tackle"}`);
      assert.ok(!families.includes("stasisWebifier"), `${profileID} webs`);
      ports.despawn(entityID);
    }
  }
});
