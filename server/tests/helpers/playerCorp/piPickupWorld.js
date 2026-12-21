"use strict";

// A PI pickup world for the tests: playerCorporations/pi/piPickups over fake eve.js PI
// modules, a fake wallet, corp wallet and hangar (test/helpers/piFakes), and,
// for phase 6, a fake scene the PI ship spawns into (playerCorporations/pi/piFlight over it).

const { createPiEveJs } = require("../../../src/_secondary/playerCorporations/pi/piEveJs");
const { createPiRates } = require("../../../src/_secondary/playerCorporations/pi/piRates");
const { createPiColonies } = require("../../../src/_secondary/playerCorporations/pi/colonies");
const { createPiPickups } = require("../../../src/_secondary/playerCorporations/pi/piPickups");
const { createPiFlight } = require("../../../src/_secondary/playerCorporations/pi/piFlight");
const { createHullLossBooker } = require("../../../src/_secondary/playerCorporations/salvage/hullLoss");
const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../../../src/_secondary/playerCorporations/jobs/couriers");
const fakes = require("./piFakes");

const CORP = 98000001;
const OTHER_CORP = 98000002;
const MEMBER = 90000001;
const BARREN = 40900001;
const SYSTEM = 30900001;
const BASE_STATION = 60900001;
const BASE_SYSTEM = 30900002;
const HULL = 5001;
const HULL_ITEM = 1500000001;
const PI_SHIP_TYPE = 655;
const INTERBUS = 1000148;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 12, 12, 0, 0);
const TABLE = "dynamicCorpPi";
const JUMPS = 2;
const TRIP = TRIP_BASE_MS + TRIP_PER_JUMP_MS * JUMPS;
const STEP = 60 * 1000;

// A scene shaped like eve.js's: sessions, entities by ID, dynamicEntities (wrecks
// launched by a killed ship), and the npcService calls piFlight uses.
function fakeScene(systemID) {
  const scene = {
    systemID,
    sessions: new Map(),
    dynamicEntities: new Map(),
    getEntityByID: (id) => scene.dynamicEntities.get(Number(id)) || null,
  };
  return scene;
}

function fakeSpace() {
  const scenes = new Map();
  const calls = { spawns: [], warps: [], despawns: [], cargo: [], losses: [] };
  const state = { nextEntityID: 9000000001, spawnFails: 0 };
  const sceneOf = (systemID) => {
    if (!scenes.has(systemID)) scenes.set(systemID, fakeScene(systemID));
    return scenes.get(systemID);
  };
  const npc = {
    spawnNpcBatchInSystem(systemID, options) {
      calls.spawns.push({ systemID, options });
      if (state.spawnFails > 0) {
        state.spawnFails -= 1;
        return { success: false, errorMsg: "NPC_SPAWN_REFUSED" };
      }
      const entityID = state.nextEntityID++;
      sceneOf(systemID).dynamicEntities.set(entityID, { itemID: entityID, kind: "ship", position: { ...options.position }, radius: 100 });
      return { success: true, data: { spawnedEntityIDs: [entityID] } };
    },
    destroyNpcControllerByEntityID(entityID) {
      calls.despawns.push(entityID);
      for (const scene of scenes.values()) scene.dynamicEntities.delete(entityID);
      return { success: true };
    },
  };
  const space = {
    scenes, calls, state, npc, sceneOf,
    // A player undocks in the system (eve.js counts sessions in the scene).
    enter: (systemID) => sceneOf(systemID).sessions.set(1, { characterID: 90000099 }),
    leave: (systemID) => sceneOf(systemID).sessions.clear(),
    present: (systemID) => {
      const scene = scenes.get(systemID);
      return Boolean(scene && scene.sessions.size > 0);
    },
    // The ship dies: gone from the scene, a wreck it launched stays.
    kill(entityID) {
      for (const scene of scenes.values()) {
        if (!scene.dynamicEntities.has(entityID)) continue;
        scene.dynamicEntities.delete(entityID);
        scene.dynamicEntities.set(entityID + 1e6, { itemID: entityID + 1e6, kind: "wreck", launcherID: entityID });
      }
    },
    // The ship leaves space without a wreck (removed by something else).
    vanish(entityID) {
      for (const scene of scenes.values()) scene.dynamicEntities.delete(entityID);
    },
    ships: (systemID) => [...sceneOf(systemID).dynamicEntities.values()].filter((entity) => entity.kind === "ship"),
  };
  space.flight = createPiFlight({
    getScene: (systemID) => scenes.get(systemID) || null,
    npc,
    warpToPoint: (entityID, point) => {
      calls.warps.push({ entityID, point });
      return { success: true };
    },
    profileFor: (typeID) => `player_corp_pi_${typeID}`,
    addCargo: (entityID, lines) => {
      calls.cargo.push({ entityID, lines });
      return { success: true };
    },
    hullLost: createHullLossBooker({
      recordLoss: (request) => {
        calls.losses.push(request);
        return { success: true };
      },
    }),
    planetMeta: () => ({ position: { x: 1e11, y: 0, z: 0 }, radius: 3e6, itemName: "Test I" }),
    memberName: () => "Pilot One",
  });
  return space;
}

function world({ balance = 1e9, office = null, product = fakes.P1.REACTIVE_METALS, holdM3 = 45000, volume = 0.1, stocks = {}, noShip = false, flight = false, planets = fakes.PLANETS } = {}) {
  const clock = { now: T0 };
  const wallet = fakes.fakeWallet({ balance });
  const runtime = fakes.fakePlanetRuntimeStore();
  const calls = { credits: [], deposits: [], consumed: [] };
  const granted = new Map(); // receiptKey -> items
  const credited = new Set();
  const state = { present: false, ambiguousDeposit: 0, hull: noShip ? null : { hullID: HULL, itemID: HULL_ITEM, typeID: PI_SHIP_TYPE }, activeHull: null };
  const stacks = new Map(Object.entries(stocks).map(([typeID, quantity], index) => [100 + index, { itemID: 100 + index, typeID: Number(typeID), quantity }]));
  const claimed = new Set();
  const spent = new Set();
  const repo = fakes.memoryRepo();
  const orbital = {
    buildDefaultCustomsOfficeItemID: (planetID) => 1200000000000 + planetID,
    listOrbitalsForPlanet: (planetID) => (office && office.planetID === planetID ? [office] : []),
    resolveOrbitalOrDefaultByID: (id) => (office && office.itemID === id ? office : { itemID: id, ownerID: INTERBUS, corporationID: INTERBUS, taxRates: { corporation: 0.17, standingNeutral: 0.17 } }),
    peekOrbitalOwnerID: (id) => (office && office.itemID === id ? office.ownerID : INTERBUS),
    // office.pilotRates: { [characterID]: rate } eve.js gives a session naming that character.
    getTaxRate: (id, session = null) => {
      if (!(office && office.itemID === id)) return 0.17;
      const pilot = session && office.pilotRates ? office.pilotRates[session.characterID] : undefined;
      return pilot !== undefined ? pilot : office.rate;
    },
  };
  const calculator = {
    PI_JOURNAL_ENTRY_TYPE: { PLANETARY_IMPORT_TAX: 96, PLANETARY_EXPORT_TAX: 97, PLANETARY_CONSTRUCTION: 98 },
    calculateExportTax: (pin, commodities, rate) => Object.values(commodities).reduce((sum, qty) => sum + qty, 0) * 10 * rate,
    calculateImportTax: (pin, commodities, rate) => Object.values(commodities).reduce((sum, qty) => sum + qty, 0) * 5 * rate,
  };
  const corpWalletState = {
    async adjustCorporationWalletDivisionBalanceAsync(corporationID, accountKey, delta, options) {
      calls.credits.push({ corporationID, accountKey, delta, options });
      // state.creditRefuses: the corp wallet answers no (nothing lands, nothing is remembered).
      if (state.creditRefuses) return { success: false, errorMsg: "CORP_WALLET_DOWN" };
      if (credited.has(options.idempotencyKey)) return { success: true, data: { duplicate: true } };
      credited.add(options.idempotencyKey);
      return { success: true };
    },
  };
  const home = {
    // playerCorpHome.dropToHangar: the goods' grant, keyed by the drop key.
    dropToHangar(request) {
      calls.deposits.push(request);
      if (state.ambiguousDeposit > 0) {
        state.ambiguousDeposit -= 1;
        return { success: false, ambiguous: true, errorMsg: "timeout" };
      }
      if (!granted.has(request.key)) granted.set(request.key, request.items);
      return { success: true, data: { duplicate: false } };
    },
  };
  const eveJs = createPiEveJs({
    planetRuntimeStore: runtime.store,
    planetStaticData: fakes.fakePlanetStaticData(),
    referenceData: fakes.fakeReferenceData(planets),
    walletState: wallet.walletState,
    corpWalletState,
    planetOrbitalState: orbital,
    planetCostCalculator: calculator,
    home,
  });
  const colonies = createPiColonies({ repo, table: TABLE, eveJs, rates: createPiRates({ eveJs }), now: () => clock.now });
  const member = { memberID: MEMBER, name: "Pilot One", isPiPilot: true, docked: true, homeStationID: BASE_STATION, hulls: [], activeHullID: null };
  const space = flight ? fakeSpace() : null;
  let boot = 0;
  const options = {
    colonies, eveJs, repo, table: TABLE,
    readMembers: () => [member],
    piShipOf: () => state.hull,
    holdOf: () => ({ m3: holdM3, special: true }),
    volumeOf: () => volume,
    jumps: () => JUMPS,
    systemOf: (stationID) => (stationID === BASE_STATION ? BASE_SYSTEM : 0),
    playerPresent: space ? (systemID) => space.present(systemID) : () => state.present,
    listStacks: (corporationID, stationID, typeID) => [...stacks.values()].filter((stack) => stack.typeID === typeID && stack.quantity > 0),
    claimedItemIDs: () => claimed,
    consume: ({ itemID, quantity, key }) => {
      if (spent.has(key)) return { success: true, duplicate: true };
      const stack = stacks.get(itemID);
      if (!stack || stack.quantity < quantity) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      stack.quantity -= quantity;
      spent.add(key);
      calls.consumed.push({ itemID, quantity, key });
      return { success: true };
    },
    industryDivision: () => 1,
    baseOffice: () => 777,
    setActiveHull: (memberID, hullID) => { state.activeHull = hullID; return { success: true }; },
    ...(space ? { flight: space.flight } : {}),
    now: () => clock.now,
    log: { warn() {}, info() {} },
  };
  const w = { clock, wallet, repo, colonies, eveJs, calls, granted, state, stacks, claimed, member, options, product, space };
  const build = () => createPiPickups({ ...options, bootID: `boot-${boot += 1}` });
  w.pickups = build();
  // A restart: a fresh instance over the same records (a new boot: hulls in space are gone).
  w.restart = () => {
    if (space) for (const ship of space.ships(SYSTEM)) space.vanish(ship.itemID);
    w.pickups = build();
  };
  w.install = (extra = {}) => colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product, ccLevel: 5, ...extra });
  // Runs the clock forward, one tick a minute; a restart before each tick if asked.
  w.run = async (ms, { restarts = false } = {}) => {
    const end = clock.now + ms;
    while (clock.now < end) {
      clock.now += STEP;
      if (restarts) w.restart();
      await w.pickups.tick(CORP);
    }
  };
  w.taxCharges = () => wallet.calls.filter((call) => [96, 97].includes(call.options.entryTypeID));
  w.goods = () => [...granted.entries()].filter(([key]) => key.startsWith("pi:")).map(([key, items]) => ({ key, items }));
  return w;
}

module.exports = {
  world, fakeSpace,
  CORP, OTHER_CORP, MEMBER, BARREN, SYSTEM, BASE_STATION, BASE_SYSTEM, HULL, HULL_ITEM, PI_SHIP_TYPE, INTERBUS,
  HOUR, DAY, T0, TABLE, JUMPS, TRIP, STEP,
};
