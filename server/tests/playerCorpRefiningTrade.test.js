"use strict";

require("./helpers/testEnv")();

// Operation centers step 11b: the refining center, the trade center and
// routing per kind (playerCorporations/centers/routing, playerCorporations/jobs/plannerDeliveries,
// playerCorporations/jobs/reprocessForJobs, playerCorporations/jobs/industryWorker, playerCorporations/market/trader,
// playerCorporations/jobs/surplusSales, playerCorporations/market/idleOre).

const test = require("node:test");
const assert = require("node:assert/strict");

const { industryHubs } = require("../src/_secondary/playerCorporations/centers/industryHubs");
const { createRouting } = require("../src/_secondary/playerCorporations/centers/routing");
const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");
const { createCenterHauls, kindOf } = require("../src/_secondary/playerCorporations/jobs/centerHauls");
const { createPlannerDeliveries, STACK_WAIT_MS } = require("../src/_secondary/playerCorporations/jobs/plannerDeliveries");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");
const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { createReprocessForJobs } = require("../src/_secondary/playerCorporations/jobs/reprocessForJobs");
const { createRealMarket } = require("../src/_secondary/playerCorporations/market/realMarket");
const { createTrader } = require("../src/_secondary/playerCorporations/market/trader");
const { createSurplusSales } = require("../src/_secondary/playerCorporations/jobs/surplusSales");
const { createIdleOreMarket } = require("../src/_secondary/playerCorporations/market/idleOre");

const CORP = 98000001;
const HQ = 60000001;
const BASE = 60000002; // a mining base, no industry role
const REF = 60000003; // refining center
const TRADE = 60000004; // trade center
const TRADE2 = 60000005; // a second trade center
const SYSTEM = { [HQ]: 10, [BASE]: 11, [REF]: 12, [TRADE]: 13, [TRADE2]: 14 };
const OFFICE = { [HQ]: 500, [BASE]: 600, [REF]: 700, [TRADE]: 800, [TRADE2]: 900 };
const VELDSPAR = 1230;
const TRIT = 34;
const SALVAGE = 25590;
const DATACORE = 20172;
const MODULE = 2048;
const INDUSTRY = 115;
const START = 1_700_000_000_000;
const TYPES = {
  [VELDSPAR]: { volume: 0.1, groupID: 462, categoryID: 25, name: "Veldspar" },
  9000001: { volume: 0.1, groupID: 1884, categoryID: 25, name: "Moonrock" },
  [TRIT]: { volume: 0.01, groupID: 18, categoryID: 4, name: "Tritanium" },
  [SALVAGE]: { volume: 0.01, groupID: 754, categoryID: 4, name: "Salvage" },
  [DATACORE]: { volume: 0.1, groupID: 333, categoryID: 17, name: "Datacore" },
  [MODULE]: { volume: 5, groupID: 60, categoryID: 7, name: "Module" },
};

const hubRow = (stationID, isHQ = false) => ({ stationID, officeID: OFFICE[stationID], solarSystemID: SYSTEM[stationID], isHQ, key: String(stationID) });

// The corp's hubs per role: { role: [stationID] } (the HQ listed first when it is one).
function hubsFrom(roles) {
  return (corporationID, role) => (roles[role] || [HQ]).map((id) => hubRow(id, id === HQ));
}

const routingFor = (roles) => createRouting({
  hubsOf: hubsFrom(roles), hqStationOf: () => HQ, jumps: (a, b) => Math.abs(a - b), systemOf: (stationID) => SYSTEM[stationID] || 0,
});

// ---- hubs and routing ----

function fakeCenters(list) {
  return { of: () => ({ centers: list, floors: {} }) };
}
const centerRow = (stationID, roles, extra = {}) => ({
  key: stationID === HQ ? "hq" : String(stationID), stationID, officeID: OFFICE[stationID], solarSystemID: SYSTEM[stationID], stationName: `S${stationID}`,
  isHQ: stationID === HQ, roles, lost: false, decommissioned: false, ...extra,
});

test("hubs: refining and trade are hub roles; with none set the HQ is the hub", () => {
  const centers = fakeCenters([centerRow(HQ, ["mining"]), centerRow(REF, ["refining"]), centerRow(TRADE, ["trade"], { decommissioned: true })]);
  assert.deepEqual(industryHubs(centers, CORP, "refining").map((hub) => hub.stationID), [REF]);
  assert.deepEqual(industryHubs(centers, CORP, "trade").map((hub) => hub.stationID), [HQ], "the only trade center is decommissioned: the HQ");
});

test("routing: where each kind goes, never to its own office", () => {
  const roles = { refining: [HQ, REF], manufacturing: [HQ, BASE], research: [REF], trade: [TRADE, TRADE2] };
  const routing = routingFor(roles);
  const from = (stationID) => ({ stationID });
  const jobs = [{ stationID: BASE, inputs: [{ typeID: TRIT, quantity: 500 }] }, { stationID: HQ, inputs: [{ typeID: TRIT, quantity: 100 }] }];
  // Ore: the nearest refining hub by jumps from the source (the HQ ties are in hub order).
  assert.equal(routing.destinationFor(CORP, "ore", from(BASE)), HQ, "11 is 1 jump from 10 and from 12: the HQ, first in hub order");
  assert.equal(routing.destinationFor(CORP, "ore", from(TRADE)), REF, "13 is 1 jump from 12, 3 from 10");
  assert.equal(routing.destinationFor(CORP, "ore", from(REF)), 0, "ore at a refining hub stays");
  // Minerals: the manufacturing hub with the largest open need other than the source, else the HQ.
  assert.equal(routing.destinationFor(CORP, "minerals", from(TRADE), { jobs }), BASE);
  assert.equal(routing.destinationFor(CORP, "minerals", from(BASE), { jobs }), HQ, "the source is left out");
  assert.equal(routing.destinationFor(CORP, "minerals", from(TRADE), { jobs: [] }), HQ, "no open need: the HQ");
  // Salvage: the nearest manufacturing hub; datacores: the research hub; products for sale: the trade hub.
  assert.equal(routing.destinationFor(CORP, "salvage", from(TRADE)), BASE);
  assert.equal(routing.destinationFor(CORP, "salvage", from(BASE)), 0, "salvage already at a manufacturing hub stays");
  assert.equal(routing.destinationFor(CORP, "items", from(BASE), { datacore: true }), REF);
  assert.equal(routing.destinationFor(CORP, "items", from(REF), { datacore: true }), 0);
  assert.equal(routing.destinationFor(CORP, "minerals", from(BASE), { forSale: true }), TRADE, "13 and 14 are 2 and 3 jumps from 11");
  assert.equal(routing.destinationFor(CORP, "ore", from(TRADE), { forSale: true }), 0, "surplus already at a trade hub stays");
  // Everything else: the HQ, and nothing for the HQ's own goods.
  assert.equal(routing.destinationFor(CORP, "items", from(BASE)), HQ);
  assert.equal(routing.destinationFor(CORP, "ships", from(REF)), HQ);
  assert.equal(routing.destinationFor(CORP, "items", from(HQ)), 0);
  for (const kind of ["ore", "minerals", "salvage", "items", "ships"]) {
    for (const station of [HQ, BASE, REF, TRADE]) {
      for (const options of [{}, { forSale: true }, { datacore: true, jobs }]) assert.notEqual(routing.destinationFor(CORP, kind, from(station), options), station);
    }
  }
});

test("routing: with no center set for any role everything goes to the HQ", () => {
  const routing = routingFor({});
  for (const kind of ["ore", "minerals", "salvage", "items", "ships"]) {
    assert.equal(routing.destinationFor(CORP, kind, { stationID: BASE }, { jobs: [{ stationID: HQ, inputs: [{ typeID: TRIT, quantity: 5 }] }] }), HQ);
  }
  assert.equal(routing.hasRemote(CORP, "refining"), false);
  assert.equal(createRouting({}).destinationFor(CORP, "ore", { stationID: BASE }), 0, "no hubs and no HQ known: nothing to do");
});

// ---- deliveries ----

function memRepo() {
  const rows = {};
  return {
    rows,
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
const stack = (itemID, typeID, quantity, extra = {}) => ({ itemID, typeID, quantity, flagID: INDUSTRY, singleton: 0, ...extra });

function world({ contents = {}, roles = {}, sale = {}, decommissioned = [], saleItems = null, refine = {} } = {}) {
  const clock = { t: START };
  const repo = memRepo();
  const stations = [HQ, BASE, REF, TRADE, TRADE2];
  const offices = stations.map((stationID) => ({ stationID, officeID: OFFICE[stationID], officeFolderID: OFFICE[stationID] + 1, itemID: OFFICE[stationID] + 2 }));
  const place = Object.fromEntries(stations.map((stationID) => [OFFICE[stationID], []]));
  Object.assign(place, contents);
  const everything = () => Object.values(place).flat();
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
      return item ? { ownerID: CORP, singleton: 0, ...item } : null;
    },
    transferItem: () => ({ success: true }),
    officeByID: (corpID, officeID) => {
      const office = offices.find((entry) => entry.officeID === officeID);
      return office ? { officeID, stationID: office.stationID, solarSystemID: SYSTEM[office.stationID] } : null;
    },
    divisionFlag: () => INDUSTRY,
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
    log: { warn() {} },
  });
  const routing = routingFor(roles);
  const deliveries = createPlannerDeliveries({
    corpStock,
    centerHauls: hauls,
    centers: { of: () => ({ centers: decommissioned.map((stationID) => ({ stationID, isHQ: false, decommissioned: true })) }) },
    hubsOf: hubsFrom(roles),
    industryFlag: () => INDUSTRY,
    industryByStation: () => ({}),
    routing,
    isDatacore: (typeID) => typeID === DATACORE,
    // sale: { [stationID]: [itemID] } what surplusSales would sell now.
    // refine: { [stationID]: [itemID] } moon ore for sale that goes to the refining hub (S-5).
    reprocessItems: (corpID, stationID) => (refine[stationID] ? new Set(refine[stationID]) : null),
    saleItems: saleItems || ((corpID, stationID) => (sale[stationID] ? new Set(sale[stationID]) : null)),
    repo,
    table: "t",
    now: () => clock.t,
    log: { warn() {} },
  });
  return { clock, repo, place, hauls, deliveries };
}

const open = (w) => w.hauls.open(CORP).sort((a, b) => a.deliveryID.localeCompare(b.deliveryID));
const quantityIn = (delivery) => delivery.lines.reduce((sum, line) => sum + line.quantity, 0);

test("ore: a full load goes to the nearest refining hub, not to the HQ; ore at a refining hub stays", () => {
  const w = world({
    roles: { refining: [REF] },
    contents: { [OFFICE[BASE]]: [stack(1, VELDSPAR, 1000)], [OFFICE[REF]]: [stack(2, VELDSPAR, 5000)] },
  });
  w.deliveries.sync(CORP, { jobs: [] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1, "nothing from the refining hub");
  assert.equal(delivery.fromOfficeID, OFFICE[BASE]);
  assert.equal(delivery.toOfficeID, OFFICE[REF]);
  assert.equal(delivery.kind, "ore");
  assert.equal(delivery.reason, "full load");
  // Even a week later the hub's ore is not sent away (no leftover either).
  w.clock.t = START + 7 * STACK_WAIT_MS;
  w.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(w).map((entry) => entry.fromOfficeID), [OFFICE[BASE]]);
});

test("ore: a leftover goes to the refining hub after 48 hours; a decommissioned office's ore too", () => {
  const w = world({ roles: { refining: [REF] }, contents: { [OFFICE[BASE]]: [stack(1, VELDSPAR, 100)] } });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 0);
  w.clock.t = START + STACK_WAIT_MS;
  w.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(w).map((entry) => [entry.priority, entry.toOfficeID, entry.reason]), [["leftover", OFFICE[REF], "waited 48 h"]]);
  const gone = world({ roles: { refining: [REF] }, decommissioned: [BASE], contents: { [OFFICE[BASE]]: [stack(1, VELDSPAR, 100), stack(3, TRIT, 100)] } });
  gone.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(gone).map((entry) => [entry.kind, entry.toOfficeID, entry.reason]).sort(),
    [["minerals", OFFICE[HQ], "center decommissioned"], ["ore", OFFICE[REF], "center decommissioned"]]);
});

test("no refining or trade hub: ore, minerals and surplus go to the HQ as before", () => {
  const w = world({ contents: { [OFFICE[BASE]]: [stack(1, VELDSPAR, 1000), stack(2, TRIT, 10000)], [OFFICE[REF]]: [stack(3, VELDSPAR, 1000)] } });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(w).map((entry) => [entry.fromOfficeID, entry.toOfficeID, entry.kind, entry.reason]),
    [[OFFICE[BASE], OFFICE[HQ], "ore", "full load"], [OFFICE[BASE], OFFICE[HQ], "minerals", "full load"], [OFFICE[REF], OFFICE[HQ], "ore", "full load"]]);
});

test("salvage and datacores at a base go to the manufacturing and research hubs", () => {
  const w = world({
    roles: { manufacturing: [HQ, REF], research: [TRADE] },
    contents: { [OFFICE[BASE]]: [stack(1, SALVAGE, 10000, { flagID: 117 }), stack(2, DATACORE, 1000, { flagID: 117 })] },
  });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(w).map((entry) => [entry.kind, entry.toOfficeID]).sort(), [["items", OFFICE[TRADE]], ["salvage", OFFICE[HQ]]]);
});

test("surplus: what surplusSales would sell moves to the trade hub, one delivery per source office and kind, reason for sale", () => {
  const w = world({
    roles: { trade: [TRADE] },
    sale: { [BASE]: [1, 2, 3], [HQ]: [8], [TRADE]: [9] },
    contents: {
      [OFFICE[BASE]]: [stack(1, VELDSPAR, 400), stack(2, VELDSPAR, 700), stack(3, TRIT, 10000), stack(4, VELDSPAR, 50)],
      [OFFICE[HQ]]: [stack(8, TRIT, 10000), stack(7, TRIT, 10000)],
      [OFFICE[TRADE]]: [stack(9, TRIT, 10000)],
    },
  });
  w.deliveries.sync(CORP, { jobs: [] });
  const found = open(w).map((entry) => [entry.fromOfficeID, entry.toOfficeID, entry.kind, entry.reason, quantityIn(entry)]);
  // The 1100 ore of stacks 1 and 2 make one delivery (not per item), a full 1000 of it now; stack 4 is not surplus.
  assert.deepEqual(found.sort(), [
    [OFFICE[BASE], OFFICE[TRADE], "minerals", "for sale", 10000],
    [OFFICE[BASE], OFFICE[TRADE], "ore", "for sale", 1000],
    [OFFICE[HQ], OFFICE[TRADE], "minerals", "for sale", 10000],
  ].sort());
  // Not again while they are open; nothing from the trade hub itself.
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 3);
});

test("surplus: a small surplus waits 48 hours, as a leftover; the HQ keeps its own stock when it is a trade hub", () => {
  const w = world({ roles: { trade: [TRADE] }, sale: { [BASE]: [1] }, contents: { [OFFICE[BASE]]: [stack(1, TRIT, 100)] } });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(w).length, 0);
  w.clock.t = START + STACK_WAIT_MS;
  w.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(w).map((entry) => [entry.priority, entry.toOfficeID]), [["leftover", OFFICE[TRADE]]]);
  const hq = world({ roles: { trade: [HQ, TRADE] }, sale: { [HQ]: [8] }, contents: { [OFFICE[HQ]]: [stack(8, TRIT, 10000)] } });
  hq.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(hq).length, 0);
});

test("begin(): ore at a refining hub is not pulled to the HQ for a plan", () => {
  const w = world({ roles: { refining: [REF] }, contents: { [OFFICE[REF]]: [stack(2, VELDSPAR, 5000)], [OFFICE[BASE]]: [stack(1, VELDSPAR, 100)] } });
  const remote = w.deliveries.begin(CORP);
  assert.equal(remote.has(VELDSPAR), true, "the base's ore is still offered");
  assert.equal(remote.cover(VELDSPAR, 10000, "x").parts.every((part) => part.stationID !== REF), true);
});

test("a refining hub alone: a waiting batch at the HQ gets its minerals from the hub, urgent", () => {
  const w = world({ roles: { refining: [REF] }, contents: { [OFFICE[REF]]: [stack(2, TRIT, 2000)] } });
  const job = { key: "g/1#0", name: "Plate", status: "waiting", stationID: HQ, inputs: [{ typeID: TRIT, quantity: 1500 }], waitingFor: [{ typeID: TRIT, short: 1500 }] };
  w.deliveries.sync(CORP, { jobs: [job] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.deepEqual([delivery.priority, delivery.fromOfficeID, delivery.toOfficeID, delivery.division], ["urgent", OFFICE[REF], OFFICE[HQ], "industry"]);
});

// ---- reprocessing at the refining hub ----

function reprocessWorld({ hubs }) {
  const repo = memRepo();
  const reservations = createReservations({ repo });
  const divisions = createDivisions({ getCorporationRecord: () => ({ corporationID: CORP, ceoID: 1, stationID: HQ }) });
  // Ore in each office's Industry division, keyed by the office's location.
  const items = {
    21: { itemID: 21, typeID: VELDSPAR, categoryID: 25, quantity: 1000, ownerID: CORP, locationID: OFFICE[REF], flagID: INDUSTRY },
    22: { itemID: 22, typeID: VELDSPAR, categoryID: 25, quantity: 300, ownerID: CORP, locationID: OFFICE[HQ], flagID: INDUSTRY },
  };
  const sessionsAt = [];
  const calls = [];
  const reprocessing = {
    buildReprocessingQuotesForItems: (session, itemIDs) => ({
      success: true,
      data: { quotesByItemID: new Map(itemIDs.map((id) => [id, { itemID: id, portions: items[id].quantity / 100, recoverables: [{ typeID: TRIT, client: items[id].quantity * 4 }] }])) },
    }),
    reprocessItems: async (session, options) => {
      calls.push({ station: session.stationID, ...options });
      let id = 100;
      for (const itemID of options.itemIDs) {
        const gone = items[itemID];
        delete items[itemID];
        while (items[id]) id += 1;
        items[id] = { itemID: id, typeID: TRIT, categoryID: 4, quantity: gone.quantity * 4, ownerID: CORP, locationID: options.fromLocationID, flagID: INDUSTRY };
      }
      return { success: true, data: { processedItemIDs: options.itemIDs } };
    },
  };
  const reprocessor = createReprocessForJobs({
    reprocessing: () => reprocessing,
    listItems: (ownerID, locationID, flagID) => Object.values(items).filter((item) => item.locationID === locationID && item.flagID === flagID),
    findItem: (itemID) => items[itemID] || null,
    isMineral: (typeID) => typeID === TRIT,
    repo,
  });
  const board = { jobs: [{ key: "g1/600#0", status: "waiting", reason: "inputs short", blueprint: { itemID: 801 }, waitingFor: [{ typeID: TRIT, short: 1500 }] }], claimed: [], blueprints: [] };
  const industry = {
    resolveFacilityLocations: (facilityID, ownerID) => [INDUSTRY].map((flagID) => ({ itemID: OFFICE[facilityID], flagID, ownerID })),
    getBlueprintState: () => ({ jobID: null }),
    getJobByID: () => null,
  };
  const worker = createIndustryWorker({
    planning: { refresh() {}, getBoard: () => board, claimJob: () => ({ success: false }) },
    reservations,
    divisions,
    standIn: {
      available: true,
      rolesFor: () => 7n,
      sessionFor: (characterID, options) => {
        const stationID = options.stationID || HQ;
        sessionsAt.push(stationID);
        return { success: true, data: { session: { characterID, corporationID: CORP, stationID }, station: { stationID } } };
      },
    },
    readMembers: () => [{ memberID: 2129000114, name: "Ind", career: "industrialist", skills: {} }],
    staticData: { getType: (typeID) => ({ typeID, name: `Type ${typeID}`, categoryID: 17 }), getBlueprintForProduct: () => null },
    industry: () => industry,
    facility: () => ({ activities: { 1: {} } }),
    hqStationOf: () => HQ,
    reprocessor,
    refiningHubs: hubs ? () => hubs.map((id) => hubRow(id, id === HQ)) : null,
    log: { warn() {} },
  });
  return { worker, items, calls, sessionsAt, reprocessor, repo };
}

test("reprocessing runs at the refining hub that holds the ore, the stand-in docked there, and the minerals land there", async () => {
  const w = reprocessWorld({ hubs: [HQ, REF] });
  await w.worker.tick(CORP);
  // The HQ's 300 ore (1200 Trit) cannot cover 1500, so the hub's stack goes.
  assert.deepEqual(w.calls, [{ station: REF, itemIDs: [21], fromLocationID: OFFICE[REF] }]);
  assert.equal(w.sessionsAt.includes(REF), true);
  const minerals = Object.values(w.items).filter((item) => item.typeID === TRIT);
  assert.deepEqual(minerals.map((item) => [item.locationID, item.quantity]), [[OFFICE[REF], 4000]]);
  assert.equal(w.worker.stats().reprocessed, 1);
  assert.equal(w.reprocessor.pending(CORP), null);
});

test("reprocessing: the HQ goes first when it is a hub and its ore covers the batch", async () => {
  const w = reprocessWorld({ hubs: [HQ, REF] });
  w.items[22].quantity = 500; // 2000 Trit
  await w.worker.tick(CORP);
  assert.deepEqual(w.calls, [{ station: HQ, itemIDs: [22], fromLocationID: OFFICE[HQ] }]);
});

test("reprocessing without refining hubs is at the HQ as before; a saved intent resumes at its hub", async () => {
  const plain = reprocessWorld({ hubs: null });
  plain.items[22].quantity = 500;
  await plain.worker.tick(CORP);
  assert.deepEqual(plain.calls, [{ station: HQ, itemIDs: [22], fromLocationID: OFFICE[HQ] }]);
  assert.equal(plain.repo.rows[`/reprocessing/${CORP}`], undefined, "cleared when done");
  const resumed = reprocessWorld({ hubs: [REF] });
  resumed.repo.write("t", `/reprocessing/${CORP}`, { forJob: "x", memberID: 2129000114, itemIDs: [21], locationID: OFFICE[REF], stationID: REF });
  await resumed.worker.tick(CORP);
  assert.deepEqual(resumed.calls, [{ station: REF, itemIDs: [21], fromLocationID: OFFICE[REF] }]);
});

// ---- the trade hub ----

function market({ bids }) {
  const calls = { daemon: [], sells: [], sessions: [], range: [] };
  const realMarket = createRealMarket({
    marketDaemon: {
      call: async (method, params) => {
        calls.daemon.push([method, params]);
        if (method === "GetOrders") return { buys: bids[params.region_id] || [], sells: [], region_id: params.region_id, type_id: params.type_id };
        return { type_id: params.type_id, rows: [{ day: "2026-11-01", low_price: 1, avg_price: 2 }] };
      },
    },
    topology: { isBidOrderInRange: (row, stationID) => { calls.range.push(stationID); return true; } },
    getStationByID: (id) => ({ stationID: id, solarSystemID: SYSTEM[id], regionID: id === HQ ? 1 : id === TRADE ? 2 : 3 }),
    catalogPrice: () => 7,
  });
  const standIn = {
    rolesFor: () => 1n,
    sessionFor: (characterID, options) => {
      calls.sessions.push(options.stationID || 0);
      return { success: true, data: { session: { charid: characterID, stationID: options.stationID || HQ } } };
    },
  };
  const trader = createTrader({
    realMarket,
    standIn,
    marketProxy: () => ({ Handle_PlaceMultiSellOrder: async (args) => { calls.sells.push(args[0][0]); return true; } }),
    taxRateFor: () => 0,
    pickTrader: () => ({ memberID: 2129000109 }),
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ }),
    traderRole: 1n,
  });
  return { trader, calls, realMarket };
}
const bid = (price, extra = {}) => ({ bid: true, order_id: String(price), price, vol_remaining: 100000, min_volume: 1, range_value: 32767, type_id: TRIT, station_id: 1, solar_system_id: 1, ...extra });

test("the trader quotes and sells at the station it is given: docked there, that hub's market", async () => {
  const { trader, calls } = market({ bids: { 1: [bid(10)], 2: [bid(30)] } });
  const quoted = await trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 10, stationID: TRADE });
  assert.deepEqual([quoted.ok, quoted.price, quoted.stationID], [true, 30, TRADE]);
  assert.deepEqual(calls.daemon[0], ["GetOrders", { region_id: 2, type_id: TRIT }]);
  assert.equal(calls.range[0], TRADE);
  const sold = await trader.sell({ corporationID: CORP, traderID: 2129000109, itemID: 5, typeID: TRIT, quantity: 10, price: 30, flagID: INDUSTRY, stationID: TRADE });
  assert.equal(sold.success, true);
  assert.deepEqual(calls.sessions, [TRADE]);
  assert.equal(calls.sells[0].stationID, TRADE);
  // Without a station it is the HQ, as before.
  const home = await trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 10 });
  assert.deepEqual([home.price, home.stationID], [10, undefined]);
  await trader.sell({ corporationID: CORP, traderID: 2129000109, itemID: 5, typeID: TRIT, quantity: 10, price: 10, flagID: INDUSTRY });
  assert.equal(calls.sessions[1], 0);
  assert.equal(calls.sells[1].stationID, HQ);
});

function salesWorld({ hubs, stock, bids }) {
  const wallet = { balance: 0 };
  const items = new Map(Object.entries(stock).flatMap(([station, list]) => list.map((item) => [item.itemID, { ...item, station: Number(station) }])));
  const quotes = [];
  const sells = [];
  const trader = {
    quote: async (request) => {
      quotes.push(request);
      const price = (bids[request.stationID || HQ] || {})[request.typeID];
      return price ? { ok: true, price, quantity: request.quantity, value: price * request.quantity, taxRate: 0, traderID: 7, stationID: request.stationID } : { ok: false, reason: "NO_BUYER" };
    },
    sell: async (request) => {
      sells.push(request);
      const item = items.get(request.itemID);
      item.quantity -= request.quantity;
      wallet.balance += request.quantity * request.price;
      return { success: true };
    },
  };
  const repo = memRepo();
  repo.write("t", `/walletFloor/${CORP}`, { floor: 1_000_000 });
  const sales = createSurplusSales({
    getCorporationRecord: () => ({ corporationID: CORP, ceoID: 1, stationID: HQ }),
    corpWallet: { getBalance: () => wallet.balance },
    trader,
    industryFlag: () => INDUSTRY,
    itemStore: () => ({ findItemById: (itemID) => items.get(itemID) || null }),
    listIndustryStacks: (corpID, stationID = 0) => [...items.values()].filter((item) => item.station === (stationID || HQ)),
    getBoard: () => ({ jobs: [], minerals: [] }),
    isMineral: (typeID) => typeID === TRIT,
    tradeHubs: hubs ? () => hubs.map((id) => hubRow(id, id === HQ)) : null,
    repo,
    table: "t",
    now: () => START,
  });
  return { sales, quotes, sells, items, wallet };
}
const tritStack = (itemID, quantity) => ({ itemID, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity });

test("below the floor the corp sells from the trade hub's office, at that station", async () => {
  const w = salesWorld({ hubs: [TRADE], stock: { [HQ]: [tritStack(1, 500)], [TRADE]: [tritStack(2, 500)] }, bids: { [TRADE]: { [TRIT]: 5 } } });
  await w.sales.tick(CORP);
  assert.deepEqual(w.sells.map((sell) => [sell.itemID, sell.stationID]), [[2, TRADE]]);
  assert.deepEqual(w.quotes.map((quote) => quote.stationID), [TRADE]);
  // The HQ's stock is for the planner to move, and says what it would move.
  assert.deepEqual(w.sales.surplusAt(CORP, [tritStack(1, 500)]).map((line) => line.itemID), [1]);
});

test("several trade hubs: a type held at both sells first at the hub with the best net quote, ties to the hub order", async () => {
  const better = salesWorld({ hubs: [TRADE, TRADE2], stock: { [TRADE]: [tritStack(1, 400)], [TRADE2]: [tritStack(2, 400)] }, bids: { [TRADE]: { [TRIT]: 5 }, [TRADE2]: { [TRIT]: 8 } } });
  await better.sales.tick(CORP);
  assert.deepEqual(better.sells.map((sell) => [sell.itemID, sell.stationID]), [[2, TRADE2], [1, TRADE]], "the better quote first");
  const tie = salesWorld({ hubs: [TRADE, TRADE2], stock: { [TRADE]: [tritStack(1, 400)], [TRADE2]: [tritStack(2, 400)] }, bids: { [TRADE]: { [TRIT]: 5 }, [TRADE2]: { [TRIT]: 5 } } });
  await tie.sales.tick(CORP);
  assert.equal(tie.sells[0].stationID, TRADE, "equal quotes: the hub nearer the HQ, first in order");
});

test("with no trade hub away from the HQ the trader sells from the HQ with no station, as before", async () => {
  for (const hubs of [null, [HQ]]) {
    const w = salesWorld({ hubs, stock: { [HQ]: [tritStack(1, 500)] }, bids: { [HQ]: { [TRIT]: 5 } } });
    await w.sales.tick(CORP);
    assert.deepEqual(w.sells.map((sell) => Object.keys(sell).includes("stationID")), [false]);
    assert.deepEqual(w.quotes.map((quote) => Object.keys(quote).includes("stationID")), [false]);
  }
});

test("idle ore is priced at the trade hub nearest the member's base, else at the home station", async () => {
  const asked = [];
  const realMarket = { unitValue: async (typeID, stationID) => { asked.push(stationID); return { price: 4, source: "bid" }; } };
  const routing = routingFor({ trade: [TRADE, TRADE2] });
  const withHub = createIdleOreMarket({ realMarket, tradeStationFor: (corporationID, home) => (routing.hasRemote(corporationID, "trade") ? routing.ordered(corporationID, "trade", home)[0].stationID : 0) });
  const priced = await withHub.price({ homeStationID: BASE, corporationID: CORP, ore: [{ typeID: VELDSPAR, quantity: 10 }] });
  assert.deepEqual(asked, [TRADE]);
  assert.equal(priced.data.sales[0].stationID, TRADE);
  asked.length = 0;
  const none = routingFor({});
  const plain = createIdleOreMarket({ realMarket, tradeStationFor: (corporationID, home) => (none.hasRemote(corporationID, "trade") ? 1 : 0) });
  await plain.price({ homeStationID: BASE, corporationID: CORP, ore: [{ typeID: VELDSPAR, quantity: 10 }] });
  await createIdleOreMarket({ realMarket }).price({ homeStationID: BASE, ore: [{ typeID: VELDSPAR, quantity: 10 }] });
  assert.deepEqual(asked, [BASE, BASE]);
});

// ---- sale jobs built away from the trade hub ----

const moduleStack = (itemID, quantity) => ({ itemID, typeID: MODULE, categoryID: 7, ownerID: CORP, quantity });

test("a sale job built at the HQ while a trade hub exists: held, moved to the trade hub for sale, and sold there", async () => {
  const w = salesWorld({ hubs: [TRADE], stock: { [HQ]: [moduleStack(31, 30)] }, bids: { [TRADE]: { [MODULE]: 1000 }, [HQ]: { [MODULE]: 1000 } } });
  const sold = await w.sales.sellProducts({ corporationID: CORP, key: "job:900", typeID: MODULE, quantity: 30, stacks: [moduleStack(31, 30)], stationID: 0 });
  assert.equal(sold, null, "not sold at the HQ");
  assert.deepEqual([w.quotes.length, w.sells.length], [0, 0]);
  assert.deepEqual([...w.sales.heldItems(CORP, HQ, [stack(31, MODULE, 30), stack(32, TRIT, 50)])], [[31, 30]]);
  assert.equal(w.sales.heldItems(CORP, TRADE, [stack(31, MODULE, 30)]).size, 0);

  // The planner moves the held units from the HQ to the trade hub: a normal full load, reason for sale.
  const planner = world({
    roles: { trade: [TRADE] },
    contents: { [OFFICE[HQ]]: [stack(31, MODULE, 30, { flagID: 117 })] },
    saleItems: (corpID, stationID, stacks) => w.sales.heldItems(corpID, stationID, stacks),
  });
  planner.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(planner).map((entry) => [entry.priority, entry.fromOfficeID, entry.toOfficeID, entry.kind, entry.reason, quantityIn(entry)]),
    [["normal", OFFICE[HQ], OFFICE[TRADE], "items", "for sale", 20]]);
  planner.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(planner).length, 1, "one per source office and kind");

  // Nothing at the hub yet: nothing sold.
  await w.sales.tick(CORP);
  assert.equal(w.sells.length, 0);
  // 20 arrive at the hub: sold there; 10 still held at the HQ.
  w.items.get(31).quantity = 10;
  w.items.set(41, { ...moduleStack(41, 20), station: TRADE });
  await w.sales.tick(CORP);
  assert.deepEqual(w.sells.map((sell) => [sell.itemID, sell.quantity, sell.stationID]), [[41, 20, TRADE]]);
  assert.deepEqual([...w.sales.heldItems(CORP, HQ, [stack(31, MODULE, 10)])], [[31, 10]]);
  // The rest arrives: sold, and the hold is done.
  w.items.get(31).station = TRADE;
  await w.sales.tick(CORP);
  assert.deepEqual(w.sells.map((sell) => [sell.itemID, sell.quantity, sell.stationID]), [[41, 20, TRADE], [31, 10, TRADE]]);
  assert.equal(w.sales.heldItems(CORP, HQ, [stack(31, MODULE, 10)]).size, 0);
  await w.sales.tick(CORP);
  assert.equal(w.sells.length, 2);
});

test("a sale job with no trade hub away from the HQ, or built at a trade hub, sells at once as before", async () => {
  for (const hubs of [null, [HQ], [HQ, TRADE]]) {
    const w = salesWorld({ hubs, stock: { [HQ]: [moduleStack(31, 30)] }, bids: { [HQ]: { [MODULE]: 1000 } } });
    const stacks = hubs && hubs.length > 1 ? [{ ...moduleStack(31, 30), stationID: HQ }] : [moduleStack(31, 30)];
    const sold = await w.sales.sellProducts({ corporationID: CORP, key: "job:900", typeID: MODULE, quantity: 30, stacks, stationID: 0 });
    assert.equal(sold, 30000);
    assert.deepEqual(w.sells.map((sell) => [sell.itemID, sell.quantity]), [[31, 30]]);
    assert.equal(w.sales.heldItems(CORP, HQ, [stack(31, MODULE, 30)]).size, 0);
  }
});

test("moon ore for sale at the HQ is hauled to the refining hub; other HQ ore stays (S-5)", () => {
  const MOON = 9000001;
  const contents = { [OFFICE[HQ]]: [stack(1, MOON, 1000), stack(2, VELDSPAR, 1000)] };
  const w = world({ roles: { refining: [REF] }, contents, refine: { [HQ]: [1] } });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(w).map((entry) => [entry.fromOfficeID, entry.toOfficeID, entry.kind, entry.lines.map((line) => line.itemID)]),
    [[OFFICE[HQ], OFFICE[REF], "ore", [1]]], "only the moon ore, to the refining hub");
  const none = world({ roles: { refining: [REF] }, contents });
  none.deliveries.sync(CORP, { jobs: [] });
  assert.equal(open(none).length, 0, "the HQ keeps its ore when nothing is for sale");
});

test("moon ore for sale at a base is hauled to the refining hub, not held back as surplus", () => {
  const w = world({ roles: { refining: [REF] }, contents: { [OFFICE[BASE]]: [stack(1, 9000001, 1000)] }, refine: { [BASE]: [1] } });
  w.deliveries.sync(CORP, { jobs: [] });
  assert.deepEqual(open(w).map((entry) => [entry.fromOfficeID, entry.toOfficeID, entry.kind]), [[OFFICE[BASE], OFFICE[REF], "ore"]]);
});
