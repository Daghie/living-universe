"use strict";

// Plain-data overlays shaped like a played world's three biggest rows, for the row-split tests.
//
//   economyOverlay()  -> fields of the Living Economy state the old layout kept in ONE meta row
//   universeOverlay() -> the same for the Living Universe meta row (+ a 31-corporation territory plan)
//   roamingOverlay()  -> the roaming plan (67 groups, deadline heap, presence index)
//
// Sizes follow a measured copy of a played world (29 Oct 2026): the economy meta row held 218 mining
// demands, 274 reprocessing runs and 9 T1 access grants of 15 KB each (551 KB in all); the universe
// meta row held 31 corporations (835 KB), 375 curse mining slots and a pirate supply ledger (1.1 MB);
// the roaming row held 66 groups of about 6.5 KB (437 KB). The records are generated, not copied:
// there are no player or account data here, and the generator is deterministic.
//
// This file requires nothing from server/src, so the same overlay can be written by an OLDER build
// (tests/fixtures/rowSplitOldLayout.json.gz was produced that way) and by this one.

const FIRST_FACTION = 500001;
const FACTIONS = [500001, 500002, 500003, 500004, 500010, 500011, 500012, 500019, 500020];
const PIRATES = [500010, 500011, 500012, 500019, 500020];
const BASE_MS = 1_793_264_952_475;

function pad(value, width) {
  return String(value).padStart(width, "0");
}

function systemIDs(seed, count) {
  const out = [];
  for (let index = 0; index < count; index += 1) out.push(30_000_000 + ((seed * 131 + index * 17) % 9000));
  return out;
}

function economyOverlay() {
  const reprocessingRuns = {};
  for (let index = 1; index <= 274; index += 1) {
    const runID = `LER-REPRO-${pad(index, 6)}`;
    reprocessingRuns[runID] = {
      runID, status: "settled", corporationID: 1_000_100 + (index % 40), stationID: 60_013_261,
      stationName: "6NJ8-V VI - Moon 6 - Guristas Production Shipyard", oreTypeID: 1224,
      oreTypeName: "Pyroxeres", orePortions: 11_099 + index, oreUnits: 1_109_900 + index,
      efficiency: 0.5, pilotID: 0, pilotName: "", reason: "refine-all-delivered-ore",
      outputs: [{ typeID: 35, typeName: "Pyerite", quantity: 499_455 }, { typeID: 36, typeName: "Mexallon", quantity: 166_485 }],
      earmarks: [], oreDebitedAtMs: BASE_MS + index * 1000, creditedTypeIDs: [35, 36],
      createdAtMs: BASE_MS + index * 1000, lastUpdatedAtMs: BASE_MS + index * 1000 + 40_000,
      lastError: null, settledAtMs: BASE_MS + index * 1000 + 40_000,
    };
  }
  const miningDemands = {};
  for (let index = 0; index < 218; index += 1) {
    const demandID = `${1_000_100 + (index % 109)}:${1224 + Math.floor(index / 109)}`;
    miningDemands[demandID] = {
      demandID, status: index % 3 === 0 ? "open" : "closed", corporationID: 1_000_100 + (index % 109),
      stationID: 60_013_993, beneficiaryCorporationID: 1_000_135, systemID: 30_004_619, factionID: 500020,
      resourceFamily: "ore", oreTypeID: 1224 + Math.floor(index / 109), oreTypeName: "Veldspar",
      mineralTypeID: 34, mineralTypeName: "Tritanium", mineralShortfall: 4896 + index, requestedUnits: 2500,
      factoryShortfall: 4896, refineryEfficiency: 0.5, reason: "manufacturing-material-requirement",
      blockedSinceMs: BASE_MS, raisedAtMs: BASE_MS + 600_000, lastSeenAtMs: BASE_MS + 4_000_000,
      expiresAtMs: BASE_MS + 11_000_000, missionID: `MM-${BASE_MS}-${pad(index, 4)}`, missionError: null,
      closedAtMs: 0, closeReason: null, failureCount: 0,
    };
  }
  const industryT1AccessGrants = {};
  for (const factionID of FACTIONS) {
    const products = [];
    for (let index = 0; index < 140; index += 1) {
      products.push({
        productTypeID: 380 + index, sourceProductTypeID: 377 + index, sourceBlueprintTypeID: 1010 + index,
        previouslyAvailable: index % 2 === 0,
      });
    }
    industryT1AccessGrants[factionID] = {
      revision: 1, factionID, receiptID: `faction-invention-t1-access:v1:${factionID}`, grantedAtMs: BASE_MS, products,
    };
  }
  const refineEarmarks = {};
  for (let index = 0; index < 138; index += 1) {
    refineEarmarks[`60000418:${60_000_880 + index}:35`] = {
      dockStationID: 60_000_418, destStationID: 60_000_880 + index, typeID: 35, quantity: 408 + index, atMs: BASE_MS + index,
    };
  }
  const miningDemandWatch = {};
  for (let index = 0; index < 102; index += 1) {
    miningDemandWatch[`${98_190_101 + (index % 51)}:${1230 + Math.floor(index / 51)}`] = {
      shortSinceMs: BASE_MS, shortage: 60_000 + index,
      observations: { global: { shortSinceMs: BASE_MS, shortage: 60_000 + index } },
    };
  }
  const stockInputWatch = {};
  for (let index = 0; index < 64; index += 1) {
    stockInputWatch[`60000418:${60_000_880 + index}:35`] = { firstSeenAtMs: BASE_MS, blockedSinceMs: BASE_MS };
  }
  const awaiting = {};
  for (let index = 1; index <= 240; index += 1) awaiting[`LEI-${pad(index, 8)}`] = true;
  const cells = [];
  for (let index = 0; index < 16; index += 1) {
    cells.push({
      factionID: FACTIONS[index % FACTIONS.length], role: "manufacturer", career: "manufacturer", targetPilots: 10,
      corporationID: 98_190_102, reason: "ten production-capable manufacturer identities per faction",
      pilots: 10, allocatedPilots: 10, filler: "x".repeat(700),
    });
  }
  const corporations = {};
  for (let index = 0; index < 9; index += 1) {
    corporations[1_000_035 + index] = {
      corporationID: 1_000_035 + index, corporationName: `NPC industrial corporation ${1_000_035 + index}`,
      startingCapitalISK: 20_000_000_000, cashISK: 19_450_801_148.15, escrowISK: 549_198_851.85, spentISK: 0,
      unitsBought: 0, createdAtMs: BASE_MS, updatedAtMs: BASE_MS + 1000, ledger: "y".repeat(1200),
    };
  }
  return {
    reprocessingRuns,
    miningDemands,
    industryT1AccessGrants,
    refineEarmarks,
    miningDemandWatch,
    stockInputWatch,
    industryCareerCoverage: { required: 9, filled: 9, missing: [], cells },
    procurement: {
      lastReviewAtMs: BASE_MS + 4_000_000, corporations, lastReviewAtMsByRegion: { 10000002: BASE_MS },
      factionInitialFundingAllowed: { 500001: true }, factions: { 500001: { cashISK: 1 } }, pendingPlacements: {},
      orders: {},
    },
    industryHistory: { revision: 1, startedAtMs: BASE_MS, startedOnlineMs: 0, onlineMs: 4_033_083, allocatedThrough: 392, awaiting },
    createdAtMs: BASE_MS,
    updatedAtMs: BASE_MS + 4_000_000,
    lastPulseAtMs: BASE_MS + 4_000_000,
    nextEventNumber: 8200,
    nextJobNumber: 640,
    nextReprocessingRunNumber: 275,
  };
}

function corporationPlan(index) {
  const bases = [];
  for (let base = 0; base < 3; base += 1) {
    bases.push({
      stationID: 60_012_238 + index * 10 + base, stationName: `Doril ${base} - Corporation ${index} Assembly Plant`,
      systemID: 30_001_047 + index, systemName: "Doril", ownerCorporationID: 1_000_124 + index, permission: "owned",
      hostingReason: null, exceptionReason: null, score: 45, reason: "2 resource routes, 0 hauling routes, 32 patrol destinations",
      stagingJumps: 1, combatRegions: 4, operatingSystemIDs: systemIDs(index * 3 + base, 320),
      patrolDestinations: systemIDs(index * 5 + base, 320),
    });
  }
  return {
    corporationID: 1_000_124 + index, corporationName: `Corporation ${index}`, factionID: PIRATES[index % PIRATES.length],
    factionName: "Pirate", pirateFactionKey: "pirate", specialty: null, registeredHQStationID: 60_012_211,
    operationalHQStationID: 60_012_238, headquartersReason: "Operational HQ scores higher for legal local resource and hauling access",
    bases,
  };
}

function universeOverlay() {
  const corporations = [];
  for (let index = 0; index < 31; index += 1) corporations.push(corporationPlan(index));
  const slots = {};
  const order = [];
  for (let index = 0; index < 375; index += 1) {
    const slotID = `${30_001_001 + Math.floor(index / 5)}:${index % 5}`;
    order.push(slotID);
    slots[slotID] = {
      slotID, systemID: 30_001_001 + Math.floor(index / 5), index: index % 5, count: 11, siteID: 9_800_000_000 + index,
      siteKey: `lu:curse-ore:${slotID}`, templateID: "living-universe:curse-ore:11", generation: 1, instanceID: 23 + index,
      rocks: { first: 16_400_000_000_001 + index * 64, count: 64 }, originalQuantity: 8_587_911, remainingQuantity: 8_587_911,
      depletedAtOnlineMs: null, firstMinedAt: null, lastError: null,
    };
  }
  const byFaction = {};
  for (const factionID of PIRATES) {
    const rows = [];
    for (let index = 0; index < 28; index += 1) {
      rows.push({
        ownerID: `pirate-mining:living_flight_${pad(700 + index, 4)}:${BASE_MS + index}`, flightID: `living_flight_${pad(700 + index, 4)}`,
        escortFlightID: null, corporationID: 1_000_141, factionID, mode: "supply", status: "mining", typeID: 17_453,
        requestedQuantity: 75_757_600, deliveredQuantity: 0, createdAtMs: BASE_MS + index, sourceSystemID: 30_001_281,
        destinationStationID: 60_013_261, rendezvousStationID: 0, jumps: 4, workDurationMs: 1_202_152,
      });
    }
    byFaction[factionID] = {
      attempts: {
        supply: { mode: "supply", atMs: BASE_MS, launched: 5, blocked: 30, blockers: ["SITE_OCCUPIED"], corporationID: 1_000_141, flightID: "living_flight_0736", systemID: 30_001_447, typeID: 17_467 },
        proactive: { mode: "proactive", atMs: BASE_MS, launched: 28, blocked: 17, blockers: ["SITE_OCCUPIED"], corporationID: 1_000_141, flightID: "living_flight_0735", systemID: 30_001_290, typeID: 1224 },
      },
      rows,
    };
  }
  const deposits = {};
  for (let index = 0; index < 22; index += 1) {
    const factionID = PIRATES[index % PIRATES.length];
    const depositID = `${factionID}:${index}`;
    deposits[depositID] = {
      depositID, factionID, systemID: 30_001_290, stationID: 60_013_261, siteID: 9_705_000_100 + index,
      siteKey: `lu:pirate-home:${depositID}`, templateID: "living-universe:pirate-home:Veldspar", typeID: 1230,
      volumeM3: 20_000, originalQuantity: 200_000, remainingQuantity: 200_000, generation: 1, depletedAtOnlineMs: null,
      instanceID: 1 + index, entityIDs: [16_305_000_100 + index], lastError: null,
    };
  }
  const roleCells = [];
  for (let index = 0; index < 86; index += 1) {
    roleCells.push({ factionID: FACTIONS[index % FACTIONS.length], role: "hauler", corporationID: 98_190_102 + index, filler: "z".repeat(480) });
  }
  return {
    corporateTerritories: {
      version: 1, rules: { empireTerritoryRevision: 1, lowsecDeploymentRevision: 1, hosting: [] }, rejectedRoutes: [],
      corporations, authoredBases: { schema: "x-eve.living-universe.authored-map.v1", revision: 1, drawn: 0, placed: 0, rejected: [] },
      authoredTerritory: { schema: "x-eve.living-universe.authored-map.v1", revision: 1, drawnCount: 0, admitted: [], rejected: [] },
    },
    curseMiningSites: {
      revision: 68, policyRevision: 1, onlineMs: 3_960_000, slots, order, seed: 977_084_987, initialized: true,
      lastError: null, recordedAtMs: BASE_MS + 4_000_000,
    },
    pirateMiningSupply: {
      revision: 265, recordedAtMs: BASE_MS + 4_000_000, byFaction, globalWingLimit: null, activeWings: 138,
      work: { origins: 1, sourceSystems: 8, offered: 8, intelligenceReads: 12 },
    },
    pirateHomeDeposits: { revision: 68, onlineMs: 3_960_000, deposits, lastError: null, recordedAtMs: BASE_MS + 4_000_000 },
    populationCoverage: {
      target: 5000, allocationPolicyRevision: 3, applied: true, complete: true,
      blocks: { travel: 0, hauling_market: 978, manufacturer: 90, mining_support_salvage: 1284, combat: 2648 },
      roleTargets: { shuttle: 0, hauler: 969 }, factionTargets: {}, factionBlocks: {}, roleCoverage: { required: 86, filled: 86 },
      coveragePackCoverage: { required: 86, filled: 86 }, roleCells, missing: [],
    },
    miningKitMigration: { revision: 1, actorIDs: Array.from({ length: 1275 }, (_, index) => `living_actor_${pad(121 + index, 4)}`) },
    familyAllocation: { revision: 1, families: { miner: 129 } },
    shipLossLog: [{ atMs: BASE_MS, shipTypeID: 606, role: "miner", factionID: 500001, systemID: 30_000_142 }],
    populationRevision: 21,
    populationSize: 5000,
    createdAtMs: BASE_MS,
    updatedAtMs: BASE_MS + 4_000_000,
    nextConflictAtMs: BASE_MS + 4_100_000,
    coveragePolicyApplied: true,
    shuttleHaulersVersion: 3,
  };
}

function roamingOverlay() {
  const groups = {};
  const deadlineHeap = [];
  const presenceIndex = {};
  for (let index = 0; index < 67; index += 1) {
    const groupID = `roaming_living_flight_${pad(800 + index, 4)}`;
    const systems = systemIDs(index, 73);
    groups[groupID] = {
      groupID, factionKey: String(FACTIONS[index % FACTIONS.length]), coalitionKey: `faction:${FACTIONS[index % FACTIONS.length]}`,
      campaignID: "", doctrineKey: "living_role_highsec_pirate_4", engagementRole: "aggressor",
      memberFlightIDs: [`living_flight_${pad(800 + index, 4)}`], hostileFactionKeys: [], hostileGroupIDs: [],
      directionPolicy: "deterministic", combatCapable: true,
      route: { routeID: `lowsec_patrol_${index}`, systemIDs: systems, gateIDs: systems.map(id => String(50_000_000 + id)) },
      phase: "traveling", nextActionAtMs: BASE_MS + 1000 * index, deadlineToken: 1 + (index % 7),
      presence: { keys: [`system:${systems[0]}`, `pirate-system:${systems[0]}`] }, definitionFingerprint: 1000 + index, history: "h".repeat(4200),
    };
    deadlineHeap.push({ atMs: BASE_MS + 1000 * index, groupID, token: 1 + (index % 7) });
    presenceIndex[`system:${systems[0]}`] = [groupID];
    presenceIndex[`pirate-system:${systems[0]}`] = [groupID];
  }
  return {
    roamingConflict: {
      schemaVersion: 1, seed: `living-roaming:${BASE_MS}`, createdAtMs: BASE_MS, updatedAtMs: BASE_MS + 4_000_000,
      groups, deadlineHeap, presenceIndex, intersectionHistory: [], intersectionIDIndex: {}, activeCampCount: 2,
      metrics: { groupsRegistered: 67, groupsRemoved: 2, transitionsProcessed: 779, staleDeadlinesDiscarded: 0 },
    },
    pendingRoamingContacts: [],
  };
}

module.exports = { BASE_MS, FACTIONS, economyOverlay, universeOverlay, roamingOverlay };
