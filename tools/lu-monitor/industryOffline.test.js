"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const rows = require("./gamestoreRows.js");
const industryOffline = require("./industryOffline.js");
const inspector = require(path.join(
  __dirname,
  "../../server/src/space/npc/ambientTraffic/livingEconomyInspector",
));

const NOW = 1_770_000_000_000;

test("offline current replacement needs are unavailable, rather than a zero or catalogue count", () => {
  const envelope = readStore();
  const needs = envelope.industry.detail.replacementNeeds;
  assert.equal(needs.state, "unavailable");
  assert.equal(needs.waitingDestroyed, null);
  assert.equal(needs.survivorRearm, null);
  assert.equal(needs.firstIssue, null);
  assert.match(needs.reason, /offline snapshot/);
  assert.equal(envelope.industry.sources.replacementNeeds.state, "unavailable");
});
const CALDARI = 500001;
const CALDARI_MINING = 98190101;
const CALDARI_INDUSTRY = 98190102;

const STATIONS = [
  {
    stationID: 6001, systemID: 30000001, name: "Mining Base",
    corporationID: CALDARI_MINING, factionID: CALDARI,
    production: { manufacturing: {} },
  },
  {
    stationID: 6002, systemID: 30000002, name: "Industry Base",
    corporationID: CALDARI_INDUSTRY, factionID: CALDARI,
    production: { manufacturing: {} },
  },
];
const GOODS = [
  { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 5 },
  { typeID: 587, name: "Rifter", category: "hull", priceAnchor: 400000 },
  { typeID: 1230, name: "Veldspar", category: "ore", priceAnchor: 10 },
];

function catalog() {
  return {
    STATIONS,
    GOODS,
    CATEGORY: {
      LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral",
      ICE_PRODUCT: "ice_product", ORE: "ore", SALVAGE: "salvage", SCRAP: "scrap",
    },
    getStation: stationID => STATIONS.find(row => row.stationID === Number(stationID)) || null,
    getGood: typeID => GOODS.find(row => row.typeID === Number(typeID)) || null,
    getTargetQuantity: (station, good) => station.stationID === 6002 && good.typeID === 34 ? 100 : 0,
  };
}

function economyTable(overrides = {}) {
  return {
    [rows.ECONOMY_MANIFEST_KEY]: {
      status: "complete", generation: 12,
      snapshotUpdatedAtMs: NOW - 5000, writtenAtMs: NOW - 5000,
    },
    [rows.ECONOMY_META_KEY]: {
      metrics: {
        oreUnitsMined: 500, miningRuns: 1, mineralUnitsRefined: 200,
        industryJobsCompleted: 1, industryOutputUnitsProduced: 3,
        industryInputUnitsConsumed: 100,
      },
    },
    [rows.ECONOMY_INDUSTRY_JOBS_GROUP]: {
      running: {
        jobID: "running", status: "running", corporationID: CALDARI_INDUSTRY,
        stationID: 6002, productTypeID: 587, productTypeName: "Rifter",
        productQuantity: 1, endsAtMs: NOW + 1000,
      },
      completed: {
        jobID: "completed", status: "completed", corporationID: CALDARI_INDUSTRY,
        stationID: 6002, productTypeID: 587, productTypeName: "Rifter",
        productQuantity: 3, completedAtMs: NOW - 1000,
      },
    },
    [rows.ECONOMY_DEPOSITS_GROUP]: {
      deposit: {
        depositID: "deposit", status: "pending", corporationID: CALDARI_MINING,
        requestedCorporationID: CALDARI_INDUSTRY, requestedFactionID: CALDARI,
        destinationStationID: 6002, assignedFlightID: "flight-1",
        ore: [{ typeID: 1230, quantity: 500 }], oreUnits: 500, createdAtMs: NOW,
      },
    },
    [rows.ECONOMY_REPLACEMENT_DEMANDS_GROUP]: {
      demand: {
        demandID: "demand", status: "pending", corporationID: CALDARI_MINING,
        stationID: 6002, shipTypeID: 587, shipName: "Rifter", requestedUnits: 1,
        createdAtMs: NOW,
      },
    },
    [rows.ECONOMY_INDUSTRY_BLUEPRINTS_GROUP]: {
      bp: {
        blueprintAssetID: "bp", blueprintItemID: 9001, original: true,
        factionID: CALDARI, corporationID: CALDARI_INDUSTRY, stationID: 6002,
        blueprintTypeID: 100, blueprintName: "Rifter Blueprint", productTypeID: 587,
      },
    },
    [rows.ECONOMY_INDUSTRY_PILOTS_GROUP]: {
      pilot: {
        pilotID: 7001, manufacturerIdentityID: "manufacturer:actor-1",
        identityStatus: "authoritative", corporationID: CALDARI_INDUSTRY,
        factionID: CALDARI, stationID: 6002, manufacturingSlots: 1, researchSlots: 1,
      },
    },
    ...overrides,
  };
}

function stockTable(overrides = {}) {
  return {
    factionBalancesByID: {
      "500001:6002:34": { factionID: CALDARI, stationID: 6002, typeID: 34, available: 60 },
      "500001:34": { factionID: CALDARI, typeID: 34, available: 60 },
    },
    factionCustodyByID: {}, factionMiningDropoffsByID: {},
    factionHullCustodyByID: {}, factionReceiptsByID: {},
    factionBaseLossesByID: {}, factionMarketIntakesByID: {},
    deploymentsByCorporationID: {
      [CALDARI_INDUSTRY]: {
        corporationID: CALDARI_INDUSTRY,
        operations: {
          "pilot-genesis:actor-1": {
            status: "credited", authority: "living-universe-genesis", actorID: "actor-1",
          },
        },
      },
    },
    ...overrides,
  };
}

let scratchDir = null;
let sequence = 0;

function insertTable(connection, tableName, table, rowGroups) {
  connection.exec(`CREATE TABLE "${tableName}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  const insert = connection.prepare(`INSERT INTO "${tableName}" (key, json) VALUES (?, ?)`);
  for (const [key, value] of Object.entries(rows.explodeToRows(table, rowGroups))) {
    insert.run(key, JSON.stringify(value));
  }
}

function writeStore({
  economy = economyTable(), stock = stockTable(), rawRows = {}, rawStockRows = {},
} = {}) {
  if (!scratchDir) scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-industry-246-"));
  const dbPath = path.join(scratchDir, `store-${sequence++}.sqlite`);
  const connection = new DatabaseSync(dbPath);
  try {
    insertTable(connection, rows.NPC_TABLE, economy, rows.NPC_ROW_GROUPS);
    if (stock) {
      insertTable(connection, rows.CORPORATION_STOCK_TABLE, stock,
        rows.CORPORATION_STOCK_ROW_GROUPS);
      const insertStock = connection.prepare(
        `INSERT INTO "${rows.CORPORATION_STOCK_TABLE}" (key, json) VALUES (?, ?)`,
      );
      for (const [key, text] of Object.entries(rawStockRows)) insertStock.run(key, text);
    }
    const insert = connection.prepare(
      `INSERT INTO "${rows.NPC_TABLE}" (key, json) VALUES (?, ?)`,
    );
    for (const [key, text] of Object.entries(rawRows)) insert.run(key, text);
  } finally {
    connection.close();
  }
  return dbPath;
}

function readStore(options = {}) {
  const dbPath = writeStore(options.store || {});
  return industryOffline.readOfflineIndustry(dbPath, {
    nowMs: NOW,
    catalog: catalog(),
    factionID: CALDARI,
    ...(options.projection || {}),
  });
}

test.after(() => {
  if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true });
});

test("offline exotic source rows preserve invention outcomes and quarantined lanes", () => {
  const economy = economyTable();
  const metrics = economy[rows.ECONOMY_META_KEY].metrics;
  Object.assign(metrics, {
    industryInventionJobsStarted: 6, industryInventionSucceeded: 2,
    industryInventionFailed: 3, industryInventionDeferred: 4,
    industryInventionCopyRunsCreated: 20, industryPremiumHullDeferred: 1,
  });
  const exoticSources = [
    { factionID: CALDARI, lane: "datacore", stationID: 6001,
      generated: 5, serial: 2, lastReason: "CREDITED", lastRatePerDay: 8 },
    { factionID: CALDARI, lane: "decryptor", stationID: 6001,
      generated: 1, serial: 1, lastReason: "QUARANTINED", quarantinedToken: "collision" },
  ];
  const stock = stockTable({ factionExoticSourcesByID: Object.fromEntries(
    exoticSources.map(row => [`${row.factionID}:${row.lane}`, row]),
  ) });
  const expected = require("../../server/src/_secondary/exoticMaterials/exoticMonitor")
    .summarize(metrics, { exoticSources });
  assert.deepEqual(readStore({ store: { economy, stock } }).industry.totals.exotic, expected);
});

test("offline mineral policy reads the capture row and falls back only for a pre-upgrade snapshot", () => {
  const old = { revision: 1, capturedAtMs: NOW - 1000, onlineMs: 1000,
    factions: [{ factionID: CALDARI, minerals: [], bases: [], materials: [], families: [], burst: {} }] };
  const policy = { ...old, revision: 2, capturedAtMs: NOW };
  const legacyTable = economyTable();
  legacyTable[rows.ECONOMY_META_KEY].mineralReservePolicy = old;
  assert.equal(readStore({ store: { economy: legacyTable } }).industry.factions.find(f => f.factionID === CALDARI).mineralReserves.capturedAtMs, old.capturedAtMs);
  legacyTable[rows.ECONOMY_MINERAL_POLICY_KEY] = { mineralReservePolicy: policy };
  const current = readStore({ store: { economy: legacyTable } }).industry.factions.find(f => f.factionID === CALDARI).mineralReserves;
  assert.equal(current.capturedAtMs, NOW);
});

test("offline daily totals (#307) load the clock and the prefixed rows, and count bad rows", () => {
  const { DAY_MS, ROW_PREFIX } = { ...require("../../server/src/_secondary/industryHistory"),
    ...require("../../server/src/_secondary/industryHistoryRows") };
  const total = (onlineDay, factionID) => ({ totalID: `${onlineDay}:${factionID}:587:manufacturing`,
    factionID, typeID: 587, activity: "manufacturing", onlineDay, jobs: 2, units: 6 });
  const good = total(5, CALDARI);
  const other = total(5, 500002);
  const rawRows = {
    [ROW_PREFIX + good.totalID]: JSON.stringify(good),
    [ROW_PREFIX + other.totalID]: JSON.stringify(other),
    [ROW_PREFIX + "bad"]: "{bad",
    [ROW_PREFIX + "misfiled"]: JSON.stringify(total(5, CALDARI)),
  };
  const before = readStore({ store: { rawRows } });
  assert.equal(before.industry.industryHistory.available, false,
    "rows without the meta clock stay unavailable");
  assert.equal(before.unreadableRows.industryDailyTotals, undefined);

  const economy = economyTable();
  economy[rows.ECONOMY_META_KEY].industryHistory = { revision: 1, onlineMs: 4.5 * DAY_MS,
    startedAtMs: NOW - DAY_MS, startedOnlineMs: 0 };
  const envelope = readStore({ store: { economy, rawRows } });
  const history = envelope.industry.industryHistory;
  assert.equal(history.available, true);
  assert.deepEqual(history.dailyTotals.map(row => row.totalID), [good.totalID],
    "the selected faction's rows only");
  assert.equal(envelope.unreadableRows.industryDailyTotals, 2);
  assert.equal(envelope.industry.sources.economy.state, "partial");
});

test("offline Requests read persisted autonomous trips and their selected flight crews", () => {
  const CORP = 1000157, SERPENTIS = 500020;
  const state = { pirateMiningSupply: { revision: 4, recordedAtMs: NOW - 5000,
    byFaction: { [SERPENTIS]: { total: 1, wingLimit: 6,
      deposits: [{ depositID: "500020:0", typeID: 1230, systemID: 30006001, stationID: 7001,
        originalVolumeM3: 20000, remainingVolumeM3: 0, status: "renewing", renewInMs: 7200000 }], attempts: {
      proactive: { mode: "proactive", atMs: NOW - 5000, launched: 1, blocked: 1,
        corporationID: CORP, blockers: ["MISSING_ESCORT"] },
    }, rows: [{ ownerID: "saved-trip", flightID: "saved-miner", factionID: SERPENTIS, corporationID: CORP,
      mode: "proactive", status: "outbound", typeID: 1230, sourceSystemID: 30006001,
      destinationStationID: 7001, requestedQuantity: 1000, createdAtMs: NOW - 10000 }] } } } };
  const dbPath = writeStore({ economy: economyTable({ livingUniverseMetaV2: state }),
    rawRows: { [`${rows.FLIGHTS_GROUP}\u001fsaved-miner`]: JSON.stringify({ flightID: "saved-miner", family: "miner", actorIDs: [] }) } });
  const pirateCatalog = { ...catalog(), STATIONS: [{ stationID: 7001, systemID: 30006002,
    name: "Pirate Base", corporationID: CORP, factionID: SERPENTIS, production: { manufacturing: {} } }] };
  const envelope = industryOffline.readOfflineIndustry(dbPath, {
    nowMs: NOW, catalog: pirateCatalog, factionID: SERPENTIS,
    resolveCorporationAffiliation: id => id === CORP ? { corporationID: CORP, factionID: SERPENTIS } : null,
  });
  const block = envelope.industry.detail.requests.pirateSupply;
  assert.equal(block.available, true);
  assert.equal(block.recordedAtMs, NOW - 5000);
  assert.equal(block.wingLimit, 6);
  assert.equal(block.deposits[0].status, "renewing");
  assert.equal(block.deposits[0].renewInMs, 7200000);
  assert.equal(block.deposits[0].remainingVolumeM3, 0);
  assert.equal(block.rows[0].destinationStationName, "Pirate Base");
  assert.equal(block.rows[0].assignment.items[0].crewState, "joined");
  assert.equal(block.rows[0].assignment.items[0].crew.family, "miner");
  assert.deepEqual(block.attempts[0].blockers, ["MISSING_ESCORT"]);
  assert.equal(readStore({ projection: { factionID: SERPENTIS } }).industry.detail.requests.pirateSupply.available, false);
});

test("offline Requests read row layout 2 (demands and pirate ledger in rows of their own) like the older layout", () => {
  const older = readStore({ store: { economy: requestEconomy() } }).industry.detail.requests;
  const demands = requestEconomy()[rows.ECONOMY_META_KEY].miningDemands;
  const table = requestEconomy({ miningDemands: undefined, rowSplitRevision: 2 });
  table[rows.ECONOMY_MINING_DEMANDS_GROUP] = demands;
  const newer = readStore({ store: { economy: table } }).industry.detail.requests;
  assert.ok(Object.keys(demands).length > 0);
  assert.deepEqual(newer, older, "the Requests view must not depend on which layout the demands were saved in");

  const CORP = 1000157, SERPENTIS = 500020;
  const entry = { total: 1, wingLimit: 6, deposits: [], attempts: {}, rows: [{ ownerID: "saved-trip",
    flightID: "saved-miner", factionID: SERPENTIS, corporationID: CORP, mode: "proactive", status: "outbound",
    typeID: 1230, sourceSystemID: 30006001, destinationStationID: 7001, requestedQuantity: 1000, createdAtMs: NOW - 10000 }] };
  const dbPath = writeStore({ economy: economyTable({
    livingUniverseMetaV2: { rowSplitRevision: 2 },
    [rows.PIRATE_SUPPLY_ROW_KEY]: { pirateMiningSupply: { revision: 4, recordedAtMs: NOW - 5000 } },
    [rows.PIRATE_SUPPLY_GROUP]: { [SERPENTIS]: entry },
  }) });
  const envelope = industryOffline.readOfflineIndustry(dbPath, { nowMs: NOW, catalog: { ...catalog(), STATIONS: [{ stationID: 7001, systemID: 30006002,
      name: "Pirate Base", corporationID: CORP, factionID: SERPENTIS, production: { manufacturing: {} } }] },
    factionID: SERPENTIS, resolveCorporationAffiliation: id => id === CORP ? { corporationID: CORP, factionID: SERPENTIS } : null });
  const block = envelope.industry.detail.requests.pirateSupply;
  assert.equal(block.available, true);
  assert.equal(block.recordedAtMs, NOW - 5000);
  assert.equal(block.wingLimit, 6);
  assert.equal(block.rows[0].ownerID, "saved-trip");
});

test("one read transaction returns nine factions and persisted station-local stock", () => {
  const envelope = readStore();
  assert.equal(envelope.available, true);
  assert.equal(envelope.industry.factions.length, 9);
  assert.equal(envelope.industry.factions.some(row => row.factionID === 500014), false);
  assert.equal(envelope.stockAvailable, true);
  assert.equal(envelope.capture.transaction, "sqlite-read-transaction");
  assert.equal(envelope.capture.economyGeneration, 12);
  assert.equal(envelope.capture.factionStockStationRows, 1);
  assert.equal(envelope.capture.factionStockAggregateRowsExcluded, 1);
  assert.equal(envelope.industry.detail.materials.find(row => row.typeID === 34).quantity, 60);
});

test("aggregate stock is excluded and completed grant custody stays corporation-attributed", () => {
  const detail = readStore({
    projection: { corporationID: CALDARI_INDUSTRY },
  }).industry.detail;
  assert.equal(detail.materials.find(row => row.typeID === 34).quantity, 60);
  assert.equal(detail.replacementSupply.summary.creditedGrantOperations, 1);
  assert.equal(detail.replacementSupply.corporationRows[0].corporationID, CALDARI_INDUSTRY);
});

test("offline permissions describe stock targets, non-base haul custody and excess-only sale for every pirate", () => {
  for (const factionID of [500010, 500011, 500012, 500019, 500020]) {
    const rules = readStore({ projection: { factionID } }).industry.detail.permissions.pirateOre;
    assert.equal(rules.currentRule, "stock-targets-plus-factory-inputs");
    assert.equal(rules.industrialStock, "retained-ore-at-authorized-bases");
    assert.equal(rules.nonBaseCustody, "hold-and-haul-with-real-carrier");
    assert.equal(rules.remainder, "cash-sale-only-above-targets-and-requests");
    assert.equal(rules.extension, "implemented");
  }
});

test("jobs, blueprint locks, deposits and demands preserve their source attribution", () => {
  const detail = readStore().industry.detail;
  assert.deepEqual(detail.building.map(row => row.jobID), ["running"]);
  assert.deepEqual(detail.built.map(row => row.jobID), ["completed"]);
  assert.equal(detail.blueprints[0].blueprintItemID, 9001);
  assert.equal(detail.gathered[0].corporationID, CALDARI_MINING);
  assert.equal(detail.gathered[0].attributionCorporationID, CALDARI_INDUSTRY);
  assert.equal(detail.demands[0].corporationID, CALDARI_MINING);
  assert.equal(detail.demands[0].attributionCorporationID, CALDARI_INDUSTRY);
});

test("offline pirate dropoffs retain their physical berth and freight request without becoming spendable stock", () => {
  const factionID = 500010;
  const corporationID = 1000141; // Guristas Production
  const berthID = 6999;
  const factoryID = 6003;
  const factory = { stationID: factoryID, systemID: 30000003, name: "Pirate Factory",
    corporationID, factionID, production: { manufacturing: {} } };
  const pirateCatalog = { ...catalog(), STATIONS: [factory],
    getStation: id => Number(id) === factoryID ? factory : null };
  const custody = { corporationID, factionID, stationID: berthID,
    token: "pirate-ore:pirate-deposit", depositID: "pirate-deposit",
    status: "held-for-haul", items: [{ typeID: 1230, quantity: 500 }] };
  const dropoff = { corporationID, factionID, stationID: berthID, typeID: 1230, available: 300 };
  const dbPath = writeStore({
    stock: stockTable({
      factionBalancesByID: {
        [`${factionID}:${factoryID}:34`]: { factionID, stationID: factoryID, typeID: 34, available: 60 },
      },
      factionMiningDropoffsByID: { [`${corporationID}:${berthID}:1230`]: dropoff },
      factionCustodyByID: { [`${corporationID}:${custody.token}`]: custody },
      deploymentsByCorporationID: {},
    }),
    economy: economyTable({
      [rows.ECONOMY_INDUSTRY_JOBS_GROUP]: {},
      [rows.ECONOMY_INDUSTRY_BLUEPRINTS_GROUP]: {},
      [rows.ECONOMY_INDUSTRY_PILOTS_GROUP]: {},
      [rows.ECONOMY_REPLACEMENT_DEMANDS_GROUP]: {},
      [rows.ECONOMY_DEPOSITS_GROUP]: {
        "pirate-deposit": { depositID: "pirate-deposit", corporationID,
          destinationStationID: berthID, arrivalStationID: berthID, status: "delivered",
          custodyMode: "route-station", settlement: "pirate-ore-held-for-haul",
          pirateOreSettlement: { corporationID, stationID: berthID, token: custody.token,
            custodyMode: "hold-and-haul", keptItems: custody.items, soldItems: [], amount: 0 },
          ore: [{ typeID: 1230, quantity: 500 }], oreUnits: 500, createdAtMs: NOW },
      },
      [rows.ECONOMY_JOBS_GROUP]: {
        "pirate-haul": { jobID: "pirate-haul", kind: "outpost_freight", factionLogistics: true,
          factionID, corporationID, status: "in_transit", sourceStationID: berthID,
          destinationStationID: factoryID, typeID: 1230, quantity: 200,
          assignedFlightID: "pirate-flight", createdAtMs: NOW },
      },
    }),
    rawRows: {
      [`${rows.FLIGHTS_GROUP}${rows.ROW_KEY_SEP}pirate-flight`]: JSON.stringify({
        flightID: "pirate-flight", family: "hauler", actorIDs: ["pirate-hauler"],
      }),
      [`${rows.ACTORS_GROUP}${rows.ROW_KEY_SEP}pirate-hauler`]: JSON.stringify({
        corporationID, role: "hauler", pilot: { characterName: "Pirate Hauler" },
      }),
    },
  });
  const envelope = industryOffline.readOfflineIndustry(dbPath, {
    nowMs: NOW, catalog: pirateCatalog, factionID,
  });
  assert.equal(envelope.available, true);
  assert.equal(envelope.capture.factionStockMiningDropoffRows, 1);
  assert.equal(envelope.capture.factionStockStationRows, 1, "held ore is not an available-stock row");
  assert.deepEqual(envelope.unreadableRows, {});
  const detail = envelope.industry.detail;
  assert.equal(detail.materials.find(row => row.typeID === 34).quantity, 60);
  assert.ok(!detail.materials.some(row => row.typeID === 1230 && row.quantity > 0));
  assert.equal(detail.custody[0].stationID, berthID);
  assert.equal(detail.custody[0].status, "held-for-haul");
  assert.equal(detail.gathered[0].stationID, berthID);
  assert.equal(detail.gathered[0].custodyMode, "route-station");
  assert.equal(detail.gathered[0].attributionCorporationID, corporationID);
  const freight = detail.requests.rows.find(row => row.requestID === "freight:pirate-haul");
  assert.equal(freight.sourceStationID, berthID);
  assert.equal(freight.destinationStationID, factoryID);
  assert.equal(freight.remainingQuantity, 200, "the request is the haul, not the 300 units still held");
  assert.equal(freight.assignment.state, "assigned");
  assert.equal(freight.assignment.items[0].crew.pilots[0].name, "Pirate Hauler");
});

test("unreadable mining dropoffs make offline faction stock partial without discarding its balances", () => {
  const envelope = readStore({ store: { rawStockRows: {
    [`factionMiningDropoffsByID${rows.ROW_KEY_SEP}bad`]: "{bad",
  } } });
  assert.equal(envelope.available, true);
  assert.deepEqual(envelope.unreadableRows.factionStock, { factionMiningDropoffsByID: 1 });
  assert.equal(envelope.industry.sources.factionStock.state, "partial");
  assert.equal(envelope.capture.factionStockMiningDropoffRows, 0);
  assert.equal(envelope.industry.detail.materials.find(row => row.typeID === 34).quantity, 60);
});

test("live and offline normalized reductions agree for the captured inputs", () => {
  const table = economyTable();
  const state = {
    industryJobs: table[rows.ECONOMY_INDUSTRY_JOBS_GROUP],
    miningDeposits: table[rows.ECONOMY_DEPOSITS_GROUP],
    replacementDemands: table[rows.ECONOMY_REPLACEMENT_DEMANDS_GROUP],
    industryBlueprints: table[rows.ECONOMY_INDUSTRY_BLUEPRINTS_GROUP],
    industryPilots: table[rows.ECONOMY_INDUSTRY_PILOTS_GROUP],
    metrics: table[rows.ECONOMY_META_KEY].metrics,
  };
  const factionStock = {
    state: "available", revision: 0,
    balances: [{ factionID: CALDARI, stationID: 6002, typeID: 34, available: 60 }],
    aggregateBalances: [{ factionID: CALDARI, typeID: 34, available: 60 }],
    custody: [], hulls: [], receipts: [], baseLosses: [], marketIntakes: [],
    deployments: Object.values(stockTable().deploymentsByCorporationID),
  };
  const live = inspector.getIndustryProjection({
    state, catalog: catalog(),
    industry: industryOffline.buildIndustryReader(state), factionStock,
    sourceRevisions: { economy: 12, factionStock: 0, population: 12, facilities: 0 },
    sourceAvailability: { economy: { state: "available", generation: 12 } },
    stockCacheStatus: null, enabled: true,
  }, { nowMs: NOW, factionID: CALDARI });
  const offline = readStore().industry;
  const normalize = payload => ({
    factions: payload.factions.map(row => ({
      factionID: row.factionID, state: row.state, stationCount: row.stationCount,
      materials: row.materials, products: row.products, activeJobs: row.activeJobs,
      jobsCompleted: row.jobsCompleted, blueprintCount: row.blueprintCount,
    })),
    detail: {
      factionID: payload.detail.factionID,
      materials: payload.detail.materials,
      products: payload.detail.products,
      building: payload.detail.building,
      built: payload.detail.built,
      gathered: payload.detail.gathered,
      demands: payload.detail.demands,
      blueprints: payload.detail.blueprints,
    },
  });
  assert.deepEqual(normalize(offline), normalize(live));
});

test("offline Halaima ice preserves the production supplier/requester shape", t => {
  const affiliations = require("../../server/src/space/npc/ambientTraffic/livingUniverseAffiliations");
  const originalResolver = affiliations.getCorporationAffiliation;
  t.mock.method(affiliations, "getCorporationAffiliation", corporationID =>
    Number(corporationID) === 1000009
      ? { corporationID: 1000009, corporationName: "Caldari Provisions",
          factionID: CALDARI, factionName: "Caldari State" }
      : originalResolver(corporationID));
  const halaima = { stationID: 60000880, systemID: 30002781,
    corporationID: 1000009, factionID: CALDARI, name: "Halaima", production: {} };
  const testCatalog = { ...catalog(), STATIONS: [...STATIONS, halaima],
    getStation: id => Number(id) === halaima.stationID ? halaima : catalog().getStation(id) };
  const deposit = { depositID: "ice-halaima", corporationID: 1000009,
    supplierCorporationID: CALDARI_MINING, requestedCorporationID: 1000009,
    requestedFactionID: CALDARI, destinationStationID: 60000880,
    resourceFamily: "ice", status: "credited", oreUnits: 2000,
    ore: [{ typeID: 16265, quantity: 2000 }], createdAtMs: NOW };
  const dbPath = writeStore({ economy: economyTable({
    [rows.ECONOMY_DEPOSITS_GROUP]: { ice: deposit },
  }) });
  for (const corporationID of [1000009, CALDARI_MINING]) {
    const result = industryOffline.readOfflineIndustry(dbPath, {
      nowMs: NOW, catalog: testCatalog, factionID: CALDARI, corporationID,
    });
    assert.equal(result.available, true);
    assert.equal(result.industry.detail.gathered.length, 1);
    const row = result.industry.detail.gathered[0];
    assert.equal(row.corporationID, 1000009);
    assert.equal(row.supplierCorporationID, CALDARI_MINING);
    assert.equal(row.requestedCorporationID, 1000009);
    assert.equal(row.attributionCorporationID, 1000009);
    assert.equal(row.stationID, 60000880);
    assert.equal(result.industry.factions.find(row => row.factionID === CALDARI)
      .corporations.find(row => row.corporationID === CALDARI_MINING).employedDeposits, 1);
  }
});

test("missing faction stock is unavailable rather than a zero market inference", () => {
  const envelope = readStore({ store: { stock: null } });
  assert.equal(envelope.available, true);
  assert.equal(envelope.stockAvailable, false);
  assert.equal(envelope.industry.sources.factionStock.state, "unavailable");
  assert.equal(envelope.industry.detail.materials[0].quantity, 0);
  assert.equal(envelope.industry.detail.materials[0].target, 100);
  assert.equal(envelope.industry.factions.find(row => row.factionID === CALDARI).state,
    "partial-offline");
});

test("an incomplete economy generation is readable and individually partial", () => {
  const table = economyTable();
  table[rows.ECONOMY_MANIFEST_KEY].status = "building";
  const envelope = readStore({ store: { economy: table } });
  assert.equal(envelope.available, true);
  assert.equal(envelope.snapshot.complete, false);
  assert.equal(envelope.industry.sources.economy.state, "partial");
  assert.equal(envelope.industry.factions.find(row => row.factionID === CALDARI).state,
    "partial-offline");
});

test("unreadable economy and faction rows are exposed by source", () => {
  const envelope = readStore({
    store: {
      rawRows: {
        [`${rows.ECONOMY_INDUSTRY_JOBS_GROUP}${rows.ROW_KEY_SEP}bad`]: "{bad",
      },
      rawStockRows: {
        [`factionReceiptsByID${rows.ROW_KEY_SEP}bad`]: "{bad",
      },
    },
  });
  assert.deepEqual(envelope.unreadableRows, {
    industryJobs: 1,
    factionStock: { factionReceiptsByID: 1 },
  });
  assert.equal(envelope.industry.sources.economy.state, "partial");
  assert.equal(envelope.industry.sources.factionStock.state, "partial");
  assert.equal(envelope.stockAvailable, true,
    "readable station balances remain usable while the corrupt receipt is explicit");
  assert.equal(envelope.industry.detail.building.length, 1);
});

test("no catalog or database is an explicit refusal", () => {
  const dbPath = writeStore();
  const noCatalog = industryOffline.readOfflineIndustry(dbPath, { nowMs: NOW, catalog: null });
  assert.equal(noCatalog.available, false);
  assert.match(noCatalog.message, /catalog is not available/);
  const missing = industryOffline.readOfflineIndustry(
    path.join(os.tmpdir(), "lu-industry-246-missing.sqlite"),
    { nowMs: NOW, catalog: catalog() },
  );
  assert.equal(missing.available, false);
  assert.match(missing.message, /No game store/);
});

test("merge prefers live and otherwise retains offline faction-stock availability", () => {
  const offline = readStore();
  const snapshot = industryOffline.mergeIndustry({ online: false, error: "no bridge" }, offline);
  assert.equal(snapshot.source, "snapshot");
  assert.equal(snapshot.stockAvailable, true);
  assert.equal(snapshot.capture.economyGeneration, 12);
  const live = industryOffline.mergeIndustry({
    running: true, factions: [{ factionID: CALDARI }], detail: null,
  }, offline);
  assert.equal(live.source, "live");
  assert.equal(live.stockAvailable, true);
});

test("neither source returns nine unavailable navigation rows", () => {
  const merged = industryOffline.mergeIndustry(
    { online: false, error: "no bridge" },
    { available: false, message: "no database", snapshot: null },
  );
  assert.equal(merged.running, false);
  assert.equal(merged.factions.length, 9);
  assert.ok(merged.factions.every(row => row.state === "unavailable"));
});

// ---- the Requests view, off the rows ----------------------------------------

const SEP = rows.ROW_KEY_SEP;

function requestEconomy(extraMeta = {}) {
  const table = economyTable({
    [rows.ECONOMY_META_KEY]: {
      metrics: { oreUnitsMined: 500 },
      miningDemands: {
        "98190101:1230": {
          demandID: "98190101:1230", status: "open", corporationID: CALDARI_MINING,
          stationID: 6001, factionID: CALDARI, resourceFamily: "ore", oreTypeID: 1230,
          oreTypeName: "1230", requestedUnits: 4000, raisedAtMs: NOW - 3_600_000,
          missionID: "MM-1", reason: "corporation-stock-for-future-resale",
        },
      },
      ...extraMeta,
    },
    [rows.ECONOMY_JOBS_GROUP]: {
      "LEF-1": {
        jobID: "LEF-1", kind: "outpost_freight", factionLogistics: true, factionID: CALDARI,
        corporationID: CALDARI_INDUSTRY, status: "in_transit", sourceStationID: 6001,
        destinationStationID: 6002, typeID: 34, typeName: "Tritanium", quantity: 250,
        assignedFlightID: "flight-1", createdAtMs: NOW - 600_000,
      },
      "LEF-0": {
        jobID: "LEF-0", kind: "outpost_freight", factionLogistics: true, factionID: CALDARI,
        corporationID: CALDARI_INDUSTRY, status: "delivered", sourceStationID: 6001,
        destinationStationID: 6002, typeID: 34, quantity: 5, assignedFlightID: "flight-0",
      },
    },
    [rows.ECONOMY_PROCUREMENT_ORDERS_GROUP]: {
      1: {
        orderID: "1", corporationID: CALDARI_INDUSTRY, stationID: 6002, typeID: 34,
        typeName: "Tritanium", price: 5, enteredQuantity: 900, remainingQuantity: 800,
        filledQuantity: 100, state: "open", createdAtMs: NOW - 7_200_000,
      },
    },
  });
  return table;
}

const REQUEST_ROWS = {
  [`${rows.FLIGHTS_GROUP}${SEP}flight-1`]: JSON.stringify({
    flightID: "flight-1", family: "hauler", actorIDs: ["actor-1", "actor-2"],
  }),
  [`${rows.FLIGHTS_GROUP}${SEP}flight-2`]: JSON.stringify({
    flightID: "flight-2", family: "miner", actorIDs: ["actor-3"],
  }),
  [`${rows.ACTORS_GROUP}${SEP}actor-1`]: JSON.stringify({
    corporationID: CALDARI_INDUSTRY, corporationName: "Caldari Haulage", role: "hauler",
    pilot: { characterName: "Ilse Marrow" },
  }),
  [`${rows.ACTORS_GROUP}${SEP}actor-2`]: JSON.stringify({
    corporationID: CALDARI_INDUSTRY, role: "escort", pilot: { characterName: "Ted Vanko" },
  }),
  [`${rows.ACTORS_GROUP}${SEP}actor-3`]: JSON.stringify({
    corporationID: CALDARI_MINING, corporationName: "Caldari Mining Company", role: "miner",
    pilot: { characterName: "Dale Mercer" },
  }),
};

// The mining mission store is its own table in the same game store.
function writeMissionTable(dbPath, missions) {
  const connection = new DatabaseSync(dbPath);
  try {
    connection.exec('CREATE TABLE "miningMissionState" (key TEXT PRIMARY KEY, json TEXT NOT NULL)');
    const insert = connection.prepare('INSERT INTO "miningMissionState" (key, json) VALUES (?, ?)');
    insert.run("missionsByID", "{}");
    for (const mission of missions) insert.run(`missionsByID${SEP}${mission.missionID}`, JSON.stringify(mission));
  } finally {
    connection.close();
  }
}

function readRequests({ missions = null, economy = requestEconomy(), names = null } = {}) {
  const dbPath = writeStore({ economy, rawRows: REQUEST_ROWS });
  if (missions) writeMissionTable(dbPath, missions);
  return industryOffline.readOfflineIndustry(dbPath, {
    nowMs: NOW, catalog: catalog(), factionID: CALDARI, names,
  }).industry.detail.requests;
}

test("a stopped server still lists its open requests, with the mission and crew that carry them", () => {
  const block = readRequests({
    missions: [{ missionID: "MM-1", phase: "mining", flightID: "flight-2", systemID: 30000777, deliveredUnits: 1000 }],
    names: {
      stationName: id => (id === 6001 ? "Mining Base" : null),
      systemName: id => `System ${id}`,
      stationSystemID: () => 0,
    },
  });
  const byRequest = new Map(block.rows.map(row => [row.requestID, row]));
  assert.deepEqual([...byRequest.keys()].sort(),
    ["freight:LEF-1", "mining:98190101:1230", "procurement:1"],
    "a delivered job is not a request, and the demand row for a hull is not there without one");

  const freight = byRequest.get("freight:LEF-1");
  assert.equal(freight.assignment.state, "assigned");
  assert.equal(freight.assignment.items[0].crew.family, "hauler");
  assert.deepEqual(freight.assignment.items[0].crew.pilots.map(pilot => pilot.name),
    ["Ilse Marrow", "Ted Vanko"]);
  assert.equal(freight.assignment.items[0].crew.corporationName, "Caldari Haulage");
  assert.equal(freight.sourceStationName, "Mining Base", "the resolver names a station the catalog row lacks");

  const mining = byRequest.get("mining:98190101:1230");
  assert.equal(mining.assignment.state, "assigned");
  assert.equal(mining.assignment.items[0].missionID, "MM-1");
  assert.equal(mining.assignment.items[0].crew.pilots[0].name, "Dale Mercer");
  assert.equal(mining.deliveredQuantity, 1000);
  assert.equal(mining.remainingQuantity, 3000);
  assert.equal(mining.sourceSystemName, "System 30000777");
  assert.equal(mining.typeName, "Veldspar", "the demand's numeric name is replaced by the catalog's");

  const order = byRequest.get("procurement:1");
  assert.equal(order.assignment.state, "not_assigned_by_design");
  assert.equal(order.deliveredQuantity, 100);

  assert.equal(block.kinds.production_input.state, "partial",
    "the stock-class inputs are in memory only and the block says so");
  assert.match(block.kinds.production_input.reason, /stopped server cannot recompute/);
  assert.equal(block.kinds.mining.state, "available");
});

test("a vanished flight or mission record is reported, not invented", () => {
  const block = readRequests({ missions: [] });
  const mining = block.rows.find(row => row.kind === "mining");
  assert.equal(mining.assignment.state, "unassigned");
  assert.equal(mining.assignment.reason, "MISSION_RECORD_MISSING");
  assert.equal(mining.assignment.items[0].missionState, "record_missing");

  const noTable = readRequests({ missions: null });
  assert.equal(noTable.rows.find(row => row.kind === "mining").assignment.reason,
    "MISSION_RECORD_MISSING", "no mission table at all reads the same as a missing row");

  const economy = requestEconomy();
  economy[rows.ECONOMY_JOBS_GROUP]["LEF-1"].assignedFlightID = "flight-gone";
  const gone = readRequests({ economy });
  const freight = gone.rows.find(row => row.kind === "freight");
  assert.equal(freight.assignment.state, "assigned");
  assert.equal(freight.assignment.items[0].crewState, "flight_gone");
  assert.equal(freight.assignment.items[0].crew, null);
});

test("mining demands are unavailable, not empty, when the meta row cannot say", () => {
  const economy = requestEconomy();
  delete economy[rows.ECONOMY_META_KEY];
  const block = readRequests({ economy });
  assert.equal(block.kinds.mining.state, "unavailable");
  assert.equal(block.kinds.mining.total, 0);
  assert.equal(block.kinds.freight.state, "available");
});

test("live and offline agree about which requests are open and who carries them", () => {
  const table = requestEconomy();
  const meta = table[rows.ECONOMY_META_KEY];
  const state = {
    industryJobs: table[rows.ECONOMY_INDUSTRY_JOBS_GROUP],
    miningDeposits: table[rows.ECONOMY_DEPOSITS_GROUP],
    replacementDemands: table[rows.ECONOMY_REPLACEMENT_DEMANDS_GROUP],
    industryBlueprints: table[rows.ECONOMY_INDUSTRY_BLUEPRINTS_GROUP],
    industryPilots: table[rows.ECONOMY_INDUSTRY_PILOTS_GROUP],
    jobs: table[rows.ECONOMY_JOBS_GROUP],
    campaignDemands: {},
    miningDemands: meta.miningDemands,
    procurement: { orders: table[rows.ECONOMY_PROCUREMENT_ORDERS_GROUP] },
    metrics: meta.metrics,
  };
  const live = inspector.getIndustryProjection({
    state, catalog: catalog(), industry: industryOffline.buildIndustryReader(state),
    factionStock: { state: "available", revision: 0, balances: [], aggregateBalances: [],
      custody: [], hulls: [], receipts: [], baseLosses: [], marketIntakes: [], deployments: [] },
    sourceRevisions: { economy: 12, factionStock: 0, population: 12, facilities: 0 },
    sourceAvailability: { economy: { state: "available", generation: 12 } },
    stockCacheStatus: null, enabled: true,
    requestSources: {
      getMission: () => ({ phase: "mining", flightID: "flight-2", systemID: 30000777, deliveredUnits: 1000 }),
    },
  }, { nowMs: NOW, factionID: CALDARI }).detail.requests;
  const offline = readRequests({
    missions: [{ missionID: "MM-1", phase: "mining", flightID: "flight-2", systemID: 30000777, deliveredUnits: 1000 }],
  });
  const shape = block => block.rows.map(row => ({
    id: row.requestID, kind: row.kind, remaining: row.remainingQuantity, status: row.status,
    assignment: row.assignment.state, corporationID: row.corporationID,
    ids: row.assignment.items.map(item => item.jobID || item.missionID || item.flightID),
  }));
  assert.deepEqual(shape(offline), shape(live));
  assert.deepEqual(
    Object.fromEntries(Object.entries(offline.kinds).map(([kind, row]) => [kind, row.total])),
    Object.fromEntries(Object.entries(live.kinds).map(([kind, row]) => [kind, row.total])));
});

// ---- coverage carried over from the pre-faction reader ------------------------
//
// These cases belonged to the original corporation-keyed industryOffline tests. The
// behaviours they pin still exist in the faction-keyed reader, so they are restated
// against its envelope. Not restored, because the behaviour was replaced rather than
// kept: the "same projection as live" and "off disk equals off memory" pair (now
// "live and offline normalized reductions agree"), the single-corporation overview
// totals (now the faction rail's rows), and station stock reading as absent for the
// whole snapshot (faction stock is persisted now; "missing faction stock is
// unavailable" covers the one case that remains).

test("the headline counters come off the meta row and the pending deposits off the rows", () => {
  const totals = readStore().industry.totals;
  assert.equal(totals.oreUnitsMined, 500);
  assert.equal(totals.miningRuns, 1);
  assert.equal(totals.mineralUnitsRefined, 200);
  assert.equal(totals.inputUnitsConsumed, 100);
  assert.deepEqual(totals.lifetimeIndustry,
    { jobsCompleted: 1, outputUnitsProduced: 3, inputUnitsConsumed: 100 },
    "the lifetime counters are the meta row's");
  // The completed and running counts are read off the job rows themselves.
  assert.equal(totals.jobsCompleted, 1);
  assert.equal(totals.outputUnitsProduced, 3);
  assert.equal(totals.pendingMiningDeposits, 1);
  assert.equal(totals.activeJobs, 1, "the running job, by the shared active-status set");
});

test("the blueprint and workforce rollups are the inspector's own, computed from the rows", () => {
  const totals = readStore().industry.totals;
  const table = economyTable();
  const state = {
    industryBlueprints: table[rows.ECONOMY_INDUSTRY_BLUEPRINTS_GROUP],
    industryPilots: table[rows.ECONOMY_INDUSTRY_PILOTS_GROUP],
    industryJobs: table[rows.ECONOMY_INDUSTRY_JOBS_GROUP],
    metrics: table[rows.ECONOMY_META_KEY].metrics,
  };
  assert.deepEqual(totals.blueprints, inspector.summarizeIndustryBlueprints(state));
  assert.deepEqual(totals.workforce, inspector.summarizeIndustryWorkforce(state));
  assert.equal(totals.blueprints.originals, 1);
  assert.equal(totals.workforce.total, 1);
});

test("a corrupt or metric-less meta row loses the counters and nothing else", () => {
  const economy = economyTable();
  economy[rows.ECONOMY_META_KEY] = { storageSchemaVersion: 2 };
  const envelope = readStore({ store: { economy } });
  assert.equal(envelope.available, true);
  assert.equal(envelope.industry.totals.oreUnitsMined, 0);
  assert.equal(envelope.industry.totals.lifetimeIndustry.jobsCompleted, 0);
  assert.equal(envelope.industry.totals.jobsCompleted, 1, "the job rows are untouched");
  assert.equal(envelope.industry.totals.activeJobs, 1, "the job rows are untouched");
  assert.equal(envelope.industry.totals.pendingMiningDeposits, 1);

  // A meta row that is not JSON at all reads the same way.
  const dbPath = writeStore();
  const connection = new DatabaseSync(dbPath);
  try {
    connection.prepare(`UPDATE "${rows.NPC_TABLE}" SET json = ? WHERE key = ?`)
      .run("{not json", rows.ECONOMY_META_KEY);
  } finally {
    connection.close();
  }
  const broken = industryOffline.readOfflineIndustry(dbPath, {
    nowMs: NOW, catalog: catalog(), factionID: CALDARI,
  });
  assert.equal(broken.available, true);
  assert.equal(broken.industry.totals.oreUnitsMined, 0);
  assert.equal(broken.industry.totals.activeJobs, 1);
});

test("the snapshot's age and staleness come off the manifest", () => {
  const fresh = readStore();
  assert.equal(fresh.snapshot.ageMs, 5_000);
  assert.equal(fresh.snapshot.stale, false);
  assert.equal(fresh.snapshot.generation, 12);
  assert.equal(fresh.snapshot.complete, true);

  const economy = economyTable();
  economy[rows.ECONOMY_MANIFEST_KEY] = {
    ...economy[rows.ECONOMY_MANIFEST_KEY],
    // Past twice the longest write interval, the ceiling universe.js and bots.js use.
    snapshotUpdatedAtMs: NOW - (industryOffline.MAX_PERSIST_INTERVAL_MS * 2) - 1,
  };
  assert.equal(readStore({ store: { economy } }).snapshot.stale, true);

  const edge = economyTable();
  edge[rows.ECONOMY_MANIFEST_KEY] = {
    ...edge[rows.ECONOMY_MANIFEST_KEY],
    snapshotUpdatedAtMs: NOW - (industryOffline.MAX_PERSIST_INTERVAL_MS * 2),
  };
  assert.equal(readStore({ store: { economy: edge } }).snapshot.stale, false,
    "exactly twice the interval is not yet stale");
});

test("an economy that has never been written is told apart from an empty one", () => {
  const economy = economyTable();
  delete economy[rows.ECONOMY_MANIFEST_KEY];
  const envelope = readStore({ store: { economy } });
  assert.equal(envelope.available, false);
  assert.equal(envelope.industry, null);
  assert.match(envelope.message, /never been written/);

  // A manifest with no jobs or deposits is a real, quiet economy.
  const quiet = economyTable({
    [rows.ECONOMY_INDUSTRY_JOBS_GROUP]: {},
    [rows.ECONOMY_DEPOSITS_GROUP]: {},
  });
  const quietEnvelope = readStore({ store: { economy: quiet } });
  assert.equal(quietEnvelope.available, true);
  assert.equal(quietEnvelope.industry.totals.activeJobs, 0);
  assert.equal(quietEnvelope.industry.totals.pendingMiningDeposits, 0);
});

test("a game store with no population table says so and names the table", () => {
  if (!scratchDir) scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-industry-246-"));
  const dbPath = path.join(scratchDir, `bare-${sequence++}.sqlite`);
  const connection = new DatabaseSync(dbPath);
  try {
    connection.exec("CREATE TABLE somethingElse (key TEXT PRIMARY KEY)");
  } finally {
    connection.close();
  }
  const envelope = industryOffline.readOfflineIndustry(dbPath, {
    nowMs: NOW, catalog: catalog(), factionID: CALDARI,
  });
  assert.equal(envelope.available, false);
  assert.equal(envelope.industry, null);
  assert.ok(envelope.message.includes(rows.NPC_TABLE), envelope.message);
});

test("the group skeleton row is not read as an entity", () => {
  // explodeToRows writes a bare row named for an empty group so the group
  // round-trips. A reader that matched it would invent an entity keyed "".
  const economy = economyTable({ [rows.ECONOMY_DEPOSITS_GROUP]: {} });
  const dbPath = writeStore({ economy });
  const connection = new DatabaseSync(dbPath);
  try {
    const skeleton = connection
      .prepare(`SELECT key FROM "${rows.NPC_TABLE}" WHERE key = ?`)
      .get(rows.ECONOMY_DEPOSITS_GROUP);
    assert.ok(skeleton, "the fixture really carries the skeleton row");
  } finally {
    connection.close();
  }
  const envelope = industryOffline.readOfflineIndustry(dbPath, {
    nowMs: NOW, catalog: catalog(), factionID: CALDARI, corporationID: CALDARI_INDUSTRY,
  });
  assert.deepEqual(envelope.unreadableRows, {}, "the skeleton row is not an unreadable entity either");
  assert.deepEqual(envelope.industry.detail.gathered, []);
  assert.equal(envelope.industry.totals.pendingMiningDeposits, 0);
});

test("a station with no authored corporation is resolved by the injected owner lookup", () => {
  const stripped = {
    ...catalog(),
    STATIONS: STATIONS.map(({ corporationID, ...rest }) => rest),
  };
  stripped.getStation = stationID =>
    stripped.STATIONS.find(row => row.stationID === Number(stationID)) || null;

  const withOwner = readStore({ projection: {
    catalog: stripped,
    stationOwner: station => (station.stationID === 6001 ? CALDARI_MINING : 0),
  } }).industry;
  const ownerOf = (industry, stationID) => industry.detail.stations
    .find(row => row.stationID === stationID)?.ownerCorporationID || 0;
  assert.equal(ownerOf(withOwner, 6001), CALDARI_MINING, "the lookup names the owner");
  assert.equal(ownerOf(withOwner, 6002), 0, "a station it does not name has none");

  // Without a lookup only authored ownership counts, and nothing throws.
  const withoutOwner = readStore({ projection: { catalog: stripped } });
  assert.equal(withoutOwner.available, true);
  assert.equal(ownerOf(withoutOwner.industry, 6001), 0, "an unowned station has no corporation");
  // The authored catalog names its owners with no lookup at all.
  assert.equal(ownerOf(readStore().industry, 6001), CALDARI_MINING);
  assert.equal(ownerOf(readStore().industry, 6002), CALDARI_INDUSTRY);
});

test("a stopped server's snapshot keeps the live half's reason, and silence names one", () => {
  const offline = readStore();
  const stopped = industryOffline.mergeIndustry({ online: false, error: "no handshake file" }, offline);
  assert.equal(stopped.source, "snapshot");
  assert.equal(stopped.liveReason, "no handshake file");
  assert.equal(stopped.snapshot.generation, 12);

  // The economy being switched off is a different answer from the server being down; only the
  // live half can tell them apart, so its reason is carried through.
  const off = industryOffline.mergeIndustry(
    { running: false, reason: "the living economy is off -- set xeve.livingEconomyEnabled" }, offline);
  assert.equal(off.source, "snapshot");
  assert.match(off.liveReason, /livingEconomyEnabled/);

  const silent = industryOffline.mergeIndustry(null, null);
  assert.equal(silent.source, "none");
  assert.equal(silent.running, false);
  assert.match(silent.reason, /not answering/);
});
