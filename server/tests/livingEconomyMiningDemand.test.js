"use strict";

// The last unclosed direction of the loop. A ship dies, the corporation files a
// replacement demand, the manufacturer plans it, the plan is short of minerals
// — and there the chain used to stop. `demandCoverage` stamped the requirement
// PRODUCTION_INPUT_STOCK_EXHAUSTED, which is to say it recorded that it had
// given up, and nothing read the stamp. No step mapped Tritanium back to
// Veldspar.
//
// These tests pin the step that does, and the three things that keep it from
// being noise: it waits, because mining is slow and the market is not; it does
// not ask for ore that is already coming; and it hands the demand to a mission
// layer that may not be running without caring either way.

require("./helpers/testEnv")();
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const miningDemand = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyMiningDemand",
));
const catalog = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyCatalog",
));
const stateStore = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyState",
));

const VELDSPAR = 1230;
const SCORDITE = 1228;
const WHITE_GLAZE = 16265;
const TRITANIUM = 34;
const PYERITE = 35;
const STATION_ID = 60000004;
const CORPORATION_ID = 1000001;
const HALAIMA_STATION_ID = 60000880;
const HALAIMA_CORPORATION_ID = 1000009;
const HALAIMA_FACTION_ID = 500001;
const HALAIMA_REGION_ID = 10000033;
const NOW_MS = 1_787_600_000_000;
const BLOCKED_FOR_MS = 10 * 60_000;

const REPROCESSING = {
  getReprocessingProfile(typeID) {
    return (Number(typeID) === VELDSPAR || Number(typeID) === SCORDITE)
      ? { portionSize: 100 }
      : null;
  },
  getTypeMaterials(typeID) {
    if (Number(typeID) === VELDSPAR) {
      return [{ materialTypeID: TRITANIUM, quantity: 415 }];
    }
    if (Number(typeID) === SCORDITE) {
      return [
        { materialTypeID: TRITANIUM, quantity: 346 },
        { materialTypeID: PYERITE, quantity: 173 },
      ];
    }
    return [];
  },
};

const STATION = {
  stationID: STATION_ID,
  name: "Test Dock",
  systemID: 30000001,
  corporationID: CORPORATION_ID,
};

function blockedState(mineralTypeID, shortfall, blockedSinceMs) {
  const state = stateStore.buildDefaultState();
  state.replacementDemands["LER-000001"] = {
    demandID: "LER-000001",
    status: "pending",
    stationID: STATION_ID,
    fulfilledQuantities: {},
    requirements: [{
      typeID: 587,
      quantity: 1,
      supply: {
        supplyStatus: "blocked_inputs",
        blockingReason: "PRODUCTION_INPUT_STOCK_EXHAUSTED",
        blockedInputsSinceMs: blockedSinceMs,
        producerStationID: STATION_ID,
        inputRequirements: [{
          typeID: mineralTypeID,
          typeName: "mineral",
          requiredQuantity: shortfall,
          availableQuantity: 0,
          regionalAvailableQuantity: 0,
          routableQuantity: 0,
          missingQuantity: shortfall,
        }],
      },
    }],
  };
  return state;
}

function dependencies(overrides = {}) {
  return {
    reprocessing: REPROCESSING,
    getStation: (stationID) => (Number(stationID) === STATION_ID ? STATION : null),
    resolveEfficiency: () => 1,
    blockedForMs: BLOCKED_FOR_MS,
    ...overrides,
  };
}

test("a line only just blocked is left to the market and the hauler", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - 60_000);
  assert.deepEqual(miningDemand.listBlockedShortfalls(state, NOW_MS, {
    blockedForMs: BLOCKED_FOR_MS,
  }), []);
  assert.deepEqual(
    miningDemand.raiseDemands(state, dependencies(), NOW_MS),
    { raised: 0, closed: 0 },
  );
});

test("a line still blocked after the window sends somebody mining", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  const events = [];

  const result = miningDemand.raiseDemands(state, dependencies({
    addEvent: (kind, job, details) => events.push({ kind, details }),
  }), NOW_MS);

  assert.equal(result.raised, 1);
  const demand = state.miningDemands[`${CORPORATION_ID}:${VELDSPAR}`];
  assert.ok(demand, "the demand is keyed by corporation and ore");
  assert.equal(demand.status, "open");
  assert.equal(demand.oreTypeName, "Veldspar");
  assert.equal(demand.mineralTypeID, TRITANIUM);
  // 41,500 Tritanium at 415 a portion is 100 portions of Veldspar, and a
  // portion is 100 units of ore.
  assert.equal(demand.requestedUnits, 10_000);
  assert.equal(demand.reason, "manufacturing-material-requirement");
  assert.equal(demand.missionID, null);
  assert.equal(state.metrics.miningDemandsRaised, 1);
  assert.equal(events[0].kind, "mining_demand_raised");
});

test("a poorer refiner has to be sent for more ore", () => {
  const half = miningDemand.raiseDemands(
    blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1),
    dependencies({ resolveEfficiency: () => 0.5 }),
    NOW_MS,
  );
  assert.equal(half.raised, 1);

  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  miningDemand.raiseDemands(
    state,
    dependencies({ resolveEfficiency: () => 0.5 }),
    NOW_MS,
  );
  // Half the yield, twice the rock.
  assert.equal(state.miningDemands[`${CORPORATION_ID}:${VELDSPAR}`].requestedUnits, 20_000);
});

test("the ore chosen is the cheapest that carries the mineral, not the cheapest ore", () => {
  // Only Scordite yields Pyerite, so Veldspar being a third of the price does
  // not make it an answer.
  const state = blockedState(PYERITE, 17_300, NOW_MS - BLOCKED_FOR_MS - 1);
  miningDemand.raiseDemands(state, dependencies(), NOW_MS);
  assert.ok(state.miningDemands[`${CORPORATION_ID}:${SCORDITE}`]);
  assert.equal(state.miningDemands[`${CORPORATION_ID}:${SCORDITE}`].requestedUnits, 10_000);
});

test("ore already on the way is not asked for twice", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  assert.equal(miningDemand.raiseDemands(state, dependencies(), NOW_MS).raised, 1);
  // The line is still blocked on the next pulse, and the pulse after that.
  assert.equal(miningDemand.raiseDemands(state, dependencies(), NOW_MS + 15_000).raised, 0);
  assert.equal(miningDemand.raiseDemands(state, dependencies(), NOW_MS + 30_000).raised, 0);
  assert.equal(Object.keys(state.miningDemands).length, 1);
});

test("minerals a reprocessing run already promises send nobody mining", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  const result = miningDemand.raiseDemands(state, dependencies({
    promisedMinerals: new Map([[TRITANIUM, 41_500]]),
  }), NOW_MS);
  assert.equal(result.raised, 0);
  assert.deepEqual(state.miningDemands, {});
});

test("a partial promise still asks for the rest, and asks for less of it", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  miningDemand.raiseDemands(state, dependencies({
    promisedMinerals: new Map([[TRITANIUM, 37_350]]),
  }), NOW_MS);
  const demand = state.miningDemands[`${CORPORATION_ID}:${VELDSPAR}`];
  assert.equal(demand.mineralShortfall, 4_150);
  assert.equal(demand.requestedUnits, 1_000);
});

test("a mission layer claims a demand, renews it, and closes it", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  miningDemand.raiseDemands(state, dependencies(), NOW_MS);
  const [open] = miningDemand.listOpenDemands(state);

  const claim = miningDemand.resolveDemand(state, open.demandID, {
    missionID: "MM-1-0001",
  }, NOW_MS + 5_000);
  assert.equal(claim.success, true);
  assert.equal(state.miningDemands[open.demandID].missionID, "MM-1-0001");
  assert.equal(state.metrics.miningDemandMissionsAccepted, 1);

  // A mining trip can outlast the demand's own window, so a report renews it
  // rather than letting a second mission be filed under a miner still flying.
  const beyondTtl = NOW_MS + miningDemand.DEMAND_TTL_MS + 60_000;
  miningDemand.resolveDemand(state, open.demandID, {}, beyondTtl);
  assert.equal(miningDemand.expireStaleDemands(state, beyondTtl), 0);
  assert.equal(state.miningDemands[open.demandID].status, "open");

  miningDemand.resolveDemand(state, open.demandID, {
    status: "closed",
    closeReason: "complete",
  }, beyondTtl);
  assert.equal(state.miningDemands[open.demandID].status, "closed");
  assert.deepEqual(miningDemand.listOpenDemands(state), []);
});

test("a demand nobody collects ages out, and the blocked line asks again", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  miningDemand.raiseDemands(state, dependencies(), NOW_MS);
  const expired = NOW_MS + miningDemand.DEMAND_TTL_MS;

  const result = miningDemand.raiseDemands(state, dependencies(), expired);

  assert.equal(result.closed, 1);
  assert.equal(result.raised, 1);
  assert.equal(state.miningDemands[`${CORPORATION_ID}:${VELDSPAR}`].status, "open");
  assert.equal(state.metrics.miningDemandsRaised, 2);
});

// ---------------------------------------------------------------------------
// The other direction of the same pull.
//
// Everything above answers one blocked production line. That is the sharp,
// rare case; the ordinary one is a corporation whose ore shelves have been thin
// for a while, which the market was supposed to fix and did not. Procurement
// already computes that shortage and already subtracts the ore our own miners
// have landed, so the only new judgement is *when* a thin shelf is worth a
// mining trip rather than a buy order.

function stockShortage(overrides = {}) {
  return {
    stationID: STATION_ID,
    systemID: STATION.systemID,
    corporationID: CORPORATION_ID,
    oreTypeID: VELDSPAR,
    oreTypeName: "Veldspar",
    shortage: 400_000,
    target: 2_000_000,
    current: 1_600_000,
    shortageRatio: 0.2,
    ...overrides,
  };
}

function halaimaIceShortage(overrides = {}) {
  return {
    stationID: HALAIMA_STATION_ID,
    systemID: 30002781,
    corporationID: HALAIMA_CORPORATION_ID,
    factionID: HALAIMA_FACTION_ID,
    resourceFamily: "ice",
    oreTypeID: WHITE_GLAZE,
    oreTypeName: "White Glaze",
    shortage: 2_000,
    target: 2_000,
    current: 0,
    shortageRatio: 1,
    scanScope: `region:${HALAIMA_REGION_ID}`,
    ...overrides,
  };
}

test("a shelf that only just went thin is left to the market", () => {
  const state = stateStore.buildDefaultState();

  const first = miningDemand.raiseStockDemands(state, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS);

  assert.equal(first.raised, 0, "a shortage seen once is not a standing shortage");
  assert.equal(first.watched, 1, "the shortage was not put on the clock at all");
  assert.deepEqual(miningDemand.listOpenDemands(state), []);
});

test("a shelf that stays thin sends a miner", () => {
  const state = stateStore.buildDefaultState();
  miningDemand.raiseStockDemands(state, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS);

  const later = NOW_MS + BLOCKED_FOR_MS + 1;
  const result = miningDemand.raiseStockDemands(state, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, later);

  assert.equal(result.raised, 1);
  const [demand] = miningDemand.listOpenDemands(state);
  assert.equal(demand.oreTypeID, VELDSPAR);
  assert.equal(demand.requestedUnits, 400_000);
  assert.equal(demand.reason, miningDemand.STOCK_REASON);
  assert.equal(demand.mineralTypeID, 0, "a stock demand traces no mineral back to a rock");
  assert.equal(state.metrics.miningStockDemandsRaised, 1);
});

test("the corporate ice contract is raw White Glaze and keeps its family", () => {
  const halaima = catalog.STATIONS.find((station) => station.stationID === 60000880);
  const rawIce = catalog.getGood(WHITE_GLAZE);
  const heavyWater = catalog.getGood(16272);
  assert.equal(rawIce.category, catalog.CATEGORY.RAW_ICE);
  assert.equal(catalog.miningResourceFamily(rawIce), "ice");
  assert.ok(catalog.getTargetQuantity(halaima, rawIce) > 0);
  assert.ok(catalog.PROCUREMENT_INPUT_GOODS.includes(heavyWater));

  const state = stateStore.buildDefaultState();
  const shortage = stockShortage({
    oreTypeID: WHITE_GLAZE,
    oreTypeName: "White Glaze",
    factionID: halaima.factionID,
    resourceFamily: "ice",
  });
  miningDemand.raiseStockDemands(state, {
    shortages: [shortage],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS);
  miningDemand.raiseStockDemands(state, {
    shortages: [shortage],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS + 1);
  const demand = state.miningDemands[`${CORPORATION_ID}:${WHITE_GLAZE}`];
  assert.equal(demand.resourceFamily, "ice");
  assert.equal(demand.factionID, halaima.factionID);
});

test("a rotating regional scan preserves the Halaima ice watch and raises one demand", () => {
  const state = stateStore.buildDefaultState();
  const halaimaScope = `region:${HALAIMA_REGION_ID}`;
  const otherScope = "region:10000016";
  const key = `${HALAIMA_CORPORATION_ID}:${WHITE_GLAZE}`;

  const first = miningDemand.raiseStockDemands(state, {
    shortages: [halaimaIceShortage()],
    evaluatedScopes: [halaimaScope],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS);
  assert.equal(first.raised, 0);
  assert.equal(first.watched, 1);

  // This is the next pulse's different planning shard. It completed its own
  // scan, but it did not evaluate Halaima and therefore must not clear it.
  const intervening = miningDemand.raiseStockDemands(state, {
    shortages: [],
    evaluatedScopes: [otherScope],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + 15_000);
  assert.equal(intervening.watched, 1);
  assert.equal(
    state.miningDemandWatch[key].observations[halaimaScope].shortSinceMs,
    NOW_MS,
  );

  const later = miningDemand.raiseStockDemands(state, {
    shortages: [halaimaIceShortage()],
    evaluatedScopes: [halaimaScope],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS + 1);
  assert.equal(later.raised, 1);

  const open = miningDemand.listOpenDemands(state);
  assert.equal(open.length, 1);
  assert.deepEqual(
    {
      resourceFamily: open[0].resourceFamily,
      corporationID: open[0].corporationID,
      factionID: open[0].factionID,
      oreTypeID: open[0].oreTypeID,
      requestedUnits: open[0].requestedUnits,
      reason: open[0].reason,
    },
    {
      resourceFamily: "ice",
      corporationID: HALAIMA_CORPORATION_ID,
      factionID: HALAIMA_FACTION_ID,
      oreTypeID: WHITE_GLAZE,
      requestedUnits: 2_000,
      reason: "corporation-stock-for-future-resale",
    },
  );

  const repeated = miningDemand.raiseStockDemands(state, {
    shortages: [halaimaIceShortage()],
    evaluatedScopes: [halaimaScope],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS + 15_000);
  assert.equal(repeated.raised, 0);
  assert.equal(miningDemand.listOpenDemands(state).length, 1);
});

test("a completed regional scan clears only that region's watch", () => {
  const state = stateStore.buildDefaultState();
  const halaimaScope = `region:${HALAIMA_REGION_ID}`;
  const otherScope = "region:10000016";

  miningDemand.raiseStockDemands(state, {
    shortages: [halaimaIceShortage()],
    evaluatedScopes: [halaimaScope],
  }, NOW_MS);
  miningDemand.raiseStockDemands(state, {
    shortages: [],
    evaluatedScopes: [otherScope],
  }, NOW_MS + 15_000);
  assert.equal(Object.keys(state.miningDemandWatch).length, 1);

  const cleared = miningDemand.raiseStockDemands(state, {
    shortages: [],
    evaluatedScopes: [halaimaScope],
  }, NOW_MS + 30_000);
  assert.equal(cleared.watched, 0);
  assert.deepEqual(state.miningDemandWatch, {});

  const fresh = miningDemand.raiseStockDemands(state, {
    shortages: [halaimaIceShortage()],
    evaluatedScopes: [halaimaScope],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS + 1);
  assert.equal(fresh.raised, 0, "a cleared regional shortage kept its old age");
});

test("a shortage that clears forgets how long it was short", () => {
  const state = stateStore.buildDefaultState();
  miningDemand.raiseStockDemands(state, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS);

  // The shelf refilled. Nine minutes of standing shortage must not be waiting
  // for the next dip to top it up to ten.
  miningDemand.raiseStockDemands(state, {
    shortages: [],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS - 60_000);

  const result = miningDemand.raiseStockDemands(state, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS + 1);

  assert.equal(result.raised, 0, "a shortage that cleared kept its old age");
  assert.deepEqual(miningDemand.listOpenDemands(state), []);
});

test("a standing shelf shortage never takes the key a blocked line needs", () => {
  // Both halves share one row space, keyed corporation:ore. A corporation is
  // permanently a little short of Veldspar, so a stock demand that could hold
  // that key would lock the blocked line out of it for good.
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  const blocked = miningDemand.raiseDemands(state, dependencies(), NOW_MS);
  assert.equal(blocked.raised, 1);

  miningDemand.raiseStockDemands(state, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS);
  const result = miningDemand.raiseStockDemands(state, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS + 1);

  assert.equal(result.raised, 0);
  const open = miningDemand.listOpenDemands(state);
  assert.equal(open.length, 1, "the two halves filed two demands for one corporation and ore");
  assert.equal(
    open[0].reason,
    miningDemand.MISSION_REASON,
    "the stock half overwrote the blocked line's demand",
  );
});

test("the standing-shortage clock survives a restart", () => {
  const state = stateStore.buildDefaultState();
  miningDemand.raiseStockDemands(state, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS);

  // Round-trip the state the way persistence does. Without the watch riding
  // along, every restart resets every shortage's age and no stock demand is
  // ever raised at all.
  const restored = stateStore._testing.normalizeState(JSON.parse(JSON.stringify(state)));
  const key = `${CORPORATION_ID}:${VELDSPAR}`;
  assert.equal(restored.miningDemandWatch[key].observations.global.shortSinceMs, NOW_MS);
  assert.doesNotThrow(() => JSON.stringify(restored.miningDemandWatch));
  const result = miningDemand.raiseStockDemands(restored, {
    shortages: [stockShortage()],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS + 1);

  assert.equal(result.raised, 1, "the shortage clock did not survive the round trip");
});

test("a pre-scope persisted watch keeps its clock until a real scan claims it", () => {
  const key = `${HALAIMA_CORPORATION_ID}:${WHITE_GLAZE}`;
  const restored = stateStore._testing.normalizeState({
    miningDemandWatch: {
      [key]: { shortSinceMs: NOW_MS, shortage: 2_000 },
    },
  });
  assert.equal(
    restored.miningDemandWatch[key].observations.legacy.shortSinceMs,
    NOW_MS,
  );

  const result = miningDemand.raiseStockDemands(restored, {
    shortages: [halaimaIceShortage()],
    evaluatedScopes: [`region:${HALAIMA_REGION_ID}`],
    shortForMs: BLOCKED_FOR_MS,
  }, NOW_MS + BLOCKED_FOR_MS + 1);
  assert.equal(result.raised, 1);
  assert.equal(
    restored.miningDemandWatch[key].observations[`region:${HALAIMA_REGION_ID}`]
      .shortSinceMs,
    NOW_MS,
  );
  assert.equal(restored.miningDemandWatch[key].observations.legacy, undefined);
});

test("resolving a demand that is not there says so instead of inventing one", () => {
  const state = stateStore.buildDefaultState();
  assert.deepEqual(
    miningDemand.resolveDemand(state, "nobody", { missionID: "MM-1" }, NOW_MS),
    { success: false, errorMsg: "MINING_DEMAND_NOT_FOUND" },
  );
});

// ---- high-value minerals: only obtainable ore may be chosen ----

const ISOGEN = 37;
const NOCXIUM = 38;
const ZYDRINE = 39;
const MEGACYTE = 40;
// type -> [[mineral, per-100 portion]] from the SDE (build 3396210).
const HIGH_VALUE_YIELDS = {
  1227: [[35, 90], [37, 75]], 46684: [[35, 90], [37, 75]], // Omber, Omber IV-Grade
  20: [[36, 60], [37, 120]], // Kernite
  1231: [[37, 240], [38, 90]], // Hemorphite
  1226: [[36, 150], [38, 50]], 46682: [[36, 150], [38, 50]], // Jaspet, Jaspet IV-Grade
  19: [[34, 48000], [37, 1000], [38, 160], [39, 80], [40, 40]], // Spodumain
  46688: [[34, 48000], [37, 1000], [38, 160], [39, 80], [40, 40]], // Spodumain IV-Grade
  22: [[35, 3200], [36, 1200], [40, 120]], 46678: [[35, 3200], [36, 1200], [40, 120]], // Arkonor, IV
  1223: [[35, 3200], [36, 1200], [39, 160]], // Bistot
};
const HIGH_VALUE_REPROCESSING = {
  getReprocessingProfile: (typeID) => (HIGH_VALUE_YIELDS[Number(typeID)] ? { portionSize: 100 } : null),
  getTypeMaterials: (typeID) => (HIGH_VALUE_YIELDS[Number(typeID)] || [])
    .map(([materialTypeID, quantity]) => ({ materialTypeID, quantity })),
};
const EMPIRE_FACTION = 500004;
const PIRATE_FACTION = 500012;

function pick(mineralTypeID, factionID, reprocessing = HIGH_VALUE_REPROCESSING) {
  return miningDemand.chooseOreForMineral(mineralTypeID, 1_000, 1, reprocessing, factionID);
}

test("a high-value mineral shortfall picks an ore a belt can carry, never an IV-Grade", () => {
  const isogen = pick(ISOGEN, EMPIRE_FACTION);
  assert.ok(isogen);
  assert.ok([1227, 20, 1231, 19].includes(isogen.ore.typeID), `got ${isogen.ore.name}`);
  assert.notEqual(isogen.ore.typeID, 46684);
  const nocxium = pick(NOCXIUM, EMPIRE_FACTION);
  assert.ok([1226, 1231, 19].includes(nocxium.ore.typeID), `got ${nocxium.ore.name}`);
  const zydrine = pick(ZYDRINE, EMPIRE_FACTION);
  assert.equal(zydrine.ore.typeID, 19, "Spodumain: Bistot is deep, and IV-Grade never spawns");
  const policy = require(path.join(__dirname, "../src/services/mining/lowsecResourcePolicy"));
  for (const mineral of [ISOGEN, NOCXIUM, ZYDRINE, MEGACYTE]) {
    for (const faction of [EMPIRE_FACTION, PIRATE_FACTION]) {
      const choice = pick(mineral, faction);
      if (choice) assert.ok(policy.isSpawnableOre(choice.ore.typeID));
    }
  }
});

test("factory ore requests precede larger shelves and ice within the pulse cap", () => {
  const state = stateStore.buildDefaultState();
  const shortages = [
    stockShortage(),
    halaimaIceShortage(),
    stockShortage({ oreTypeID: 1226, shortage: 16_100, factoryShortfall: 100 }),
    stockShortage({ oreTypeID: 1231, shortage: 13_600, factoryShortfall: 200 }),
  ];
  const options = { shortages, shortForMs: BLOCKED_FOR_MS, maxDemandsPerPulse: 2 };
  miningDemand.raiseStockDemands(state, options, NOW_MS);
  const result = miningDemand.raiseStockDemands(state, options, NOW_MS + BLOCKED_FOR_MS + 1);
  assert.equal(result.raised, 2);
  assert.deepEqual(miningDemand.listOpenDemands(state).map(row => row.oreTypeID).sort((a, b) => a - b), [1226, 1231]);
});

test("an empire never gets a deep ore; a pirate may", () => {
  for (const faction of [500001, 500002, 500003, EMPIRE_FACTION]) {
    assert.equal(pick(MEGACYTE, faction).ore.typeID, 19, "Spodumain, not Arkonor");
  }
  assert.equal(pick(MEGACYTE, PIRATE_FACTION).ore.typeID, 22, "Arkonor is cheaper per Megacyte");
});

test("Crokite remains excluded from empire mining even when it is the cheapest mineral source", () => {
  const onlyCrokite = {
    getReprocessingProfile: typeID => Number(typeID) === 1225 ? { portionSize: 100 } : null,
    getTypeMaterials: typeID => Number(typeID) === 1225 ? [{ materialTypeID: NOCXIUM, quantity: 800 }] : [],
  };
  for (const factionID of [500001, 500002, 500003, 500004]) {
    assert.equal(pick(NOCXIUM, factionID, onlyCrokite), null);
  }
  assert.equal(pick(NOCXIUM, PIRATE_FACTION, onlyCrokite).ore.typeID, 1225);
});

test("a mineral only a deep ore carries has no empire candidate and says so", () => {
  const onlyDeep = {
    getReprocessingProfile: (typeID) => (Number(typeID) === 22 || Number(typeID) === 46678 ? { portionSize: 100 } : null),
    getTypeMaterials: (typeID) => (Number(typeID) === 22 || Number(typeID) === 46678
      ? [{ materialTypeID: MEGACYTE, quantity: 120 }] : []),
  };
  assert.equal(pick(MEGACYTE, EMPIRE_FACTION, onlyDeep), null);
  const state = blockedState(MEGACYTE, 400, NOW_MS - BLOCKED_FOR_MS - 1);
  const result = miningDemand.raiseDemands(state, dependencies({
    reprocessing: onlyDeep,
    getStation: () => ({ ...STATION, factionID: EMPIRE_FACTION }),
  }), NOW_MS);
  assert.equal(result.raised, 0);
  assert.equal(result.unobtainable, 1);
  assert.equal(state.metrics.miningDemandsUnobtainable, 1);
  assert.deepEqual(state.miningDemands, {});
});

test("the obtainable-ore lookup is a precomputed set, not a world scan", () => {
  const policy = require(path.join(__dirname, "../src/services/mining/lowsecResourcePolicy"));
  assert.equal(policy.isSpawnableOre(1227), true);
  assert.equal(policy.isSpawnableOre(17868), true, "III-Grade spawns");
  assert.equal(policy.isSpawnableOre(46684), false, "IV-Grade never spawns");
  assert.equal(policy.isSpawnableOre(34), false);
});

test("a moon-material shortfall still chooses a moon ore, while IV-Grade belt ore stays excluded", () => {
  const COBALT = 16640;
  const COBALTITE = 45494; // R8 moon ore: spawns through the moon anomaly template
  const OMBER_IV = 46684;  // never spawns, and carries a junk price anchor
  const yields = { [COBALTITE]: 40, [OMBER_IV]: 40 };
  const reprocessing = {
    getReprocessingProfile: typeID => (yields[Number(typeID)] ? { portionSize: 100 } : null),
    getTypeMaterials: typeID => (yields[Number(typeID)]
      ? [{ materialTypeID: COBALT, quantity: yields[Number(typeID)] }] : []),
  };
  assert.ok(catalog.getGood(COBALT), "Cobalt is a registered moon material");
  const choice = pick(COBALT, PIRATE_FACTION, reprocessing);
  assert.ok(choice, "a Cobalt shortfall has a moon ore to mine");
  assert.equal(choice.ore.typeID, COBALTITE);

  const onlyIvGrade = { ...reprocessing, getReprocessingProfile: typeID =>
    (Number(typeID) === OMBER_IV ? { portionSize: 100 } : null) };
  assert.equal(pick(COBALT, PIRATE_FACTION, onlyIvGrade), null);

  const state = blockedState(COBALT, 400, NOW_MS - BLOCKED_FOR_MS - 1);
  const result = miningDemand.raiseDemands(state, dependencies({ reprocessing }), NOW_MS);
  assert.equal(result.raised, 1);
  assert.equal(miningDemand.listOpenDemands(state)[0].oreTypeID, COBALTITE);
});


test("every pirate factory raises replacement and stock mining demand under its employer faction, even in an unclaimed system", () => {
  const pirates = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.filter(e => e.pirate);
  assert.equal(new Set(pirates.map(e => e.factionID)).size, 5);
  for (const pirate of pirates) {
    for (const stock of [false, true]) {
      const state = stock ? stateStore.buildDefaultState() : blockedState(TRITANIUM, 4150, NOW_MS - BLOCKED_FOR_MS - 1);
      const result = miningDemand.raiseDemands(state, dependencies({
        getStation: () => ({ ...STATION, corporationID: pirate.corporationID, factionID: 0 }),
        stockBlocked: stock ? [{ stationID: STATION_ID, mineralTypeID: TRITANIUM, shortfall: 4150, blockedSinceMs: NOW_MS - BLOCKED_FOR_MS - 1 }] : [],
        // Another faction's refinery cannot promise minerals to this faction.
        promisedMinerals: new Map([[TRITANIUM, 99999]]), promisedMineralsForStation: () => new Map(),
      }), NOW_MS);
      assert.equal(result.raised, 1);
      const demand = Object.values(state.miningDemands)[0];
      assert.equal(demand.factionID, pirate.factionID);
      assert.equal(demand.corporationID, pirate.corporationID);
    }
  }
});

test("a shortfall whose cheapest ore is cooling down falls back to the next-cheapest legal ore", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  const cheapest = miningDemand.chooseOreForMineral(TRITANIUM, 41_500, 1, REPROCESSING, 0).ore.typeID;
  const cooling = miningDemand.demandKey(CORPORATION_ID, cheapest);
  state.miningDemands[cooling] = { demandID: cooling, status: "closed", closeReason: "failed",
    closedAtMs: NOW_MS - 60_000, failureCount: 1 };

  const result = miningDemand.raiseDemands(state, dependencies(), NOW_MS);
  assert.equal(result.raised, 1);
  assert.equal(result.unobtainable, undefined);
  const open = miningDemand.listOpenDemands(state);
  assert.equal(open.length, 1);
  assert.notEqual(open[0].oreTypeID, cheapest);

  // With every candidate cooling, nothing is raised and nothing is called unobtainable.
  const other = miningDemand.demandKey(CORPORATION_ID, open[0].oreTypeID);
  state.miningDemands[other] = { ...state.miningDemands[other], status: "closed", closeReason: "failed",
    closedAtMs: NOW_MS - 60_000, failureCount: 1 };
  assert.deepEqual(miningDemand.raiseDemands(state, dependencies(), NOW_MS + 1), { raised: 0, closed: 0 });
});

test("#330: a demand closed by its finished mission keeps the units that mission delivered", () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  miningDemand.raiseDemands(state, dependencies(), NOW_MS);
  const [open] = miningDemand.listOpenDemands(state);
  miningDemand.resolveDemand(state, open.demandID, { missionID: "MM-1-0001" }, NOW_MS + 5_000);
  miningDemand.resolveDemand(state, open.demandID, { status: "closed", closeReason: "complete", deliveredUnits: 884 }, NOW_MS + 9_000);
  const closed = state.miningDemands[open.demandID];
  assert.equal(closed.deliveredUnits, 884, "the Monitor's finished row reads it after the mission is pruned");
  assert.equal(closed.closedAtMs, NOW_MS + 9_000);
  miningDemand.resolveDemand(state, open.demandID, { status: "closed", closeReason: "complete" }, NOW_MS + 10_000);
  assert.equal(state.miningDemands[open.demandID].deliveredUnits, 884, "a close without a count does not erase it");
});

test("#330: a completed demand outlives the 2 h prune for the Monitor's 24 h finished window; failed ones do not", () => {
  const HOUR = 3_600_000;
  const closed = (closeReason, hoursAgo) => ({ demandID: "d", status: "closed", closeReason, closedAtMs: NOW_MS - hoursAgo * HOUR });
  assert.equal(miningDemand.isPrunable(closed("complete", 2.5), NOW_MS), false, "kept past the 2 h demand TTL");
  assert.equal(miningDemand.isPrunable(closed("complete", 23), NOW_MS), false);
  assert.equal(miningDemand.isPrunable(closed("complete", 25), NOW_MS), true, "gone after the finished window");
  for (const reason of ["failed", "mission-lost", "expired"]) {
    assert.equal(miningDemand.isPrunable(closed(reason, 2.5), NOW_MS), true, `${reason} keeps the 2 h prune`);
  }
  assert.equal(miningDemand.isPrunable({ ...closed("complete", 30), status: "open" }, NOW_MS), false, "open rows are never pruned");
  const requests = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingFactionIndustryRequests"));
  assert.equal(miningDemand.COMPLETE_DEMAND_KEEP_MS, requests.FINISHED_ROW_MS, "the store keeps a finished order as long as the Monitor lists it");
});

for (const source of ["factory", "stock"]) test(`#436: ${source} replacement retains each finished order instance`, () => {
  const state = blockedState(TRITANIUM, 41_500, NOW_MS - BLOCKED_FOR_MS - 1);
  const key = `${CORPORATION_ID}:${VELDSPAR}`;
  const raise = now => source === "factory"
    ? miningDemand.raiseDemands(state, dependencies(), now)
    : miningDemand.raiseStockDemands(state, { shortages: [stockShortage()], shortForMs: 0 }, now);
  assert.equal(raise(NOW_MS).raised, 1);
  for (let i = 0; i < 2; i++) {
    assert.equal(miningDemand.resolveDemand(state, key, { missionID: `finished-${i}`, status: "closed",
      closeReason: "complete", deliveredUnits: 460 + i }, NOW_MS + i).success, true);
    assert.equal(raise(NOW_MS + i + 1).raised, 1);
  }
  const finished = Object.values(state.miningDemands).filter(row => row.closeReason === "complete");
  assert.equal(finished.length, 2);
  assert.equal(new Set(finished.map(row => row.demandID)).size, 2);
  assert.deepEqual(finished.map(row => row.deliveredUnits), [460, 461]);
  assert.equal(state.miningDemands[key].status, "open");
  assert.equal(miningDemand.listOpenDemands(state).length, 1);
  for (const row of finished) {
    assert.equal(state.miningDemands[row.demandID], row);
    assert.equal(miningDemand.isPrunable(row, NOW_MS + 25 * 60 * 60 * 1000), true);
  }
});
