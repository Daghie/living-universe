"use strict";

require("./helpers/testEnv")();

// The two the corp hooks in LU's fleet supervisor
// (_secondary/allianceAi/allianceFcFleet.js): pickTarget asks
// `fleet.preferInTier`, syncFleetOrders asks `fleet.planHullTargets`. Without
// them the supervisor picks and orders exactly as LU's did. And the op side
// (playerCorporations/playerCorpCombatSquads.js) installs them on the fleet it builds.
//
// The supervisor is loaded with a stub of modApi in the require
// cache, so no EveJS server is needed.

const test = require("node:test");
const assert = require("node:assert/strict");

const fleetRoster = require("../src/_secondary/allianceAi/fleetRoster");

function loadSupervisor(npcService) {
  const modApiPath = require.resolve("../src/modApi");
  const supervisorPath = require.resolve("../src/_secondary/allianceAi/allianceFcFleet");
  const savedApi = require.cache[modApiPath];
  const savedSupervisor = require.cache[supervisorPath];
  const stub = {
    npcService,
    npcBehaviorLoop: { resolveOrbitBandThresholds: (meters) => ({ settleMeters: meters + 1000 }) },
    npcEquipment: null,
    damage: { getEntityMaxHealthLayers: () => ({ shield: 1, armor: 1, structure: 1 }) },
    allianceWarDoctrineCatalog: { getFleetIntent: () => null },
  };
  require.cache[modApiPath] = { id: modApiPath, filename: modApiPath, loaded: true, exports: stub };
  delete require.cache[supervisorPath];
  try {
    return require(supervisorPath);
  } finally {
    if (savedApi) require.cache[modApiPath] = savedApi;
    else delete require.cache[modApiPath];
    if (savedSupervisor) require.cache[supervisorPath] = savedSupervisor;
    else delete require.cache[supervisorPath];
  }
}

// Line hull 2 (sniper), brawler 3, tackler 4; commander 1. Foes 900 (near)
// and 901 (far), both brawlers on their side.
function world() {
  const entities = new Map();
  const add = (itemID, x) => entities.set(itemID, { itemID, kind: "ship", position: { x, y: 0, z: 0 }, radius: 50, velocity: { x: 0, y: 0, z: 0 } });
  for (const [id, x] of [[1, 0], [2, 0], [3, 0], [4, 0], [900, 10_000], [901, 40_000]]) add(id, x);
  const scene = { getEntityByID: (id) => entities.get(Number(id)) || null };
  const controllers = new Map([1, 2, 3, 4].map((id) => [id, { manualOrder: null }]));
  const posted = new Map();
  const npcService = {
    getControllerByEntityID: (id) => controllers.get(id) || null,
    setControllerAnchor: () => ({ success: true }),
    setBehaviorOverrides: () => {},
    wakeNpcController: () => {},
    clearManualOrder: () => {},
    issueManualOrder: (id, order) => {
      controllers.get(id).manualOrder = order;
      posted.set(id, order.targetID);
      return { success: true };
    },
  };
  const fc = loadSupervisor(npcService);
  const plans = {
    2: { role: "sniper", orbitDistanceMeters: 30_000 },
    3: { role: "brawler", orbitDistanceMeters: 2_000 },
    4: { role: "tackle", orbitDistanceMeters: 8_000 },
  };
  const fleet = {
    label: "test",
    fcEntityID: 1,
    memberEntityIDs: [1, 2, 3, 4],
    engagementRangeMeters: 50_000,
    phase: fc.external.PHASE.ENGAGED,
    doctrinePlans: plans,
    roster: fleetRoster.buildFleetRoster([2, 3, 4], (id) => plans[id]),
    line: { lineCenter: { x: 0, y: 0, z: 0 }, enemyCenter: { x: 20_000, y: 0, z: 0 }, separationMeters: 20_000, lastContactAtMs: 0 },
    targetEntityID: 900,
    wingTargets: {},
    baseSpeeds: {},
  };
  const enemy = { fcEntityID: 0, memberEntityIDs: [900, 901], roster: fleetRoster.buildFleetRoster([900, 901], () => ({ role: "brawler" })), baseSpeeds: {} };
  return { fc, scene, fleet, enemy, posted, entities };
}

test("without hooks the supervisor orders as LU's did: line and melee on the call, tackler on its claim", () => {
  const { fc, scene, fleet, enemy, posted } = world();
  fc.__testing.syncFleetOrders(scene, fleet, enemy, 1000, true);
  assert.equal(posted.get(2), 900);
  assert.equal(posted.get(3), 900, "the brawler's wing picks the nearest enemy brawler");
  assert.ok([900, 901].includes(posted.get(4)), "the tackler flies its claim");
  assert.equal(fc.__testing.pickTarget(scene, fleet, enemy), 900, "nearest in reach");
});

test("planHullTargets moves line and melee hulls; the tackler keeps its claim", () => {
  const { fc, scene, fleet, enemy, posted } = world();
  const asked = [];
  fleet.planHullTargets = (sceneArg, { primaryID, stationOf, defaultTargetOf }) => {
    asked.push({ primaryID, stations: [2, 3, 4].map(stationOf), defaults: [2, 3].map(defaultTargetOf) });
    return { 2: 901, 3: 901, 4: 901 };
  };
  fc.__testing.syncFleetOrders(scene, fleet, enemy, 1000, true);
  const claim = fleet.tackleClaims[4];
  assert.deepEqual(asked, [{ primaryID: 900, stations: ["line", "melee", "tackle"], defaults: [900, 900] }]);
  assert.equal(posted.get(2), 901);
  assert.equal(posted.get(3), 901);
  assert.equal(posted.get(4), claim, "a tackler is never moved off its claim");
});

test("a planned target that is gone, or a hook that throws, leaves the default", () => {
  const { fc, scene, fleet, enemy, posted } = world();
  fleet.planHullTargets = () => ({ 2: 12345 });
  fc.__testing.syncFleetOrders(scene, fleet, enemy, 1000, true);
  assert.equal(posted.get(2), 900);
  const other = world();
  other.fleet.planHullTargets = () => { throw new Error("broken"); };
  other.fc.__testing.syncFleetOrders(other.scene, other.fleet, other.enemy, 1000, true);
  assert.equal(other.posted.get(2), 900);
});

test("preferInTier picks within the tier; 0 keeps the supervisor's own pick", () => {
  const { fc, scene, fleet, enemy } = world();
  fleet.preferInTier = (sceneArg, tier) => (tier.includes(901) ? 901 : 0);
  assert.equal(fc.__testing.pickTarget(scene, fleet, enemy), 901);
  fleet.preferInTier = () => 0;
  assert.equal(fc.__testing.pickTarget(scene, fleet, enemy), 900);
});

test("a throwing preferInTier keeps the supervisor's own pick and warns once per fleet", () => {
  const { fc, scene, fleet, enemy } = world();
  const logger = require("../src/utils/logger");
  const original = logger.warn;
  const warned = [];
  logger.warn = (line) => warned.push(line);
  try {
    fleet.preferInTier = () => { throw new Error("broken"); };
    assert.equal(fc.__testing.pickTarget(scene, fleet, enemy), 900);
    assert.equal(fc.__testing.pickTarget(scene, fleet, enemy), 900);
    assert.equal(warned.filter((line) => /target not preferred: broken/.test(line)).length, 1, "one warning, not one per pass");
  } finally {
    logger.warn = original;
  }
});

test("the op installs the hooks on the fleet it builds, and only with targeting", () => {
  const { createCombatSquads } = require("../src/_secondary/playerCorporations/playerCorpCombatSquads");
  const build = (targeting) => {
    const entities = new Map([[50, { itemID: 50, kind: "ship", position: { x: 0, y: 0, z: 0 } }]]);
    const scene = { sessions: new Map([[1, { _space: { shipID: 50 } }]]), getEntityByID: (id) => entities.get(id) || null, dynamicEntities: new Map() };
    let nextID = 100;
    let built = null;
    const squads = createCombatSquads({
      getScene: () => scene,
      npc: {
        spawnNpcBatchInSystem: (systemID, request) => {
          const id = (nextID += 1);
          entities.set(id, { itemID: id, kind: "ship", position: request.position });
          return { success: true, data: { spawnedEntityIDs: [id] } };
        },
        getControllerByEntityID: () => null,
        clearManualOrder: () => {},
        setBehaviorOverrides: () => {},
        wakeNpcController: () => {},
      },
      fc: {
        PHASE: { ENGAGED: "engaged", FORMING: "forming" },
        FORMATION_RANGE_STEP_METERS: 1000,
        FC_TICK_MS: 1000,
        buildFleetRecord: (record) => {
          built = { ...record, phase: "forming" };
          return built;
        },
        ensureFleetLeader: () => {},
        enterForming: () => {},
        superviseFleet: () => {},
      },
      profileFor: () => ({ profileID: "p" }),
      targeting,
      setRepeating: () => 0,
      clearRepeating: () => {},
    });
    squads.pollOne({
      opID: "op-1", corporationID: 98000001, type: "fleet", status: "running",
      staging: { solarSystemID: 30000142 }, target: { kind: "hold" },
      attendees: { 1: { characterID: 1, name: "Member", shipTypeID: 603, state: "staged" } },
    }, 1000);
    return built;
  };
  const { createFleetTargeting } = require("../src/_secondary/playerCorporations/ops/fleetTargetChoice");
  const withHooks = build(createFleetTargeting({ equipment: () => null }));
  assert.equal(typeof withHooks.preferInTier, "function");
  assert.equal(typeof withHooks.planHullTargets, "function");
  const without = build(null);
  assert.equal(without.preferInTier, undefined);
  assert.equal(without.planHullTargets, undefined);
});

test("end to end: the real hooks move a railgun sniper off a fast frigate primary, and the next pass keeps it there", () => {
  const { createFleetTargeting } = require("../src/_secondary/playerCorporations/ops/fleetTargetChoice");
  const { fc, scene, fleet, enemy, posted } = world();
  const rail = { family: "hybridTurret", optimalRange: 60_000, falloff: 20_000, trackingSpeed: 0.02, optimalSigRadius: 400, rawShotDamage: { kinetic: 10 }, durationMs: 6000 };
  const blaster = { family: "hybridTurret", optimalRange: 1_500, falloff: 2_500, trackingSpeed: 0.4, optimalSigRadius: 40, rawShotDamage: { kinetic: 10 }, durationMs: 2000 };
  scene.getEntityByID(2).fakeWeapons = [rail];
  scene.getEntityByID(3).fakeWeapons = [blaster];
  Object.assign(scene.getEntityByID(900), { signatureRadius: 35, velocity: { x: 0, y: 400, z: 0 } });
  scene.getEntityByID(901).signatureRadius = 400;
  const equipment = {
    getNpcWeaponModules: (entity) => entity.fakeWeapons || [],
    buildNpcWeaponModuleSnapshot: (entity, moduleItem) => moduleItem,
    getNpcHostileModules: () => [],
    estimateNpcHostileEffectiveRange: () => 0,
  };
  const hooks = createFleetTargeting({ equipment: () => equipment }).hooksFor(() => ({
    calls: { primaryID: 0, secondaryID: 0 },
    allowed: () => true,
    sizeOf: () => null,
  }));
  fleet.preferInTier = hooks.preferInTier;
  fleet.planHullTargets = hooks.planHullTargets;
  fc.__testing.syncFleetOrders(scene, fleet, enemy, 1000, true);
  assert.equal(posted.get(2), 901, "the sniper shoots the battleship it can hit");
  assert.equal(posted.get(3), 900, "the brawler stays on the frigate it can hit");
  assert.equal(hooks.secondaryID(), 901);
  fc.__testing.syncFleetOrders(scene, fleet, enemy, 2500, false);
  assert.equal(posted.get(2), 901);
});

test("an away hull is no damage dealer and gets no planned target", () => {
  const { createFleetTargeting } = require("../src/_secondary/playerCorporations/ops/fleetTargetChoice");
  const { scene, fleet, enemy } = world();
  const rail = { family: "hybridTurret", optimalRange: 60_000, falloff: 20_000, trackingSpeed: 0.02, optimalSigRadius: 400, rawShotDamage: { kinetic: 10 }, durationMs: 6000 };
  scene.getEntityByID(2).fakeWeapons = [rail];
  scene.getEntityByID(3).fakeWeapons = [rail];
  const read = [];
  const equipment = {
    getNpcWeaponModules: (entity) => { read.push(entity.itemID); return entity.fakeWeapons || []; },
    buildNpcWeaponModuleSnapshot: (entity, moduleItem) => moduleItem,
    getNpcHostileModules: () => [],
    estimateNpcHostileEffectiveRange: () => 0,
  };
  const hooks = createFleetTargeting({ equipment: () => equipment }).hooksFor(() => ({
    calls: { primaryID: 0, secondaryID: 0 }, allowed: () => true, sizeOf: () => null,
  }));
  fleet.isAway = (entityID) => entityID === 2;
  const plan = hooks.planHullTargets(scene, { fleet, enemy, primaryID: 900, stationOf: () => "line", defaultTargetOf: () => 900 });
  assert.equal(plan[2], undefined);
  hooks.preferInTier(scene, [900, 901], { from: { x: 0, y: 0, z: 0 }, reachMeters: 50_000, fleet });
  assert.equal(read.includes(2), false, "its fit is never read for the fleet's sums");
  assert.ok(read.includes(3));
});

test("the op hook: the reported secondary is 0 once that foe has left the grid", () => {
  const { createFleetTargeting } = require("../src/_secondary/playerCorporations/ops/fleetTargetChoice");
  const { fc, scene, fleet, enemy, entities } = world();
  const hooks = createFleetTargeting({ equipment: () => null }).hooksFor(() => ({
    calls: { primaryID: 0, secondaryID: 0 },
    allowed: () => true,
    sizeOf: () => null,
  }));
  fleet.preferInTier = hooks.preferInTier;
  fleet.planHullTargets = hooks.planHullTargets;
  fc.__testing.syncFleetOrders(scene, fleet, enemy, 1000, true);
  assert.equal(hooks.secondaryID(), 901);
  entities.delete(901);
  assert.equal(hooks.secondaryID(), 0, "a dead foe is not reported");
});
