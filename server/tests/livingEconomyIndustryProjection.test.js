"use strict";

// #246 deliberately replaces the old corporation-navigation contract. These
// fixtures keep its useful regression shapes (including the historical 43-job
// and 113 migration-row cases) without presenting either as live-save evidence.

require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const inspector = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingEconomyInspector",
));
const universeFactory = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const affiliations = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingUniverseAffiliations",
));
const livingWorld = require("./helpers/livingWorld");

const NOW = 1_787_600_000_000;
const CALDARI = 500001;
const MINMATAR = 500002;
const CALDARI_INDUSTRY = 98190102;
const CALDARI_MINING = 98190101;
const HYASYODA = 1000005;
const DEEP_CORE = 1000006;
const HALAIMA_OWNER = 1000009;
const HALAIMA_STATION = 60000880;

const FACTION_NAMES = new Map([
  [500001, "Caldari State"], [500002, "Minmatar Republic"],
  [500003, "Amarr Empire"], [500004, "Gallente Federation"],
  [500010, "Guristas Pirates"], [500011, "Angel Cartel"],
  [500012, "Blood Raider Covenant"], [500019, "Sansha's Nation"],
  [500020, "Serpentis"],
]);

function affiliation(corporationID, factionID = CALDARI, name = null) {
  return {
    corporationID,
    corporationName: name || `Corporation ${corporationID}`,
    factionID,
    factionName: FACTION_NAMES.get(factionID),
    raceID: factionID === MINMATAR ? 2 : 1,
    source: corporationID >= 98_000_000 ? "empire-employer" : "fixture-corporations-table",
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

function catalog(stations = [station(6001, HYASYODA), station(6002, DEEP_CORE)]) {
  const byStation = new Map(stations.map(row => [row.stationID, row]));
  const goods = [
    { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4 },
    { typeID: 587, name: "Rifter", category: "frigate", priceAnchor: 400_000 },
    { typeID: 1230, name: "Veldspar", category: "ore", priceAnchor: 10 },
  ];
  const byGood = new Map(goods.map(row => [row.typeID, row]));
  return {
    STATIONS: stations,
    GOODS: goods,
    CATEGORY: {
      LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral",
      ICE_PRODUCT: "ice_product", ORE: "ore", SALVAGE: "salvage", SCRAP: "scrap",
    },
    getStation: stationID => byStation.get(Number(stationID)) || null,
    getGood: typeID => byGood.get(Number(typeID)) || null,
    getTargetQuantity: (row, good) => row && good && good.typeID === 34 ? 100 : 0,
  };
}

function industry() {
  return {
    BLUEPRINT_TARGET_ME: 8,
    BLUEPRINT_TARGET_TE: 16,
    getStationCorporationID: row => Number(row && row.corporationID) || 0,
    getStatus: state => ({
      activeJobs: Object.values(state.industryJobs || {}).filter(inspector.isActiveIndustryJob).length,
      jobsCompleted: Number(state.metrics && state.metrics.industryJobsCompleted) || 0,
      outputUnitsProduced: Number(state.metrics && state.metrics.industryOutputUnitsProduced) || 0,
      inputUnitsConsumed: Number(state.metrics && state.metrics.industryInputUnitsConsumed) || 0,
      workforce: inspector.summarizeIndustryWorkforce(state),
      blueprints: inspector.summarizeIndustryBlueprints(state),
    }),
  };
}

function job(jobID, corporationID, stationID, overrides = {}) {
  return {
    jobID,
    corporationID,
    stationID,
    systemID: 30000001,
    status: "running",
    activity: "manufacturing",
    productTypeID: 587,
    productTypeName: "Rifter",
    productQuantity: 1,
    createdAtMs: NOW - 1_000,
    endsAtMs: NOW + 1_000,
    ...overrides,
  };
}

function baseDeps(overrides = {}) {
  const affiliations = new Map([
    [CALDARI_INDUSTRY, affiliation(CALDARI_INDUSTRY, CALDARI, "Caldari Industrial Company")],
    [HYASYODA, affiliation(HYASYODA, CALDARI, "Hyasyoda Corporation")],
    [DEEP_CORE, affiliation(DEEP_CORE, CALDARI, "Deep Core Mining Inc.")],
  ]);
  return {
    state: {
      industryJobs: {}, miningDeposits: {}, replacementDemands: {},
      industryBlueprints: {}, industryPilots: {}, metrics: {},
      ...(overrides.state || {}),
    },
    catalog: overrides.catalog || catalog(),
    industry: industry(),
    factionStock: {
      state: "available", revision: 7, balances: [], aggregateBalances: [],
      custody: [], hulls: [], receipts: [], deployments: [], baseLosses: [], marketIntakes: [],
      ...(overrides.factionStock || {}),
    },
    sourceRevisions: { economy: 11, factionStock: 7, population: 13, facilities: 9 },
    stockCacheStatus: { ready: true, rows: 0, catalogKeys: 0 },
    resolveCorporationAffiliation: corporationID =>
      affiliations.get(Number(corporationID)) ||
      (typeof overrides.resolveCorporationAffiliation === "function"
        ? overrides.resolveCorporationAffiliation(corporationID)
        : null),
    enabled: true,
  };
}

test("navigation is always the canonical nine factions and excludes ORE", () => {
  const projection = inspector.getIndustryProjection(baseDeps(), { nowMs: NOW });
  assert.equal(projection.factions.length, 9);
  assert.deepEqual(projection.factions.map(row => row.factionID),
    [500001, 500002, 500003, 500004, 500010, 500011, 500012, 500019, 500020]);
  assert.equal(projection.factions.some(row => row.factionID === 500014), false);
});

test("custom empire employers and ordinary corporations use named authorities", () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(affiliations.getCorporationAffiliation(CALDARI_INDUSTRY))
      .filter(([key]) => ["corporationID", "factionID", "source"].includes(key))),
    { corporationID: CALDARI_INDUSTRY, factionID: CALDARI, source: "empire-employer" },
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(affiliations.getCorporationAffiliation(HYASYODA))
      .filter(([key]) => ["corporationID", "factionID", "source"].includes(key))),
    { corporationID: HYASYODA, factionID: CALDARI,
      source: "living-universe-affiliations" },
  );
});

test("empty, warming, partial-offline, unavailable and error states stay distinct", () => {
  const empty = inspector.getIndustryProjection(baseDeps(), { nowMs: NOW });
  assert.ok(empty.factions.every(row => row.state === "empty"));

  const warmingDeps = baseDeps({ factionStock: { state: "warming" } });
  const warming = inspector.getIndustryProjection(warmingDeps, { nowMs: NOW });
  assert.ok(warming.factions.every(row => row.state === "warming"));

  const partialDeps = baseDeps({ factionStock: { state: "partial" } });
  const partial = inspector.getIndustryProjection(partialDeps, { nowMs: NOW });
  assert.ok(partial.factions.every(row => row.state === "partial-offline"));

  const unavailableDeps = baseDeps({ factionStock: { state: "unavailable" } });
  unavailableDeps.sourceAvailability = { economy: { state: "unavailable" } };
  const unavailable = inspector.getIndustryProjection(unavailableDeps, { nowMs: NOW });
  assert.ok(unavailable.factions.every(row => row.state === "unavailable"));

  const errorDeps = baseDeps({ factionStock: { state: "error" } });
  const failed = inspector.getIndustryProjection(errorDeps, { nowMs: NOW });
  assert.ok(failed.factions.every(row => row.state === "error"));
});

test("pirate rows remain visible with missing facility and route blockers", () => {
  const projection = inspector.getIndustryProjection(baseDeps(), {
    factionID: 500010,
    nowMs: NOW,
  });
  assert.equal(projection.detail.known, true);
  assert.ok(projection.detail.blockers.includes("PIRATE_INDUSTRY_FACILITY_MISSING"));
  assert.ok(projection.detail.blockers.includes("PIRATE_LOGISTICS_ROUTE_SOURCE_UNAVAILABLE"));
  assert.equal(projection.detail.permissions.pirateOre.currentRule, "stock-targets-plus-factory-inputs");
  assert.equal(projection.detail.permissions.pirateOre.industrialStock, "retained-ore-at-authorized-bases");
  assert.equal(projection.detail.permissions.pirateOre.nonBaseCustody, "hold-and-haul-with-real-carrier");
  assert.equal(projection.detail.permissions.pirateOre.remainder, "cash-sale-only-above-targets-and-requests");
  assert.equal(projection.detail.permissions.pirateOre.extension, "implemented");
});

test("a special employer job with no catalog station owner row remains navigable", () => {
  const deps = baseDeps({
    state: { industryJobs: { hidden: job("hidden", CALDARI_INDUSTRY, 6001) } },
  });
  const faction = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW });
  assert.equal(faction.detail.known, true);
  assert.deepEqual(faction.detail.building.map(row => row.jobID), ["hidden"]);
  assert.ok(faction.factions.find(row => row.factionID === CALDARI).corporations
    .some(row => row.corporationID === CALDARI_INDUSTRY));

  const corporation = inspector.getIndustryProjection(deps, {
    factionID: CALDARI, corporationID: CALDARI_INDUSTRY, nowMs: NOW,
  });
  assert.deepEqual(corporation.detail.stations, []);
  assert.equal(corporation.detail.factionStations.length, 2);
  assert.deepEqual(corporation.detail.building.map(row => row.jobID), ["hidden"]);
});

test("unknown and conflicting corporation mappings stay explicit and uncounted", () => {
  const deps = baseDeps({
    state: {
      industryJobs: {
        unknown: job("unknown", 777777, 6001, { factionID: CALDARI }),
        conflict: job("conflict", HYASYODA, 6001, { factionID: MINMATAR }),
      },
    },
  });
  const projection = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW });
  assert.ok(projection.diagnostics.unknownCorporations.includes(777777));
  assert.equal(projection.diagnostics.conflictingMappings.length, 1);
  assert.equal(projection.factions.reduce((sum, row) => sum + row.activeJobs, 0), 0);
  assert.equal(projection.totals.activeJobs, 0,
    "unmapped/conflicting records remain diagnostics rather than hidden global work");
});

test("station stock is reduced once per faction and aggregate rows are excluded", () => {
  const deps = baseDeps({
    factionStock: {
      balances: [{ factionID: CALDARI, stationID: 6001, typeID: 34, available: 12 }],
      aggregateBalances: [{ factionID: CALDARI, typeID: 34, available: 12 }],
      marketIntakes: [{
        token: "faction-market:500001:1:1", factionID: CALDARI,
        corporationID: HYASYODA, stationID: 6001,
        items: [{ typeID: 34, quantity: 4 }],
      }],
      deployments: [{
        corporationID: HYASYODA,
        operations: {
          "pilot-genesis:actor-1": {
            status: "credited", authority: "living-universe-genesis", actorID: "actor-1",
          },
        },
      }],
    },
  });
  const faction = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW });
  assert.equal(faction.detail.materials.find(row => row.typeID === 34).quantity, 12);
  assert.equal(faction.detail.stockBalances[0].sourceID, "500001:6001:34");
  assert.equal(faction.diagnostics.excludedAggregateBalanceRows, 1);
  assert.equal(faction.reconciliation.stationBalanceUnits, 12);
  assert.equal(faction.reconciliation.aggregateBalanceRowsExcluded, 1);
  assert.equal(faction.reconciliation.uniqueSourceRows.factionMarketIntakes, 1);
  assert.equal(faction.detail.marketIntakes[0].token, "faction-market:500001:1:1");
  const a = inspector.getIndustryProjection(deps, {
    factionID: CALDARI, corporationID: HYASYODA, nowMs: NOW,
  });
  const b = inspector.getIndustryProjection(deps, {
    factionID: CALDARI, corporationID: DEEP_CORE, nowMs: NOW,
  });
  assert.equal(a.detail.materials.find(row => row.typeID === 34).quantity, 12);
  assert.equal(b.detail.materials.find(row => row.typeID === 34).quantity, 12);
  assert.equal(a.detail.replacementSupply.summary.creditedGrantOperations, 1,
    "#242 completed grant custody remains corporation-attributed evidence");
  assert.equal(b.detail.replacementSupply.summary.creditedGrantOperations, 0);
});

test("deposits and demands use destination ownership without losing the employer", () => {
  const deps = baseDeps({
    state: {
      miningDeposits: {
        deposit: {
          depositID: "deposit", status: "pending", corporationID: DEEP_CORE,
          requestedCorporationID: HYASYODA, requestedFactionID: CALDARI,
          destinationStationID: 6001, assignedFlightID: "flight-1",
          ore: [{ typeID: 1230, quantity: 5 }], oreUnits: 5, createdAtMs: NOW,
        },
      },
      replacementDemands: {
        demand: {
          demandID: "demand", corporationID: DEEP_CORE, stationID: 6001,
          status: "pending", requestedUnits: 1, createdAtMs: NOW,
        },
      },
    },
  });
  const projection = inspector.getIndustryProjection(deps, {
    factionID: CALDARI, corporationID: HYASYODA, nowMs: NOW,
  });
  assert.equal(projection.detail.gathered[0].corporationID, DEEP_CORE);
  assert.equal(projection.detail.gathered[0].attributionCorporationID, HYASYODA);
  assert.equal(projection.detail.demands[0].corporationID, DEEP_CORE);
  assert.equal(projection.detail.demands[0].attributionCorporationID, HYASYODA);
  const faction = projection.factions.find(row => row.factionID === CALDARI);
  assert.equal(faction.corporations.find(row => row.corporationID === HYASYODA).deposits, 1,
    "destination owner keeps deposit attribution");
  assert.equal(faction.corporations.find(row => row.corporationID === DEEP_CORE).employedDeposits, 1,
    "mining employer remains explicit");
  assert.equal(faction.corporations.find(row => row.corporationID === DEEP_CORE).responsibleDemands, 1,
    "victim employer remains explicit beside destination attribution");
});

test("held pirate ore stays attributed to its custodian at a foreign or uncatalogued berth", () => {
  const corporationID = 1000141;
  const factionID = 500010;
  for (const stations of [[], [station(6999, HYASYODA)]]) {
    const deps = baseDeps({
      catalog: catalog(stations),
      resolveCorporationAffiliation: id => Number(id) === corporationID
        ? affiliation(corporationID, factionID, "Guristas Production") : null,
      state: { miningDeposits: {
        held: { depositID: "held", corporationID, supplierCorporationID: corporationID,
          destinationStationID: 6999, arrivalStationID: 6999, status: "delivered",
          settlement: "pirate-ore-held-for-haul", custodyMode: "route-station",
          pirateOreSettlement: { corporationID, stationID: 6999,
            token: "pirate-ore:held", custodyMode: "hold-and-haul",
            keptItems: [{ typeID: 1230, quantity: 500 }], soldItems: [], amount: 0 },
          ore: [{ typeID: 1230, quantity: 500 }], oreUnits: 500, createdAtMs: NOW },
      } },
    });
    const result = inspector.getIndustryProjection(deps, { factionID, corporationID, nowMs: NOW });
    assert.equal(result.detail.gathered.length, 1);
    assert.equal(result.detail.gathered[0].attributionCorporationID, corporationID);
    assert.equal(result.detail.gathered[0].stationID, 6999);
    assert.equal(result.detail.gathered[0].custodyMode, "route-station");
    assert.equal(result.sources.factionStock.stationRows, 0,
      "custody evidence creates no spendable station stock");
    const host = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW });
    assert.equal(host.detail.gathered.length, 0, "the berth's host does not own the held ore");
  }
});

test("Halaima keeps its specialist supplier separate from its station owner", () => {
  const deps = baseDeps({
    catalog: catalog([station(HALAIMA_STATION, HALAIMA_OWNER)]),
    state: {
      miningDeposits: {
        halaima: {
          depositID: "halaima", status: "pending", corporationID: HALAIMA_OWNER,
          supplierCorporationID: CALDARI_MINING,
          requestedCorporationID: HALAIMA_OWNER, requestedFactionID: CALDARI,
          destinationStationID: HALAIMA_STATION, assignedFlightID: "ice-flight-1",
          resourceFamily: "ice", requestedTypeID: 16265,
          ore: [{ typeID: 16265, quantity: 500 }], oreUnits: 500, createdAtMs: NOW,
        },
      },
    },
    resolveCorporationAffiliation: corporationID => {
      if (Number(corporationID) === CALDARI_MINING) {
        return affiliation(CALDARI_MINING, CALDARI, "Caldari Mining Company");
      }
      if (Number(corporationID) === HALAIMA_OWNER) {
        return affiliation(HALAIMA_OWNER, CALDARI, "Caldari Provisions");
      }
      return null;
    },
  });
  const projection = inspector.getIndustryProjection(deps, {
    factionID: CALDARI, corporationID: HALAIMA_OWNER, nowMs: NOW,
  });
  const [deposit] = projection.detail.gathered;
  assert.equal(deposit.corporationID, HALAIMA_OWNER,
    "the production deposit preserves its source corporation");
  assert.equal(deposit.supplierCorporationID, CALDARI_MINING,
    "the miner remains employed by the specialist supplier");
  assert.equal(deposit.requestedCorporationID, HALAIMA_OWNER,
    "the request remains attributed to the destination owner");
  assert.equal(deposit.attributionCorporationID, HALAIMA_OWNER);
  assert.equal(deposit.stationID, HALAIMA_STATION);
  assert.equal(deposit.resourceFamily, "ice");
  assert.equal(deposit.requestedTypeID, 16265);
  assert.equal(projection.factions.find(row => row.factionID === CALDARI)
    .corporations.find(row => row.corporationID === CALDARI_MINING).employedDeposits, 1);
  assert.equal(projection.detail.permissions.materials.denial,
    "foreign-faction-or-unauthorized-base");
  const supplierView = inspector.getIndustryProjection(deps, {
    factionID: CALDARI, corporationID: CALDARI_MINING, nowMs: NOW,
  });
  assert.equal(supplierView.detail.gathered.length, 1);
  assert.equal(supplierView.detail.gathered[0].attributionCorporationID, HALAIMA_OWNER);
});

test("deposit supplier fallback applies only when the explicit field is absent", () => {
  const deposits = Object.fromEntries([
    { depositID: "legacy" },
    { depositID: "unknown", supplierCorporationID: 0 },
    { depositID: "null", supplierCorporationID: null },
  ].map(row => [row.depositID, { corporationID: DEEP_CORE,
    destinationStationID: 6001, requestedFactionID: CALDARI, ...row }]));
  const result = inspector.getIndustryProjection(baseDeps({ state: { miningDeposits: deposits } }),
    { factionID: CALDARI, corporationID: DEEP_CORE, nowMs: NOW });
  assert.deepEqual(result.detail.gathered.map(row => row.sourceID), ["legacy"]);
  assert.equal(result.detail.gathered[0].supplierCorporationID, DEEP_CORE);
  assert.equal(result.factions.find(row => row.factionID === CALDARI)
    .corporations.find(row => row.corporationID === DEEP_CORE).employedDeposits, 1);
});

test("cached rolling production expires within one UTC day without rebuilding job indexes", () => {
  const morning = Date.UTC(2026, 8, 28, 10);
  const completedAtMs = morning - 86_400_000 + 30 * 60_000;
  const industryJobs = Object.fromEntries(Array.from({ length: 4096 }, (_, index) => [
    `window-${index}`, job(`window-${index}`, HYASYODA, 6001, {
      status: "completed", completedAtMs, productQuantity: 3,
    }),
  ]));
  industryJobs.future = job("future", HYASYODA, 6001, {
    status: "completed", completedAtMs: morning + 7_200_000, productQuantity: 7,
  });
  industryJobs.missing = job("missing", HYASYODA, 6001, { status: "completed" });
  const deps = baseDeps({ state: { industryJobs } });
  const index = inspector.buildFactionIndustryIndex(deps, { nowMs: morning });
  const reads = { ...index.workCounts };
  const before = inspector.selectFactionIndustry(index, { nowMs: morning });
  const boundary = inspector.selectFactionIndustry(index, { nowMs: morning + 1_800_000 });
  const after = inspector.selectFactionIndustry(index, { nowMs: morning + 1_800_001 });
  const faction = result => result.factions.find(row => row.factionID === CALDARI);
  assert.equal(faction(before).jobsBuiltLastDay, 4096);
  assert.equal(faction(before).unitsBuiltLastDay, 12288);
  assert.equal(faction(boundary).jobsBuiltLastDay, 4096);
  assert.equal(faction(after).jobsBuiltLastDay, 0);
  assert.equal(faction(after).unitsBuiltLastDay, 0);
  assert.equal(faction(after).jobsCompleted, 4098);
  assert.deepEqual(index.workCounts, reads, "clock-only reads do not rebuild or revisit source rows");
  for (const result of [before, boundary, after]) {
    assert.equal(result.work.counts.indexBuilds, 1);
    assert.equal(result.work.counts.completionWindowRowsIndexed, 4098);
    assert.ok(result.work.counts.completionWindowComparisons <= 28,
      "two logarithmic searches, not a per-selection completed-job scan");
  }
});

test("90 authoritative people remain distinct from the 113-row migration regression fixture", () => {
  const industryPilots = {};
  for (let index = 0; index < 90; index += 1) {
    const identity = `manufacturer:actor-${index}`;
    industryPilots[`current-${index}`] = {
      manufacturerIdentityID: identity, authoritativeManufacturerID: identity,
      identityStatus: "authoritative", countsAsPopulation: true,
      corporationID: CALDARI_INDUSTRY, factionID: CALDARI, stationID: 6001,
      manufacturingSlots: 1, researchSlots: 1,
      intrinsicCapability: {
        capable: true, manufacturing: { capable: true }, research: { capable: true },
      },
      industryWorkAvailability: {
        available: index < 70, operational: index < 60,
        status: index < 60 ? "operational" : index < 70 ? "unknown" : "unavailable",
        blocker: index < 60
          ? null
          : index < 70
            ? "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244"
            : "ISSUE_244_WORK_UNAVAILABLE",
      },
    };
  }
  for (let index = 0; index < 113; index += 1) {
    const identity = `manufacturer:actor-${index % 90}`;
    industryPilots[`migration-${index}`] = {
      manufacturerIdentityID: identity, identityStatus: "migration-pending",
      countsAsPopulation: false, corporationID: CALDARI_INDUSTRY,
      factionID: CALDARI, stationID: 6001,
    };
  }
  const projection = inspector.getIndustryProjection(baseDeps({
    state: { industryPilots },
  }), { factionID: CALDARI, nowMs: NOW });
  assert.equal(projection.detail.workforce.allocatedPeople, 90);
  assert.equal(projection.detail.workforce.intrinsicallyCapable, 90);
  assert.equal(projection.detail.workforce.usableIndustryWork, 70);
  assert.equal(projection.detail.workforce.workOperational, 60);
  assert.equal(projection.detail.workforce.workOperationalKnown, 80);
  assert.equal(projection.detail.workforce.workOperationalUnknown, 10);
  assert.equal(projection.detail.workforce.migrationPendingRows, 113);
});

test("blueprint locks and the existing permissions matrix do not grant native access", () => {
  const deps = baseDeps({
    state: {
      industryJobs: {
        lock: job("lock", CALDARI_INDUSTRY, 6001, {
          activity: "copying",
          manufacturerIdentityID: "manufacturer:actor-lock",
          authoritativeManufacturerID: "manufacturer:actor-lock",
          authoritativeActorID: "actor-lock",
          blueprintAssetID: "bp",
        }),
      },
      industryBlueprints: {
        bp: {
          blueprintAssetID: "bp", blueprintItemID: 9001, factionID: CALDARI,
          corporationID: CALDARI_INDUSTRY, stationID: 6001, blueprintTypeID: 100,
          blueprintName: "Rifter Blueprint", productTypeID: 587, original: true,
          inUseByJobID: "lock", materialEfficiency: 8, timeEfficiency: 16,
        },
        duplicateProjection: {
          blueprintAssetID: "bp-duplicate", blueprintItemID: 9001, factionID: CALDARI,
          corporationID: CALDARI_INDUSTRY, stationID: 6001, blueprintTypeID: 100,
          blueprintName: "Rifter Blueprint", productTypeID: 587, original: true,
        },
      },
    },
  });
  const projection = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW });
  assert.equal(projection.detail.blueprints[0].blueprintItemID, 9001);
  assert.equal(projection.detail.blueprints[0].inUseByJobID, "lock");
  assert.equal(projection.detail.blueprints[0].installedByCorporationID, CALDARI_INDUSTRY);
  assert.equal(projection.detail.blueprintCount, 1,
    "the same legal blueprint item is not counted once per projection asset");
  assert.deepEqual(projection.totals.blueprints,
    { originals: 1, copies: 0, copyRunsAvailable: 0 });
  assert.equal(projection.detail.building[0].sourceID, "lock");
  assert.equal(projection.detail.building[0].manufacturerIdentityID,
    "manufacturer:actor-lock");
  assert.equal(projection.detail.building[0].authoritativeActorID, "actor-lock");
  assert.equal(projection.reconciliation.duplicateSourceRowsExcluded, 1);
  assert.equal(projection.detail.permissions.facilitiesAndQueues.crossCorporation,
    "decision-pending");
  assert.equal(projection.detail.permissions.facilitiesAndQueues.denial,
    "faction-membership-alone-grants-no-native-access");
  assert.equal(projection.detail.permissions.jobs.crossCorporation, "denied");
  assert.equal(projection.detail.permissions.materials.denial,
    "foreign-faction-or-unauthorized-base");
  assert.equal(projection.detail.permissions.wallets.crossCorporation,
    "decision-pending-beyond-existing-faction-procurement");
  assert.equal(projection.detail.permissions.logistics.denial,
    "haul-permission-does-not-grant-consumption-or-fit-issue");
  const caldari = projection.factions.find(row => row.factionID === CALDARI);
  assert.equal(caldari.capableFacilities, 2);
  assert.equal(caldari.usableFacilities, 2,
    "existing owner-native queues are usable without claiming sister-corporation access");
  assert.equal(caldari.sharedFactionFacilities, 0);
});

test("the historical 43-job fixture is bounded and remains labelled regression data", () => {
  const industryJobs = {};
  for (let index = 0; index < 43; index += 1) {
    industryJobs[`job-${index}`] = job(`job-${index}`, CALDARI_INDUSTRY, 6001, {
      status: "completed", completedAtMs: NOW - index,
    });
  }
  const projection = inspector.getIndustryProjection(baseDeps({
    state: { industryJobs },
  }), { factionID: CALDARI, buildLogLimit: 5, nowMs: NOW });
  assert.equal(projection.detail.built.length, 5);
  assert.equal(projection.factions.find(row => row.factionID === CALDARI).jobsCompleted, 43);
});

test("the headline totals are the economy's own counters, and only a pending deposit is pending", () => {
  const deposit = (depositID, status) => ({
    depositID, status, corporationID: DEEP_CORE, requestedCorporationID: HYASYODA,
    requestedFactionID: CALDARI, destinationStationID: 6001, assignedFlightID: "flight-1",
    ore: [{ typeID: 1230, quantity: 14_000 }], oreUnits: 14_000, createdAtMs: NOW,
  });
  const projection = inspector.getIndustryProjection(baseDeps({
    state: {
      metrics: {
        oreUnitsMined: 88_000,
        miningRuns: 6,
        mineralUnitsRefined: 12_000,
        industryJobsCompleted: 9,
        industryOutputUnitsProduced: 1_400,
        industryInputUnitsConsumed: 96_000,
      },
      miningDeposits: {
        "LEM-1": deposit("LEM-1", "pending"),
        "LEM-2": deposit("LEM-2", "credited"),
      },
    },
  }), { nowMs: NOW });
  assert.equal(projection.running, true);
  assert.equal(projection.totals.oreUnitsMined, 88_000);
  assert.equal(projection.totals.miningRuns, 6);
  assert.equal(projection.totals.mineralUnitsRefined, 12_000);
  assert.equal(projection.totals.inputUnitsConsumed, 96_000);
  assert.deepEqual(projection.totals.lifetimeIndustry,
    { jobsCompleted: 9, outputUnitsProduced: 1_400, inputUnitsConsumed: 96_000 });
  // One of the two deposits is still waiting on a pulse to credit it, and the
  // difference between "delivered" and "credited" is the whole reason this
  // number is on the page.
  assert.equal(projection.totals.pendingMiningDeposits, 1);
});

test("MINING-REACH r2: fleet need (8) and the shelf-target sum (1,147) are reported as separate fields", () => {
  const usage = { state: "available", has: (factionID, typeID) => Number(factionID) === CALDARI && Number(typeID) === 24305 };
  const stations = [
    { ...station(6001, HYASYODA), factionResourceAccess: true, pilotProductionUsage: usage },
    { ...station(6002, DEEP_CORE), factionResourceAccess: true, pilotProductionUsage: usage },
  ];
  const targeted = catalog(stations);
  targeted.GOODS.push({ typeID: 24305, name: "Modulated Deep Core Strip Miner II",
    category: "mining_module", priceAnchor: 6_000_000 });
  // The owner's measured split: 1,060 across the stock bucket plus the 87 wing floor at bases.
  targeted.getTargetQuantity = (row, good) => row && good && Number(good.typeID) === 24305
    ? Number(row.stationID) === 6001 ? 1_060 : 87 : 0;
  const projection = inspector.getIndustryProjection(baseDeps({ catalog: targeted }), { nowMs: NOW });
  const caldari = projection.factions.find(row => row.factionID === CALDARI);
  assert.equal(caldari.products.fleetNeed, 8, "the lore fleet floor for 24305 (wing 4 / target 8)");
  assert.equal(caldari.products.shelfTargetSum, 1_147, "the per-station shelf targets, summed");
  assert.equal(caldari.products.targetUnits, 1_147, "the old field still reports the shelf sum");
});

test("the build log is capped at its ceiling however much the caller asks for", () => {
  const industryJobs = {};
  for (let index = 0; index < 600; index += 1) {
    industryJobs[`job-${index}`] = job(`job-${index}`, CALDARI_INDUSTRY, 6001, {
      status: "completed", completedAtMs: NOW - index,
    });
  }
  const greedy = inspector.getIndustryProjection(baseDeps({ state: { industryJobs } }), {
    factionID: CALDARI, buildLogLimit: 100_000, nowMs: NOW,
  });
  assert.equal(greedy.detail.built.length, 500, "the ceiling, not the 600 jobs");
  assert.equal(greedy.detail.built[0].jobID, "job-0", "newest first, so the cut is the oldest");
  assert.equal(greedy.factions.find(row => row.factionID === CALDARI).jobsCompleted, 600,
    "the count is not truncated with the log");
});

test("a summary fill percentage caps each type before it sums them", () => {
  const targeted = catalog();
  targeted.getTargetQuantity = (row, good) =>
    row && good && [34, 1230, 587].includes(good.typeID) ? 100 : 0;
  const projection = inspector.getIndustryProjection(baseDeps({
    catalog: targeted,
    factionStock: {
      // Tritanium and the Rifter are wildly overstocked; Veldspar is empty. Uncapped, the
      // overstock would report the faction as supplied while a material sits at zero.
      balances: [
        { factionID: CALDARI, stationID: 6001, typeID: 34, available: 5_000 },
        { factionID: CALDARI, stationID: 6002, typeID: 34, available: 5_000 },
        { factionID: CALDARI, stationID: 6001, typeID: 587, available: 9_000 },
      ],
    },
  }), { nowMs: NOW });
  for (const row of projection.factions) {
    for (const summary of [row.materials, row.products]) {
      if (!summary || summary.fillPercent === null) continue;
      assert.ok(summary.fillPercent >= 0 && summary.fillPercent <= 100,
        `${row.factionID} fill ${summary.fillPercent}`);
    }
  }
  const caldari = projection.factions.find(row => row.factionID === CALDARI);
  // Tritanium fills its 200 and Veldspar fills none of its 200: half, not 2,500%.
  assert.equal(caldari.materials.targetUnits, 400);
  assert.equal(caldari.materials.fillPercent, 50);
  assert.equal(caldari.products.units, 9_000);
  assert.equal(caldari.products.fillPercent, 100, "9,000 Rifters fill a target of a hundred, no more");
});

test("one 5,000-actor/1,684-station/multi-thousand-record index serves all nine selections", () => {
  const factionIDs = [...FACTION_NAMES.keys()];
  const corporationByFaction = new Map(factionIDs.map((factionID, index) =>
    [factionID, 2_000_000 + index]));
  const stations = Array.from({ length: 1_684 }, (_, index) => {
    const factionID = factionIDs[index % factionIDs.length];
    return station(10_000 + index, corporationByFaction.get(factionID), factionID);
  });
  const industryPilots = {};
  for (let index = 0; index < 5_000; index += 1) {
    const factionID = factionIDs[index % factionIDs.length];
    const identity = `manufacturer:scale-${index}`;
    industryPilots[identity] = {
      manufacturerIdentityID: identity, identityStatus: "authoritative",
      corporationID: corporationByFaction.get(factionID), factionID,
      stationID: stations[index % stations.length].stationID,
      manufacturingSlots: 1, researchSlots: 1,
      intrinsicCapability: {
        capable: true, manufacturing: { capable: true }, research: { capable: true },
      },
      industryWorkAvailability: { available: true, operational: true, status: "available" },
    };
  }
  const industryJobs = {};
  const miningDeposits = {};
  const replacementDemands = {};
  const industryBlueprints = {};
  const balances = [];
  const custody = [];
  for (let index = 0; index < 3_000; index += 1) {
    const destination = stations[index % stations.length];
    const factionID = destination.factionID;
    const corporationID = corporationByFaction.get(factionID);
    industryJobs[`scale-job-${index}`] = job(
      `scale-job-${index}`, corporationID, destination.stationID,
      index % 2
        ? {}
        : { status: "completed", completedAtMs: NOW - index, productQuantity: 2 },
    );
    miningDeposits[`scale-deposit-${index}`] = {
      depositID: `scale-deposit-${index}`,
      status: index % 3 ? "credited" : "pending",
      corporationID,
      requestedCorporationID: corporationID,
      requestedFactionID: factionID,
      destinationStationID: destination.stationID,
      ore: [{ typeID: 1230, quantity: 2 }],
      oreUnits: 2,
      createdAtMs: NOW - index,
    };
    replacementDemands[`scale-demand-${index}`] = {
      demandID: `scale-demand-${index}`,
      corporationID,
      factionID,
      stationID: destination.stationID,
      status: "pending",
      shipTypeID: 587,
      shipName: "Rifter",
      requestedUnits: 1,
      createdAtMs: NOW - index,
    };
    industryBlueprints[`scale-blueprint-${index}`] = {
      blueprintAssetID: `scale-blueprint-${index}`,
      blueprintItemID: 50_000 + index,
      factionID,
      corporationID,
      stationID: destination.stationID,
      blueprintTypeID: 100,
      blueprintName: "Rifter Blueprint",
      productTypeID: 587,
      original: index % 2 === 0,
      runsRemaining: 10,
    };
    const typeID = [34, 587, 1230][index % 3];
    balances.push({
      factionID,
      stationID: destination.stationID,
      typeID,
      available: 1,
    });
    custody.push({
      token: `scale-custody-${index}`,
      corporationID,
      factionID,
      stationID: destination.stationID,
      status: "issued",
      items: [{ typeID: 587, quantity: 1 }],
    });
  }
  const deps = baseDeps({
    catalog: catalog(stations),
    state: {
      industryPilots, industryJobs, miningDeposits,
      replacementDemands, industryBlueprints,
    },
    factionStock: { balances, custody },
    resolveCorporationAffiliation: corporationID => {
      const found = [...corporationByFaction.entries()]
        .find(([, candidate]) => candidate === Number(corporationID));
      return found ? affiliation(corporationID, found[0]) : null;
    },
  });
  const index = inspector.buildFactionIndustryIndex(deps, { nowMs: NOW });
  const results = factionIDs.map(factionID =>
    inspector.selectFactionIndustry(index, { factionID, catalog: deps.catalog, nowMs: NOW }));
  assert.equal(index.workCounts.indexBuilds, 1);
  assert.equal(index.workCounts.stationSourceReads, 1_684);
  assert.equal(index.workCounts.stationFactionAssignments, 1_684);
  assert.equal(index.workCounts.industryPilotsRead, 5_000);
  assert.equal(index.workCounts.industryJobsRead, 3_000);
  assert.equal(index.workCounts.miningDepositsRead, 3_000);
  assert.equal(index.workCounts.replacementDemandsRead, 3_000);
  assert.equal(index.workCounts.replacementNeeds.replacementDemandsRead, 3_000,
    "the current-needs join visits captured demands once across all nine selections");
  assert.equal(index.workCounts.replacementNeeds.replacementCustodyRead, 3_000);
  assert.equal(index.workCounts.industryBlueprintsRead, 3_000);
  assert.equal(index.workCounts.factionBalancesRead, 3_000);
  assert.equal(index.workCounts.factionCustodyRead, 3_000);
  assert.equal(index.reconciliation.uniqueSourceRows.industryJobs, 3_000);
  assert.equal(index.reconciliation.uniqueSourceRows.miningDeposits, 3_000);
  assert.equal(index.reconciliation.uniqueSourceRows.replacementDemands, 3_000);
  assert.equal(index.reconciliation.uniqueSourceRows.industryBlueprints, 3_000);
  assert.equal(index.reconciliation.uniqueSourceRows.factionBalances, 3_000);
  assert.equal(index.reconciliation.uniqueSourceRows.factionCustody, 3_000);
  assert.equal(index.workCounts.targetLookups, 1_684 * 3,
    "station/good targets are indexed once, not once per selection");
  assert.equal(results.reduce(
    (sum, result) => sum + result.work.counts.detailRecordReads, 0,
  ), 20_000,
  "nine selected-faction reads add up to one partitioned record set, not nine world scans");
  assert.ok(results.every(result => result.work.counts.indexBuilds === 1));
  assert.ok(results.every(result => Number.isFinite(result.work.timingMs.selection)));
  assert.ok(results.every(result => Number.isFinite(result.work.memoryBytes.selectionHeapDelta)));
});

test("replacement coverage refreshes on same-count corporation reassignment",
  { skip: reference.available ? false : reference.reason }, () => {
    const universe = universeFactory.createLivingUniverseRuntime();
    const actors = [
      livingWorld.actor("actor-1", { corporationID: HYASYODA, corporationName: "Hyasyoda" }),
      livingWorld.actor("actor-2", { corporationID: DEEP_CORE, corporationName: "Deep Core" }),
    ];
    livingWorld.installUniverse({ runtime: universe, actors, nowMs: NOW });
    const first = universe.inspect.getReplacementCoverageByCorporation(NOW);
    assert.equal(first.corporations.length, 2);
    assert.equal(first.actorCount, 2);
    assert.ok(first.corporations.every(row => row.factionID === CALDARI));
    const state = universe._testing.getRuntimeStateForTest();
    state.actors["actor-2"].corporationID = HYASYODA;
    state.actors["actor-2"].corporationName = "Hyasyoda";
    const second = universe.inspect.getReplacementCoverageByCorporation(NOW + 5_000);
    assert.equal(second.corporations.length, 1);
    assert.notEqual(second.sourceRevision, first.sourceRevision);

    state.shipLossLog = [{ actorID: "actor-1", corporationID: HYASYODA, lostAtMs: NOW }];
    state.metrics = { ...(state.metrics || {}), shipLosses: 1 };
    const firstLossRevision = universe.inspect.getIndustryLossRevision();
    state.shipLossLog = [{ actorID: "actor-2", corporationID: HYASYODA, lostAtMs: NOW + 1 }];
    state.metrics.shipLosses = 2;
    const secondLossRevision = universe.inspect.getIndustryLossRevision();
    assert.notEqual(secondLossRevision, firstLossRevision,
      "a fixed-size loss ring still advances its Industry join revision");
    state.shipLossLog[0].corporationID = DEEP_CORE;
    assert.notEqual(universe.inspect.getIndustryLossRevision(), secondLossRevision,
      "a same-count loss attribution correction also advances the join revision");

    state.flights = {
      "flight-1": {
        flightID: "flight-1", homeCorporationID: HYASYODA,
        operationalBaseStationID: 6001, routeID: "route-a",
      },
    };
    const firstTerritoryRevision = universe.inspect.getIndustryTerritoryRevision();
    state.flights["flight-1"].operationalBaseStationID = 6002;
    state.flights["flight-1"].routeID = "route-b";
    assert.notEqual(universe.inspect.getIndustryTerritoryRevision(), firstTerritoryRevision,
      "a fixed-size flight set still advances facility/territory decoration revision");
  });


test("stalledJobs includes overdue running and output-pending jobs without counting future or finished work", () => {
  const deps = baseDeps({ state: { industryJobs: {
    late: job("late", CALDARI_INDUSTRY, 6001, { endsAtMs: NOW - 1 }),
    pending: job("pending", CALDARI_INDUSTRY, 6001, { status: "output_pending", endsAtMs: NOW - 1 }),
    error: job("error", CALDARI_INDUSTRY, 6001, { lastError: "fixture output refusal" }),
    future: job("future", CALDARI_INDUSTRY, 6001),
    done: job("done", CALDARI_INDUSTRY, 6001, { status: "completed", endsAtMs: NOW - 1 }),
  } } });
  const projection = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW });
  assert.equal(projection.factions.find(row => row.factionID === CALDARI).stalledJobs, 3);
});

test("#276 faction Manufacturer data and the HTTP bridge preserve every recorded reason and age", () => {
  const idle = require("../src/_secondary/manufacturerIdleState");
  const monitor = require("../src/_secondary/luMonitor/server").__testing;
  const industryPilots = Object.fromEntries(idle.REASONS.map((reason, index) => [String(index + 1), {
    pilotID: index + 1, career: "manufacturer", role: "manufacturer",
    authoritativeActorID: `idle-${index}`, manufacturerIdentityID: `manufacturer:idle-${index}`,
    identityStatus: "authoritative", countsAsPopulation: true,
    corporationID: CALDARI_INDUSTRY, factionID: CALDARI, stationID: 6001,
    idleReason: reason, idleSinceMs: NOW - 5000 - index,
    industryWorkAvailability: { schedulerEligible: true, usable: true, status: "unknown",
      operational: false, blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" },
  }]));
  industryPilots.old = { pilotID: 100, career: "manufacturer", corporationID: CALDARI_INDUSTRY,
    factionID: CALDARI, stationID: 6001, identityStatus: "authoritative", countsAsPopulation: true,
    industryWorkAvailability: { blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } };
  const deps = baseDeps({ state: { industryPilots } });
  const before = JSON.parse(JSON.stringify(deps.state));
  const projection = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW });
  const wire = monitor.collectIndustry({ livingEconomy: { getIndustryProjection: () => projection } },
    { factionID: CALDARI, nowMs: NOW, lossLog: null });
  assert.equal(wire.running, true);
  assert.equal(wire.detail.manufacturers.length, idle.REASONS.length + 1);
  for (let index = 0; index < idle.REASONS.length; index++) {
    const row = wire.detail.manufacturers.find(row => row.pilotID === index + 1);
    assert.equal(row.idleReason, idle.REASONS[index]);
    assert.equal(row.idleSinceMs, NOW - 5000 - index);
    assert.equal(row.workAvailabilityBlocker, row.idleReason === "WORKING" ? null : row.idleReason);
    assert.ok(Object.hasOwn(row, "workAvailabilityStatus"), "compatibility fields stay present");
    assert.ok(Object.hasOwn(row, "workOperational"));
  }
  const old = wire.detail.manufacturers.find(row => row.pilotID === 100);
  assert.equal(old.idleReason, "AWAITING_SCHEDULER");
  assert.equal(old.idleSinceMs, 0);
  assert.equal(old.workAvailabilityBlocker, "AWAITING_SCHEDULER");
  assert.deepEqual(deps.state, before, "projection and bridge never classify work or mutate a save");
});

// Owner, 3 Nov 2026: the Monitor's Blueprints tab listed only what factories
// had touched, so a faction's untouched originals (Guristas Gila, Mamba ...)
// looked missing. The owned list comes from the holdings seam, for the one
// faction selected, and is joined to the working list by the real item ID.
test("R6 owned-original labels follow the recipe for all 17 pirate hulls and advanced controls", () => {
  const production = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const { PIRATE_HULL_NAMES } = require("../../tools/build-faction-hull-bills");
  const goods = PIRATE_HULL_NAMES.map(name => production.GOODS.find(row => row.name === name));
  assert.equal(goods.length, 17);
  const rows = goods.map((good, index) => ({ blueprintItemID: 9100 + index,
    blueprintTypeID: good.typeID, blueprintName: `${good.name} Blueprint`,
    productTypeID: good.typeID, productTypeName: good.name, corporationID: HYASYODA,
    stationID: 6001, original: true, authorityClass: "pirate_exception_bpo" }));
  const byGood = new Map(goods.map(good => [good.typeID, good]));
  // An advanced original must still explain its copies, whatever its authority class.
  rows.push({ ...rows[0], blueprintItemID: 9200, blueprintTypeID: 999100, productTypeID: 999100,
    productTypeName: "Advanced control", blueprintName: "Advanced control Blueprint", authorityClass: "genuine_normal_bpo" });
  byGood.set(999100, { typeID: 999100, factionRecipe: { kind: "advanced" } });
  const deps = baseDeps({ catalog: { ...catalog(), getGood: typeID => byGood.get(typeID) || null } });
  const before = structuredClone(deps.state);
  const detail = inspector.getIndustryProjection(deps,
    { factionID: CALDARI, nowMs: NOW, ownedBlueprints: () => rows }).detail;
  for (const row of detail.ownedBlueprints) assert.equal(row.buildsFromResearchCopies,
    row.productTypeID === 999100, row.productTypeName);
  assert.equal(detail.ownedBlueprintsFromResearchCopies, 1, "only the advanced control uses copies");
  assert.deepEqual(deps.state, before, "label projection is read only");
});

test("owned blueprints list every original the faction holds, split from those in use", () => {
  const owned = [
    { blueprintItemID: 9001, blueprintTypeID: 100, blueprintName: "Rifter Blueprint",
      productTypeID: 587, productTypeName: "Rifter", corporationID: HYASYODA,
      stationID: 6001, stationName: "Station 6001", materialEfficiency: 8, timeEfficiency: 16, original: true },
    { blueprintItemID: 9002, blueprintTypeID: 101, blueprintName: "Gila Blueprint",
      productTypeID: 17715, productTypeName: "Gila", corporationID: HYASYODA,
      stationID: 6001, stationName: "Station 6001", materialEfficiency: 6, timeEfficiency: 10, original: true,
      authorityClass: "pirate_exception_bpo" },
    { blueprintItemID: 9003, blueprintTypeID: 102, blueprintName: "Mamba Blueprint",
      productTypeID: 33151, productTypeName: "Mamba", corporationID: HYASYODA,
      stationID: 6001, stationName: "Station 6001", materialEfficiency: 6, timeEfficiency: 10, original: true },
  ];
  const asked = [];
  const deps = baseDeps({
    state: {
      industryJobs: {
        copy: job("copy", CALDARI_INDUSTRY, 6001, { activity: "copying", blueprintAssetID: "bp" }),
      },
      industryBlueprints: {
        bp: {
          blueprintAssetID: "bp", blueprintItemID: 9001, factionID: CALDARI,
          corporationID: CALDARI_INDUSTRY, stationID: 6001, blueprintTypeID: 100,
          blueprintName: "Rifter Blueprint", productTypeID: 587, original: true,
          inUseByJobID: "copy", materialEfficiency: 8, timeEfficiency: 16,
        },
        c1: { blueprintAssetID: "c1", factionID: CALDARI, corporationID: CALDARI_INDUSTRY,
          stationID: 6001, blueprintTypeID: 100, blueprintName: "Rifter Blueprint",
          productTypeID: 587, original: false, runsRemaining: 5 },
        c2: { blueprintAssetID: "c2", factionID: CALDARI, corporationID: CALDARI_INDUSTRY,
          stationID: 6002, blueprintTypeID: 100, blueprintName: "Rifter Blueprint",
          productTypeID: 587, original: false, runsRemaining: 3 },
      },
    },
  });
  const ownedBlueprints = factionID => { asked.push(factionID); return owned; };
  const projection = inspector.getIndustryProjection(deps,
    { factionID: CALDARI, nowMs: NOW, ownedBlueprints });
  const detail = projection.detail;
  assert.deepEqual(asked, [CALDARI], "only the selected faction is read");
  assert.equal(detail.blueprintCount, 3, "the working list is unchanged");
  assert.equal(detail.ownedBlueprintState, "available");
  assert.equal(detail.ownedBlueprintCount, 3);
  assert.equal(detail.ownedBlueprintsInUse, 1);
  const byName = new Map(detail.ownedBlueprints.map(row => [row.productTypeName, row]));
  assert.deepEqual([...byName.keys()], ["Gila", "Mamba", "Rifter"], "sorted by blueprint name");
  assert.equal(byName.get("Rifter").inUse, true);
  assert.equal(byName.get("Rifter").activity, "copying");
  assert.equal(byName.get("Rifter").copiesOut, 2);
  assert.equal(byName.get("Gila").inUse, false);
  assert.equal(byName.get("Gila").activity, null);
  assert.equal(byName.get("Gila").copiesOut, 0);
  assert.equal(byName.get("Gila").sourceID, "item:9002");
  assert.equal(byName.get("Gila").stationName, "Station 6001");
  assert.equal(byName.get("Gila").buildsFromResearchCopies, false, "pirate hull originals build like T1");
  assert.equal(byName.get("Mamba").buildsFromResearchCopies, false);
  assert.equal(detail.ownedBlueprintsFromResearchCopies, 0);
  assert.equal(detail.ownedBlueprintDesigns, 3);
  assert.equal(detail.ownedBlueprintHolders, 1);

  const none = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW });
  assert.equal(none.detail.ownedBlueprints, null, "no seam: the panel keeps today's view");
  assert.equal(none.detail.ownedBlueprintState, "unavailable");
  const broken = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW,
    ownedBlueprints: () => { throw new Error("boom"); } });
  assert.equal(broken.detail.ownedBlueprintState, "unavailable");
  assert.match(broken.detail.ownedBlueprintReason, /boom/);
  const summary = inspector.getIndustryProjection(deps, { nowMs: NOW, ownedBlueprints });
  assert.equal(summary.detail, null);
  assert.deepEqual(asked, [CALDARI], "the summary view reads no library");
});

// LU Industry, 3 Nov 2026: an empire's two custodians hold the same design, but
// the faction's copies are counted once, on the original in use (else the
// first holder), so the pair never shows the same copies twice.
test("an empire pair shows the faction's copies on one row only", () => {
  const rifter = (itemID, corporationID) => ({ blueprintItemID: itemID, blueprintTypeID: 100,
    blueprintName: "Rifter Blueprint", productTypeID: 587, productTypeName: "Rifter",
    corporationID, stationID: 6001, materialEfficiency: 6, timeEfficiency: 10, original: true });
  const copy = id => ({ blueprintAssetID: id, factionID: CALDARI, corporationID: CALDARI_INDUSTRY,
    stationID: 6001, blueprintTypeID: 100, blueprintName: "Rifter Blueprint",
    productTypeID: 587, original: false, runsRemaining: 5 });
  const working = { c1: copy("c1"), c2: copy("c2") };
  const read = (owned, extra = {}) => inspector.getIndustryProjection(
    baseDeps({ state: { industryBlueprints: { ...working, ...extra } } }),
    { factionID: CALDARI, nowMs: NOW, ownedBlueprints: () => owned }).detail.ownedBlueprints;
  const unused = read([rifter(9201, 1000005), rifter(9202, 1000015)]);
  assert.deepEqual(unused.map(row => [row.corporationID, row.copiesOut]),
    [[1000005, 2], [1000015, 0]], "no original in use: the first holder carries the count");
  const second = read([rifter(9201, 1000005), rifter(9202, 1000015)], { bp: { blueprintAssetID: "bp",
    blueprintItemID: 9202, factionID: CALDARI, corporationID: CALDARI_INDUSTRY, stationID: 6001,
    blueprintTypeID: 100, blueprintName: "Rifter Blueprint", productTypeID: 587, original: true } });
  assert.deepEqual(second.map(row => [row.corporationID, row.inUse, row.copiesOut]),
    [[1000005, false, 0], [1000015, true, 2]], "the original in use carries the count");
});

// LU Industry ADDENDUM 3 (3 Nov 2026): a permanent faction recipe builds with
// no original, so an owned original whose product has one is never "used".
// The label follows the RUNTIME catalog: advanced = research copies, any other
// faction recipe = no original needed, and a legacy entry without a faction
// recipe (the game's own recipe, e.g. Tayra) still needs the original.
test("owned originals say when the faction recipe builds without them", () => {
  const goods = new Map([
    [700, { typeID: 700, name: "Materials hull", factionRecipe: { kind: "materials" } }],
    [701, { typeID: 701, name: "Materials hull in use", factionRecipe: { kind: "fabrication" } }],
    [702, { typeID: 702, name: "Tayra" }],
    [703, { typeID: 703, name: "Advanced hull", factionRecipe: { kind: "advanced" } }],
  ]);
  const row = (itemID, productTypeID, name) => ({ blueprintItemID: itemID, blueprintTypeID: productTypeID + 1000,
    blueprintName: `${name} Blueprint`, productTypeID, productTypeName: name, corporationID: HYASYODA,
    stationID: 6001, original: true });
  const owned = [row(9301, 700, "Materials hull"), row(9302, 701, "Materials hull in use"),
    row(9303, 702, "Tayra"), row(9304, 703, "Advanced hull"), row(9305, 704, "Not a good")];
  const deps = baseDeps({
    catalog: { ...catalog(), getGood: typeID => goods.get(Number(typeID)) || null },
    state: { industryBlueprints: { bp: { blueprintAssetID: "bp", blueprintItemID: 9302, factionID: CALDARI,
      corporationID: CALDARI_INDUSTRY, stationID: 6001, blueprintTypeID: 1701, blueprintName: "x",
      productTypeID: 701, original: true } } },
  });
  const detail = inspector.getIndustryProjection(deps,
    { factionID: CALDARI, nowMs: NOW, ownedBlueprints: () => owned }).detail;
  const flags = Object.fromEntries(detail.ownedBlueprints.map(r =>
    [r.productTypeName, [r.inUse, r.buildsFromFactionRecipe, r.buildsFromResearchCopies]]));
  assert.deepEqual(flags, {
    "Materials hull": [false, true, false],
    "Materials hull in use": [true, true, false],
    "Tayra": [false, false, false],
    "Advanced hull": [false, false, true],
    "Not a good": [false, false, false],
  });
  assert.equal(detail.ownedBlueprintsFromFactionRecipe, 1, "in use wins over the recipe");
  assert.equal(detail.ownedBlueprintsFromResearchCopies, 1);
  assert.equal(detail.ownedBlueprintsInUse, 1);
  const none = inspector.getIndustryProjection(deps, { factionID: CALDARI, nowMs: NOW }).detail;
  assert.equal(none.ownedBlueprintsFromFactionRecipe, 0);
});
