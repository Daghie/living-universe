"use strict";
require("./helpers/isolatedGameStore");

// The LU Command service against stubs: the map it builds, the hireling
// commands it issues and when it lets /lucommand open the window.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const BaseService = require(path.join(__dirname, "..", "src", "services", "baseService"));
const {
  beltLabel,
  createLuCommandService,
} = require(path.join(__dirname, "..", "src", "_secondary", "luCommand", "luCommandService"));
const { createCrewGrid } = require(path.join(__dirname, "..", "src", "_secondary", "luCommand", "crewGrid"));
const { advanceOreDeliveries } = require(path.join(
  __dirname, "..", "src", "services", "industrialHirelings", "industrialHirelingContracts",
));

// A line of five systems, 1-2-3-4-5, ten units apart, with one belt in system 2.
function stubWorld() {
  const systems = new Map([1, 2, 3, 4, 5].map((id) => [id, {
    solarSystemID: id,
    solarSystemName: `S${id}`,
    security: 0.5,
    position: { x: id * 10, y: 0, z: 0 },
  }]));
  const gates = (id) => [id - 1, id + 1]
    .filter((other) => systems.has(other))
    .map((other) => ({ itemID: 5000 + id * 10 + other, destinationSolarSystemID: other }));
  return {
    getSolarSystemByID: (id) => systems.get(id) || null,
    getStargatesForSystem: gates,
    getAsteroidBeltsForSystem: (id) => (id === 2
      ? [
        { itemID: 902, itemName: "S2 IV - Asteroid Belt 1", celestialIndex: 4, orbitIndex: 1 },
        { itemID: 900, itemName: "S2 I - Asteroid Belt 1", celestialIndex: 1, orbitIndex: 1 },
        { itemID: 901, itemName: "S2 I - Asteroid Belt 2", celestialIndex: 1, orbitIndex: 2 },
      ]
      : []),
    getAsteroidBeltByID: (id) => (id === 900
      ? {
        itemID: 900, itemName: "S2 I - Asteroid Belt 1", solarSystemID: 2, position: { x: 5, y: 6, z: 7 },
        celestialIndex: 1, orbitIndex: 1,
      }
      : null),
    getStationByID: (id) => (id === 60 ? { solarSystemID: 1, position: { x: 1, y: 2, z: 3 } } : null),
    getStationsForSystem: (id) => (id === 5
      ? [{ itemID: 61, position: { x: 0, y: 0, z: 0 } }, { itemID: 62, position: { x: 9_000_000, y: 0, z: 0 } }]
      : []),
  };
}

function stubService(overrides = {}) {
  const commands = [];
  const notifications = [];
  const delivery = {
    acknowledge: (_id, request) => (request.token === "t"
      ? { success: true, token: "t", version: "v" }
      : { success: false, code: "STALE_CLIENT_CODE" }),
  };
  const contracts = overrides.contracts || [];
  const service = createLuCommandService({
    BaseService,
    worldData: { ...stubWorld(), ...(overrides.world || {}) },
    crewSite: overrides.crewSite,
    command: {
      executeIndustrialHirelingCommand: (_session, text) => {
        commands.push(text);
        return { success: true, message: `ran ${text}` };
      },
    },
    contracts: { listForCharacter: () => ({ success: true, data: { contracts } }) },
    crewCatalog: {
      listIndustrialMiningCrewPackages: () => [],
      resolveIndustrialMiningCrewPackage: (id) => (id === "venture_crew" ? { crewTypeID: id } : null),
    },
    navigation: {
      describeNavigationProgress: (contract) => (contract.navigation && contract.navigation.phase === "in_transit"
        ? { inTransit: true, remainingJumps: 2, remainingMs: 45000 }
        : { inTransit: false, remainingJumps: 0, remainingMs: 0 }),
    },
    gates: { isEnabled: () => true },
    getConfig: () => ({}),
    structureLocation: { isDockedSession: () => false, getDockedLocationID: () => 0 },
    grid: overrides.grid || {
      summarize: () => null,
      snapshot: () => ({ live: false, entities: [] }),
      beltState: (_systemID, beltID) => (beltID === 900 ? { remaining: 0.25, rocks: 3 } : { remaining: null, rocks: null }),
      orderContext: () => null,
    },
    crewOrders: overrides.crewOrders,
    corp: overrides.corp,
    delivery,
    now: () => 1000,
  });
  const session = {
    characterID: 140000001,
    solarsystemid2: 1,
    sendNotification: (...args) => notifications.push(args),
  };
  const call = (method, payload) => JSON.parse(service[`Handle_${method}`](
    payload === undefined ? [] : [JSON.stringify(payload)], session));
  return { service, session, call, commands, notifications };
}

test("a system's belts come grouped by planet, with what is left of each", () => {
  const { call } = stubService();
  const system = call("GetSystem", { systemID: 2 });
  assert.equal(system.success, true);
  assert.deepEqual(system.belts.map((belt) => [belt.id, belt.planet, belt.index]), [
    [900, "I", 1], [901, "I", 2], [902, "IV", 1],
  ]);
  assert.equal(system.belts[0].remaining, 0.25);
  assert.equal(system.belts[1].remaining, null, "an unmined belt is unknown, not empty");
  assert.equal(call("GetSystem", { systemID: 99 }).success, false);
  assert.deepEqual(beltLabel({ itemName: "Amarr VIII - Asteroid Belt 3", celestialIndex: 8, orbitIndex: 3 }),
    { planet: "VIII", planetIndex: 8, index: 3 });
});

test("delivered ore carries across fleets and starts a new bucket each day", () => {
  const day = Date.UTC(2026, 9, 19, 12);
  let record = advanceOreDeliveries(null, "1:100", 500, day);
  assert.deepEqual([record.totalM3, record.dayM3, record.day], [500, 500, "2026-10-19"]);
  assert.equal(advanceOreDeliveries(record, "1:100", 500, day + 1000), null, "no growth, no write");
  record = advanceOreDeliveries(record, "1:100", 800, day + 2000);
  assert.deepEqual([record.totalM3, record.dayM3], [800, 800]);
  record = advanceOreDeliveries(record, "2:900", 100, day + 3000);
  assert.deepEqual([record.totalM3, record.dayM3], [900, 900], "a rebuilt fleet counts from zero");
  record = advanceOreDeliveries(record, "2:900", 300, day + 24 * 3600 * 1000);
  assert.deepEqual([record.totalM3, record.dayM3, record.day], [1100, 200, "2026-10-20"]);
});

// A scene with a two-ship crew at the origin, a pirate 40 km out, a player 10 km
// out, the employer, and two rocks, one of them mined out.
function stubScene() {
  const ship = (itemID, x, extra = {}) => ({
    itemID, kind: "ship", typeID: 32880, bubbleID: 7, position: { x, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, mode: "STOP", ...extra,
  });
  const dynamic = new Map([
    [1, ship(1, 0, { conditionState: { shieldCharge: 0.5, armorDamage: 0.25, damage: 0 } })],
    [2, ship(2, 2000)],
    [3, ship(3, 40000, { nativeNpc: true, bounty: 9000, typeID: 593, velocity: { x: -300, y: 0, z: 0 } })],
    [4, ship(4, -10000, { session: { characterID: 777 } })],
    [5, ship(5, 5000, { session: { characterID: 140000001 } })],
  ]);
  const statics = [
    { itemID: 10, kind: "asteroid", typeID: 1230, position: { x: 3000, y: 0, z: 4000 }, radius: 900 },
    { itemID: 11, kind: "asteroid", typeID: 1230, position: { x: 6000, y: 0, z: 0 }, radius: 900 },
  ];
  return {
    dynamicEntities: dynamic,
    staticEntities: statics,
    getEntityByID: (id) => dynamic.get(id) || statics.find((entity) => entity.itemID === id) || null,
    getDynamicEntitiesInBubble: () => [...dynamic.values()],
    getBubbleScopedStaticEntitiesForPosition: () => statics,
  };
}

function stubGrid(scene, extraDeps = {}) {
  return createCrewGrid({
    getScene: (systemID) => (systemID === 2 ? scene : null),
    listMiningFleets: () => [{
      fleetID: 4, state: "mining", supportHaulerState: "idle", miningWorkerEntityIDs: [1], haulerEntityIDs: [2],
      assignedAsteroidIDsByMinerID: { 1: 10 },
    }],
    cargoState: (entity) => ({ usedVolumeM3: entity.itemID === 1 ? 300 : 100, capacityM3: 500 }),
    typeName: (typeID) => ({ 32880: "Venture", 593: "Tristan", 1230: "Veldspar" })[typeID] || null,
    mineableRemaining: (_scene, entityID) => ({ 10: 5000, 11: 0 })[entityID] ?? null,
    listFlights: () => [
      { flightID: "f1", family: "pirate", currentSystemID: 3, actorIDs: [1, 2] },
      { flightID: "f2", family: "police", currentSystemID: 3, actorIDs: [3] },
      { flightID: "f3", family: "pirate", currentSystemID: 4, actorIDs: [4] },
    ],
    readBeltRows: () => ({}),
    getConfig: () => ({ miningNpcManagedDefenseScanRangeMeters: 100000 }),
    now: () => 1000,
    ...extraDeps,
  });
}

test("a crew with hulls reports its grid by its own threat rule, and its hold", () => {
  const grid = stubGrid(stubScene(), {
    oreUnits: (entity) => (entity.itemID === 1 ? { 1230: 100, 1228: 50, 1224: 0 } : { 1230: "20" }),
    typeVolume: (typeID) => ({ 1230: 0.1, 1228: 0.15 })[typeID] || 0,
  });
  const contract = {
    contractID: "a", assignedSystemID: 2, runtimeFleetID: 4, runtimeEntityIDs: [1, 2, 404],
    contractKind: "mining_crew",
  };
  const summary = grid.summarize(contract, 140000001);
  assert.equal(summary.live, true);
  assert.equal(summary.present, 2, "an entity the scene no longer holds is not present");
  assert.equal(summary.hostile, 1, "the pirate with a bounty");
  assert.equal(summary.neutral, 1, "the other player; the employer is not counted");
  assert.equal(summary.rocks, 1, "the mined-out rock is gone");
  assert.equal(summary.nearestHostileKm, 40, "measured from the miners, not the hauler");
  assert.deepEqual(summary.hold, {
    usedM3: 400, capacityM3: 1000, fraction: 0.4,
    ore: [
      { typeID: 1230, name: "Veldspar", units: 120, m3: 12 },
      { typeID: 1228, name: null, units: 50, m3: 8 },
    ],
  }, "the miner's and hauler's ore summed by type, most by volume first, nothing for an empty stack");
  assert.deepEqual(stubGrid(stubScene()).summarize(contract, 140000001).hold.ore, [], "no ore reader, no ore");

  const snapshot = grid.snapshot(contract, 140000001, 2);
  assert.equal(snapshot.live, true);
  const byKind = (kind) => snapshot.entities.filter((entity) => entity.kind === kind);
  assert.deepEqual(byKind("own").map((entity) => [entity.id, entity.targetID]), [[1, 10], [2, null]]);
  assert.deepEqual([byKind("own")[0].sh, byKind("own")[0].ar], [0.5, 0.75]);
  assert.equal(byKind("hostile")[0].vx, -0.3);
  assert.equal(byKind("you").length, 1);
  assert.equal(byKind("rock")[0].name, "Veldspar");

  assert.equal(grid.summarize({ ...contract, assignedSystemID: 3 }, 140000001), null, "no scene, no grid");
});

test("a crew whose working hulls are all in warp reports the warp, as far along as its lead", () => {
  const scene = stubScene();
  // The warp's length comes from the Destiny curve; 4 s stands in for it here.
  const grid = stubGrid(scene, { warpDurationMs: () => 4000 });
  const contract = { contractID: "a", assignedSystemID: 2, runtimeFleetID: 4, runtimeEntityIDs: [1, 2], contractKind: "mining_crew" };
  assert.equal(grid.summarize(contract, 140000001).warp, null, "on grid, no warp");
  // EveJS 261028: a warp is a Ball in mode WARP; effectStamp < 0 while it aligns, >= 0 in warp proper.
  Object.assign(scene.dynamicEntities.get(1), {
    mode: "WARP",
    effectStamp: -3,
    targetPoint: { x: 9e9, y: 1.4, z: -2e9 },
    warpDestination: { origin: { x: 0, y: 0, z: 0 }, activatedAtMs: 0 },
  });
  assert.equal(grid.summarize(contract, 140000001).warp, null, "still aligning: no warp to draw");
  scene.dynamicEntities.get(1).effectStamp = 12;
  assert.deepEqual(grid.summarize(contract, 140000001).warp,
    { from: [0, 0, 0], to: [9e9, 1, -2e9], progress: 0.25, seconds: 4 },
    "the hauler (2) staying on grid does not hold the miners' warp back");
  scene.getCurrentSimTimeMs = () => 3000;
  assert.equal(grid.summarize(contract, 140000001).warp.progress, 0.75, "the scene's clock, under dilation");
});

test("a hired crew in warp is drawn on its way, off any grid", () => {
  const warp = { from: [0, 0, 0], to: [5, 6, 7], progress: 0.5, seconds: 20 };
  const { call } = stubService({
    contracts: [{ contractID: "c", serial: 3, role: "miner", state: "active", assignedSystemID: 2, assignedSiteID: 900,
      navigation: { currentSystemID: 2 } }],
    grid: { summarize: () => ({ live: true, present: 2, warp }), snapshot: () => ({}), beltState: () => ({}), orderContext: () => null },
  });
  const crew = call("GetState").crews[0];
  assert.equal(crew.anchorID, null);
  assert.deepEqual(crew.warp, warp);
});

test("a virtual crew's grid is simulated from LU traffic in its system", () => {
  const grid = stubGrid(stubScene());
  const snapshot = grid.snapshot({ contractID: "b", assignedSystemID: 3, hullCount: 3 }, 140000001, 3);
  assert.equal(snapshot.live, false);
  assert.equal(snapshot.flightsInSystem, 2);
  assert.deepEqual(snapshot.entities.filter((entity) => entity.kind !== "own").map((entity) => entity.kind).sort(),
    ["hostile", "neutral"]);
  assert.equal(snapshot.entities.filter((entity) => entity.kind === "own").length, 3);
});

test("a pilot's own grid is the live scene around their ship", () => {
  const grid = stubGrid(stubScene());
  const snapshot = grid.pilotSnapshot(2, 5, 140000001);
  assert.equal(snapshot.live, true);
  const byKind = (kind) => snapshot.entities.filter((entity) => entity.kind === kind);
  assert.deepEqual(byKind("you").map((entity) => [entity.id, entity.x]), [[5, 0]], "centred on the pilot's ship");
  assert.equal(byKind("own").length, 0, "no crew of theirs");
  assert.equal(byKind("hostile").length, 1);
  assert.deepEqual(byKind("neutral").map((entity) => entity.id).sort(), [1, 2, 4]);
  assert.deepEqual(byKind("rock").map((entity) => entity.id), [10], "the mined-out rock is gone");
  assert.equal(grid.pilotSnapshot(3, 5, 140000001), null, "no scene, no grid");
  assert.equal(grid.pilotSnapshot(2, 404, 140000001), null, "no ship in the scene, no grid");
});

test("GetGrid without a crew serial reads the pilot's own grid", () => {
  const asked = [];
  const { call, session } = stubService({
    grid: {
      summarize: () => null,
      snapshot: () => ({}),
      beltState: () => ({}),
      orderContext: () => null,
      pilotSnapshot: (systemID, shipID, ownerID) => {
        asked.push([systemID, shipID, ownerID]);
        return { live: true, entities: [] };
      },
    },
  });
  assert.equal(call("GetGrid", { serial: 0 }).success, false, "not in space");
  session._space = { systemID: 2, shipID: 5 };
  const reply = call("GetGrid", { serial: 0 });
  assert.equal(reply.success, true);
  assert.deepEqual([reply.serial, reply.live], [0, true]);
  assert.deepEqual(asked, [[2, 5, 140000001]]);
});

test("orders become /hireling commands, a belt only on a mine order", () => {
  const { call, commands } = stubService({
    contracts: [{ contractID: "c", serial: 3, role: "miner", state: "active" }],
  });
  assert.equal(call("Order", { serial: 3, order: "mine", siteID: 900 }).ok, true);
  assert.equal(call("Order", { serial: 3, order: "escort" }).ok, true);
  assert.equal(call("Order", { serial: 3, order: "home", siteID: 900 }).success, false);
  assert.equal(call("Order", { serial: 3, order: "explode" }).success, false);
  assert.equal(call("Order", { serial: 3, order: "mine", extra: 1 }).success, false);
  assert.equal(call("Dismiss", { serial: 3 }).ok, true);
  assert.equal(call("Hire", { crewTypeID: "venture_crew" }).ok, true);
  assert.equal(call("Hire", { crewTypeID: "nonsense" }).success, false);
  assert.deepEqual(commands, ["order 3 mine 900", "order 3 escort", "dismiss 3", "hire crew venture_crew"]);
});

test("a crew with hulls in space stands down before it takes another belt", () => {
  const { call, commands } = stubService({
    contracts: [
      { contractID: "a", serial: 1, role: "miner", state: "active", runtimeFleetID: 4, assignedSiteID: 900 },
      { contractID: "b", serial: 2, role: "miner", state: "active", runtimeFleetID: 0, assignedSiteID: 900 },
    ],
  });
  call("Order", { serial: 1, order: "mine", siteID: 901 });
  call("Order", { serial: 1, order: "mine", siteID: 900 });
  call("Order", { serial: 2, order: "mine", siteID: 901 });
  assert.deepEqual(commands, ["order 1 standby", "order 1 mine 901", "order 1 mine 900", "order 2 mine 901"]);
});

test("state lists live crews with where they are and where they are going", () => {
  const { call } = stubService({
    contracts: [
      {
        contractID: "a", serial: 1, role: "miner", contractKind: "mining_crew", state: "active",
        order: "support_mining", homeStationID: 60, assignedSiteID: 900, assignedSystemID: 2,
        activePayrollISKPerHour: 420000,
        oreDeliveries: { day: "1970-01-01", dayM3: 1234.4, totalM3: 9000 },
        navigation: {
          phase: "in_transit", currentSystemID: 1, routeSystemIDs: [1, 2, 3], legIndex: 0,
          departureAtMs: 0, arrivalAtMs: 2000,
        },
      },
      { contractID: "b", serial: 2, role: "combat", state: "dismissed", order: "standby" },
    ],
  });
  const state = call("GetState");
  assert.equal(state.success, true);
  assert.equal(state.crews.length, 1);
  const [crew] = state.crews;
  assert.equal(crew.homeSystemID, 1);
  assert.equal(crew.assignedSiteName, "S2 I - Asteroid Belt 1");
  assert.deepEqual(crew.orders, ["mine", "standby", "home", "withdraw"]);
  assert.equal(crew.transit.fromSystemID, 1);
  assert.equal(crew.transit.toSystemID, 2);
  assert.equal(crew.transit.destinationSystemID, 3);
  assert.equal(crew.transit.leg, 0.5);
  assert.equal(crew.transit.remainingSeconds, 45);
  assert.deepEqual(crew.belt, { planet: "I", planetIndex: 1, index: 1 });
  assert.equal(crew.grid, null, "no grid while between systems");
  assert.deepEqual(state.totals, { crews: 1, crewLimit: null, payrollISKPerHour: 420000, oreDeliveredTodayM3: 1234 });
});

test("each crew says where the star map draws it inside its system", () => {
  const crew = (serial, systemID, extra = {}) => ({
    contractID: String(serial), serial, role: "miner", contractKind: "mining_crew", state: "active",
    order: "support_mining", homeStationID: 60, navigation: { currentSystemID: systemID }, ...extra,
  });
  const { call } = stubService({
    contracts: [
      crew(1, 2, { assignedSiteID: 900, assignedSystemID: 2, members: [{ shipTypeID: 32880 }] }),
      crew(2, 1, { order: "standby" }),
      crew(3, 3, { order: "standby" }),
      crew(4, 1, {
        navigation: {
          phase: "in_transit", currentSystemID: 1, routeSystemIDs: [1, 2], legIndex: 0,
          departureAtMs: 0, arrivalAtMs: 2000,
        },
      }),
    ],
  });
  const crews = call("GetState").crews;
  const where = (serial) => {
    const found = crews.find((entry) => entry.serial === serial);
    return [found.anchorID, found.position];
  };
  assert.deepEqual(where(1), [900, [5, 6, 7]], "at the belt it mines");
  assert.deepEqual(where(2), [60, [1, 2, 3]], "at its home station");
  assert.deepEqual(where(3), [null, [0, 0, 0]], "at the sun anywhere else");
  assert.deepEqual(where(4), [null, null], "nowhere while between systems");
  assert.equal(crews.find((entry) => entry.serial === 1).leadTypeID, 32880);
  assert.equal(crews.find((entry) => entry.serial === 2).leadTypeID, null);
  assert.deepEqual(crews.find((entry) => entry.serial === 1).ships, [{ typeID: 32880, pilot: "" }],
    "the map's hover card lists the contract's hulls");
  assert.deepEqual(crews.find((entry) => entry.serial === 2).ships, []);
});

test("/lucommand opens the window only on a client that installed it", () => {
  const { service, session, call, notifications } = stubService();
  assert.equal(service.open(session).success, false);
  assert.equal(call("ClientReady", { token: "old", version: "v", stage: "installed" }).success, false);
  assert.equal(service.open(session).success, false);
  assert.equal(call("ClientReady", { token: "t", version: "v", stage: "installed" }).success, true);
  assert.equal(service.open(session).success, true);
  assert.deepEqual(notifications, [["OnLuCommandOpen", "clientID", []]]);
});

test("CMD-3/CMD-25: /lucommand names the real reason it is not loaded, and only blames a restart for stale client code", () => {
  const reasonOf = (setup) => {
    const { service, session, call } = stubService();
    setup(call);
    return service.open(session).message;
  };
  const never = reasonOf(() => {});
  assert.match(never, /did not report in/i);
  const stale = reasonOf((call) => call("ClientReady", { token: "old", version: "v", stage: "installed" }));
  assert.match(stale, /server (restart|update)/i, "old client code is the one case that is a restart");
  const half = reasonOf((call) => {
    call("ClientReady", { token: "t", version: "v", stage: "bootstrap" });
    call("ClientReady", { token: "t", version: "v", stage: "source" });
  });
  assert.match(half, /did not finish installing/i);
  assert.doesNotMatch(never + half, /server restart/i, "no restart blame when no restart happened");
  assert.notEqual(never, half);
  assert.notEqual(never, stale);
  assert.notEqual(half, stale);
  // The Corp window reports the same truth.
  const { service, session, call } = stubService();
  call("ClientReady", { token: "t", version: "v", stage: "bootstrap" });
  assert.match(service.open(session, "corp").message, /did not finish installing/i);
});

test("/lucommand view opens the zoom view; other arguments are refused", () => {
  const { service, session, call, notifications } = stubService();
  assert.equal(service.open(session, "view").success, false, "not before the client installed it");
  call("ClientReady", { token: "t", version: "v", stage: "installed" });
  assert.equal(service.open(session, " VIEW ").success, true);
  assert.equal(service.open(session, "zoom").success, false);
  assert.deepEqual(notifications, [["OnLuCommandOpenView", "clientID", []]]);
});

const LIVE_CONTRACT = {
  contractID: "a", serial: 1, role: "miner", contractKind: "mining_crew", state: "active",
  assignedSystemID: 2, runtimeFleetID: 4, runtimeEntityIDs: [1, 2, 404],
};

test("a live grid carries each hull's type, hold and order, and each rock's ore and what is left", () => {
  const scene = stubScene();
  const orders = new Map([[1, { kind: "move", point: { x: 4000, y: 0, z: -3000 } }]]);
  const grid = stubGrid(scene, {
    mineableYieldTypeID: (_scene, entityID) => (entityID === 10 ? 1230 : 0),
    typeVolume: (typeID) => (typeID === 1230 ? 0.1 : 0),
    shipOrderOf: (_fleet, entityID) => (orders.has(entityID) ? { ...orders.get(entityID), point: { ...orders.get(entityID).point } } : null),
  });
  const { entities } = grid.snapshot(LIVE_CONTRACT, 140000001, 2);
  const own = entities.filter((entity) => entity.kind === "own");
  assert.deepEqual(own.map((entity) => [entity.id, entity.typeID, entity.type]), [[1, 32880, "Venture"], [2, 32880, "Venture"]]);
  assert.deepEqual(own.map((entity) => entity.hold), [0.6, 0.2], "each hull's own hold, 0..1");
  assert.deepEqual(own[0].order, { kind: "move", point: { x: 4, y: -3 } }, "the point is in grid km");
  assert.equal(own[1].order, null, "no order while the crew drives the hull");
  assert.equal(entities.find((entity) => entity.kind === "hostile").typeID, 593);

  const rocks = entities.filter((entity) => entity.kind === "rock");
  assert.deepEqual(rocks.map((rock) => rock.id), [10], "the mined-out rock is not listed");
  assert.deepEqual(
    [rocks[0].name, rocks[0].typeID, rocks[0].remaining, rocks[0].remainingM3, rocks[0].x, rocks[0].y],
    ["Veldspar", 1230, 5000, 500, 3, 4],
  );
});

test("a rock whose yield is unknown still gets a name, and no volume", () => {
  const { entities } = stubGrid(stubScene()).snapshot(LIVE_CONTRACT, 140000001, 2);
  const rock = entities.find((entity) => entity.kind === "rock");
  assert.deepEqual([rock.name, rock.typeID, rock.remaining, rock.remainingM3], ["Veldspar", 1230, 5000, null]);
  const own = entities.find((entity) => entity.kind === "own");
  assert.equal(own.order, null, "no order source, no order");
});

test("a hull with no hold reads null, not empty", () => {
  const grid = stubGrid(stubScene(), { cargoState: () => ({ usedVolumeM3: 0, capacityM3: 0 }) });
  const own = grid.snapshot(LIVE_CONTRACT, 140000001, 2).entities.filter((entity) => entity.kind === "own");
  assert.deepEqual(own.map((entity) => entity.hold), [null, null]);
});

test("a virtual crew's hulls carry their own pilot and type when the contract lists them", () => {
  const grid = stubGrid(stubScene());
  const own = grid.snapshot({
    contractID: "b", assignedSystemID: 3,
    members: [{ shipTypeID: 32880, pilotName: "Ada" }, {}],
  }, 140000001, 3).entities.filter((entity) => entity.kind === "own");
  assert.deepEqual(own.map((entity) => [entity.name, entity.type, entity.typeID]),
    [["Ada", "Venture", 32880], ["Hull 2", null, null]]);
});

test("the grid stays drawn around one point until the crew's centre drifts 20 km from it", () => {
  const scene = stubScene();
  const miner = scene.dynamicEntities.get(1);
  const grid = stubGrid(scene);
  const read = () => {
    const { entities } = grid.snapshot(LIVE_CONTRACT, 140000001, 2);
    const rock = entities.find((entity) => entity.kind === "rock");
    return { own: entities.find((entity) => entity.id === 1), rock };
  };
  let seen = read();
  assert.deepEqual([seen.own.x, seen.own.y, seen.rock.x, seen.rock.y], [0, 0, 3, 4]);

  miner.position = { x: 15000, y: 0, z: 0 };
  seen = read();
  assert.deepEqual([seen.own.x, seen.rock.x, seen.rock.y], [15, 3, 4],
    "the hull moves on the map and the rock stays where it was");

  miner.position = { x: 20000, y: 0, z: 0 };
  seen = read();
  assert.deepEqual([seen.own.x, seen.rock.x], [20, 3], "exactly 20 km is still within the drift");

  miner.position = { x: 25000, y: 0, z: 0 };
  seen = read();
  assert.deepEqual([seen.own.x, seen.own.y, seen.rock.x, seen.rock.y], [0, 0, -22, 4],
    "past 20 km the grid is redrawn around the crew");

  miner.position = { x: 25000, y: 0, z: 15000 };
  seen = read();
  assert.deepEqual([seen.own.x, seen.own.y], [0, 15], "and holds the new point");

  miner.position = { x: 25000, y: 0, z: 30000 };
  seen = read();
  assert.deepEqual([seen.own.x, seen.own.y], [0, 0], "until the crew drifts away from that one too");
});

test("each crew's grid keeps its own origin", () => {
  const scene = stubScene();
  const grid = stubGrid(scene);
  const other = { ...LIVE_CONTRACT, contractID: "z", serial: 2, runtimeFleetID: 0, runtimeEntityIDs: [2] };
  grid.snapshot(LIVE_CONTRACT, 140000001, 2);
  scene.dynamicEntities.get(1).position = { x: 15000, y: 0, z: 0 };
  const lone = grid.snapshot(other, 140000001, 2).entities.find((entity) => entity.id === 2);
  assert.equal(lone.x, 0, "the second crew's origin is its own centre, not the first crew's");
  const first = grid.snapshot(LIVE_CONTRACT, 140000001, 2).entities.find((entity) => entity.id === 1);
  assert.equal(first.x, 15, "the first crew's origin did not move to follow the second's look");
});

test("orderContext maps the grid's km back to space around the same origin", () => {
  const scene = stubScene();
  const grid = stubGrid(scene);
  assert.equal(grid.orderContext({ ...LIVE_CONTRACT, assignedSystemID: 3 }), null, "no scene, no order context");
  assert.equal(grid.orderContext({ contractID: "v", assignedSystemID: 2, runtimeEntityIDs: [404] }), null,
    "a crew with no hull in the scene is virtual");

  const context = grid.orderContext(LIVE_CONTRACT);
  assert.equal(context.fleet.fleetID, 4);
  assert.deepEqual([...context.ids].sort(), [1, 2]);
  assert.deepEqual([...context.haulers], [2]);
  assert.deepEqual(context.pointAt(3, 4), { x: 3000, y: 0, z: 4000 }, "east is +x, north is +z");
  assert.equal(context.metersFromOrigin({ position: { x: 3000, y: 0, z: 4000 } }), 5000);
  assert.equal(context.scene, scene);

  // After the crew drifts past the threshold the context follows the grid it draws.
  scene.dynamicEntities.get(1).position = { x: 15000, y: 0, z: 0 };
  assert.deepEqual(grid.orderContext(LIVE_CONTRACT).pointAt(1, 2), { x: 1000, y: 0, z: 2000 }, "within the drift");
  scene.dynamicEntities.get(1).position = { x: 25000, y: 0, z: 0 };
  const moved = grid.orderContext(LIVE_CONTRACT);
  assert.deepEqual(moved.pointAt(1, 2), { x: 26000, y: 0, z: 2000 });
  const snapshot = grid.snapshot(LIVE_CONTRACT, 140000001, 2);
  assert.equal(snapshot.entities.find((entity) => entity.id === 1).x, 0);
});

test("a crew with no fleet record still has an order context, with no fleet", () => {
  const grid = createCrewGrid({
    getScene: () => stubScene(),
    listMiningFleets: () => [],
    cargoState: () => null,
    typeName: () => null,
    mineableRemaining: () => undefined,
    listFlights: () => [],
    readBeltRows: () => ({}),
    getConfig: () => ({}),
  });
  const context = grid.orderContext(LIVE_CONTRACT);
  assert.equal(context.fleet, null);
  assert.equal(context.haulers.size, 0);
});

// A crew in space: an orderContext the service can use, and a crewOrders that
// records what it is asked and answers from a script.
function orderingService({ context, result } = {}) {
  const entities = new Map([
    [10, { itemID: 10, kind: "asteroid", position: { x: 3000, y: 0, z: 4000 } }],
    [11, { itemID: 11, kind: "asteroid", far: true }],
    [50, { itemID: 50, kind: "ship", position: { x: 2000, y: 0, z: 0 } }],
  ]);
  const orderContext = context === null ? () => null : () => ({
    scene: { getEntityByID: (id) => entities.get(id) || null },
    fleet: { fleetID: 4 },
    ids: new Set([1, 2, 3]),
    haulers: new Set([3]),
    pointAt: (x, y) => ({ x: x * 1000, y: 0, z: y * 1000 }),
    metersFromOrigin: (entity) => (entity.far ? 200000 : 1000),
    ...(context || {}),
  });
  const requests = [];
  const crewOrders = {
    setManagedCrewShipOrders: (...args) => {
      requests.push(args);
      return result === null ? null : result || { success: true, data: { entityIDs: args[1], skippedIDs: [] } };
    },
  };
  const stub = stubService({
    contracts: [{
      contractID: "c", serial: 3, role: "miner", state: "active", runtimeFleetID: 4, assignedSystemID: 2,
    }],
    crewOrders,
    grid: { summarize: () => null, snapshot: () => ({ live: false, entities: [] }), beltState: () => ({}), orderContext },
  });
  return { ...stub, requests };
}

test("a ship order reaches the crew's fleet as the employer's, and says what was skipped", () => {
  const { call, requests } = orderingService({
    result: { success: true, data: { entityIDs: [1], skippedIDs: [2, 3] } },
  });
  const reply = call("ShipOrder", { serial: 3, ships: [1, 2, 3, 2], order: "mine", targetID: 10 });
  assert.equal(reply.success, true);
  assert.equal(reply.ok, true);
  assert.equal(reply.order, "mine");
  assert.deepEqual(reply.ships, [1]);
  assert.deepEqual(reply.skipped, [2, 3]);
  assert.equal(reply.message,
    "#3: 1 ship mine that rock (2 skipped: a hauler only flies; no mining lasers).");
  assert.equal(requests.length, 1);
  const [fleetID, ships, order, options] = requests[0];
  assert.equal(fleetID, 4);
  assert.deepEqual(ships, [1, 2, 3], "a repeated hull is asked once");
  assert.deepEqual(order, { kind: "mine", targetID: 10 });
  assert.deepEqual(options, { operatorKind: "industrial_hireling", operatorID: "c", nowMs: 1000 });
});

test("a ship order says 'the hauler runs itself' when a non-mine order skips ships", () => {
  const { call } = orderingService({
    result: { success: true, data: { entityIDs: [1], skippedIDs: [3] } },
  });
  const reply = call("ShipOrder", { serial: 3, ships: [1, 3], order: "stop" });
  assert.equal(reply.message, "#3: 1 ship stop (1 skipped: the hauler runs itself).");
  const clean = orderingService().call("ShipOrder", { serial: 3, ships: [1], order: "resume" });
  assert.equal(clean.message, "#3: 1 ship back to the crew's own choices.");
});

test("a ship skipped for being the order's own target is not blamed on the hauler", () => {
  const hull = { itemID: 2, kind: "ship" };
  const { call } = orderingService({
    context: { scene: { getEntityByID: (id) => (id === 2 ? hull : null) } },
    result: { success: true, data: { entityIDs: [1], skippedIDs: [2] } },
  });
  const reply = call("ShipOrder", { serial: 3, ships: [1, 2], order: "approach", targetID: 2 });
  assert.equal(reply.message, "#3: 1 ship approach (1 skipped: a ship cannot fly at itself).");
});

test("a move order carries the point in space, from the grid's km", () => {
  const { call, requests } = orderingService();
  assert.equal(call("ShipOrder", { serial: 3, ships: [1], order: "move", x: 12.5, y: -30 }).success, true);
  assert.deepEqual(requests[0][2], { kind: "move", point: { x: 12500, y: 0, z: -30000 } });
});

test("approach and orbit need a target on the grid; only an asteroid can be mined", () => {
  const { call, requests } = orderingService();
  assert.equal(call("ShipOrder", { serial: 3, ships: [1], order: "approach", targetID: 50 }).success, true);
  assert.equal(call("ShipOrder", { serial: 3, ships: [1], order: "orbit", targetID: 50 }).success, true);
  assert.deepEqual(requests.map((request) => request[2]), [
    { kind: "approach", targetID: 50 }, { kind: "orbit", targetID: 50 },
  ]);
  const before = requests.length;
  const off = call("ShipOrder", { serial: 3, ships: [1], order: "approach", targetID: 11 });
  assert.equal(off.success, false);
  assert.match(off.message, /not on the crew's grid/);
  assert.match(call("ShipOrder", { serial: 3, ships: [1], order: "orbit", targetID: 999 }).message, /not on the crew's grid/);
  assert.match(call("ShipOrder", { serial: 3, ships: [1], order: "mine" }).message, /not on the crew's grid/,
    "no target at all");
  const ship = call("ShipOrder", { serial: 3, ships: [1], order: "mine", targetID: 50 });
  assert.equal(ship.success, false);
  assert.match(ship.message, /Only an asteroid can be mined/);
  const farRock = call("ShipOrder", { serial: 3, ships: [1], order: "mine", targetID: 11 });
  assert.match(farRock.message, /not on the crew's grid/);
  assert.equal(requests.length, before, "none of the refused orders reached the fleet");
});

test("a move point must be finite and on the grid", () => {
  const { call, requests } = orderingService();
  for (const point of [
    { x: 151, y: 0 },
    { x: 100, y: 120 },
    { x: "north", y: 0 },
    { x: 5 },
    {},
  ]) {
    const reply = call("ShipOrder", { serial: 3, ships: [1], order: "move", ...point });
    assert.equal(reply.success, false, JSON.stringify(point));
    assert.match(reply.message, /Pick a point on the crew's grid/);
  }
  assert.equal(call("ShipOrder", { serial: 3, ships: [1], order: "move", x: 0, y: 0 }).success, true,
    "the origin itself is a point");
  assert.equal(call("ShipOrder", { serial: 3, ships: [1], order: "move", x: 150, y: 0 }).success, true,
    "the edge of the grid is on it");
  assert.equal(requests.length, 2);
});

test("a ship order from a ship the crew does not own, or an unknown order, is refused", () => {
  const { call, requests } = orderingService();
  const stranger = call("ShipOrder", { serial: 3, ships: [1, 77], order: "stop" });
  assert.equal(stranger.success, false);
  assert.match(stranger.message, /not one of #3's/);
  const unknown = call("ShipOrder", { serial: 3, ships: [1], order: "explode" });
  assert.equal(unknown.success, false);
  assert.match(unknown.message, /Unknown ship order/);
  assert.equal(call("ShipOrder", { serial: 3, ships: [1] }).success, false, "no order named");
  assert.equal(call("ShipOrder", { serial: 9, ships: [1], order: "stop" }).message, "You have no crew #9.");
  assert.equal(requests.length, 0);
});

test("a ship order needs between one and forty ships, and no stray fields", () => {
  const { call, requests } = orderingService();
  assert.match(call("ShipOrder", { serial: 3, order: "stop" }).message, /between 1 and 40/);
  assert.match(call("ShipOrder", { serial: 3, ships: [], order: "stop" }).message, /between 1 and 40/);
  assert.match(call("ShipOrder", { serial: 3, ships: [0, "x"], order: "stop" }).message, /between 1 and 40/);
  const many = Array.from({ length: 41 }, (_, index) => index + 1);
  assert.match(call("ShipOrder", { serial: 3, ships: many, order: "stop" }).message, /between 1 and 40/);
  const extra = call("ShipOrder", { serial: 3, ships: [1], order: "stop", force: true });
  assert.equal(extra.success, false);
  assert.match(extra.message, /Unexpected field: force/);
  assert.equal(requests.length, 0);
});

test("a virtual crew cannot be given ship orders", () => {
  const { call, requests } = orderingService({ context: null });
  const reply = call("ShipOrder", { serial: 3, ships: [1], order: "stop" });
  assert.equal(reply.success, false);
  assert.match(reply.message, /#3 has no ships in space/);
  assert.equal(requests.length, 0);
  const noFleet = orderingService({ context: { fleet: null } }).call("ShipOrder", { serial: 3, ships: [1], order: "stop" });
  assert.equal(noFleet.success, false, "a crew on its grid but with no fleet record has nothing to order");
  assert.match(noFleet.message, /no ships in space/);
});

test("the fleet's refusal codes come back as plain text", () => {
  const cases = {
    FLEET_NOT_FOUND: /not on its grid any more/,
    HAULER_RUNS_ITSELF: /hauler only flies/,
    NOT_IN_CREW: /not part of the crew/,
    NO_MINING_LASERS: /no mining lasers/,
    SHIP_ORDER_TARGETS_ITSELF: /cannot approach or orbit itself/,
    SOMETHING_NEW: /The crew refused the order/,
  };
  for (const [code, pattern] of Object.entries(cases)) {
    const { call } = orderingService({ result: { success: false, errorMsg: code } });
    const reply = call("ShipOrder", { serial: 3, ships: [1], order: "stop" });
    assert.equal(reply.success, false, code);
    assert.match(reply.message, pattern, code);
    assert.doesNotMatch(reply.message, new RegExp(code), `${code} is not shown to the player`);
  }
  const { call } = orderingService({ result: null });
  assert.match(call("ShipOrder", { serial: 3, ships: [1], order: "stop" }).message, /The crew refused the order/);
});

test("the Corp window reads the session's corporation and changes careers through the member service", () => {
  const requests = [];
  const memberService = {
    describeCorporation(request) {
      requests.push(["describe", request]);
      return request.corporationID === 98000001
        ? { success: true, data: { corporationID: 98000001, isCEO: true, members: [{ characterID: 2129000001 }] } }
        : { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    },
    setCareerRole(request) {
      requests.push(["role", request]);
      if (request.careerRole === "pirate") return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ROLE_INVALID" };
      return {
        success: true,
        data: { changed: true, member: { characterID: request.characterID, careerRole: request.careerRole,
          pilot: { characterName: "Ama Tsu", title: { hauler: "Hauler", combat: "Combat Pilot" }[request.careerRole] } } },
      };
    },
  };
  const { call, session, notifications, service } = stubService({ corp: { getService: () => memberService } });
  assert.equal(call("GetState").features.corp, true);
  assert.equal(call("GetCorp").corp, null, "no corporation on the session");
  session.corporationID = 98000001;
  const corp = call("GetCorp");
  assert.equal(corp.success, true);
  assert.deepEqual(corp.corp.members.map((member) => member.characterID), [2129000001]);
  assert.deepEqual(requests.at(-1), ["describe", { corporationID: 98000001, characterID: 140000001 }]);
  assert.equal(call("GetCorp", { extra: 1 }).success, false, "requests are checked");

  const changed = call("SetMemberRole", { characterID: 2129000001, careerRole: "hauler" });
  assert.equal(changed.ok, true);
  assert.match(changed.message, /Ama Tsu is now a hauler/);
  assert.deepEqual(requests.at(-1), ["role", {
    corporationID: 98000001, characterID: 2129000001, careerRole: "hauler", requestedByCharacterID: 140000001,
  }]);
  // The live notify read "is now a combat": the message names the career's title.
  assert.match(call("SetMemberRole", { characterID: 2129000001, careerRole: "combat" }).message,
    /is now a combat pilot;/);
  const refused = call("SetMemberRole", { characterID: 2129000001, careerRole: "pirate" });
  assert.equal(refused.ok, false);
  assert.equal(refused.message, "Unknown career.");

  // /lucommand corp opens the window only on a client that installed it.
  assert.equal(service.open(session, "corp").success, false);
  call("ClientReady", { token: "t", version: "v", stage: "installed" });
  assert.equal(service.open(session, "corp").success, true);
  assert.equal(notifications.at(-1)[0], "OnLuCommandOpenCorp");
});

test("without the member service the Corp window says so", () => {
  const { call, service, session } = stubService();
  assert.equal(call("GetState").features.corp, false);
  assert.match(call("GetCorp").message, /not running/);
  call("ClientReady", { token: "t", version: "v", stage: "installed" });
  assert.equal(service.open(session, "corp").success, false);
});

test("the Recruitment tab reads recruitment with the corp and runs its programs", async () => {
  const requests = [];
  const recruitment = {
    describe(request) {
      requests.push(["describe", request]);
      return { success: true, data: { applications: [{ applicationID: "98000001-3" }], cap: { limit: 20, members: 4 } } };
    },
    async accept(request) {
      requests.push(["accept", request]);
      if (request.applicationID === "full") {
        return { success: false, errorMsg: "PLAYER_CORP_RECRUIT_CORP_FULL", data: { cap: { members: 20, limit: 20 } } };
      }
      if (request.applicationID === "greedy") {
        return { success: false, errorMsg: "PLAYER_CORP_RECRUIT_BONUS_TOO_LOW", data: { ask: 50000000, bonus: 8000000, careerRole: "hauler" } };
      }
      if (request.applicationID === "broke") {
        return {
          success: false,
          errorMsg: "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW",
          data: { needed: 2500000, balance: 0, division: 1000, divisionNumber: 1, divisionName: "Master Wallet" },
        };
      }
      return { success: true, data: { name: "Ama Tsu", tier: "rookie", careerRole: "hauler", bonus: 8000000, division: 1000 } };
    },
    reject(request) {
      requests.push(["reject", request]);
      return request.applicationID === "98000001-3"
        ? { success: true, data: { name: "Ama Tsu" } }
        : { success: false, errorMsg: "PLAYER_CORP_APPLICATION_NOT_FOUND" };
    },
    async startCampaign(request) {
      requests.push(["campaign", request]);
      return { success: true, data: { label: "Haulers wanted", campaign: { days: request.days, cost: 15000000 * request.days } } };
    },
    setJoinBonus(request) {
      requests.push(["bonus", request]);
      return { success: true, data: { careerRole: request.careerRole, amount: request.amount } };
    },
    setStarterProgram(request) {
      requests.push(["starter", request]);
      return { success: true, data: { enabled: request.enabled } };
    },
  };
  const memberService = { describeCorporation: () => ({ success: true, data: { members: [] } }) };
  const { service, session } = stubService({
    corp: {
      getService: () => memberService,
      getRecruitment: () => recruitment,
      recruitErrors: { PLAYER_CORP_APPLICATION_NOT_FOUND: "That application is gone." },
      describeAcceptance: (data) => `${data.name} joined with ${data.bonus}.`,
    },
  });
  session.corporationID = 98000001;
  const callAsync = async (method, payload) => JSON.parse(await service[`Handle_${method}`]([JSON.stringify(payload)], session));
  const call = (method, payload) => JSON.parse(service[`Handle_${method}`](payload === undefined ? [] : [JSON.stringify(payload)], session));

  assert.equal(call("GetState").features.recruitment, true);
  const corp = call("GetCorp");
  assert.deepEqual(corp.corp.recruitment.applications, [{ applicationID: "98000001-3" }]);
  assert.deepEqual(requests.at(-1), ["describe", { corporationID: 98000001, characterID: 140000001 }]);

  const accepted = await callAsync("AcceptApplication", { applicationID: "98000001-3" });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.message, "Ama Tsu joined with 8000000.");
  assert.deepEqual(requests.at(-1), ["accept", { corporationID: 98000001, applicationID: "98000001-3", requestedByCharacterID: 140000001 }]);
  assert.match((await callAsync("AcceptApplication", { applicationID: "full" })).message, /full: 20 of 20 members/);
  assert.match((await callAsync("AcceptApplication", { applicationID: "greedy" })).message, /wants 50,000,000 ISK; the hauler join bonus is 8,000,000 ISK/);
  // #535: a hire the corp wallet cannot pay names the division it is paid from.
  const broke = await callAsync("AcceptApplication", { applicationID: "broke" });
  assert.equal(broke.ok, false);
  assert.equal(broke.code, "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW", "the window keeps the refusal until its reason no longer holds");
  assert.equal(broke.message, "Not hired: this hire costs 2,500,000 ISK, paid from the corp's Master Wallet " +
    "(corp wallet division 1), which holds 0 ISK. Hires are paid from the corp wallet, not your own: put ISK in that division, then accept.");
  assert.equal((await callAsync("AcceptApplication", { applicationID: "x", extra: 1 })).success, false);

  assert.equal(call("RejectApplication", { applicationID: "98000001-3" }).message, "Rejected Ama Tsu.");
  assert.equal(call("RejectApplication", { applicationID: "gone" }).message, "That application is gone.");

  const campaign = await callAsync("StartCampaign", { kind: "targeted", careerRole: "hauler", days: 3 });
  assert.equal(campaign.message, "Haulers wanted runs for 3d; paid 45,000,000 ISK.");
  assert.deepEqual(requests.at(-1), ["campaign", {
    corporationID: 98000001, kind: "targeted", careerRole: "hauler", days: 3, requestedByCharacterID: 140000001,
  }]);
  assert.equal(call("SetJoinBonus", { careerRole: "hauler", amount: 8000000 }).message, "The hauler join bonus is 8,000,000 ISK.");
  assert.equal(call("SetStarterProgram", { enabled: true }).message, "The starter program is on.");
  assert.deepEqual(requests.at(-1), ["starter", { corporationID: 98000001, enabled: true, requestedByCharacterID: 140000001 }]);
});

test("without recruitment the Corp window still reads the roster", () => {
  const memberService = { describeCorporation: () => ({ success: true, data: { members: [] } }) };
  const { call, session } = stubService({ corp: { getService: () => memberService } });
  session.corporationID = 98000001;
  assert.equal(call("GetState").features.recruitment, false);
  assert.equal(call("GetCorp").corp.recruitment, null);
  assert.match(call("RejectApplication", { applicationID: "1" }).message, /not running/);
});

test("the Programs tab reads buyback and SRP, and the CEO sets them and decides claims", async () => {
  const requests = [];
  const programs = {
    describe(request) {
      requests.push(["describe", request]);
      return { success: true, data: { buyback: { enabled: true, percent: 95 }, claims: { open: [], recent: [] } } };
    },
    setBuyback(request) {
      requests.push(["buyback", request]);
      return { success: true, data: { buyback: { enabled: true, percent: request.percent, mode: "optional" }, breakEvenPercent: 90 } };
    },
    setSrp(request) {
      requests.push(["srp", request]);
      return { success: true, data: { srp: { enabled: true, basis: "percent", percent: 100, coverIdle: true, autoApproveLimit: request.autoApproveLimit } } };
    },
    async approveClaim(request) {
      requests.push(["approve", request]);
      return request.claimID === "98000001-1"
        ? { success: true, data: { claim: { claimID: request.claimID, status: "paid" } } }
        : { success: false, errorMsg: "PLAYER_CORP_SRP_CLAIM_NOT_FOUND" };
    },
    denyClaim(request) {
      requests.push(["deny", request]);
      return { success: true, data: { claim: { claimID: request.claimID, status: "denied" } } };
    },
  };
  const memberService = { describeCorporation: () => ({ success: true, data: { members: [] } }) };
  const { service, session } = stubService({
    corp: {
      getService: () => memberService,
      getPrograms: () => programs,
      programErrors: { PLAYER_CORP_SRP_CLAIM_NOT_FOUND: "No such SRP claim." },
      describeClaim: (claim) => `${claim.claimID} ${claim.status}`,
    },
  });
  session.corporationID = 98000001;
  const callAsync = async (method, payload) => JSON.parse(await service[`Handle_${method}`]([JSON.stringify(payload)], session));
  const call = (method, payload) => JSON.parse(service[`Handle_${method}`](payload === undefined ? [] : [JSON.stringify(payload)], session));

  assert.equal(call("GetState").features.programs, true);
  assert.equal(call("GetCorp").corp.programs.buyback.percent, 95);
  assert.deepEqual(requests.at(-1), ["describe", { corporationID: 98000001, characterID: 140000001 }]);
  assert.equal(call("SetBuyback", { percent: 95 }).message, "Buyback 95% optional. Members sell to the corp when it pays over 90%.");
  assert.deepEqual(requests.at(-1), ["buyback", {
    corporationID: 98000001, requestedByCharacterID: 140000001, enabled: null, percent: 95, mode: null,
  }]);
  assert.equal(call("SetSrp", { autoApproveLimit: 5000000 }).message,
    "SRP on: 100% of hull value, idle losses covered, auto-approve up to 5,000,000 ISK.");
  assert.equal(requests.at(-1)[1].autoApproveLimit, 5000000);
  assert.equal(requests.at(-1)[1].enabled, null);
  assert.equal(call("SetSrp", { bogus: 1 }).success, false);
  assert.equal((await callAsync("ApproveClaim", { claimID: "98000001-1" })).message, "98000001-1 paid");
  assert.equal((await callAsync("ApproveClaim", { claimID: "nope" })).message, "No such SRP claim.");
  assert.equal(call("DenyClaim", { claimID: "98000001-2" }).message, "98000001-2 denied");
});

test("the map gets the corp home, and the CEO issues and takes back corp hulls", () => {
  const requests = [];
  const memberService = {
    describeCorporation: () => ({ success: true, data: { members: [] } }),
    getHome: (corporationID) => (corporationID === 98000001
      ? { stationID: 60, solarSystemID: 1, stationName: "Home Base", hasOffice: true }
      : null),
    issueHull(request) {
      requests.push(["issue", request]);
      return request.itemID === 5
        ? { success: true, data: { hull: { name: "Retriever" } } }
        : { success: false, errorMsg: "PLAYER_CORP_HULL_NOT_IN_HANGAR" };
    },
    returnHull(request) {
      requests.push(["return", request]);
      return request.hullID === "2129000001-1"
        ? { success: true, data: { hull: { name: "Retriever" } } }
        : { success: false, errorMsg: "PLAYER_CORP_CEO_REQUIRED" };
    },
  };
  const { call, session } = stubService({ corp: { getService: () => memberService } });
  assert.equal(call("GetState").corpHome, null, "no corporation on the session");
  session.corporationID = 98000001;
  assert.deepEqual(call("GetState").corpHome, { stationID: 60, systemID: 1, name: "Home Base", hasOffice: true });

  const issued = call("IssueHull", { characterID: 2129000001, itemID: 5 });
  assert.equal(issued.ok, true);
  assert.match(issued.message, /Issued the Retriever/);
  assert.deepEqual(requests.at(-1), ["issue", {
    corporationID: 98000001, characterID: 2129000001, itemID: 5, requestedByCharacterID: 140000001,
  }]);
  assert.equal(call("IssueHull", { characterID: 2129000001, itemID: 6 }).message,
    "That hull is no longer in the home office's hangar.");
  assert.equal(call("IssueHull", { characterID: 2129000001, itemID: 5, extra: 1 }).success, false);

  assert.equal(call("ReturnHull", { characterID: 2129000001, hullID: "2129000001-1" }).ok, true);
  assert.equal(call("ReturnHull", { characterID: 2129000001, hullID: "x" }).message,
    "Only the CEO can issue or take back corp hulls.");
});

// ---- player corp ops: the Operations tab, and op squads as crews ----

function opsService(options = {}) {
  const requests = [];
  const op = {
    opID: "98000001-1",
    serial: 1,
    name: "Veld run",
    type: "mining",
    status: "running",
    staging: { solarSystemID: 2, systemName: "S2", beltID: 900 },
    slots: [{ slot: "miner", label: "Miners", size: 10, used: 2 }],
    attendees: [
      { characterID: 2129000001, name: "Harc", squadID: "miner", shipName: "Venture", shipTypeID: 32880, state: "staged", minedM3: 120 },
      { characterID: 2129000002, name: "Dula", squadID: "miner", shipName: "Venture", shipTypeID: 32880, state: "lost", minedM3: 30 },
      { characterID: 2129000003, name: "Badu", squadID: "hauler", shipName: "Badger", shipTypeID: 648, state: "staged", minedM3: 0 },
    ],
    squads: [
      { squadID: "miner", label: "Miners", slot: "miner", order: { kind: "mine", beltID: 900 } },
      { squadID: "hauler", label: "Haulers", slot: "hauler", order: { kind: "haul" } },
      { squadID: "escort", label: "Escort", slot: "escort", order: { kind: "escort" } },
    ],
    oreM3: 150,
    live: { live: true, beltID: 900, systemID: 2, fleetIDs: [77], ships: [
      { entityID: 1, characterID: 2129000001, squadID: "miner", role: "miner", fleetID: 77 },
      { entityID: 3, characterID: 2129000003, squadID: "hauler", role: "hauler", fleetID: 77 },
    ] },
  };
  const draft = { ...op, opID: "98000001-2", serial: 2, name: "Later", status: "draft", live: null, attendees: [] };
  const ok = (data) => ({ success: true, data });
  const ops = {
    describe: (request) => { requests.push(["describe", request]); return ok({ ops: [op, draft, ...(options.extraOps || [])], reports: [], isCEO: true }); },
    setCombatRules: (request) => { requests.push(["rules", request]); return ok({ op: { name: "Roam", roe: request.roe || { mode: "npcs" }, attendeeSharePercent: request.attendeeSharePercent ?? 50 } }); },
    create: (request) => { requests.push(["create", request]); return ok({ op: { ...draft, staging: { solarSystemID: request.stagingSystemID } } }); },
    callOp: (request) => { requests.push(["call", request]); return ok({ op: { name: "Later" }, attending: 3, refused: [{}] }); },
    scheduleOp: (request) => { requests.push(["schedule", request]); return ok({ op: { name: "Later" } }); },
    recall: (request) => { requests.push(["recall", request]); return ok({ op: { name: "Veld run" } }); },
    closeOp: (request) => { requests.push(["close", request]); return ok({ op: { name: "Later", status: "cancelled" } }); },
    setSlots: (request) => { requests.push(["slots", request]); return ok({ op: { name: "Later", slots: { miner: 4 }, jumpRange: 5 } }); },
    setFleetRole: (request) => { requests.push(["role", request]); return { success: false, errorMsg: "PLAYER_CORP_OP_SLOT_FULL" }; },
    reinforce: (request) => { requests.push(["reinforce", request]); return ok({ op: { name: "Veld run" }, attending: 0 }); },
    orderSquad: (request) => {
      requests.push(["squad", request]);
      return ok({ op: { squads: { miner: { label: "Miners", order: { kind: request.order, targetID: request.targetID || null } } } }, applied: null });
    },
    shipOrder: (request) => {
      requests.push(["ship", request]);
      return ok({ applied: 1, entityIDs: request.ships, skippedIDs: [], skipped: options.skipped || [] });
    },
    fleetOrder: (request) => { requests.push(["fleet", request]); return ok({ applied: 2 }); },
    sendHome: (request) => { requests.push(["home", request]); return ok({ op: { status: "running" }, sent: request.characterIDs.length }); },
    joinSquad: (request) => { requests.push(["join", request]); return ok({ op: {}, moved: request.characterIDs.length }); },
    moveOp: (request) => { requests.push(["move", request]); return ok({ op: {}, jumps: 2 }); },
  };
  const grids = [];
  const contexts = [];
  const memberService = {
    describeCorporation: () => ({ success: true, data: { members: [] } }),
    getHome: () => ({ stationID: 60, solarSystemID: 1, stationName: "Home Base", hasOffice: true }),
  };
  const stub = stubService({
    world: options.world,
    crewSite: options.crewSite,
    corp: {
      getService: () => memberService,
      getOps: () => ops,
      opErrors: { PLAYER_CORP_OP_SLOT_FULL: "That slot is full." },
    },
    grid: {
      summarize: (contract) => (contract.runtimeEntityIDs.length ? { live: true, present: contract.runtimeEntityIDs.length } : null),
      snapshot: (contract, ownerID, systemID) => { grids.push({ contract, systemID }); return { live: true, entities: [] }; },
      beltState: () => ({}),
      orderContext: (contract) => {
        contexts.push(contract);
        return {
          scene: {
            getEntityByID: (id) => (id === 10 ? { itemID: 10, kind: "asteroid" }
              : id === 20 ? { itemID: 20, kind: "ship" }
                : id === 30 ? { itemID: 30, kind: "planet", far: true } : null),
          },
          fleet: { fleetID: 77 },
          ids: new Set(contract.runtimeEntityIDs),
          haulers: new Set(),
          pointAt: (x, y) => ({ x, y, z: 0 }),
          metersFromOrigin: (entity) => (entity && entity.far ? 9_000_000 : 1000),
        };
      },
    },
  });
  stub.session.corporationID = 98000001;
  return { ...stub, requests, grids, contexts };
}

test("a called op's squads list as crews, its staging marks the map, and the Corp window reads the ops", () => {
  const { call, requests } = opsService();
  const state = call("GetState");
  assert.equal(state.version, "0.20.0");
  assert.equal(state.features.ops, true);
  const squads = state.crews.filter((crew) => crew.kind === "op_squad");
  assert.deepEqual(squads.map((crew) => [crew.serial, crew.tag, crew.name, crew.role]), [
    [100010, "M1", "Veld run: Miners", "miner"],
    [100011, "H1", "Veld run: Haulers", "hauler"],
  ], "a squad with nobody left on it is not listed, nor a draft's");
  const miners = squads[0];
  assert.equal(miners.hullCount, 1, "the lost member no longer counts");
  assert.equal(miners.present, 1);
  assert.deepEqual(miners.orders, ["mine", "standby", "home"]);
  assert.deepEqual(squads[1].orders, ["haul", "standby", "home"]);
  assert.deepEqual(miners.ships, [{ typeID: 32880, pilot: "Harc" }], "the lost pilot is not listed");
  assert.deepEqual(squads[1].ships, [{ typeID: 648, pilot: "Badu" }]);
  assert.equal(miners.assignedSiteID, 900);
  assert.equal(miners.anchorID, 900, "drawn at the staging belt");
  assert.equal(miners.homeStationID, 60);
  assert.equal(miners.opID, "98000001-1");
  assert.equal(miners.contract, undefined, "the grid's pseudo-contract stays on the server");
  assert.deepEqual(state.opStaging, [
    { opID: "98000001-1", name: "Veld run", status: "running", systemID: 2, systemName: "S2", beltID: 900 },
    { opID: "98000001-2", name: "Later", status: "draft", systemID: 2, systemName: "S2", beltID: 900 },
  ]);
  assert.equal(call("GetCorp").corp.ops.ops.length, 2);
  assert.deepEqual(requests.at(-1), ["describe", { corporationID: 98000001, characterID: 140000001, ceoSystemID: 1 }]);
});

test("crew orders, ship orders and the grid of an op squad go to the op", () => {
  const { call, requests, grids, contexts } = opsService();
  const base = { corporationID: 98000001, requestedByCharacterID: 140000001, opID: "98000001-1" };

  assert.match(call("Order", { serial: 100010, order: "mine", siteID: 901 }).message, /Veld run: Miners: mine/);
  assert.deepEqual(requests.at(-1), ["squad", { ...base, squadID: "miner", order: "mine", beltID: 901 }]);
  // A belt in another system names it: the op flies there.
  call("Order", { serial: 100010, order: "mine", siteID: 905, systemID: 3 });
  assert.deepEqual(requests.at(-1), ["squad", { ...base, squadID: "miner", order: "mine", beltID: 905, solarSystemID: 3 }]);
  assert.equal(call("Order", { serial: 100011, order: "standby" }).ok, true);
  assert.deepEqual(requests.at(-1), ["squad", { ...base, squadID: "hauler", order: "standby" }]);
  assert.match(call("Order", { serial: 100010, order: "home" }).message, /recalled/);
  assert.deepEqual(requests.at(-1), ["recall", base]);
  assert.equal(call("Order", { serial: 100010, order: "withdraw" }).ok, false);
  assert.match(call("Order", { serial: 100099, order: "mine" }).message, /not out on an op/);

  // The miners' serial orders the hauler too: one selection, one op.
  const shipped = call("ShipOrder", { serial: 100010, ships: [1, 3], order: "mine", targetID: 10 });
  assert.equal(shipped.ok, true, shipped.message);
  assert.deepEqual(requests.at(-1), ["ship", { ...base, ships: [1, 3], order: "mine", targetID: 10 }]);
  assert.deepEqual(contexts.at(-1).runtimeEntityIDs, [1, 3], "every squad's hulls");
  assert.match(call("ShipOrder", { serial: 100010, ships: [99], order: "stop" }).message, /not one of #100010's/);

  // Any squad's grid is the op's: its rocks (a mining contract) and every hull.
  const gridReply = call("GetGrid", { serial: 100011 });
  assert.equal(gridReply.serial, 100011);
  assert.equal(grids.at(-1).systemID, 2);
  assert.deepEqual(grids.at(-1).contract.runtimeEntityIDs, [1, 3]);
  assert.equal(grids.at(-1).contract.runtimeFleetID, 77);
  assert.equal(grids.at(-1).contract.contractKind, "mining");
  assert.equal(grids.at(-1).contract.combat, undefined);
  assert.equal(grids.at(-1).contract.shipInfo.get(3).role, "hauler");
});

test("the Operations tab drafts, schedules, calls, re-slots, orders and closes ops", () => {
  const { call, requests, service } = opsService();
  const base = { corporationID: 98000001, requestedByCharacterID: 140000001 };
  // No belt named: the members rally at the corp's home and wait for orders.
  assert.match(call("CreateOp", {}).message, /^Drafted Later\. Called, its members rally at Home Base and wait/);
  assert.deepEqual(requests.at(-1), ["create", { ...base, type: "mining", name: "", stagingSystemID: 1, stagingBeltID: 0, waitAtHome: true }]);
  call("CreateOp", { stagingSystemID: 2, stagingBeltID: 901, slots: { miner: 4 }, jumpRange: 2 });
  assert.equal(requests.at(-1)[1].waitAtHome, undefined, "a named belt is where they fly when called");
  assert.deepEqual(requests.at(-1)[1].slots, { miner: 4 });
  assert.equal(requests.at(-1)[1].jumpRange, 2);

  assert.equal(call("ScheduleOp", { opID: "98000001-2", minutes: 30 }).message, "Later calls itself in 30 min.");
  assert.equal(requests.at(-1)[1].atMs, 1000 + 30 * 60000);
  call("ScheduleOp", { opID: "98000001-2", minutes: 0 });
  assert.equal(requests.at(-1)[1].atMs, null);
  assert.equal(call("CallOp", { opID: "98000001-2" }).message, "Later called: 3 member(s) answered, 1 could not.");
  assert.match(call("SetOpSlots", { opID: "98000001-2", slots: { miner: 4 } }).message, /miner 4; range 5 jumps/);
  assert.equal(call("SetOpFleetRole", { opID: "98000001-1", characterID: 2129000001, fleetRole: "hauler" }).message, "That slot is full.");
  assert.equal(call("ReinforceOp", { opID: "98000001-1" }).ok, true);
  assert.equal(call("OrderSquad", { opID: "98000001-1", squadID: "miner", order: "mine", targetID: 10 }).message, "Miners: mine rock 10.");
  assert.equal(call("RecallOp", { opID: "98000001-1" }).ok, true);
  assert.equal(call("CloseOp", { opID: "98000001-2" }).message, "Later cancelled.");
  assert.equal(call("CloseOp", { opID: "98000001-2", extra: 1 }).success, false);
  assert.equal(typeof service.Handle_CallOp, "function");
});

test("a call nobody can answer gives the CEO the fix and preserves other refusals", () => {
  let response = {
    success: false,
    errorMsg: "PLAYER_CORP_OP_NOBODY_ELIGIBLE",
    data: {
      message: "Not called: nobody could come",
      refused: [{ reason: "no saved fit for its Venture" }, { reason: "in its pod" }],
    },
  };
  const { call, session } = stubService({ corp: { getOps: () => ({ callOp: () => response }) } });
  session.corporationID = 98000001;
  const request = { opID: "98000001-2" };
  assert.deepEqual(call("CallOp", request), {
    success: true,
    ok: false,
    message: "Not called: nobody could come. Check the fit name in Ladders. Save it under Corporation fittings in the Fitting window, then call again. Wait for pilots in pods to be back in ships.",
  });
  response.data.refused = [{ reason: "busy: hauling" }];
  assert.equal(call("CallOp", request).message, response.data.message);
  response.errorMsg = "PLAYER_CORP_OP_TOO_WEAK";
  response.data.message = "Not called: choose an easier site.";
  assert.equal(call("CallOp", request).message, response.data.message);
});

test("LU operation RPC preserves an unset, invalid or explicit zero profit share", () => {
  const received = [];
  const ok = request => {
    received.push(request.attendeeSharePercent);
    return { success: true, data: { op: { opID: "98000001-8", type: "fleet", name: "Patrol",
      staging: { solarSystemID: 1 }, attendeeSharePercent: request.attendeeSharePercent } } };
  };
  const { call, session } = stubService({ corp: { getOps: () => ({ create: ok, setCombatRules: ok }) } });
  session.corporationID = 98000001;
  for (const value of [undefined, null, "", " ", false, 0, "25"]) {
    assert.equal(call("CreateOp", { type: "fleet", attendeeSharePercent: value }).ok, true);
    assert.strictEqual(received.at(-1), value);
    assert.equal(call("SetOpRules", { opID: "98000001-8", attendeeSharePercent: value }).ok, true);
    assert.strictEqual(received.at(-1), value);
  }
});

test("a called op waiting at home lists its squads at the home station, its members selectable by character", () => {
  const waiting = {
    opID: "98000001-4",
    serial: 4,
    name: "Dockside",
    type: "mining",
    status: "rallying",
    staging: { solarSystemID: 1, systemName: "S1", beltID: null },
    slots: [],
    attendees: [
      { characterID: 2129000006, name: "Ora", squadID: "miner", shipName: "Venture", shipTypeID: 32880, state: "docked" },
    ],
    squads: [{ squadID: "miner", label: "Miners", slot: "miner", order: { kind: "standby" } }],
    oreM3: 0,
    waitingForOrder: true,
    live: { live: false },
  };
  const { call, grids } = opsService({ extraOps: [waiting] });
  const miners = call("GetState").crews.find((crew) => crew.opID === "98000001-4");
  assert.equal(miners.systemID, 1);
  assert.equal(miners.assignedSiteID, null);
  assert.equal(miners.anchorID, 60, "drawn at the home station");
  assert.equal(miners.waitingForOrder, true);
  assert.deepEqual(miners.members.map((member) => member.state), ["docked"]);
  call("GetGrid", { serial: miners.serial });
  assert.deepEqual(grids.at(-1).contract.members, [
    { shipTypeID: 32880, pilotName: "Ora", characterID: 2129000006, squad: "miner", squadTag: "M4" },
  ]);
});

test("a waiting op's squads stand at the rally point, not at the belt its order will default to", () => {
  const waiting = {
    opID: "98000001-5",
    serial: 5,
    name: "Staged",
    type: "mining",
    status: "running",
    staging: { solarSystemID: 2, systemName: "S2", beltID: 900 },
    slots: [],
    attendees: [
      { characterID: 2129000007, name: "Ira", squadID: "miner", shipName: "Venture", shipTypeID: 32880, state: "staged" },
    ],
    squads: [{ squadID: "miner", label: "Miners", slot: "miner", order: { kind: "standby" } }],
    oreM3: 0,
    waitingForOrder: true,
    live: { live: false },
  };
  const { call } = opsService({ extraOps: [waiting] });
  const miners = call("GetState").crews.find((crew) => crew.opID === "98000001-5");
  assert.equal(miners.systemID, 2, "the rally point is the staging system");
  assert.equal(miners.assignedSiteID, null, "no belt before the go order");
  assert.equal(miners.belt, null);
  assert.equal(miners.anchorID, null, "not drawn at the default belt");
});

test("an op squad on its way is drawn where its trip has got to: undocking, between systems, in warp", () => {
  // now() is 1000. Undock 60 s at the home station (system 1), a jump 1 -> 2, then
  // a warp from the gate to system 1 onto belt 900.
  const trip = (departAtMs) => ({
    departAtMs,
    legs: [
      { kind: "dock", ms: 60000, stationID: 60 },
      { kind: "jump", ms: 30000, fromSystemID: 1, toSystemID: 2 },
      { kind: "warp", ms: 30000, systemID: 2, from: { gateTo: 1 }, to: { itemID: 900 } },
    ],
  });
  const opAt = (serial, departAtMs, states = ["travelling"]) => ({
    opID: `98000001-${serial}`,
    serial,
    name: `Trip ${serial}`,
    type: "mining",
    status: "rallying",
    staging: { solarSystemID: 2, systemName: "S2", beltID: 900 },
    slots: [],
    attendees: states.map((state, index) => ({
      characterID: 2129000010 + index, name: "Ora", squadID: "miner", shipTypeID: 32880, state,
      trip: state === "travelling" ? trip(departAtMs) : null,
    })),
    squads: [{ squadID: "miner", label: "Miners", slot: "miner", order: { kind: "mine", beltID: 900 } }],
    oreM3: 0,
    live: { live: false },
  });
  const { call } = opsService({ extraOps: [opAt(5, 0), opAt(6, -70000), opAt(7, -100000), opAt(8, -130000),
    opAt(9, -100000, ["travelling", "staged"])] });
  const crews = call("GetState").crews;
  const squad = (serial) => crews.find((crew) => crew.opID === `98000001-${serial}`);

  const undocking = squad(5);
  assert.deepEqual([undocking.tripPhase, undocking.systemID, undocking.anchorID], ["undocking", 1, 60]);
  assert.equal(undocking.remainingSeconds, 119);

  const jumping = squad(6);
  assert.equal(jumping.anchorID, null);
  assert.deepEqual(jumping.transit, { fromSystemID: 1, toSystemID: 2, destinationSystemID: 2, route: [1, 2],
    leg: 0.367, legSeconds: 30, remainingJumps: 1, remainingSeconds: 49 });

  const warping = squad(7);
  assert.deepEqual([warping.systemID, warping.anchorID, warping.transit], [2, null, null]);
  assert.deepEqual(warping.warp, { fromID: 5021, toID: 900, progress: 0.367, seconds: 30, remainingSeconds: 19 },
    "from the gate it came in by, onto the belt");

  assert.equal(squad(8).anchorID, 900, "a trip that is over leaves the squad at its belt");
  assert.equal(squad(8).warp, undefined);
  assert.equal(squad(9).anchorID, 900, "a squad with members already there is drawn there");
});

test("without ops the map and tabs carry on, and op RPCs say ops are off", () => {
  const memberService = { describeCorporation: () => ({ success: true, data: { members: [] } }) };
  const { call, session } = stubService({ corp: { getService: () => memberService } });
  session.corporationID = 98000001;
  const state = call("GetState");
  assert.equal(state.features.ops, false);
  assert.deepEqual(state.opStaging, []);
  assert.equal(call("GetCorp").corp.ops, null);
  assert.match(call("CallOp", { opID: "x" }).message, /not running/);
});

test("combat ops: squads as crews where the roam is, routes on the map, drafting and rules", () => {
  const roam = {
    opID: "98000001-3",
    serial: 3,
    name: "Roam",
    type: "roam",
    status: "running",
    staging: { solarSystemID: 2, systemName: "S2", beltID: null },
    currentSystemID: 3,
    slots: [],
    attendees: [
      { characterID: 2129000004, name: "Wata", squadID: "dps", shipName: "Merlin", shipTypeID: 603, state: "staged" },
      { characterID: 2129000005, name: "Sao", squadID: "logi", shipName: "Bantam", shipTypeID: 582, state: "staged" },
    ],
    squads: [
      { squadID: "dps", label: "DPS", slot: "dps", order: { kind: "engage" } },
      { squadID: "logi", label: "Logistics", slot: "logi", order: { kind: "engage" } },
      { squadID: "scout", label: "Scouts", slot: "scout", order: { kind: "engage" } },
    ],
    oreM3: 0,
    live: { live: true, systemID: 3, ships: [{ entityID: 5, characterID: 2129000004, squadID: "dps", role: "combat", fleetID: null }] },
    route: { index: 1, phase: "dwell", systems: [{ systemID: 2 }, { systemID: 3 }, { systemID: 4 }] },
  };
  const { call, requests } = opsService({ extraOps: [roam] });
  const state = call("GetState");
  const squads = state.crews.filter((crew) => crew.opID === "98000001-3");
  assert.deepEqual(squads.map((crew) => [crew.serial, crew.tag, crew.role, crew.systemID]), [
    [100033, "D3", "combat", 3],
    [100034, "L3", "combat", 3],
  ]);
  assert.deepEqual(squads[0].orders, ["engage", "standby", "home"]);
  assert.equal(squads[0].present, 1);
  assert.deepEqual(state.opRoutes, [{ opID: "98000001-3", name: "Roam", status: "running", systemIDs: [2, 3, 4], index: 1, phase: "dwell" }]);

  const base = { corporationID: 98000001, requestedByCharacterID: 140000001 };
  call("CreateOp", { type: "fleet", target: "hold", roe: { mode: "below", belowHullSize: "cruiser" }, attendeeSharePercent: 25 });
  assert.deepEqual(requests.at(-1), ["create", { ...base, type: "fleet", name: "", stagingSystemID: 1, stagingBeltID: 0,
    target: { kind: "hold" }, roe: { mode: "below", belowHullSize: "cruiser" }, attendeeSharePercent: 25 }]);
  call("CreateOp", { type: "roam", route: [2, 3, 4] });
  assert.deepEqual(requests.at(-1)[1].route, [2, 3, 4]);
  assert.equal(call("CreateOp", { type: "roam", bogus: 1 }).success, false);
  assert.equal(call("SetOpRules", { opID: "98000001-3", roe: { mode: "avoid" }, attendeeSharePercent: 10 }).message,
    "Roam: avoid every fight; attendees share 10%.");
  assert.deepEqual(requests.at(-1), ["rules", { ...base, opID: "98000001-3", roe: { mode: "avoid" }, attendeeSharePercent: 10 }]);
  assert.match(call("Order", { serial: 100033, order: "standby" }).message, /Roam: DPS: standby|standby/);
  assert.deepEqual(requests.at(-1), ["squad", { ...base, opID: "98000001-3", squadID: "dps", order: "standby" }]);
});

// ---- Phase 10: full RTS control of a combat op ----

test("a combat op's grid marks each hull's squad and order, its foes and calls, and names virtual members by character", () => {
  const grid = stubGrid(stubScene(), { listMiningFleets: () => [] });
  const combat = { opID: "98000001-4", opName: "Site check", type: "fleet", phase: "engaged", commanderID: 1,
    primaryID: 3, secondaryID: 0, formation: "brawl", foes: 1, foeIDs: new Set([3]) };
  const contract = {
    contractID: "op:98000001-4:dps", contractKind: "combat_crew", assignedSystemID: 2, runtimeFleetID: 0,
    runtimeEntityIDs: [1, 2],
    shipInfo: new Map([
      [1, { squad: "dps", squadTag: "D4", characterID: 2129000006, held: false, order: null, shootingID: 3, repairingID: null }],
      [2, { squad: "logi", squadTag: "L4", characterID: 2129000007, held: true,
        order: { kind: "move", point: { x: 7000, y: 0, z: 0 }, queued: 1 }, shootingID: null, repairingID: null }],
    ]),
    combat,
    members: [{ characterID: 2129000006, squad: "dps", squadTag: "D4", pilotName: "Amlu", shipTypeID: 603 }],
  };
  const snapshot = grid.snapshot(contract, 140000001, 2);
  const own = snapshot.entities.filter((entity) => entity.kind === "own");
  assert.deepEqual(own.map((entity) => [entity.id, entity.squadTag, entity.held, entity.shootingID]),
    [[1, "D4", false, 3], [2, "L4", true, null]]);
  assert.deepEqual(own[1].order, { kind: "move", point: { x: 6, y: 0 }, queued: 1 }, "grid km from the hulls' centre");
  const pirate = snapshot.entities.find((entity) => entity.id === 3);
  assert.deepEqual([pirate.kind, pirate.foe, pirate.call], ["hostile", true, "primary"]);
  assert.deepEqual(snapshot.combat, { opID: "98000001-4", opName: "Site check", type: "fleet", phase: "engaged",
    commanderID: 1, primaryID: 3, secondaryID: 0, formation: "brawl", foes: 1 });
  assert.equal(snapshot.entities.some((entity) => entity.kind === "rock"), false);

  const virtual = grid.snapshot({ ...contract, runtimeEntityIDs: [] }, 140000001, 2);
  assert.equal(virtual.live, false);
  assert.deepEqual(virtual.entities.filter((entity) => entity.kind === "own").map((entity) => [entity.id, entity.squadTag]),
    [[2129000006, "D4"]]);
});

function fleetOpWithHulls() {
  return {
    opID: "98000001-4",
    serial: 4,
    name: "Site check",
    type: "fleet",
    status: "running",
    formation: "line",
    staging: { solarSystemID: 5, systemName: "S5", beltID: null },
    currentSystemID: 5,
    slots: [],
    attendees: [
      { characterID: 2129000006, name: "Amlu", squadID: "dps", shipName: "Merlin", shipTypeID: 603, state: "staged" },
      { characterID: 2129000007, name: "Brar", squadID: "logi", shipName: "Bantam", shipTypeID: 582, state: "staged" },
      { characterID: 2129000008, name: "Kiri", squadID: "dps", shipName: "Merlin", shipTypeID: 603, state: "travelling" },
    ],
    squads: [
      { squadID: "dps", label: "DPS", slot: "dps", order: { kind: "engage" } },
      { squadID: "logi", label: "Logistics", slot: "logi", order: { kind: "engage" } },
    ],
    oreM3: 0,
    live: {
      live: true,
      systemID: 5,
      anchorPosition: { x: 8_900_000, y: 0, z: 0 },
      phase: "engaged",
      commanderID: 7,
      primaryID: 20,
      secondaryID: 0,
      formation: "line",
      foes: 1,
      foeIDs: [20],
      ships: [
        { entityID: 7, characterID: 2129000006, squadID: "dps", held: false, order: null, shootingID: 20, repairingID: null },
        { entityID: 8, characterID: 2129000007, squadID: "logi", held: true, order: { kind: "repair", targetID: 7, queued: 0 },
          shootingID: null, repairingID: 7 },
      ],
    },
  };
}

test("a combat op's grid is the whole op's, drawn at the node nearest the fight", () => {
  const { call, grids, contexts } = opsService({ extraOps: [fleetOpWithHulls()] });
  const squads = call("GetState").crews.filter((crew) => crew.opID === "98000001-4");
  assert.deepEqual(squads.map((crew) => [crew.serial, crew.tag, crew.opType, crew.combat, crew.anchorID]), [
    [100043, "D4", "fleet", true, 62],
    [100044, "L4", "fleet", true, 62],
  ]);
  assert.equal(squads[0].present, 1, "the roster still counts the squad's own hulls");
  assert.equal(squads[0].gridContract, undefined);
  call("GetGrid", { serial: 100044 });
  const contract = grids.at(-1).contract;
  assert.deepEqual(contract.runtimeEntityIDs, [7, 8], "every squad's hulls");
  assert.deepEqual(contract.shipInfo.get(8), { squad: "logi", squadTag: "L4", role: null, characterID: 2129000007, held: true,
    order: { kind: "repair", targetID: 7, queued: 0 }, shootingID: null, repairingID: 7 });
  assert.equal(contract.combat.primaryID, 20);
  assert.equal(contract.combat.formation, "line");
  assert.deepEqual([...contract.combat.foeIDs], [20]);
  assert.deepEqual(contract.members.map((member) => [member.characterID, member.squadTag]),
    [[2129000006, "D4"], [2129000007, "L4"], [2129000008, "D4"]], "off grid, every member on the op by character");
  // A logi squad's serial can order a DPS hull: one selection, one op.
  call("ShipOrder", { serial: 100044, ships: [7], order: "stop" });
  assert.deepEqual(contexts.at(-1).runtimeEntityIDs, [7, 8]);
});

test("combat ship orders reach the op with their target, range and queue; fleet, member and move orders too", () => {
  const { call, requests } = opsService({ extraOps: [fleetOpWithHulls()],
    skipped: [{ entityID: 7, why: "targets_itself" }] });
  const base = { corporationID: 98000001, requestedByCharacterID: 140000001, opID: "98000001-4" };
  const repaired = call("ShipOrder", { serial: 100044, ships: [8, 7], order: "repair", targetID: 20, rangeKm: 7.5 });
  assert.equal(repaired.ok, true, repaired.message);
  assert.match(repaired.message, /1 skipped: a ship cannot fly at itself/);
  assert.deepEqual(requests.at(-1), ["ship", { ...base, order: "repair", ships: [8, 7], queue: false, targetID: 20, rangeMeters: 7500 }]);
  call("ShipOrder", { serial: 100043, ships: [7], order: "move", x: 3, y: -4, queue: true });
  assert.deepEqual(requests.at(-1)[1].point, { x: 3, y: -4, z: 0 });
  assert.equal(requests.at(-1)[1].queue, true);
  // Warp and align may name a celestial anywhere in the system; the rest only the grid.
  assert.equal(call("ShipOrder", { serial: 100043, ships: [7], order: "warp", targetID: 30 }).ok, true);
  assert.match(call("ShipOrder", { serial: 100043, ships: [7], order: "attack", targetID: 30 }).message, /not on the op's grid/);
  assert.match(call("ShipOrder", { serial: 100043, ships: [7], order: "orbit", targetID: 20, rangeKm: 900 }).message, /from 0 to 150 km/);
  assert.match(call("ShipOrder", { serial: 100043, ships: [7], order: "unload" }).message, /Unknown ship order/);

  assert.match(call("FleetOrder", { serial: 100043, order: "primary", targetID: 20 }).message, /primary called on 20/);
  assert.deepEqual(requests.at(-1), ["fleet", { ...base, order: "primary", targetID: 20, formation: "" }]);
  call("FleetOrder", { serial: 100043, order: "formation", formation: "Brawl" });
  assert.equal(requests.at(-1)[1].formation, "brawl");
  assert.match(call("FleetOrder", { serial: 100010, order: "clear" }).message, /fleet op or a roam/);
});

test("member orders send members home or into another squad; a fleet op moves to another system", () => {
  const { call, requests } = opsService({ extraOps: [fleetOpWithHulls()] });
  const base = { corporationID: 98000001, requestedByCharacterID: 140000001, opID: "98000001-4" };
  for (const serial of [100043, 100044]) {
    assert.match(call("MemberOrder", { serial, characterIDs: [2129000008], order: "home" }).message, /1 member heads home/);
    assert.deepEqual(requests.at(-1), ["home", { ...base, characterIDs: [2129000008] }]);
  }
  assert.match(call("MemberOrder", { serial: 100043, characterIDs: [2129000006], order: "join", squadID: "logi" }).message, /joins logi/);
  assert.deepEqual(requests.at(-1), ["join", { ...base, characterIDs: [2129000006], squadID: "logi" }]);
  assert.match(call("MoveOp", { serial: 100043, systemID: 3 }).message, /moving to hold S3, 2 jumps/);
  assert.deepEqual(requests.at(-1), ["move", { ...base, solarSystemID: 3 }]);
});

test("orders are rate limited per pilot: a burst of eight, then four a second", () => {
  const { call } = opsService({ extraOps: [fleetOpWithHulls()] });
  for (let index = 0; index < 8; index += 1) {
    assert.equal(call("ShipOrder", { serial: 100043, ships: [7], order: "stop" }).ok, true, `order ${index + 1}`);
  }
  // The stub clock stands still, so the bucket never refills.
  assert.equal(call("ShipOrder", { serial: 100043, ships: [7], order: "stop" }).message, "Too many orders: wait a moment.");
  assert.equal(call("FleetOrder", { serial: 100043, order: "clear" }).message, "Too many orders: wait a moment.");
  assert.equal(call("GetGrid", { serial: 100043 }).success, true, "reading is never limited");
});

test("a refused squad order (Mine off Stand By) returns the server's reason in plain words, never a bare code", () => {
  // Playtest-1 B (14 Dec 2026): the owner pressed Mine and saw no reason. The reasons orderSquad refuses with
  // are worded in playerCorpOpsCommand.OP_ERRORS; the career hold adds its own detail; an unworded code still
  // shows after the fallback (never a bare "Refused.").
  const { OP_ERRORS } = require("../src/_secondary/playerCorporations/playerCorpOpsCommand");
  let response = { success: false, errorMsg: "PLAYER_CORP_CAREER_HOLD_PENDING", data: { pending: true, reason: "career cut acknowledgement pending" } };
  const { call, session } = stubService({ corp: { opErrors: OP_ERRORS, getOps: () => ({ orderSquad: () => response }) } });
  session.corporationID = 98000001;
  const request = { opID: "98000001-1", squadID: "miner", order: "mine" };
  assert.deepEqual(call("OrderSquad", request), {
    success: true, ok: false,
    message: OP_ERRORS.PLAYER_CORP_CAREER_HOLD_PENDING + " (career cut acknowledgement pending)",
  });
  response = { success: false, errorMsg: "PLAYER_CORP_MINING_CYCLE_PENDING" };
  assert.equal(call("OrderSquad", request).message, OP_ERRORS.PLAYER_CORP_MINING_CYCLE_PENDING);
  response = { success: false, errorMsg: "PLAYER_CORP_SOME_NEW_CODE" };
  assert.equal(call("OrderSquad", request).message, "Order refused: PLAYER_CORP_SOME_NEW_CODE");
});

// Item 18: an op on an ORE ANOMALY (not a belt) is drawn at the anomaly's place, never at the home station.
const ANOMALY = { itemID: 5830000002002, itemName: "Ore Anomaly 5830000002002", solarSystemID: 2, position: { x: 1000, y: 0, z: 0 }, siteType: "ore_anomaly" };
const anomalyWorld = {
  // S2 holds three bodies; the anomaly sits next to the far belt (itemID 777), not the home-side station.
  getAsteroidBeltsForSystem: (id) => (id === 2 ? [{ itemID: 777, itemName: "S2 II - Asteroid Belt 1", position: { x: 1200, y: 0, z: 0 } }] : []),
  getStationsForSystem: (id) => (id === 2 ? [{ itemID: 61, position: { x: -50000, y: 0, z: 0 } }] : id === 1 ? [{ itemID: 60, position: { x: 1, y: 2, z: 3 } }] : []),
};
function anomalyOp(opID, serial, systemID, extra = {}) {
  return {
    opID, serial, name: "Anom", type: "mining", status: "running",
    staging: { solarSystemID: systemID, systemName: `S${systemID}`, beltID: ANOMALY.itemID },
    slots: [], oreM3: 0, live: { live: false },
    attendees: [{ characterID: 2129000020 + serial, name: "Anna", squadID: "miner", shipName: "Venture", shipTypeID: 32880, state: "staged", minedM3: 0 }],
    squads: [{ squadID: "miner", label: "Miners", slot: "miner", order: { kind: "mine", beltID: ANOMALY.itemID } }],
    ...extra,
  };
}
const crewSiteStub = (siteID) => (siteID === ANOMALY.itemID ? ANOMALY : null);

test("an op squad on an ore anomaly in a system other than home draws at the anomaly's position (R2, R3)", () => {
  const { call } = opsService({ extraOps: [anomalyOp("98000001-7", 7, 2)], world: anomalyWorld, crewSite: crewSiteStub });
  const squad = call("GetState").crews.find((crew) => crew.opID === "98000001-7");
  assert.deepEqual(squad.position, [1000, 0, 0], "the anomaly's own position, not the system centre");
  assert.equal(squad.anchorID, 777, "the nearest body of the anomaly's system");
  assert.equal(squad.assignedSiteName, ANOMALY.itemName);
  assert.equal(squad.belt, null, "an anomaly has no belt label");
});

test("an op squad on an ore anomaly in the HOME system is not drawn at the home station (R1)", () => {
  // Home is system 1 (station 60); the corp's op works an anomaly in system 1 itself.
  const here = { ...ANOMALY, solarSystemID: 1, position: { x: 3000, y: 0, z: 0 } };
  const world = {
    getAsteroidBeltsForSystem: () => [{ itemID: 778, itemName: "S1 I - Asteroid Belt 1", position: { x: 3500, y: 0, z: 0 } }],
    getStationsForSystem: (id) => (id === 1 ? [{ itemID: 60, position: { x: 1, y: 2, z: 3 } }] : []),
  };
  const { call } = opsService({ extraOps: [anomalyOp("98000001-8", 8, 1)], world, crewSite: (id) => (id === ANOMALY.itemID ? here : null) });
  const squad = call("GetState").crews.find((crew) => crew.opID === "98000001-8");
  assert.notEqual(squad.anchorID, 60, "not the HQ station");
  assert.deepEqual(squad.position, [3000, 0, 0]);
  assert.equal(squad.anchorID, 778);
});

test("an op squad whose site cannot be found is not drawn at the home station", () => {
  const { call } = opsService({ extraOps: [anomalyOp("98000001-9", 9, 1)], world: anomalyWorld, crewSite: () => null });
  const squad = call("GetState").crews.find((crew) => crew.opID === "98000001-9");
  assert.notEqual(squad.anchorID, 60);
});

test("a belt op is unchanged: drawn at its belt (R6 guard)", () => {
  const { call } = opsService();
  const miners = call("GetState").crews.find((crew) => crew.opID === "98000001-1" && crew.squadID === "miner");
  assert.equal(miners.anchorID, 900);
  assert.deepEqual(miners.position, [5, 6, 7]);
});

test("item18 Mining op HERE: staged in the CEO's current system; refused when the system is unknown (RED on dev: nothing read `here`)", () => {
  const { call, requests, session } = opsService();
  const made = call("CreateOp", { here: true });
  assert.equal(made.ok, true, made.message);
  const sent = requests.filter((entry) => entry[0] === "create").at(-1)[1];
  assert.equal(sent.stagingSystemID, 1, "the CEO's system, not the corp's home");
  assert.equal(sent.needSite, true);
  assert.equal(sent.waitAtHome, true);
  session.solarsystemid2 = 0;
  const lost = call("CreateOp", { here: true });
  assert.equal(lost.ok, false);
  assert.match(lost.message, /system is unknown/);
});

test("item18 the Corp window's op menu has a 'Mining op HERE' entry that sends here:true", () => {
  const client = require("fs").readFileSync(path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py"), "utf8");
  assert.match(client, /menu\.AddEntry\('Mining op HERE[^\n]*call\('CreateOp', \{'here': True\}\)/);
});
