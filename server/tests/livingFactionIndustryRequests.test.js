"use strict";

// The Industry tab's Requests view: every open request a faction's economy has
// raised, and who is carrying it. These fixtures are literals -- the projection
// takes its state and catalog explicitly -- so nothing here reads reference data
// or a database.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const inspector = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingEconomyInspector",
));
const requestsView = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingFactionIndustryRequests",
));

const NOW = 1_787_600_000_000;
const HOUR = 3_600_000;
const CALDARI = 500001;
const MINMATAR = 500002;
const CAL_INDUSTRY = 98190102;
const CAL_MINING = 98190101;
const MIN_INDUSTRY = 98190202;
const OUTSIDER = 1000075;

const FACTION_NAMES = new Map([
  [500001, "Caldari State"], [500002, "Minmatar Republic"],
  [500003, "Amarr Empire"], [500004, "Gallente Federation"],
  [500010, "Guristas Pirates"], [500011, "Angel Cartel"],
  [500012, "Blood Raider Covenant"], [500019, "Sansha's Nation"],
  [500020, "Serpentis"],
]);

function affiliation(corporationID, factionID, name) {
  return {
    corporationID,
    corporationName: name || `Corporation ${corporationID}`,
    factionID,
    factionName: FACTION_NAMES.get(factionID),
    raceID: 1,
    source: "fixture-corporations-table",
  };
}

function station(stationID, corporationID, factionID = CALDARI) {
  return {
    stationID,
    systemID: 30_000_000 + stationID,
    corporationID,
    factionID,
    name: `Station ${stationID}`,
    hubTier: "local",
    production: { manufacturing: {} },
  };
}

const GOODS = [
  { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4 },
  { typeID: 35, name: "Pyerite", category: "low_mineral", priceAnchor: 8 },
  { typeID: 36, name: "Mexallon", category: "low_mineral", priceAnchor: 40 },
  { typeID: 587, name: "Rifter", category: "frigate", priceAnchor: 400_000 },
  { typeID: 2046, name: "Light Missile Launcher", category: "module", priceAnchor: 9_000 },
  { typeID: 1230, name: "Veldspar", category: "ore", priceAnchor: 10 },
];

function catalogOf(stations) {
  const byStation = new Map(stations.map(row => [row.stationID, row]));
  const byGood = new Map(GOODS.map(row => [row.typeID, row]));
  return {
    STATIONS: stations,
    GOODS,
    CATEGORY: {
      LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral",
      ICE_PRODUCT: "ice_product", ORE: "ore", SALVAGE: "salvage", SCRAP: "scrap",
    },
    getStation: stationID => byStation.get(Number(stationID)) || null,
    getGood: typeID => byGood.get(Number(typeID)) || null,
    getTargetQuantity: () => 0,
  };
}

function industryOf() {
  return {
    BLUEPRINT_TARGET_ME: 8,
    BLUEPRINT_TARGET_TE: 16,
    getStationCorporationID: row => Number(row && row.corporationID) || 0,
    getStatus: state => ({
      activeJobs: Object.values(state.industryJobs || {}).filter(inspector.isActiveIndustryJob).length,
      jobsCompleted: 0,
      outputUnitsProduced: 0,
      inputUnitsConsumed: 0,
      workforce: inspector.summarizeIndustryWorkforce(state),
      blueprints: inspector.summarizeIndustryBlueprints(state),
    }),
  };
}

const AFFILIATIONS = new Map([
  [CAL_INDUSTRY, affiliation(CAL_INDUSTRY, CALDARI, "Caldari Industrial Company")],
  [CAL_MINING, affiliation(CAL_MINING, CALDARI, "Caldari Mining Company")],
  [MIN_INDUSTRY, affiliation(MIN_INDUSTRY, MINMATAR, "Minmatar Industrial Company")],
]);

function depsOf(state, overrides = {}) {
  const stations = overrides.stations || [
    station(6001, CAL_INDUSTRY, CALDARI),
    station(6002, CAL_MINING, CALDARI),
    station(6101, MIN_INDUSTRY, MINMATAR),
  ];
  return {
    state: {
      industryJobs: {}, miningDeposits: {}, replacementDemands: {},
      industryBlueprints: {}, industryPilots: {}, metrics: {},
      ...state,
    },
    catalog: catalogOf(stations),
    industry: industryOf(),
    factionStock: {
      state: "available", revision: 7, balances: [], aggregateBalances: [],
      custody: [], hulls: [], receipts: [], deployments: [], baseLosses: [], marketIntakes: [],
    },
    sourceRevisions: { economy: 11, factionStock: 7, population: 13, facilities: 9 },
    stockCacheStatus: { ready: true, rows: 0, catalogKeys: 0 },
    resolveCorporationAffiliation: overrides.resolveCorporationAffiliation ||
      (corporationID => AFFILIATIONS.get(Number(corporationID)) || null),
    requestSources: overrides.requestSources,
    enabled: true,
  };
}

function select(deps, options = {}) {
  return inspector.getIndustryProjection(deps, { nowMs: NOW, ...options });
}

function requestsFor(deps, factionID, options = {}) {
  const projection = select(deps, { factionID, ...options });
  return projection.detail.requests;
}

function byID(block) {
  return new Map(block.rows.map(row => [row.requestID, row]));
}

test("stock-plan inputs preserve reserve class separately from ordinary stock", () => {
  const stockInputRows = ["reserve", "stock"].map(demandClass => ({
    demandID: demandClass, demandClass, corporationID: CAL_INDUSTRY,
    stationID: 6001, typeID: 34, remainingQuantity: 200_000, missingQuantity: 200_000,
    supplyStatus: "blocked_inputs", blockingReason: "PIRATE_RESERVE_BELOW_TARGET",
  }));
  const rows = byID(requestsFor(depsOf({}, { requestSources: { stockInputRows } }), CALDARI));
  assert.equal(rows.get("stock:reserve").requestClass, "reserve");
  assert.equal(rows.get("stock:stock").requestClass, "stock");
});

// One faction (Caldari) with every request type in it, and one Minmatar demand
// beside it to prove scoping.
function fullState() {
  return {
    industryJobs: {
      "IJ-1": {
        jobID: "IJ-1", status: "running", activity: "manufacturing",
        corporationID: CAL_INDUSTRY, stationID: 6001, systemID: 30006001,
        productTypeID: 587, productTypeName: "Rifter", productQuantity: 1,
        pilotID: "P-1", pilotName: "Anen Osobnyk", createdAtMs: NOW - HOUR,
        endsAtMs: NOW + 600_000,
      },
    },
    replacementDemands: {
      "RD-1": {
        demandID: "RD-1", status: "pending", corporationID: CAL_MINING, stationID: 6002,
        systemID: 30006002, shipTypeID: 587, shipName: "Rifter", createdAtMs: NOW - 3 * HOUR,
        fulfilledQuantities: { 2046: 1 },
        requirements: [
          {
            typeID: 587, quantity: 1, kind: "hull",
            supply: {
              supplyStatus: "in_production", blockingReason: "AWAITING_INDUSTRY_COMPLETION",
              producerStationID: 6001, inputRequirements: [],
            },
          },
          {
            typeID: 2046, quantity: 3, kind: "module",
            supply: {
              supplyStatus: "blocked_inputs", blockingReason: "PRODUCTION_INPUT_STOCK_EXHAUSTED",
              blockedInputsSinceMs: NOW - 2 * HOUR, producerStationID: 6001,
              inputRequirements: [
                {
                  typeID: 34, typeName: "Tritanium", requiredQuantity: 500,
                  availableQuantity: 100, routableQuantity: 600, missingQuantity: 400,
                },
                {
                  typeID: 35, typeName: "Pyerite", requiredQuantity: 300,
                  availableQuantity: 0, routableQuantity: 50, missingQuantity: 300,
                },
                {
                  typeID: 36, typeName: "Mexallon", requiredQuantity: 10,
                  availableQuantity: 10, routableQuantity: 0, missingQuantity: 0,
                },
              ],
            },
          },
        ],
      },
      "RD-DONE": {
        demandID: "RD-DONE", status: "fulfilled", corporationID: CAL_MINING, stationID: 6002,
        createdAtMs: NOW - 9 * HOUR,
        requirements: [{ typeID: 587, quantity: 1, kind: "hull", supply: {} }],
        fulfilledQuantities: { 587: 1 },
      },
      "RD-MIN": {
        demandID: "RD-MIN", status: "pending", corporationID: MIN_INDUSTRY, stationID: 6101,
        systemID: 30006101, shipTypeID: 587, shipName: "Rifter", createdAtMs: NOW - HOUR,
        requirements: [{ typeID: 587, quantity: 2, kind: "hull", supply: { supplyStatus: "awaiting_freight", blockingReason: "AWAITING_HAULER_DELIVERY" } }],
      },
    },
    campaignDemands: {
      "CD-1": {
        demandID: "CD-1", status: "pending", stationID: 6001, systemID: 30006001,
        createdAtMs: NOW - 4 * HOUR,
        requirements: [{ typeID: 2046, quantity: 5, kind: "module",
          supply: { supplyStatus: "awaiting_production", blockingReason: "AWAITING_DEMAND_DRIVEN_INDUSTRY" } }],
      },
    },
    miningDemands: {
      // Claimed, and the mission has a miner flying it.
      "98190101:1230": {
        demandID: "98190101:1230", status: "open", corporationID: CAL_MINING, stationID: 6001,
        systemID: 30006001, factionID: CALDARI, resourceFamily: "ore", oreTypeID: 1230,
        oreTypeName: "1230", mineralTypeID: 35, mineralTypeName: "Pyerite",
        requestedUnits: 4_000, reason: "manufacturing-material-requirement",
        blockedSinceMs: NOW - 2 * HOUR, raisedAtMs: NOW - 90 * 60_000, missionID: "MM-1",
      },
      // Claimed by a mission that has no flight yet.
      "98190101:1231": {
        demandID: "98190101:1231", status: "open", corporationID: CAL_MINING, stationID: 6002,
        factionID: CALDARI, resourceFamily: "ice", oreTypeID: 1231, oreTypeName: "White Glaze",
        requestedUnits: 900, reason: "corporation-stock-for-future-resale",
        raisedAtMs: NOW - HOUR, missionID: "MM-2",
      },
      // Nothing has claimed this one.
      "98190101:1232": {
        demandID: "98190101:1232", status: "open", corporationID: CAL_MINING, stationID: 6002,
        factionID: CALDARI, resourceFamily: "ore", oreTypeID: 1232, oreTypeName: "1232",
        requestedUnits: 500, raisedAtMs: NOW - 30 * 60_000, missionID: null,
      },
      "98190101:1233": {
        demandID: "98190101:1233", status: "closed", corporationID: CAL_MINING, stationID: 6002,
        factionID: CALDARI, oreTypeID: 1233, requestedUnits: 5, raisedAtMs: NOW - 5 * HOUR,
      },
    },
    jobs: {
      "LEF-1": {
        jobID: "LEF-1", kind: "outpost_freight", factionLogistics: true, factionID: CALDARI,
        corporationID: CAL_INDUSTRY, status: "in_transit", sourceStationID: 6002,
        destinationStationID: 6001, typeID: 34, typeName: "Tritanium", quantity: 250,
        assignedFlightID: "flight-9", createdAtMs: NOW - 20 * 60_000,
      },
      "LEF-DONE": {
        jobID: "LEF-DONE", kind: "outpost_freight", factionLogistics: true, factionID: CALDARI,
        corporationID: CAL_INDUSTRY, status: "delivered", sourceStationID: 6002,
        destinationStationID: 6001, typeID: 34, quantity: 999, assignedFlightID: "flight-1",
      },
    },
    procurement: {
      orders: {
        1: {
          orderID: "1", corporationID: CAL_INDUSTRY, stationID: 6001, systemID: 30006001,
          typeID: 16272, typeName: "Heavy Water", price: 949.93, enteredQuantity: 9_600,
          remainingQuantity: 9_000, filledQuantity: 600, state: "open", createdAtMs: NOW - 8 * HOUR,
        },
        2: {
          orderID: "2", corporationID: CAL_INDUSTRY, stationID: 6001, typeID: 34,
          enteredQuantity: 10, remainingQuantity: 0, state: "filled", createdAtMs: NOW - 9 * HOUR,
        },
        // A corporation outside the nine factions.
        3: {
          orderID: "3", corporationID: OUTSIDER, stationID: 6001, typeID: 34,
          enteredQuantity: 10, remainingQuantity: 10, state: "open", createdAtMs: NOW - HOUR,
        },
      },
    },
  };
}

const MISSIONS = {
  "MM-1": { missionID: "MM-1", phase: "mining", flightID: "flight-4", systemID: 30000777, deliveredUnits: 1_500 },
  "MM-2": { missionID: "MM-2", phase: "planning", flightID: null, lastError: "NO_SUPPLIED_MINER_AND_ESCORT" },
};

test("a plain-grade fallback reaches request and assignment rows with both ore names and original units", () => {
  const state = fullState(), demand = state.miningDemands[Object.keys(state.miningDemands).find(
    key => state.miningDemands[key].missionID === "MM-1")];
  demand.oreTypeID = 46280;
  demand.oreTypeName = "Brimful Zeolites";
  demand.requestedUnits = 600;
  const gradeFallback = { fromTypeID: 46280, fromTypeName: "Brimful Zeolites", requestedUnits: 600 };
  const mission = { ...MISSIONS["MM-1"], typeID: 45490, typeName: "Zeolites", requestedUnits: 700,
    deliveredUnits: 200, gradeFallback };
  // The fallen-back flight delivers the plain grade, so its deposit names that grade.
  state.miningDeposits = { plain: { depositID: "plain", status: "delivered", custodyMode: "mission-destination",
    corporationID: demand.corporationID, requestedCorporationID: demand.corporationID,
    destinationStationID: demand.stationID, requestedTypeID: 45490,
    ore: [{ typeID: 45490, quantity: 200 }], oreUnits: 200, createdAtMs: NOW - 60_000 } };
  const block = requestsFor(depsOf(state, { requestSources: {
    getMission: id => id === "MM-1" ? mission : MISSIONS[id], miningMissionsEnabled: true,
  } }), CALDARI);
  const row = block.rows.find(row => row.requestID === `mining:${demand.demandID}`);
  assert.deepEqual(row.gradeFallback, gradeFallback);
  assert.equal(row.typeID, 45490);
  assert.equal(row.typeName, "Zeolites");
  assert.equal(row.requestedQuantity, 700);
  assert.equal(row.deliveredQuantity, 200);
  assert.equal(row.remainingQuantity, 500);
  assert.deepEqual(row.lastDelivery, { atMs: NOW - 60_000, units: 200 }, "the plain-grade delivery is this row's");
  assert.deepEqual(row.assignment.items[0].gradeFallback, gradeFallback);
  assert.equal(row.assignment.items[0].oreTypeID, 45490);
  assert.equal(row.assignment.items[0].oreTypeName, "Zeolites");
  assert.equal(row.assignment.items[0].requestedUnits, 700);
  assert.equal(demand.oreTypeID, 46280, "the source demand retains its original identity");
  assert.equal(demand.requestedUnits, 600);
});

function fullDeps(extra = {}) {
  return depsOf(fullState(), {
    requestSources: {
      stockInputRows: [
        {
          demandID: "stock:6001:587:35", parentDemandID: "stock:6001:587", corporationID: CAL_INDUSTRY,
          stationID: 6001, systemID: 30006001, typeID: 35, remainingQuantity: 200, missingQuantity: 150,
          inboundQuantity: 0, routableQuantity: 0, demandKind: "production_input", demandClass: "stock",
          outputTypeID: 587, demandCreatedAtMs: NOW - 5 * HOUR, supplyStatus: "blocked_inputs",
          blockingReason: "PRODUCTION_INPUT_STOCK_EXHAUSTED", blockedInputsSinceMs: NOW - 4 * HOUR,
        },
        {
          demandID: "stock:6001:587:34", parentDemandID: "stock:6001:587", corporationID: CAL_INDUSTRY,
          stationID: 6001, systemID: 30006001, typeID: 34, remainingQuantity: 300, missingQuantity: 300,
          inboundQuantity: 250, routableQuantity: 900, demandKind: "production_input",
          demandClass: "stock", outputTypeID: 587, demandCreatedAtMs: NOW - 5 * HOUR,
          supplyStatus: "awaiting_inputs", blockingReason: "AWAITING_PRODUCTION_INPUT_FREIGHT",
          blockedInputsSinceMs: 0,
        },
      ],
      miningMissionsEnabled: true,
      getMission: missionID => MISSIONS[missionID] || null,
      ...(extra.requestSources || {}),
    },
    ...extra,
  });
}

test("every request type is listed for its faction with quantity, place, requester, status and age", () => {
  const block = requestsFor(fullDeps(), CALDARI);
  const rows = byID(block);

  const hull = rows.get("replacement:RD-1:587");
  assert.equal(hull.kind, "replacement");
  assert.equal(hull.typeName, "Rifter");
  assert.equal(hull.requestedQuantity, 1);
  assert.equal(hull.deliveredQuantity, 0);
  assert.equal(hull.remainingQuantity, 1);
  assert.equal(hull.sourceStationID, 6001, "the producing station is the source");
  assert.equal(hull.destinationStationID, 6002);
  assert.equal(hull.destinationStationName, "Station 6002");
  assert.equal(hull.corporationID, CAL_MINING);
  assert.equal(hull.corporationName, "Caldari Mining Company");
  assert.equal(hull.status, "in_production");
  assert.equal(hull.ageMs, 3 * HOUR);
  // The index is reused across polls; a later selection reports a later age.
  const deps = fullDeps();
  const index = inspector.buildFactionIndustryIndex(deps, { nowMs: NOW });
  const later = inspector.selectFactionIndustry(index,
    { factionID: CALDARI, nowMs: NOW + HOUR, catalog: deps.catalog }).detail.requests;
  assert.equal(byID(later).get("replacement:RD-1:587").ageMs, 4 * HOUR);
  assert.equal(later.nowMs, NOW + HOUR);

  const module = rows.get("replacement:RD-1:2046");
  assert.equal(module.requestedQuantity, 3);
  assert.equal(module.deliveredQuantity, 1);
  assert.equal(module.remainingQuantity, 2);
  assert.equal(module.status, "blocked_inputs");
  assert.equal(module.blocker, "PRODUCTION_INPUT_STOCK_EXHAUSTED");
  assert.equal(module.blockedSinceMs, NOW - 2 * HOUR);

  const tritanium = rows.get("replacement:input:RD-1:2046:34");
  assert.equal(tritanium.kind, "production_input");
  assert.equal(tritanium.requestClass, "replacement");
  assert.equal(tritanium.outputTypeName, "Light Missile Launcher");
  assert.equal(tritanium.requestedQuantity, 500);
  assert.equal(tritanium.deliveredQuantity, 100);
  assert.equal(tritanium.remainingQuantity, 400);
  assert.equal(tritanium.destinationStationID, 6001, "the input goes to the producer station");
  assert.equal(tritanium.status, "awaiting_inputs");
  const pyerite = rows.get("replacement:input:RD-1:2046:35");
  assert.equal(pyerite.status, "blocked_inputs");
  assert.equal(pyerite.blocker, "PRODUCTION_INPUT_STOCK_EXHAUSTED");
  assert.equal(rows.has("replacement:input:RD-1:2046:36"), false,
    "an input already covered at its station is not an open request");
  assert.equal(block.satisfiedInputsHidden, 1);

  const campaign = rows.get("campaign_supply:CD-1:2046");
  assert.equal(campaign.kind, "campaign");
  assert.equal(campaign.corporationID, CAL_INDUSTRY, "the station owner requests campaign supply");
  assert.equal(campaign.status, "awaiting_production");

  const stock = rows.get("stock:stock:6001:587:35");
  assert.equal(stock.kind, "production_input");
  assert.equal(stock.requestClass, "stock");
  assert.equal(rows.get("stock:stock:6001:587:34").requestClass, "stock");
  assert.equal(stock.remainingQuantity, 150);
  assert.equal(stock.status, "blocked_inputs");
  assert.equal(stock.ageMs, 5 * HOUR);

  const mining = rows.get("mining:98190101:1230");
  assert.equal(mining.kind, "mining");
  assert.equal(mining.typeName, "Veldspar");
  assert.equal(mining.requestedQuantity, 4_000);
  assert.equal(mining.deliveredQuantity, 1_500);
  assert.equal(mining.remainingQuantity, 2_500);
  assert.equal(mining.forMineralTypeName, "Pyerite");
  assert.equal(mining.sourceSystemID, 30000777, "the mission says where it is mining");
  assert.equal(mining.status, "mission_mining");
  const ice = rows.get("mining:98190101:1231");
  assert.equal(ice.resourceFamily, "ice");
  assert.equal(ice.typeName, "White Glaze");
  assert.equal(rows.has("mining:98190101:1233"), false, "a closed demand is not open");

  const freight = rows.get("freight:LEF-1");
  assert.equal(freight.kind, "freight");
  assert.equal(freight.sourceStationID, 6002);
  assert.equal(freight.destinationStationID, 6001);
  assert.equal(freight.status, "in_transit");
  assert.equal(freight.remainingQuantity, 250);
  assert.equal(rows.has("freight:LEF-DONE"), false);

  const order = rows.get("procurement:1");
  assert.equal(order.kind, "procurement");
  assert.equal(order.requestedQuantity, 9_600);
  assert.equal(order.deliveredQuantity, 600);
  assert.equal(order.remainingQuantity, 9_000);
  assert.equal(order.priceISK, 949.93);
  assert.equal(rows.has("procurement:2"), false, "a filled order is not open");

  assert.equal(rows.has("replacement:RD-DONE:587"), false, "a fulfilled demand is not open");
  assert.deepEqual(block.kinds.replacement.total, 2);
  assert.equal(block.kinds.production_input.total, 4);
  assert.equal(block.kinds.mining.total, 3);
  assert.equal(block.kinds.freight.total, 1);
  assert.equal(block.kinds.procurement.total, 1);
  assert.equal(block.kinds.campaign.total, 1);
  assert.equal(block.total, 12);
});

test("#297: a mining row says what last landed for its ore and station, though its own count restarts", () => {
  const deposit = (id, atMs, extra = {}) => ({ depositID: id, status: "delivered", custodyMode: "mission-destination",
    corporationID: CAL_MINING, requestedCorporationID: CAL_MINING, destinationStationID: 6001, requestedTypeID: 1230,
    ore: [{ typeID: 1230, quantity: 990_000 }, { typeID: 1228, quantity: 7 }], oreUnits: 990_007, createdAtMs: atMs, ...extra });
  const deps = fullDeps();
  deps.state.miningDeposits = {
    a: deposit("a", NOW - 2 * HOUR),
    b: deposit("b", NOW - 30 * 60_000),
    old: deposit("old", NOW - 30 * HOUR),
    route: deposit("route", NOW - 10_000, { custodyMode: "route-station" }),
    otherStation: deposit("otherStation", NOW - 5_000, { destinationStationID: 6002 }),
    otherOre: deposit("otherOre", NOW - 5_000, { requestedTypeID: 1232 }),
  };
  const rows = byID(requestsFor(deps, CALDARI));
  const veldspar = rows.get("mining:98190101:1230");
  assert.deepEqual(veldspar.lastDelivery, { atMs: NOW - 30 * 60_000, units: 990_000 },
    "the newest mission delivery of the requested ore only; route stops and other stations do not count");
  assert.deepEqual(veldspar.recentDeliveries, { count: 2, units: 1_980_000, windowMs: 24 * HOUR });
  assert.equal(rows.get("mining:98190101:1231").lastDelivery, undefined, "no delivery, no field");
  assert.equal(rows.get("mining:98190101:1232").lastDelivery, undefined,
    "a different ore at another station is not this row's");
});

test("assignments are read off records that exist, and unassigned rows say why", () => {
  const block = requestsFor(fullDeps(), CALDARI);
  const rows = byID(block);

  // A build making the requested hull: the Manufacturer is the assignment.
  const hull = rows.get("replacement:RD-1:587");
  assert.equal(hull.assignment.state, "assigned");
  assert.equal(hull.assignment.items[0].kind, "industry_job");
  assert.equal(hull.assignment.items[0].jobID, "IJ-1");
  assert.equal(hull.assignment.items[0].pilotName, "Anen Osobnyk");

  // Nothing is building the launcher or carrying its inputs to the station.
  const module = rows.get("replacement:RD-1:2046");
  assert.equal(module.assignment.state, "unassigned");
  assert.equal(module.assignment.reason, "PRODUCTION_INPUT_STOCK_EXHAUSTED");
  assert.equal(module.assignment.count, 0);

  // A freight job heading to the station with that item carries the input.
  const tritanium = rows.get("replacement:input:RD-1:2046:34");
  assert.equal(tritanium.assignment.state, "assigned");
  assert.deepEqual(tritanium.assignment.items.map(item => [item.kind, item.jobID, item.flightID]),
    [["freight_job", "LEF-1", "flight-9"]]);

  // A blocked mineral is carried by the mining demand raised for it, and that
  // demand's mission has a miner on it.
  const pyerite = rows.get("replacement:input:RD-1:2046:35");
  assert.equal(pyerite.assignment.state, "assigned");
  assert.equal(pyerite.assignment.items[0].kind, "mining_mission");
  assert.equal(pyerite.assignment.items[0].missionID, "MM-1");
  assert.equal(pyerite.assignment.items[0].flightID, "flight-4");
  assert.equal(pyerite.assignment.items[0].phase, "mining");

  // Stock-class rows join the same indexes.
  assert.equal(rows.get("stock:stock:6001:587:35").assignment.items[0].missionID, "MM-1");
  assert.equal(rows.get("stock:stock:6001:587:34").assignment.items[0].jobID, "LEF-1");

  // A campaign line nothing is building.
  const campaign = rows.get("campaign_supply:CD-1:2046");
  assert.equal(campaign.assignment.state, "unassigned");
  assert.equal(campaign.assignment.reason, "AWAITING_DEMAND_DRIVEN_INDUSTRY");

  // Mining: a mission with a miner, a mission with none, and no mission at all.
  assert.equal(rows.get("mining:98190101:1230").assignment.state, "assigned");
  const noMiner = rows.get("mining:98190101:1231");
  assert.equal(noMiner.assignment.state, "unassigned");
  assert.equal(noMiner.assignment.reason, "NO_SUPPLIED_MINER_AND_ESCORT");
  assert.equal(noMiner.assignment.items[0].missionID, "MM-2",
    "the mission is still named even though it has sent nobody");
  const unclaimed = rows.get("mining:98190101:1232");
  assert.equal(unclaimed.assignment.state, "unassigned");
  assert.equal(unclaimed.assignment.reason, "AWAITING_MISSION_CLAIM");

  // Freight always names its flight.
  assert.equal(rows.get("freight:LEF-1").assignment.items[0].flightID, "flight-9");

  // A market buy order has no assignment concept, and says so.
  const order = rows.get("procurement:1");
  assert.equal(order.assignment.state, "not_assigned_by_design");
  assert.equal(order.assignment.reason, "MARKET_ORDER_FILLED_BY_ANY_SELLER");
  assert.equal(order.assignment.items.length, 0);
});

test("a switched-off mission layer, a vanished mission and a closed one are told apart", () => {
  const off = requestsFor(fullDeps({
    requestSources: { miningMissionsEnabled: false },
  }), CALDARI);
  assert.equal(byID(off).get("mining:98190101:1232").assignment.reason, "MINING_MISSIONS_DISABLED");

  const gone = requestsFor(fullDeps({
    requestSources: { getMission: () => null },
  }), CALDARI);
  const goneRow = byID(gone).get("mining:98190101:1230");
  assert.equal(goneRow.assignment.state, "unassigned");
  assert.equal(goneRow.assignment.reason, "MISSION_RECORD_MISSING");

  const closed = requestsFor(fullDeps({
    requestSources: { getMission: () => ({ phase: "failed", flightID: "flight-4" }) },
  }), CALDARI);
  assert.equal(byID(closed).get("mining:98190101:1230").assignment.reason, "MISSION_FAILED");

  // A reader that cannot see the mission store still says the demand was claimed.
  const unread = requestsFor(fullDeps({ requestSources: { getMission: null } }), CALDARI);
  const unreadRow = byID(unread).get("mining:98190101:1230");
  assert.equal(unreadRow.assignment.state, "assigned");
  assert.equal(unreadRow.assignment.items[0].missionState, "not_joined");
});

test("requests are scoped to their own faction and to the requesting corporation", () => {
  const deps = fullDeps();
  const caldari = requestsFor(deps, CALDARI);
  const minmatar = requestsFor(deps, MINMATAR);
  assert.deepEqual(minmatar.rows.map(row => row.requestID), ["replacement:RD-MIN:587"]);
  assert.ok(caldari.rows.every(row => row.factionID === CALDARI));
  assert.equal(caldari.rows.some(row => row.requestID === "replacement:RD-MIN:587"), false);
  assert.equal(minmatar.rows[0].remainingQuantity, 2);
  assert.equal(minmatar.rows[0].corporationName, "Minmatar Industrial Company");

  const pirates = requestsFor(deps, 500010);
  assert.equal(pirates.total, 0);
  assert.equal(pirates.rows.length, 0);

  // The corporation drill-down narrows to that requester, in the same faction.
  const mining = requestsFor(deps, CALDARI, { corporationID: CAL_MINING });
  assert.ok(mining.rows.length > 0);
  assert.ok(mining.rows.every(row => row.corporationID === CAL_MINING));
  assert.equal(mining.corporationID, CAL_MINING);
  assert.equal(mining.kinds.procurement.total, 0);
  assert.equal(mining.kinds.mining.total, 3);

  // The order of a corporation outside the nine factions belongs to no faction:
  // it is counted, never quietly attached to one.
  const total = caldari.total + minmatar.total;
  assert.equal(caldari.unattributedByKind.procurement, 1);
  assert.equal(caldari.unattributedRows, 1);
  assert.equal(select(deps).factions.reduce((sum, row) => sum + row.requests.open, 0), total);
});

test("a corporation and faction that disagree are diagnosed and not listed", () => {
  const state = fullState();
  state.jobs["LEF-CONFLICT"] = {
    jobID: "LEF-CONFLICT", kind: "outpost_freight", factionLogistics: true, factionID: MINMATAR,
    corporationID: CAL_INDUSTRY, status: "in_transit", sourceStationID: 6002,
    destinationStationID: 6001, typeID: 34, quantity: 5, assignedFlightID: "flight-3",
    createdAtMs: NOW - HOUR,
  };
  const projection = select(depsOf(state), { factionID: CALDARI });
  const rows = byID(projection.detail.requests);
  assert.equal(rows.has("freight:LEF-CONFLICT"), false);
  assert.equal(requestsFor(depsOf(state), MINMATAR).rows.some(row => row.requestID === "freight:LEF-CONFLICT"), false);
  assert.ok(projection.diagnostics.conflictingMappings.some(row =>
    row.recordType === "freightJobRequest" && row.sourceID === "LEF-CONFLICT"));
});

test("each kind is capped on its own, worst and oldest first, and says how many more", () => {
  const state = fullState();
  for (let index = 0; index < 120; index += 1) {
    state.procurement.orders[`bulk-${index}`] = {
      orderID: `bulk-${index}`, corporationID: CAL_INDUSTRY, stationID: 6001, typeID: 34,
      enteredQuantity: 100, remainingQuantity: 100, state: "open", createdAtMs: NOW - index * 1_000,
    };
  }
  const deps = depsOf(state, { requestSources: { getMission: id => MISSIONS[id] || null } });
  const block = requestsFor(deps, CALDARI);
  assert.equal(block.limitPerKind, requestsView.DEFAULT_KIND_LIMIT);
  assert.equal(block.kinds.procurement.total, 121);
  assert.equal(block.kinds.procurement.shown, 50);
  assert.equal(block.kinds.procurement.more, 71);
  assert.equal(block.rows.filter(row => row.kind === "procurement").length, 50);
  // The cap is per kind: the other kinds are untouched by a flood of buy orders.
  assert.equal(block.kinds.mining.more, 0);
  assert.equal(block.kinds.replacement.shown, 2);
  assert.equal(block.total, block.shown + block.more);
  assert.equal(block.more, 71);
  // Oldest first inside a kind (all are open buy orders, none blocked).
  const ages = block.rows.filter(row => row.kind === "procurement").map(row => row.ageMs);
  assert.deepEqual(ages, [...ages].sort((left, right) => right - left));
  assert.equal(ages[0], 8 * HOUR, "the eight-hour-old order outranks the bulk orders");

  const small = requestsFor(deps, CALDARI, { requestLimit: 3 });
  assert.equal(small.limitPerKind, 3);
  assert.equal(small.kinds.procurement.shown, 3);
  assert.equal(small.kinds.procurement.more, 118);
  assert.equal(small.kinds.production_input.shown, 2);
  assert.equal(small.kinds.production_input.more, 0);
  const one = requestsFor(deps, CALDARI, { requestLimit: 1 });
  assert.equal(one.kinds.production_input.shown, 1);
  assert.equal(one.kinds.production_input.more, 1);
  assert.equal(one.more, one.total - one.shown);

  const huge = requestsFor(deps, CALDARI, { requestLimit: 99_999 });
  assert.equal(huge.limitPerKind, requestsView.MAX_KIND_LIMIT);

  // Blocked and unassigned rows sort ahead of carried ones.
  const inputs = block.rows.filter(row => row.kind === "production_input");
  assert.equal(inputs[0].status, "blocked_inputs");
  assert.ok(inputs.findIndex(row => row.assignment.state === "assigned") >=
    inputs.findIndex(row => row.assignment.state === "unassigned"));

  // The corporation filter counts before it caps.
  const scoped = requestsFor(deps, CALDARI, { corporationID: CAL_INDUSTRY, requestLimit: 10 });
  assert.equal(scoped.kinds.procurement.total, 121);
  assert.equal(scoped.kinds.procurement.shown, 10);
});

test("the summary rows carry each faction's open, unassigned and blocked counts", () => {
  const projection = select(fullDeps());
  const caldari = projection.factions.find(row => row.factionID === CALDARI).requests;
  assert.equal(caldari.open, 12);
  assert.equal(caldari.blocked, 3, "the launcher line, Pyerite input and its stock twin");
  // Unassigned is counted from the rows themselves, not assumed.
  const rows = requestsFor(fullDeps(), CALDARI).rows;
  assert.equal(caldari.unassigned, rows.filter(row => row.assignment.state === "unassigned").length);
  assert.equal(caldari.byKind.procurement.open, 1);
  assert.equal(projection.factions.find(row => row.factionID === 500020).requests.open, 0);
});

test("an absent source is unavailable, and never a silent zero", () => {
  const bare = requestsFor(depsOf({}), CALDARI);
  assert.equal(bare.total, 0);
  assert.equal(bare.kinds.mining.state, "unavailable");
  assert.equal(bare.kinds.freight.state, "unavailable");
  assert.equal(bare.kinds.procurement.state, "unavailable");
  assert.equal(bare.kinds.campaign.state, "unavailable");
  assert.equal(bare.kinds.replacement.state, "available");
  // Station inputs are recomputed in memory each pulse; a reader without the
  // runtime has the persisted classes only, and the block says so.
  assert.equal(bare.kinds.production_input.state, "partial");
  assert.match(bare.kinds.production_input.reason, /not persisted/);

  const live = requestsFor(fullDeps(), CALDARI);
  assert.equal(live.kinds.production_input.state, "available");
  assert.equal(live.kinds.mining.state, "available");
});

test("crews and names are joined onto the selected rows only, and never write into the index", () => {
  const state = fullState();
  // A hauling station the economy catalog has never heard of.
  state.jobs["LEF-OUT"] = {
    jobID: "LEF-OUT", kind: "outpost_freight", factionLogistics: true, factionID: CALDARI,
    corporationID: CAL_INDUSTRY, status: "in_transit", sourceStationID: 6999,
    destinationStationID: 6001, typeID: 36, quantity: 7, assignedFlightID: "flight-2",
    createdAtMs: NOW - 10 * 60_000,
  };
  const deps = depsOf(state, { requestSources: { getMission: id => MISSIONS[id] || null } });
  const index = inspector.buildFactionIndustryIndex(deps, { nowMs: NOW });
  const first = inspector.selectFactionIndustry(index, { factionID: CALDARI, nowMs: NOW, catalog: deps.catalog });
  const crewCalls = [];
  const summary = requestsView.attachCrews(first.detail.requests, (flightID) => {
    crewCalls.push(flightID);
    return flightID === "flight-4"
      ? { flightID, family: "miner", crewSize: 2, pilots: [{ name: "Dale Mercer" }] }
      : null;
  });
  // Each flight is asked for once, however many rows name it (flight-4 carries
  // both the mining request and the Pyerite input it was raised for).
  assert.deepEqual(crewCalls.sort(), ["flight-2", "flight-4", "flight-9"]);
  assert.equal(summary.joined, 3);
  const rows = byID(first.detail.requests);
  assert.equal(rows.get("mining:98190101:1230").assignment.items[0].crewState, "joined");
  assert.equal(rows.get("mining:98190101:1230").assignment.items[0].crew.pilots[0].name, "Dale Mercer");
  assert.equal(rows.get("freight:LEF-1").assignment.items[0].crewState, "flight_gone");
  assert.equal(first.detail.requests.joins.crews, "joined");

  const names = requestsView.attachNames(first.detail.requests, {
    stationName: id => id === 6999 ? "Outside Station" : null,
    systemName: id => `System ${id}`,
    stationSystemID: () => 0,
    typeName: id => `Item ${id}`,
  });
  assert.ok(names.resolved > 0);
  assert.equal(rows.get("freight:LEF-OUT").sourceStationName, "Outside Station",
    "a station the catalog lacks is named by the resolver");
  assert.equal(rows.get("replacement:RD-1:587").sourceStationName, "Station 6001",
    "a name the projection already had is kept");
  assert.equal(rows.get("mining:98190101:1230").sourceSystemName, "System 30000777");

  // A second selection from the same index carries none of it.
  const second = inspector.selectFactionIndustry(index, { factionID: CALDARI, nowMs: NOW, catalog: deps.catalog });
  const again = byID(second.detail.requests);
  assert.equal(again.get("freight:LEF-1").assignment.items[0].crewState, undefined);
  assert.equal(again.get("freight:LEF-OUT").sourceStationName, null);
  assert.equal(second.detail.requests.joins.crews, "pending");
});

test("crew joins stop at the flight limit and say so", () => {
  const state = fullState();
  for (let index = 0; index < 30; index += 1) {
    state.jobs[`LEF-N${index}`] = {
      jobID: `LEF-N${index}`, kind: "outpost_freight", factionLogistics: true, factionID: CALDARI,
      corporationID: CAL_INDUSTRY, status: "in_transit", sourceStationID: 6002,
      destinationStationID: 6001, typeID: 36, quantity: 1, assignedFlightID: `flight-n${index}`,
      createdAtMs: NOW - index,
    };
  }
  const block = requestsFor(depsOf(state), CALDARI, { requestLimit: 50 });
  const calls = [];
  const result = requestsView.attachCrews(block, (flightID) => {
    calls.push(flightID);
    return { flightID, crewSize: 1, pilots: [{ name: "x" }] };
  }, { limit: 5 });
  assert.equal(calls.length, 5);
  assert.equal(result.joined, 5);
  assert.ok(result.skipped > 0);
  assert.equal(block.joins.crews, "partial");
  assert.ok(block.rows.some(row => row.assignment.items.some(item => item.crewState === "not_joined_cap")));
});

// ---------------------------------------------------------------------------
// Work counts at a realistic scale.

function scaleWorld({ extraIndustryJobs = 0 } = {}) {
  const factionIDs = [...FACTION_NAMES.keys()];
  const corporationByFaction = new Map(factionIDs.map((factionID, index) => [factionID, 2_000_000 + index]));
  const stations = Array.from({ length: 1_684 }, (_, index) => {
    const factionID = factionIDs[index % factionIDs.length];
    return station(10_000 + index, corporationByFaction.get(factionID), factionID);
  });
  const state = {
    industryJobs: {}, miningDeposits: {}, replacementDemands: {}, industryBlueprints: {},
    industryPilots: {}, metrics: {}, campaignDemands: {}, miningDemands: {}, jobs: {},
    procurement: { orders: {} },
  };
  const expected = {
    replacementLines: 0, inputs: 0, blockedInputs: 0, freightActive: 0, freightAll: 0,
    mining: 0, claimedMining: 0, procurement: 0, stock: 0, blockedStock: 0, activeJobs: 0,
    demands: 0,
  };
  const stationOf = index => stations[index % stations.length];
  // 300 pending replacement demands, two lines each, the module line with three
  // short inputs (one of them blocked).
  for (let index = 0; index < 300; index += 1) {
    const destination = stationOf(index);
    const producer = stationOf(index + factionIDs.length);
    const factionID = destination.factionID;
    const corporationID = corporationByFaction.get(factionID);
    state.replacementDemands[`RD-${index}`] = {
      demandID: `RD-${index}`, status: "pending", corporationID, stationID: destination.stationID,
      shipTypeID: 587, shipName: "Rifter", createdAtMs: NOW - index * 1_000,
      requirements: [
        { typeID: 587, quantity: 1, kind: "hull",
          supply: { supplyStatus: "awaiting_production", producerStationID: producer.stationID, inputRequirements: [] } },
        { typeID: 2046, quantity: 2, kind: "module",
          supply: {
            supplyStatus: "blocked_inputs", producerStationID: producer.stationID,
            inputRequirements: [34, 35, 36].map((typeID, slot) => ({
              typeID, requiredQuantity: 100, availableQuantity: 0,
              routableQuantity: slot === 1 ? 10 : 500, missingQuantity: 100,
            })),
          } },
      ],
    };
    expected.demands += 1;
    expected.replacementLines += 2;
    expected.inputs += 3;
    expected.blockedInputs += 1;
  }
  // 300 active and 200 delivered freight jobs to distinct station/type pairs.
  for (let index = 0; index < 500; index += 1) {
    const destination = stationOf(index * 3);
    const factionID = destination.factionID;
    const active = index < 300;
    state.jobs[`LEF-${index}`] = {
      jobID: `LEF-${index}`, kind: "outpost_freight", factionLogistics: true, factionID,
      corporationID: corporationByFaction.get(factionID), status: active ? "in_transit" : "delivered",
      sourceStationID: stationOf(index * 3 + 1).stationID, destinationStationID: destination.stationID,
      typeID: [34, 35, 36][index % 3], quantity: 10, assignedFlightID: `flight-${index}`,
      createdAtMs: NOW - index * 500,
    };
    expected.freightAll += 1;
    if (active) expected.freightActive += 1;
  }
  // 240 open buy orders.
  for (let index = 0; index < 240; index += 1) {
    const destination = stationOf(index * 7);
    state.procurement.orders[`${index + 1}`] = {
      orderID: `${index + 1}`, corporationID: corporationByFaction.get(destination.factionID),
      stationID: destination.stationID, typeID: 34, enteredQuantity: 50, remainingQuantity: 50,
      state: "open", createdAtMs: NOW - index * 2_000,
    };
    expected.procurement += 1;
  }
  // 40 mining demands, half claimed.
  for (let index = 0; index < 40; index += 1) {
    const destination = stationOf(index * 11);
    const corporationID = corporationByFaction.get(destination.factionID);
    state.miningDemands[`${corporationID}:${1230 + index}`] = {
      demandID: `${corporationID}:${1230 + index}`, status: "open", corporationID,
      stationID: destination.stationID, factionID: destination.factionID, resourceFamily: "ore",
      oreTypeID: 1230 + index, requestedUnits: 100, raisedAtMs: NOW - index * 3_000,
      mineralTypeID: index % 2 ? 35 : 0, missionID: index % 2 ? `MM-${index}` : null,
    };
    expected.mining += 1;
    if (index % 2) expected.claimedMining += 1;
  }
  // 3,000 industry jobs, half running, with distinct product types except for the
  // hull the demands ask for.
  for (let index = 0; index < 3_000 + extraIndustryJobs; index += 1) {
    const destination = stationOf(index);
    const active = index % 2 === 0;
    state.industryJobs[`IJ-${index}`] = {
      jobID: `IJ-${index}`, status: active ? "running" : "completed", activity: "manufacturing",
      corporationID: corporationByFaction.get(destination.factionID), stationID: destination.stationID,
      productTypeID: index < 100 ? 587 : 900_000 + index, productQuantity: 1, pilotID: `P-${index}`,
      pilotName: `Pilot ${index}`, createdAtMs: NOW - 1_000, endsAtMs: NOW + 1_000, completedAtMs: NOW - 500,
    };
    if (active) expected.activeJobs += 1;
  }
  // 64 stock-class rows, an eighth of them blocked.
  const stockInputRows = Array.from({ length: 64 }, (_, index) => {
    const destination = stationOf(index * 13);
    const blocked = index % 8 === 0;
    if (blocked) expected.blockedStock += 1;
    expected.stock += 1;
    return {
      demandID: `stock:${destination.stationID}:587:${34 + (index % 3)}`, parentDemandID: `stock:${destination.stationID}:587`,
      corporationID: corporationByFaction.get(destination.factionID), stationID: destination.stationID,
      typeID: 34 + (index % 3), remainingQuantity: 50, missingQuantity: 50, routableQuantity: 0,
      demandCreatedAtMs: NOW - index, supplyStatus: blocked ? "blocked_inputs" : "awaiting_inputs",
      blockingReason: blocked ? "PRODUCTION_INPUT_STOCK_EXHAUSTED" : "AWAITING_PRODUCTION_INPUT_FREIGHT",
      blockedInputsSinceMs: blocked ? NOW - 1_000 : 0,
    };
  });
  const missionLookups = [];
  const deps = depsOf(state, {
    stations,
    resolveCorporationAffiliation: corporationID => {
      const found = [...corporationByFaction.entries()].find(([, candidate]) => candidate === Number(corporationID));
      return found ? affiliation(corporationID, found[0]) : null;
    },
    requestSources: {
      stockInputRows,
      getMission: (missionID) => {
        missionLookups.push(missionID);
        return { missionID, phase: "mining", flightID: `flight-${missionID}`, systemID: 30_000_001 };
      },
    },
  });
  return { deps, expected, factionIDs, missionLookups };
}

test("a realistic world indexes every request source once and answers rows with map reads", () => {
  const { deps, expected, factionIDs, missionLookups } = scaleWorld();
  const index = inspector.buildFactionIndustryIndex(deps, { nowMs: NOW });
  const counts = index.workCounts;

  // Each source collection is visited exactly once: the demands through their
  // faction buckets, their input lines once each, and the four request stores.
  assert.equal(counts.requestSourceReads,
    expected.demands + expected.inputs /* input lines */ +
    expected.mining + expected.procurement + expected.freightAll + expected.stock);
  // Three lookup maps, one entry per active freight job, running build and
  // mining demand -- built once for the whole world.
  assert.equal(counts.requestIndexEntries,
    expected.freightActive + expected.activeJobs + expected.mining);
  // Every replacement line asks two questions (freight in, build under way) and
  // every input row one more; a blocked one also asks for a mining mission. Stock
  // rows ask the same. No row reads another row's collection.
  const shownInputs = expected.inputs;
  assert.equal(counts.requestIndexLookups,
    expected.replacementLines * 2 + shownInputs + expected.blockedInputs +
    expected.stock + expected.blockedStock);
  // The candidates those lookups return are the handful of jobs that share the
  // key, not the world's jobs: far below rows x active jobs.
  assert.ok(counts.requestIndexCandidatesVisited <= counts.requestIndexLookups * 2,
    `visited ${counts.requestIndexCandidatesVisited} candidates for ${counts.requestIndexLookups} lookups`);
  assert.equal(counts.requestMissionLookups, expected.claimedMining,
    "the mission store is asked once per claimed demand, at index time");
  assert.equal(missionLookups.length, expected.claimedMining);
  assert.equal(counts.requestRowsBuilt, index.requests.totalRows);
  assert.equal(index.requests.totalRows,
    expected.replacementLines + expected.inputs + expected.stock + expected.mining +
    expected.freightActive + expected.procurement, "every open request became one row");
  assert.equal(index.requests.unattributedRows, 0);

  // Nine selections read only their own faction's rows and touch no source again.
  const before = { ...counts };
  const results = factionIDs.map(factionID =>
    inspector.selectFactionIndustry(index, { factionID, catalog: deps.catalog, nowMs: NOW }));
  assert.deepEqual(index.workCounts, before, "selection never adds source or index work");
  assert.equal(results.reduce((sum, result) => sum + result.work.counts.requestSelectionReads, 0),
    index.requests.totalRows,
    "nine faction reads partition the rows; they do not each scan the world");
  assert.equal(missionLookups.length, expected.claimedMining, "selection never asks for a mission");
  for (const result of results) {
    const block = result.detail.requests;
    assert.ok(block.rows.length <= requestsView.REQUEST_KINDS.length * requestsView.DEFAULT_KIND_LIMIT);
    assert.equal(block.total, block.shown + block.more);
  }
  assert.equal(results.reduce((sum, result) => sum + result.detail.requests.total, 0),
    index.requests.totalRows);
});

test("index work follows the request count, not the number of jobs in the world", () => {
  const small = scaleWorld();
  const large = scaleWorld({ extraIndustryJobs: 12_000 });
  const smallIndex = inspector.buildFactionIndustryIndex(small.deps, { nowMs: NOW });
  const largeIndex = inspector.buildFactionIndustryIndex(large.deps, { nowMs: NOW });
  assert.equal(largeIndex.requests.totalRows, smallIndex.requests.totalRows);
  assert.equal(largeIndex.workCounts.requestIndexLookups, smallIndex.workCounts.requestIndexLookups,
    "five times the industry jobs asks the same questions");
  assert.equal(largeIndex.workCounts.requestIndexCandidatesVisited,
    smallIndex.workCounts.requestIndexCandidatesVisited,
    "and visits the same candidates: the extra builds make other products");
  assert.equal(largeIndex.workCounts.requestIndexEntries - smallIndex.workCounts.requestIndexEntries, 6_000,
    "only the one-pass index build grows, by the extra running jobs");
});

test("a pirate base's reserve top-up is labelled a reserve, not a stock request", () => {
  const deps = fullDeps({ requestSources: { stockInputRows: [{
    demandID: "pirate-reserve:6001:34", corporationID: CAL_INDUSTRY, stationID: 6001, systemID: 30006001, typeID: 34,
    remainingQuantity: 1000, missingQuantity: 400, inboundQuantity: 0, demandKind: "production_input",
    demandClass: "reserve", supplyStatus: "blocked_inputs", blockingReason: "PIRATE_RESERVE_BELOW_TARGET",
    demandCreatedAtMs: NOW - HOUR,
  }] } });
  const row = byID(requestsFor(deps, CALDARI)).get("stock:pirate-reserve:6001:34");
  assert.equal(row.kind, "production_input");
  assert.equal(row.requestClass, "reserve");
  assert.equal(row.subKind, "reserve_input");
  assert.equal(row.remainingQuantity, 400);
});

test("autonomous pirate trips stay visible with detached crews and latest faction blockers", () => {
  const SERPENTIS = 500020, CORP = 1000157;
  const pirateSupply = { available: true, recordedAtMs: NOW - 1000, factions: [{
    factionID: SERPENTIS, total: 1, wingLimit: 6,
    deposits: [{ depositID: "500020:4", typeID: 1227, systemID: 30007000, stationID: 7001,
      remainingVolumeM3: 6000, status: "available", renewInMs: null }],
    attempts: [{ mode: "supply", atMs: NOW - 1000, corporationID: 1000135,
      launched: 1, blocked: 1, blockers: ["MISSING_ESCORT"] }],
    rows: [{ ownerID: "trip-1", flightID: "miner-1", escortFlightID: "guard-1", corporationID: CORP,
      factionID: SERPENTIS, mode: "supply", status: "returning", typeID: 1230,
      requestedQuantity: 400, deliveredQuantity: 100, createdAtMs: NOW - HOUR,
      sourceSystemID: 30007000, destinationStationID: 7001, rendezvousStationID: 7001, jumps: 2, workDurationMs: 1800000 }],
  }] };
  const deps = depsOf({}, {
    stations: [station(7001, CORP, SERPENTIS)], requestSources: { pirateSupply },
    resolveCorporationAffiliation: id => id === CORP ? affiliation(id, SERPENTIS) : null,
  });
  const saved = structuredClone(pirateSupply);
  const index = inspector.buildFactionIndustryIndex(deps, { nowMs: NOW });
  const block = inspector.selectFactionIndustry(index,
    { factionID: SERPENTIS, corporationID: CORP, nowMs: NOW, catalog: deps.catalog }).detail.requests;
  assert.equal(block.total, 0, "autonomous work does not invent an open generic mining demand");
  assert.equal(block.pirateSupply.total, 1);
  assert.equal(block.pirateSupply.wingLimit, 6);
  assert.equal(block.pirateSupply.deposits.length, 1);
  assert.equal(block.pirateSupply.attemptScope, "faction");
  assert.deepEqual(block.pirateSupply.attempts[0].blockers, ["MISSING_ESCORT"],
    "a corporation drill-down still explains this faction's latest dispatch attempt");
  const row = block.pirateSupply.rows[0];
  assert.equal(row.remainingQuantity, 300);
  assert.equal(row.ageMs, HOUR);
  assert.equal(row.destinationStationName, "Station 7001");
  const crewCalls = [];
  requestsView.attachCrews(block, flightID => {
    crewCalls.push(flightID); return { family: flightID === "guard-1" ? "escort" : "miner", crewSize: 1 };
  });
  requestsView.attachNames(block, { systemName: id => `System ${id}`, stationName: id => `Station ${id}` });
  assert.deepEqual(crewCalls, ["miner-1", "guard-1"]);
  assert.ok(row.assignment.items.every(item => item.crewState === "joined"));
  assert.equal(row.sourceSystemName, "System 30007000");
  assert.equal(row.rendezvousStationName, "Station 7001");
  assert.equal(block.pirateSupply.deposits[0].stationName, "Station 7001");
  assert.equal(block.pirateSupply.deposits[0].systemName, "System 30007000");
  block.pirateSupply.deposits[0].remainingVolumeM3 = 0;
  block.pirateSupply.attempts[0].blockers.push("edited");
  row.status = "edited";
  assert.deepEqual(pirateSupply, saved);
  const again = inspector.selectFactionIndustry(index, { factionID: SERPENTIS, nowMs: NOW }).detail.requests;
  assert.equal(again.pirateSupply.rows[0].status, "returning");
  assert.deepEqual(again.pirateSupply.attempts[0].blockers, ["MISSING_ESCORT"]);
  assert.equal(requestsFor(depsOf({}), SERPENTIS).pirateSupply.available, false,
    "older captures cannot claim that no autonomous work exists");
});

test("bounded autonomous indexes are built once for nine selections in a large world", () => {
  const { deps, factionIDs } = scaleWorld({ extraIndustryJobs: 12_000 });
  const diagnostics = require("../src/_secondary/pirateMiningDiagnostics");
  const state = {}, writer = diagnostics.createDispatchDiagnostics(state, NOW);
  for (const factionID of diagnostics.FACTIONS) {
    const home = deps.catalog.STATIONS.find(row => row.factionID === factionID);
    for (let i = 0; i < 300; i++) writer.observe({ family: "miner", flightID: `m-${factionID}-${i}`,
      homeFactionID: factionID, homeCorporationID: home.corporationID,
      lowsecExpedition: { pirate: true, proactive: true, ownerID: `op-${factionID}-${i}`,
        status: "mining", typeID: 1230, homeStationID: home.stationID, site: { systemID: home.systemID } } });
  }
  writer.finish();
  deps.requestSources.pirateSupply = diagnostics.readStatus(state.pirateMiningSupply);
  const index = inspector.buildFactionIndustryIndex(deps, { nowMs: NOW });
  assert.equal(index.workCounts.requestPirateSupplySourceReads, 250);
  assert.equal(index.workCounts.requestPirateSupplyRowsVisited, 250,
    "only the five bounded captures are indexed, regardless of fifteen thousand industry jobs");
  const before = { ...index.workCounts };
  const selections = factionIDs.map(factionID => inspector.selectFactionIndustry(index,
    { factionID, nowMs: NOW, requestLimit: 3, catalog: deps.catalog }));
  assert.deepEqual(index.workCounts, before);
  for (const selection of selections.filter(row => diagnostics.FACTIONS.includes(row.detail.factionID))) {
    assert.equal(selection.detail.requests.pirateSupply.rows.length, 3);
    assert.equal(selection.detail.requests.pirateSupply.total, 300);
    assert.equal(selection.detail.requests.pirateSupply.more, 297);
    const corporationID = selection.detail.requests.pirateSupply.rows[0].corporationID;
    const corporation = inspector.selectFactionIndustry(index,
      { factionID: selection.detail.factionID, corporationID, nowMs: NOW }).detail.requests.pirateSupply;
    assert.equal(corporation.partial, true, "truncated faction captures disclose incomplete corporation totals");
  }
});

test("#330: a finished mining order stays listed for a day with what it delivered, outside the open counts", () => {
  const closedDemand = (key, extra) => ({ demandID: key, status: "closed", closeReason: "complete", corporationID: CAL_MINING,
    stationID: 6002, systemID: 30006002, factionID: CALDARI, resourceFamily: "ore", oreTypeID: 1230, oreTypeName: "1230",
    requestedUnits: 100, raisedAtMs: NOW - 5 * HOUR, closedAtMs: NOW - 2 * HOUR, ...extra });
  const finishedMissions = {
    "MM-9": { missionID: "MM-9", phase: "complete", flightID: null, deliveredUnits: 884, requestedUnits: 100 },
    "MM-8": { missionID: "MM-8", phase: "complete", flightID: null, deliveredUnits: 100, requestedUnits: 100 },
  };
  const deps = fullDeps();
  deps.requestSources.getMission = id => finishedMissions[id] || MISSIONS[id] || null;
  const before = requestsFor(fullDeps(), CALDARI);
  Object.assign(deps.state.miningDemands, {
    "98190101:1230:factory-2": closedDemand("98190101:1230:factory-2", { missionID: "MM-9" }),
    // The mission record was pruned from the bounded history; the demand kept its own count.
    pruned: closedDemand("pruned", { missionID: "MM-gone", closedAtMs: NOW - 3 * HOUR, deliveredUnits: 600, requestedUnits: 600 }),
    old: closedDemand("old", { missionID: "MM-8", closedAtMs: NOW - 25 * HOUR }),
    expired: closedDemand("expired", { closeReason: "expired", closedAtMs: NOW - HOUR }),
    failed: closedDemand("failed", { closeReason: "failed", missionID: "MM-8", closedAtMs: NOW - HOUR }),
    other: closedDemand("other", { corporationID: MIN_INDUSTRY, factionID: MINMATAR, stationID: 6101, missionID: "MM-8" }),
  });
  const block = requestsFor(deps, CALDARI);
  assert.deepEqual((block.finished || []).map(row => row.requestID), ["mining:98190101:1230:factory-2", "mining:pruned"],
    "completed orders of the last day, newest first; expired, failed, older and other factions' orders are not listed");
  const [row, pruned] = block.finished;
  assert.equal(row.status, "finished");
  assert.equal(row.kind, "mining");
  assert.equal(row.requestedQuantity, 100);
  assert.equal(row.deliveredQuantity, 884, "a filled hold is shown as delivered, past the order");
  assert.equal(row.remainingQuantity, 0);
  assert.equal(row.finishedAtMs, NOW - 2 * HOUR);
  assert.equal(row.assignment.state, "finished");
  assert.equal(row.assignment.items[0].missionID, "MM-9");
  assert.equal(pruned.deliveredQuantity, 600);
  assert.equal(block.total, before.total, "finished orders are not open requests");
  assert.equal(block.kinds.mining.total, before.kinds.mining.total);
  assert.equal(block.rows.some(r => r.status === "finished"), false);
  assert.equal(select(deps, { factionID: CALDARI }).detail.requests.finished.length, 2);
  assert.deepEqual(requestsFor(deps, CALDARI, { corporationID: CAL_INDUSTRY }).finished, [],
    "the corporation filter applies to finished orders too");
});

test("#436: a new same-corporation ore order leaves both earlier finished rows visible", () => {
  const demand = require("../src/space/npc/ambientTraffic/livingEconomyMiningDemand");
  const deps = fullDeps(), key = `${CAL_MINING}:1230`;
  deps.state.miningDemands = {};
  deps.state.metrics ||= {};
  const shortages = [{ corporationID: CAL_MINING, factionID: CALDARI, stationID: 6002,
    systemID: 30006002, oreTypeID: 1230, oreTypeName: "Veldspar", resourceFamily: "ore",
    shortage: 600, target: 600, current: 0, shortageRatio: 1 }];
  for (let i = 0; i < 3; i++) {
    assert.equal(demand.raiseStockDemands(deps.state, { shortages, shortForMs: 0 }, NOW - 100 + i).raised, 1);
    if (i < 2) demand.resolveDemand(deps.state, key, { status: "closed", closeReason: "complete",
      missionID: `pruned-${i}`, deliveredUnits: 460 + i }, NOW - 100 + i);
  }
  const block = requestsFor(deps, CALDARI);
  assert.equal(block.finished.length, 2);
  assert.equal(new Set(block.finished.map(row => row.requestID)).size, 2);
  assert.deepEqual(block.finished.map(row => row.deliveredQuantity), [461, 460]);
  assert.equal(block.rows.filter(row => row.requestID === `mining:${key}`).length, 1);
});

test("b26 L6a: build-to-order records list as `customer` rows with their industry job; closed ones for a day", () => {
  const orders = {
    7001: { orderID: "7001", factionID: CALDARI, corporationID: CAL_INDUSTRY, stationID: 6001, typeID: 16519,
      price: 20_000, units: 2, jobID: "LEI-9", status: "building", createdAtMs: NOW - HOUR },
    7002: { orderID: "7002", factionID: CALDARI, corporationID: CAL_INDUSTRY, stationID: 6001, typeID: 16519,
      price: 20_000, units: 2, filledUnits: 2, jobID: "LEI-8", status: "filled", createdAtMs: NOW - 3 * HOUR, closedAtMs: NOW - HOUR },
    7003: { orderID: "7003", factionID: CALDARI, corporationID: CAL_INDUSTRY, stationID: 6001, typeID: 16519,
      price: 20_000, units: 2, jobID: "LEI-7", status: "lapsed", reason: "BID_GONE", createdAtMs: NOW - 50 * HOUR,
      closedAtMs: NOW - 30 * HOUR },
  };
  const block = requestsFor(depsOf({ factionMarkets: { buildToOrder: { orders } } }), CALDARI);
  const rows = byID(block);
  assert.equal(block.kinds.customer.total, 2, "open + recently filled; a day-old lapse is gone");
  assert.equal(rows.get("customer:7001").status, "customer_building");
  assert.equal(rows.get("customer:7001").assignment.state, "assigned");
  assert.equal(rows.get("customer:7001").assignment.items[0].jobID, "LEI-9");
  assert.equal(rows.get("customer:7002").deliveredQuantity, 2);
  assert.equal(rows.get("customer:7003"), undefined);
  assert.equal(block.kindLabels.customer, "Player buy order (build to order)");
  // Another faction sees none of them.
  assert.equal(requestsFor(depsOf({ factionMarkets: { buildToOrder: { orders } } }), MINMATAR).kinds.customer.total, 0);
});
