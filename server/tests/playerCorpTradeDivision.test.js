"use strict";

require("./helpers/testEnv")();

// The trade division is sale-only (corp selling v2, V-3): the planner's stock
// leaves it out, and deliveries never consolidate it, never cover a plan or a
// kit from it, and land its goods in the trade division at the destination.
// The real corp stock, haul engine and planner deliveries run over fake
// offices; time is set on the clock, never waited for.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");
const { createCenterHauls, kindOf } = require("../src/_secondary/playerCorporations/jobs/centerHauls");
const { createPlannerDeliveries, STACK_WAIT_MS } = require("../src/_secondary/playerCorporations/jobs/plannerDeliveries");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");
const { createRouting } = require("../src/_secondary/playerCorporations/centers/routing");

const CORP = 98000001;
const HQ = 60000001;
const BASE = 60000002;
const TRADE = 60000004;
const SYSTEM = { [HQ]: 10, [BASE]: 11, [TRADE]: 13 };
const OFFICE = { [HQ]: 500, [BASE]: 600, [TRADE]: 800 };
const INDUSTRY = 115;
const ASSETS = 117;
const TRADE_FLAG = 119;
const VELDSPAR = 1230; // ore, 0.1 m3
const MODULE = 2048; // items, 5 m3
const HULL = 1003; // a packaged frigate hull
const START = 1_700_000_000_000;
const TYPES = {
  [VELDSPAR]: { volume: 0.1, groupID: 462, categoryID: 25 },
  [MODULE]: { volume: 5, groupID: 60, categoryID: 7 },
  [HULL]: { volume: 10, groupID: 25, categoryID: 6 },
};

function memRepo() {
  const rows = {};
  return {
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

const HAULER = {
  memberID: 2, name: "Hauler", career: "industrialist", sub: "hauler", docked: true, homeStationID: HQ, activeHullID: null, skills: {},
  hulls: [{ hullID: "h-small", typeID: 1002, itemID: 9001 }],
};

const stack = (itemID, typeID, quantity, extra = {}) => ({ itemID, typeID, quantity, flagID: INDUSTRY, singleton: 0, categoryID: TYPES[typeID] ? TYPES[typeID].categoryID : 4, ...extra });
const tradeStack = (itemID, typeID, quantity, extra = {}) => stack(itemID, typeID, quantity, { flagID: TRADE_FLAG, ...extra });

// roles: { trade: [stationID] }; sale: { [stationID]: [itemID] } what is for sale
// there; decommissioned: [stationID]; kits: the kit view (P2-2b) or null.
function world({ contents = {}, roles = {}, sale = {}, decommissioned = [], kits = null } = {}) {
  const clock = { t: START };
  const repo = memRepo();
  const moves = [];
  const stations = [HQ, BASE, TRADE];
  const offices = stations.map((stationID) => ({ stationID, officeID: OFFICE[stationID], officeFolderID: OFFICE[stationID] + 1, itemID: OFFICE[stationID] + 2 }));
  const place = Object.fromEntries(stations.map((stationID) => [OFFICE[stationID], []]));
  Object.assign(place, contents);
  const everything = () => Object.values(place).flat();
  const hubsOf = (corporationID, role) => (roles[role] || [HQ]).map((stationID) => ({ stationID, officeID: OFFICE[stationID], solarSystemID: SYSTEM[stationID], isHQ: stationID === HQ }));
  const hauls = createCenterHauls({
    readMembers: () => [{ ...HAULER }],
    reservations: { heldBy: () => null },
    holdProfile: createHoldProfile({
      buildShipResourceState: () => ({ cargoCapacity: 100, attributes: {} }),
      holdDefinitions: [],
      requiredSkillsOf: () => [],
      typeOf: () => ({ capacity: 100 }),
      log: { warn() {}, info() {} },
    }),
    listOfficeItem: (itemID) => {
      const item = everything().find((entry) => entry.itemID === itemID);
      return item ? { ownerID: CORP, ...item } : null;
    },
    transferItem: (request) => { moves.push(request); return { success: true }; },
    officeByID: (corpID, officeID) => {
      const office = offices.find((entry) => entry.officeID === officeID);
      return office ? { officeID, stationID: office.stationID, solarSystemID: SYSTEM[office.stationID] } : null;
    },
    // As the mod wires it: a named division, else the kind's.
    divisionFlag: (corpID, kind, division) => (division === "trade" ? TRADE_FLAG : division === "industry" || ["ore", "minerals", "salvage"].includes(kind) ? INDUSTRY : ASSETS),
    typeOf: (typeID) => TYPES[typeID] || { volume: 1 },
    jumps: (a, b) => Math.abs(a - b),
    systemOf: (stationID) => SYSTEM[stationID] || 0,
    hullsAt: (member) => member.hulls,
    stationName: (id) => `station ${id}`,
    repo,
    table: "t",
    now: () => clock.t,
    log: { warn() {} },
  });
  const corpStock = createCorpStock({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => offices,
    listContainerItems: (ownerID, locationID) => place[locationID] || [],
    getBlueprintState: () => null,
    kindOf: (item) => kindOf({ ...(TYPES[item.typeID] || {}), singleton: item.singleton }),
    openDeliveries: (corpID) => hauls.open(corpID),
    tradeFlag: () => TRADE_FLAG,
    log: { warn() {} },
  });
  const deliveries = createPlannerDeliveries({
    corpStock,
    centerHauls: hauls,
    centers: { of: () => ({ centers: decommissioned.map((stationID) => ({ stationID, isHQ: false, decommissioned: true })) }) },
    routing: createRouting({ hubsOf, hqStationOf: () => HQ, jumps: (a, b) => Math.abs(a - b), systemOf: (stationID) => SYSTEM[stationID] || 0 }),
    saleItems: (corpID, stationID) => (sale[stationID] ? new Set(sale[stationID]) : null),
    kits,
    repo,
    table: "t",
    now: () => clock.t,
    log: { warn() {} },
  });
  return { clock, place, hauls, corpStock, deliveries, moves };
}

const open = (w) => w.hauls.open(CORP).sort((a, b) => a.deliveryID.localeCompare(b.deliveryID));

// ---- the planner's stock ----

test("planner stock leaves the trade division's goods out, containers and their contents too", () => {
  const w = world({
    contents: {
      [OFFICE[HQ]]: [
        stack(1, VELDSPAR, 100),
        tradeStack(2, VELDSPAR, 900),
        tradeStack(3, MODULE, 4),
        tradeStack(4, 17366, 1, { singleton: 1, categoryID: 2 }),
      ],
      4: [stack(5, MODULE, 7, { flagID: 0 })],
    },
  });
  const stock = w.corpStock.read(CORP);
  assert.deepEqual(stock.items, { [VELDSPAR]: 100 });
  assert.deepEqual(stock.onHand, { [VELDSPAR]: 100 });
  assert.deepEqual(Object.keys(stock.byFlag), [String(INDUSTRY)]);
});

test("a blueprint left in the trade division still counts for plans", () => {
  const w = world({ contents: { [OFFICE[HQ]]: [tradeStack(6, 1500, 1, { singleton: 1, categoryID: 9 })] } });
  assert.deepEqual(w.corpStock.read(CORP).blueprints.map((entry) => entry.itemID), [6]);
});

test("readAll marks the trade division's stacks, and only those", () => {
  const w = world({ contents: { [OFFICE[BASE]]: [stack(1, VELDSPAR, 10), tradeStack(2, VELDSPAR, 20)] } });
  const base = w.corpStock.readAll(CORP).offices.find((office) => office.stationID === BASE);
  assert.deepEqual(base.stacks.map((entry) => [entry.itemID, entry.trade === true]), [[1, false], [2, true]]);
});

// ---- deliveries ----

test("a trade division stack never covers a plan line", () => {
  const w = world({ contents: { [OFFICE[BASE]]: [tradeStack(2, MODULE, 6)] } });
  const remote = w.deliveries.begin(CORP);
  assert.equal(remote.has(MODULE), false);
  assert.equal(remote.cover(MODULE, 4, "Plates").qty, 0);
  remote.commit();
  assert.equal(open(w).length, 0);
});

test("a trade division is never hauled to the HQ: not as a full load, not as a leftover after 48 hours", () => {
  const w = world({ contents: { [OFFICE[BASE]]: [tradeStack(2, VELDSPAR, 5000), tradeStack(3, MODULE, 1)] } });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 0);
  w.clock.t = START + 3 * STACK_WAIT_MS;
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 0);
});

test("trade goods for sale go to the trade hub as their own delivery and unload into the trade division", () => {
  const w = world({
    roles: { trade: [TRADE] },
    sale: { [BASE]: [2] },
    contents: { [OFFICE[BASE]]: [stack(1, MODULE, 20), tradeStack(2, MODULE, 20)] },
  });
  // Stack 1 (Industry, not for sale) is a full load home; stack 2 is for sale.
  w.deliveries.sync(CORP, { jobs: [] });
  const found = open(w).map((entry) => [entry.toOfficeID, entry.reason, entry.division || null, entry.lines.map((line) => line.itemID)]);
  assert.deepEqual(found.sort(), [
    [OFFICE[HQ], "full load", null, [1]],
    [OFFICE[TRADE], "for sale", "trade", [2]],
  ].sort());
  for (let step = 0; step < 6; step += 1) {
    w.hauls.tick(CORP);
    w.clock.t += 24 * 3600 * 1000;
  }
  assert.deepEqual(w.moves.map((move) => [move.itemID, move.locationID, move.flagID]).sort(), [[1, OFFICE[HQ], ASSETS], [2, OFFICE[TRADE], TRADE_FLAG]].sort());
});

test("a decommissioned office's trade goods move out and stay in the trade division", () => {
  const w = world({ decommissioned: [BASE], contents: { [OFFICE[BASE]]: [tradeStack(2, MODULE, 3), stack(1, MODULE, 2)] } });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(w).map((entry) => [entry.toOfficeID, entry.reason, entry.division || null, entry.lines.map((line) => line.itemID)]).sort(), [
    [OFFICE[HQ], "center decommissioned", "trade", [2]],
    [OFFICE[HQ], "center decommissioned", null, [1]],
  ].sort());
});

test("a kit never draws on the trade division, at its own office or another", () => {
  const w = world({
    contents: { [OFFICE[BASE]]: [stack(30, HULL, 1), tradeStack(31, MODULE, 5)], [OFFICE[HQ]]: [tradeStack(32, MODULE, 50), stack(33, MODULE, 2)] },
    kits: { officeOf: () => ({ officeID: OFFICE[BASE] }), requiredOf: () => [{ typeID: HULL, quantity: 1 }, { typeID: MODULE, quantity: 2 }], ownAt: () => [] },
  });
  w.deliveries.sync(CORP, { jobs: [], shipOrders: [{ goalID: "ship:1", characterID: 1, typeID: HULL, orderKind: "upgrade", ready: true }] });
  // The modules for sale at the hull's office and the HQ stay; the HQ's two in Industry come.
  assert.deepEqual(open(w).map((entry) => [entry.fromOfficeID, entry.toOfficeID, entry.lines]), [[OFFICE[HQ], OFFICE[BASE], [{ itemID: 33, typeID: MODULE, quantity: 2 }]]]);
});

// ---- sale jobs deliver into the trade division (V-4) ----
test("a running job that delivers into the trade division is not incoming stock for plans; one into Industry is", () => {
  const job = (jobID, outputFlagID) => ({ jobID, stationID: HQ, status: 1, activityID: 1, productTypeID: MODULE, blueprintTypeID: 1500, runs: 3, outputFlagID });
  const stockOf = (jobs) => createCorpStock({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => [{ stationID: HQ, officeID: OFFICE[HQ], officeFolderID: OFFICE[HQ] + 1, itemID: OFFICE[HQ] + 2 }],
    listContainerItems: () => [],
    getBlueprintState: () => null,
    listJobsByOwner: () => jobs,
    tradeFlag: () => TRADE_FLAG,
    log: { warn() {} },
  }).read(CORP);
  assert.deepEqual(stockOf([job(1, TRADE_FLAG)]).items, {});
  assert.deepEqual(stockOf([job(2, INDUSTRY)]).items, { [MODULE]: 3 });
});
