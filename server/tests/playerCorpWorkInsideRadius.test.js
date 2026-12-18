"use strict";

require("./helpers/testEnv")();

// Operation centers, step 5: pilots work inside their base's radius, in
// systems whose shown security meets their hull's floor; mining can lose the
// ship; ratting works the lowest allowed system; explorers scan their area.

const test = require("node:test");
const assert = require("node:assert/strict");

const { systemsInArea } = require("../src/_secondary/playerCorporations/centers/workArea");
const { miningLoss, TRIP_MS } = require("../src/_secondary/playerCorporations/playerCorpFieldWork");
const { createIdleMining } = require("../src/_secondary/playerCorporations/playerCorpIdleMining");
const { createSiteMining } = require("../src/_secondary/playerCorporations/mining/siteMining");
const { createSimulation } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { createExploreWork } = require("../src/_secondary/playerCorporations/explore/exploreWork");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;

// ---- the system graph: a line 1 - 2 - 3 - 4, with securities ----------

const SECURITY = { 1: 0.9459, 2: 0.45, 3: 0.3, 4: 0.0, 5: 0.0 };
const securityOf = (id) => (id in SECURITY ? SECURITY[id] : NaN);
const NEIGHBOURS = { 1: [2], 2: [1, 3], 3: [2, 4], 4: [3, 5], 5: [4] };
const ring = (home, radius) => {
  const seen = new Map([[home, 0]]);
  let frontier = [home];
  for (let distance = 1; distance <= radius; distance += 1) {
    const next = [];
    for (const id of frontier) for (const n of NEIGHBOURS[id] || []) if (!seen.has(n)) { seen.set(n, distance); next.push(n); }
    frontier = next.sort((a, b) => a - b);
  }
  return [...seen].map(([systemID, jumps]) => ({ systemID, jumps }));
};
const ids = (list) => list.map((entry) => entry.systemID);

// ---- systemsInArea -----------------------------------------------------

test("systemsInArea: radius 0, 1 and 2 from the base system, base first", async () => {
  const at = (radius) => systemsInArea({ solarSystemID: 2, radius, floor: -1.0 }, ring, securityOf);
  assert.deepEqual(ids(at(0)), [2]);
  assert.deepEqual(ids(at(1)), [2, 1, 3], "the base first, then by jumps and system ID");
  assert.deepEqual(at(2).map((entry) => [entry.systemID, entry.jumps]), [[2, 0], [1, 1], [3, 1], [4, 2]]);
  // A range that leaves the base out (eve.js's systemsWithin) gets it first all the same.
  const without = (home, radius) => ring(home, radius).filter((entry) => entry.systemID !== home);
  assert.deepEqual(ids(systemsInArea({ solarSystemID: 2, radius: 1, floor: -1.0 }, without, securityOf)), [2, 1, 3]);
});

test("systemsInArea: the floor compares shown security in tenths, 0.45 shows 0.5", async () => {
  const area = (floor, radius = 3) => ids(systemsInArea({ solarSystemID: 1, radius, floor }, ring, securityOf));
  assert.deepEqual(area(0.5), [1, 2], "0.45 shows as 0.5 and meets a 0.5 floor");
  assert.deepEqual(area(0.6), [1], "0.5 is under 0.6");
  assert.deepEqual(area(0.3), [1, 2, 3], "0.3 meets 0.3");
  assert.deepEqual(area(0.0), [1, 2, 3, 4], "0.0 meets 0.0, 5 is out of the radius");
  assert.deepEqual(area(-1.0, 4), [1, 2, 3, 4, 5]);
  // 0.04 shows as 0.1 (the client's rule), so it meets a 0.1 floor.
  SECURITY[5] = 0.04;
  try {
    assert.deepEqual(area(0.1, 4), [1, 2, 3, 5], "0.04 shows as 0.1; 4 (0.0) is under the floor");
  } finally {
    SECURITY[5] = 0.0;
  }
});

test("systemsInArea: the base system under the floor is left out, and unknown security passes only with no floor", async () => {
  assert.deepEqual(ids(systemsInArea({ solarSystemID: 3, radius: 1, floor: 0.5 }, ring, securityOf)), [2]);
  assert.deepEqual(ids(systemsInArea({ solarSystemID: 3, radius: 1, floor: 0.4 }, ring, () => NaN)), []);
  assert.deepEqual(ids(systemsInArea({ solarSystemID: 3, radius: 1, floor: -1.0 }, ring, () => NaN)), [3, 2, 4]);
  assert.deepEqual(systemsInArea(null, ring, securityOf), []);
});

// ---- mining inside the area: ore, ice, gas -----------------------------

function oreMining(beltsBySystem) {
  return createIdleMining({
    offGrid: {
      buildOffGridYieldSnapshots: ({ modules }) => (modules.length ? [{ miningAmountM3: 10 }] : []),
      listOffGridMineables: ({ systemID }) => [{ entityID: systemID * 10, remainingQuantity: 100, yieldTypeID: 1230 }],
      runOffGridMiningCycles: ({ mineables }) => ({ cyclesRun: 1, allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230, unitVolume: 0.1 }] }),
    },
    miningState: { applyPersistedMiningBatch: () => ({ success: true, data: { results: [] } }) },
    belts: (systemID) => (beltsBySystem[systemID] || []).map((itemID) => ({ itemID })),
    neighbours: (id) => NEIGHBOURS[id] || [],
    skillMap: () => new Map(),
    holdCapacityM3: () => 5000,
  });
}
const OREQ = { shipTypeID: 1, modules: [{ typeID: 1 }], windowMs: 3_600_000, spread: 0, nowMs: 1 };

test("ore mining stays inside the area: a system the area refuses is skipped, even with ore in it", async () => {
  const idle = oreMining({ 1: [11], 2: [21], 3: [31] });
  const area = { solarSystemID: 1, radius: 2, floor: 0.5 };
  const allowed = new Set(ids(systemsInArea(area, ring, securityOf)));
  assert.deepEqual([...allowed], [1, 2]);
  const planned = idle.plan({ ...OREQ, homeSystemID: 1, jumpRange: area.radius, allowSystem: (id) => allowed.has(id) });
  assert.equal(planned.data.systemID, 1);
  // Home refused: the next allowed system, never the refused 3.
  const next = idle.plan({ ...OREQ, homeSystemID: 1, jumpRange: area.radius, allowSystem: (id) => id === 2 });
  assert.equal(next.data.systemID, 2);
  // Only system 3 has ore and the area refuses it: nothing to mine.
  const none = oreMining({ 3: [31] }).plan({ ...OREQ, homeSystemID: 1, jumpRange: 2, allowSystem: (id) => allowed.has(id) });
  assert.equal(none.success, false);
  assert.equal(none.errorMsg, "NO_ORE_IN_RANGE");
  // Without allowSystem it reaches the ore as before.
  assert.equal(oreMining({ 3: [31] }).plan({ ...OREQ, homeSystemID: 1, jumpRange: 2 }).data.systemID, 3);
});

function siteCore() {
  const field = (siteID, systemID, family) => ({ siteID, systemID, family, active: true, name: siteID });
  const sites = new Map([
    ["ice-2", field("ice-2", 2, "ice")], ["ice-3", field("ice-3", 3, "ice")],
    ["gas-2", field("gas-2", 2, "gas")], ["gas-3", field("gas-3", 3, "gas")],
  ]);
  const rock = (siteID) => [{ entityID: 1, yieldTypeID: 16265, unitVolume: 1000, remainingQuantity: 30, yieldKind: sites.get(siteID).family }];
  return {
    sites: {
      listIceFields: (systemID) => [...sites.values()].filter((site) => site.family === "ice" && site.systemID === systemID),
      getSite: (siteID) => sites.get(siteID) || null,
    },
    offGridMining: {
      sceneOccupied: () => false,
      buildYieldSnapshots: ({ resourceFamily }) => [{ family: resourceFamily, miningAmountM3: 1000 }],
      holdCapacityM3: () => 10000,
      commitBatch: () => ({ success: true, data: { results: [] } }),
      listMineables: ({ siteID }) => rock(siteID),
      runCycles: ({ mineables }) => ({ cyclesRun: 1, stopReason: "elapsed", allocations: [{ entityID: 1, requestedQuantity: 3, transferredQuantity: 3, yieldTypeID: mineables[0].yieldTypeID, unitVolume: 1000 }] }),
    },
  };
}

test("ice and gas mining skip systems the area refuses", async () => {
  const core = siteCore();
  const mining = createSiteMining({
    getCore: () => core,
    systemsInRange: ring,
    gasSites: () => [{ siteID: "gas-2", systemID: 2 }, { siteID: "gas-3", systemID: 3 }],
  });
  const base = { corporationID: CORP, homeSystemID: 1, shipTypeID: 1, modules: [{}], pilotSkills: [], windowMs: 3_600_000, spread: 0, random: () => 0.5, nowMs: 1, jumpRange: 3 };
  for (const family of ["ice", "gas"]) {
    const only3 = mining.plan({ ...base, resourceFamily: family, allowSystem: (id) => id === 3 });
    assert.equal(only3.data.systemID, 3, `${family}: the allowed system`);
    const neither = mining.plan({ ...base, resourceFamily: family, allowSystem: (id) => id === 1 });
    assert.equal(neither.success, false, `${family}: nothing allowed has a site`);
    const nearest = mining.plan({ ...base, resourceFamily: family });
    assert.equal(nearest.data.systemID, 2, `${family}: without a filter the nearest`);
  }
});

// ---- miningLoss ---------------------------------------------------------

const HOUR = 3_600_000;
const lossAt = (random, extra = {}) => miningLoss({ security: 0.9, hullClass: "barge", windowMs: HOUR + TRIP_MS, random, ...extra });
const sequence = (...values) => { let index = 0; return () => values[index++ % values.length]; };

test("miningLoss: risk per hour by security band and hull factor, over the worked hours", async () => {
  // One worked hour: the chance is the hourly risk. A roll just under it loses, at it survives.
  const edge = (security, hullClass, risk) => {
    assert.equal(lossAt(sequence(risk - 1e-9, 0.5), { security, hullClass }).lost, true, `${security} ${hullClass} just under ${risk}`);
    assert.equal(lossAt(sequence(risk + 1e-9, 0.5), { security, hullClass }).lost, false, `${security} ${hullClass} just over ${risk}`);
  };
  edge(0.9, "barge", 0.002);
  edge(0.5, "barge", 0.002);
  edge(0.4, "barge", 0.02);
  edge(0.1, "barge", 0.02);
  edge(0.0, "barge", 0.04);
  edge(-0.5, "barge", 0.04);
  edge(0.45, "barge", 0.002); // shows as 0.5: highsec
  edge(0.9, "mining_frigate", 0.002 * 1.3);
  edge(0.3, "exhumer", 0.02 * 0.8);
  edge(0.0, "industrial_command", 0.04 * 0.6);
  edge(0.3, "unknown_class", 0.02); // a hull of no known class counts as 1.0
});

test("miningLoss: hours are the window minus the trip, whenShare is the second roll, and it is deterministic", async () => {
  // Two worked hours at 0.04: 1 - 0.96^2 = 0.0784.
  const two = (roll) => miningLoss({ security: 0, hullClass: "barge", windowMs: 2 * HOUR + TRIP_MS, random: sequence(roll, 0.25) });
  assert.equal(two(0.0783).lost, true);
  assert.equal(two(0.0785).lost, false);
  assert.deepEqual(two(0.01), { lost: true, whenShare: 0.25 });
  assert.deepEqual(two(0.9), { lost: false, whenShare: 1 });
  assert.deepEqual(two(0.01), two(0.01));
  // A window no longer than the trip has no worked time: nothing is lost.
  assert.equal(miningLoss({ security: 0, hullClass: "barge", windowMs: TRIP_MS, random: () => 0 }).lost, false);
  // The dev knob scales the risk.
  assert.equal(lossAt(() => 0.5, { security: 0, riskMultiplier: 0 }).lost, false);
  assert.equal(lossAt(() => 0.5, { security: 0, riskMultiplier: 20 }).lost, true);
});

// ---- the simulation: a lost mining window, ratting in the area ---------

const MINER_ID = 2129000200;
const MINER = {
  characterID: MINER_ID, corporationID: CORP, careerRole: "miner", state: "active", actorNumber: 9000200,
  homeStationID: 60000001, homeSystemID: 1, skills: {}, pilot: { characterName: "Mina" },
  hangar: [{ hullID: "m-1", typeID: 17478, name: "Retriever", source: "issued", itemID: 1, rungID: "miner_2" }],
  activeHullID: "m-1",
};
const ORE_RUNG = { rungID: "miner_2", step: 2, index: 1, hullTypeID: 17478, requirements: [], modules: [{ typeID: 482, quantity: 2 }] };
const WINDOW_MS = 31 * 60 * 1000;

function simulationOf({ member = MINER, plan, area = null, systems = [], lossRolls = true, security = (id) => securityOf(id), hullClassOf, extra = {} } = {}) {
  const rows = new Map();
  const stored = new Map([[member.characterID, { ...member }]]);
  const calls = { plan: [], commit: [], recordLoss: [], price: 0, offers: 0, windows: [], delivered: 0 };
  let nowMs = 1_000_000;
  const simulation = createSimulation({
    store: {
      getMember: (id) => stored.get(id) || null,
      getSimulation: (id) => rows.get(id) || null,
      saveSimulation: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
      getSimulationSettings: () => ({}),
      saveSimulationSettings: () => ({ success: true }),
    },
    members: {
      settleMember: () => {},
      getMemberActor: () => ({ pilotSkills: [] }),
      reviewShip: async () => {},
      recordLoss: (request) => {
        calls.recordLoss.push(request);
        // What the member service does: the loss and its key go on the member.
        stored.set(request.characterID, { ...stored.get(request.characterID), lastLoss: { key: request.key, solarSystemID: request.solarSystemID } });
        return { success: true };
      },
    },
    ladders: { getLadder: () => [ORE_RUNG], listCareers: () => ["miner"] },
    idleMining: {
      plan: (request) => { calls.plan.push(request); return plan(request); },
      commit: (pending) => { calls.commit.push(pending.key); return { success: true, data: { ore: [{ typeID: 1230, quantity: 5 }] } }; },
    },
    oreMarket: {
      price: async ({ ore }) => { calls.price += 1; return { success: true, data: { sales: ore.map((entry) => ({ ...entry, value: 10 * entry.quantity })), marketAnswered: true } }; },
      deliver: async () => { calls.delivered += 1; return { success: true }; },
    },
    wallets: { post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    treasury: { recordWindow: (window) => { calls.windows.push(window); return { success: true }; }, recordSkipped: () => {} },
    getCorporationRecord: () => ({ corporationID: CORP, taxRate: 0 }),
    DeadlineQueue,
    createRandom: (seed) => (lossRolls && String(seed).endsWith(":loss") ? () => 0 : () => 0.5),
    systemName: (id) => `System ${id}`,
    systemSecurity: security,
    hullClassOf,
    miningHullClassOf: () => "barge",
    workAreaOf: area ? () => area : undefined,
    areaSystems: area ? () => systems : undefined,
    programs: {
      buybackOffer: (request) => {
        calls.offers += 1;
        return { take: true, percent: 50, mode: "required", division: 1, hangarDivision: 1, officeID: 1, value: request.value, payment: 25, marketNet: 50 };
      },
      payBuyback: async () => ({ success: true }),
      stockBuyback: () => ({ success: true }),
      releaseBuybackReceipt: () => {},
      recordBuyback: () => ({ success: true }),
    },
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
    ...extra,
  });
  return { simulation, rows, stored, calls, member, advance: (ms) => { nowMs += ms; } };
}

const mined = (systemID) => (request) => ({
  success: true,
  data: { systemID: systemID || request.homeSystemID, beltID: 9, jumps: 0, minedMs: 1, cyclesRun: 1, allocations: [{ entityID: 9, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230 }] },
});

async function runWindow(h) {
  h.simulation.track(h.member.characterID);
  h.advance(WINDOW_MS);
  await h.simulation.kick();
  return h.rows.get(h.member.characterID);
}

test("a mining window asks idle mining for the area: base system, radius, an allowSystem from the area", async () => {
  const area = { stationID: 7, solarSystemID: 2, radius: 2, floor: 0.0 };
  const h = simulationOf({ plan: mined(2), area, systems: [{ systemID: 2, jumps: 0 }, { systemID: 3, jumps: 1 }], lossRolls: false });
  await runWindow(h);
  const request = h.calls.plan[0];
  assert.equal(request.homeSystemID, 2, "the base's system, not the member's home system");
  assert.equal(request.jumpRange, 2);
  assert.deepEqual([2, 3, 1, 4].map((id) => request.allowSystem(id)), [true, true, false, false]);
});

test("a miner whose area has no system at its floor mines nothing and says so", async () => {
  const h = simulationOf({ plan: mined(), area: { stationID: 7, solarSystemID: 2, radius: 1, floor: 0.9 }, systems: [], lossRolls: false });
  const row = await runWindow(h);
  assert.equal(h.calls.plan.length, 0);
  assert.equal(row.lastWindow.note, "no system in its base's radius meets its floor");
});

test("without a placement a mining window is asked for around the member's home, as before", async () => {
  const h = simulationOf({ plan: mined(), lossRolls: false });
  await runWindow(h);
  assert.equal(h.calls.plan[0].homeSystemID, 1);
  assert.equal(h.calls.plan[0].allowSystem, undefined);
  assert.equal(h.calls.plan[0].jumpRange, undefined);
});

test("a lost mining window delivers no ore and records one loss; the loss is not recorded again on a retry", async () => {
  const h = simulationOf({ plan: mined(3) });
  const row = await runWindow(h);
  assert.equal(row.pending, null);
  assert.equal(h.calls.commit.length, 1, "the belt is depleted as planned");
  assert.equal(h.calls.recordLoss.length, 1);
  // The hull that mined is named, so a switched-away active ship is not the one lost.
  assert.deepEqual(h.calls.recordLoss[0], { characterID: MINER_ID, solarSystemID: 3, key: `pcs:${MINER_ID}:1`, hullItemID: 1 });
  assert.deepEqual(row.lastWindow.ore, []);
  assert.equal(row.lastWindow.lost, true);
  assert.equal(row.lastWindow.gross, 0);
  assert.equal(row.lastWindow.note, "lost its Retriever mining in System 3");
  assert.equal(row.lastWindow.summary, "Lost its Retriever mining in System 3");
  assert.equal(h.calls.price, 0, "no sale");
  assert.equal(h.calls.offers, 0, "no buyback");
  assert.equal(h.calls.delivered, 0, "no delivery");
  assert.equal(h.calls.windows[0].systemID, 3);
  assert.equal(h.calls.windows[0].gross, 0);
});

test("the loss is recorded under the window's key once: a window run again finds it already on the member", async () => {
  const h = simulationOf({ plan: mined(3) });
  // A restart in the middle of the window: the member already carries this window's loss.
  h.stored.set(MINER_ID, { ...MINER, lastLoss: { key: `pcs:${MINER_ID}:1`, solarSystemID: 3 } });
  const row = await runWindow(h);
  assert.equal(h.calls.recordLoss.length, 0);
  assert.equal(row.lastWindow.lost, true);
  assert.deepEqual(row.lastWindow.ore, []);
});

test("a lost roll on a trip the belt refused records no loss: the miner never mined", async () => {
  const refusing = simulationOf({
    plan: mined(3),
    extra: {
      idleMining: {
        plan: (request) => mined(3)(request),
        commit: () => ({ success: true, data: { ore: [], refused: "BELT_OCCUPIED" } }),
      },
    },
  });
  const row = await runWindow(refusing);
  assert.equal(refusing.calls.recordLoss.length, 0);
  assert.equal(row.lastWindow.lost, false);
  assert.deepEqual(row.lastWindow.ore, []);
});

test("the mining loss band follows the shown security: 0.45 is highsec, 0.03 (shows 0.1) is lowsec", async () => {
  // This miner's first window is 18 minutes (15 worked): a barge's chance is
  // about 0.0005 in highsec, 0.0050 in lowsec and 0.0102 in nullsec.
  const lostAt = async (security) => {
    const h = simulationOf({
      plan: mined(3),
      security: (id) => (id === 3 ? security : securityOf(id)),
      extra: { createRandom: (seed) => (String(seed).endsWith(":loss") ? () => roll : () => 0.5) },
    });
    await runWindow(h);
    return h.calls.recordLoss.length > 0;
  };
  let roll = 0.005;
  assert.equal(await lostAt(0.45), false, "shows 0.5: highsec");
  assert.equal(await lostAt(0.0), true, "nullsec");
  // Between the lowsec and nullsec chance of the window: a 0.03 system that
  // shows 0.1 rolls as lowsec, not as nullsec.
  roll = 0.0075;
  assert.equal(await lostAt(0.03), false, "shows 0.1: lowsec");
  assert.equal(await lostAt(0.0), true, "nullsec loses at the same roll");
});

test("a mining window that is not lost is paid and sold as before, and its own loss roll uses its own random", async () => {
  const seeds = [];
  const h = simulationOf({
    plan: mined(3), lossRolls: false,
    extra: { createRandom: (seed) => { seeds.push(seed); return () => 0.5; } },
  });
  const row = await runWindow(h);
  assert.equal(h.calls.recordLoss.length, 0);
  assert.deepEqual(row.lastWindow.ore, [{ typeID: 1230, quantity: 5 }]);
  assert.equal(row.lastWindow.lost, false);
  assert.ok(seeds.includes(`pcs:${MINER_ID}:1`), "the ore roll keeps the window's own key");
  assert.ok(seeds.includes(`pcs:${MINER_ID}:1:loss`), "the loss roll has its own stream");
});

const RATTER_ID = 2129000300;
const RATTER = {
  characterID: RATTER_ID, corporationID: CORP, careerRole: "combat", state: "active", actorNumber: 9000300,
  homeStationID: 60000001, homeSystemID: 1, skills: {}, pilot: { characterName: "Rex" },
  hangar: [{ hullID: "r-1", typeID: 587, name: "Rifter", source: "issued", itemID: 5 }], activeHullID: "r-1",
};

test("ratting picks the lowest shown-security system of the area and rotates between equals by window", async () => {
  // 0.45 shows as 0.5; 3 and 5 are both 0.3; 4 is 0.7. The lowest is 0.3: 3 and 5 alternate.
  const sec = { 2: 0.45, 3: 0.3, 5: 0.25, 4: 0.7 };
  const area = { stationID: 7, solarSystemID: 2, radius: 3, floor: 0.0 };
  const systems = [2, 3, 4, 5].map((systemID, jumps) => ({ systemID, jumps }));
  const h = simulationOf({
    member: RATTER, plan: () => ({ success: false }), area, systems, lossRolls: false,
    security: (id) => sec[id], hullClassOf: () => "frigate",
    extra: { ladders: { getLadder: () => [], listCareers: () => [] } },
  });
  h.simulation.track(RATTER_ID);
  const seen = [];
  for (let round = 0; round < 4; round += 1) {
    h.advance(WINDOW_MS);
    await h.simulation.kick();
    seen.push(h.calls.windows[round].systemID);
  }
  // serial 1 -> index 1, serial 2 -> index 0, ...
  assert.deepEqual(seen, [5, 3, 5, 3]);
  assert.ok(seen.every((id) => [3, 5].includes(id)), "never the 0.5 or 0.7 system");
});

test("ratting rolls on the chosen system's security and a lone lowest system is always chosen", async () => {
  const securities = [];
  const sec = { 2: 0.9, 3: 0.2, 4: 0.9 };
  const area = { stationID: 7, solarSystemID: 2, radius: 2, floor: 0.0 };
  const h = simulationOf({
    member: RATTER, plan: () => ({ success: false }), area, systems: [2, 3, 4].map((systemID, jumps) => ({ systemID, jumps })), lossRolls: false,
    security: (id) => { securities.push(id); return sec[id]; }, hullClassOf: () => "frigate",
    extra: { ladders: { getLadder: () => [], listCareers: () => [] } },
  });
  h.simulation.track(RATTER_ID);
  h.advance(WINDOW_MS);
  await h.simulation.kick();
  assert.equal(h.calls.windows[0].systemID, 3);
  const row = h.rows.get(RATTER_ID);
  assert.equal(row.lastWindow.systemID, 3);
  assert.ok(securities.includes(3));
});

test("ratting without a placement rolls in the home system as before", async () => {
  const h = simulationOf({
    member: RATTER, plan: () => ({ success: false }), lossRolls: false, security: () => 0.9, hullClassOf: () => "frigate",
    extra: { ladders: { getLadder: () => [], listCareers: () => [] } },
  });
  h.simulation.track(RATTER_ID);
  h.advance(WINDOW_MS);
  await h.simulation.kick();
  assert.equal(h.calls.windows[0].systemID, 1);
});

// ---- explorers ----------------------------------------------------------

function explorerWork({ area, settings = { jumps: 1, maxSystems: 6 } } = {}) {
  const scanned = [];
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => ({ coherence: 1, strength: 1, slots: 3, accessBonusPercent: 0 }),
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: (home, jumps) => ring(home, jumps),
    sitesIn: (systemID) => { scanned.push(systemID); return []; },
    exploreSites: { hackSite: () => ({ success: false, errorMsg: "NO" }) },
    siteBookmarks: { list: () => [], bookmarkSite: () => ({ success: true, data: { existing: false } }) },
    settings: () => settings,
    areaSystems: area,
  });
  const run = (member = { corporationID: CORP, characterID: 5, homeSystemID: 1 }) => work.run({
    member, hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, windowMs: 3_600_000,
  });
  return { work, run, scanned };
}

test("explorers scan the systems of their base's area, not the CEO's jumps from home", async () => {
  const { run, scanned } = explorerWork({
    // The area is 3 systems out; the old setting (1 jump) would have given 2.
    area: (member) => systemsInArea({ solarSystemID: member.homeSystemID, radius: 3, floor: 0.0 }, ring, securityOf),
  });
  await run();
  assert.deepEqual(scanned.sort(), [1, 2, 3, 4]);
});

test("the explorer's Systems at most still caps the area; the Jumps setting is ignored", async () => {
  const { run, scanned, work } = explorerWork({
    area: (member) => systemsInArea({ solarSystemID: member.homeSystemID, radius: 4, floor: -1.0 }, ring, securityOf),
    settings: { jumps: 0, maxSystems: 2 },
  });
  await run();
  assert.deepEqual(scanned, [1, 2], "the base first, then the nearest, two at most");
  assert.deepEqual(work.systemsOf({ corporationID: CORP, homeSystemID: 1 }).map((entry) => entry.systemID), [1, 2]);
});

test("an explorer with no area falls back to the CEO's jumps around home", async () => {
  const { run, scanned } = explorerWork({ area: () => null, settings: { jumps: 2, maxSystems: 6 } });
  await run();
  assert.deepEqual(scanned.sort(), [1, 2, 3]);
});
