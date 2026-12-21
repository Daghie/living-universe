"use strict";

// The background simulation of player corporation members: idle miners settle
// a window every 15 to 30 minutes on one deadline queue, mine real (off-grid
// cycle) yields from persisted roids, sell the ore at regional value into LU
// seed stock, keep the net and pay corp tax as one journal line per member
// window. A restart in any stage neither repeats nor loses a window, catch-up
// after downtime is capped and spread, the money-flow switch stops ISK without
// stopping members, and a pass does work only for the members that are due.
//
// Ported from the LU Corp test of the same name that #485 (Dynamic Corp)
// deleted: #485 keeps this code, so the old assertions are run against it.
// Changes for #485's design, nothing else:
// - members review their ships through reviewShip (ship orders) instead of
//   buying through considerPurchase; a ship order costs the member nothing,
//   so #485 keeps reviewing with money flow off (the old test said no
//   purchases while money is stopped);
// - the hauler career is merged into the industrialist's (industrialists
//   build), so the member with no idle work is a logistics pilot with no
//   salvage service;
// - an op hold is stored as row.hold (read through sim.opHold) instead of
//   row.op;
// - idle ore has no seed pool to sell into (real market, phase A): it always
//   goes to the corp buyback (untaxed: the member is paid the buyback price,
//   the corp pays it from its wallet and the ore lands in the corp hangar),
//   and ore the buyback cannot take is left behind. So the harness runs the
//   real playerCorpPrograms buyback over a fake corp hangar, and "exactly
//   once" per window now means: one member payment, one corp buyback
//   payment and one corp hangar deposit per window (was: one member
//   payment, one corp tax line and one seed stock delivery). The crash
//   points follow the buyback's stages.
// Not ported (removed by design, no seed pool for idle ore):
// - "ore waits in an outbox while the market is down and is delivered with
//   its key later"
// - "ore that opens a seed stock row lists at the price the member was paid,
//   not the SDE base price"

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const { DeadlineQueue } = require(path.join(src, "space/liveEvents/deadlineQueue"));
const { createMiningOffGridCycleService } = require(path.join(src, "services/mining/miningOffGridCycle"));
const { createPlayerCorpMemberStore } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberStore"));
const { createMemberWallets } = require(path.join(src, "_secondary/playerCorporations/playerCorpWallet"));
const { createTreasury } = require(path.join(src, "_secondary/playerCorporations/playerCorpTreasury"));
const { createIdleMining } = require(path.join(src, "_secondary/playerCorporations/playerCorpIdleMining"));
const { createOreMarket } = require(path.join(src, "_secondary/playerCorporations/playerCorpOreMarket"));
const { createRandom } = require(path.join(src, "_secondary/playerCorporations/playerCorpRecruitment"));
const { createReputation } = require(path.join(src, "_secondary/playerCorporations/playerCorpReputation"));
const { createPrograms } = require(path.join(src, "_secondary/playerCorporations/playerCorpPrograms"));
// Item 87 combined (fixC x fixB): the real wings module writes the wing loss
// mirror; the settle consumes it. The engine is the real frozen foundation.
const { createCorpFlights } = require(path.join(src, "space/npc/ambientTraffic/corp/corpFlights"));
const { corpActorShape } = require(path.join(src, "space/npc/ambientTraffic/corp/corpHulls"));
const { createCorpWings } = require(path.join(src, "_secondary/playerCorporations/playerCorpWings"));
const { createCorpWingLossHook, createCorpFlightComposition } = require(path.join(src, "_secondary/playerCorporations/playerCorpFlightComposition"));
const { createCorpRouteBook } = require(path.join(src, "_secondary/playerCorporations/playerCorpFlightRoutes"));
const { createSiteMining, withSiteMining } = require(path.join(src, "_secondary/playerCorporations/mining/siteMining"));
const {
  MAX_CATCHUP_MS,
  MAX_SETTLEMENTS_PER_PASS,
  WINDOW_MIN_MS,
  createSimulation,
  windowKey,
  windowLengthMs,
} = require(path.join(src, "_secondary/playerCorporations/playerCorpSimulation"));
const { rollWindow } = require(path.join(src, "_secondary/playerCorporations/playerCorpFieldWork"));

const CORP_ID = 98_000_501;
const OTHER_CORP_BASE = 98_100_000;
const HOME_STATION_ID = 60_003_760;
const HOME_SYSTEM_ID = 30_000_142;
const NEXT_SYSTEM_ID = 30_000_144;
const REGION_ID = 10_000_002;
const HOME_BELT_ID = 40_009_001;
const NEXT_BELT_ID = 40_009_101;
const VENTURE = 32_880;
const MINER_I = 483;
const VELDSPAR = 1230;
const VELDSPAR_PRICE = 15;
// What the market daemon opens a row at when told no price.
const SDE_BASE_PRICE = 1500;
const T0 = Date.UTC(2026, 9, 21, 12, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// ---- an in-memory table repository that counts what it reads ----

function memoryRepo() {
  const tables = {};
  const reads = [];
  function walk(table, pathArg, create) {
    const segments = String(pathArg).split("/").filter(Boolean);
    let node = tables[table] || (create ? (tables[table] = {}) : null);
    for (const segment of segments.slice(0, -1)) {
      if (!node) return { parent: null };
      if (!(segment in node)) {
        if (!create) return { parent: null };
        node[segment] = {};
      }
      node = node[segment];
    }
    return { parent: node, key: segments[segments.length - 1] };
  }
  return {
    reads,
    read(table, pathArg) {
      reads.push(String(pathArg));
      const { parent, key } = walk(table, pathArg, false);
      return parent && key in parent
        ? { success: true, data: parent[key] }
        : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write(table, pathArg, value) {
      const { parent, key } = walk(table, pathArg, true);
      parent[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      if (parent) delete parent[key];
      return { success: true };
    },
  };
}

// ---- the world the simulation touches, persisted across "restarts" ----

function createWorld(options = {}) {
  const repo = memoryRepo();
  const rocks = {};
  for (const [systemID, beltID, base] of [[HOME_SYSTEM_ID, HOME_BELT_ID, 1], [NEXT_SYSTEM_ID, NEXT_BELT_ID, 101]]) {
    rocks[systemID] = {};
    for (let index = 0; index < 20; index += 1) {
      const entityID = 500_000_000 + base * 1000 + index;
      rocks[systemID][entityID] = {
        entityID,
        beltID,
        yieldTypeID: VELDSPAR,
        yieldKind: "ore",
        unitVolume: 0.1,
        remainingQuantity: options.rockQuantity || 2_000_000,
      };
    }
  }
  return {
    repo,
    rocks,
    initialRockTotal: () => 0,
    transactions: new Map(),
    seedStock: new Map(options.emptyStock ? [] : [[`${HOME_STATION_ID}:${VELDSPAR}`, { quantity: 1000, price: VELDSPAR_PRICE }]]),
    adjustments: new Map(),
    journal: [],
    commandIDs: new Set(),
    // P8: how many of the next tax-post / buyback adjusts commit and then throw (the wallet's save timed out after it applied the
    // move), and every command ID each was sent under, to prove a retry reuses the first one.
    throwAfterCommit: { tax: 0, buyback: 0 },
    taxCalls: [],
    buybackCalls: [],
    // #485: the corp hangar the buyback fills, by receipt key.
    deposits: new Map(),
    marketDown: false,
    occupiedSystems: new Set(),
    counters: { surveys: 0, commits: 0, seedReads: 0, deliveries: 0 },
  };
}

function rockTotal(world) {
  let total = 0;
  for (const system of Object.values(world.rocks)) {
    for (const rock of Object.values(system)) total += rock.remainingQuantity;
  }
  return total;
}

function fakeMiningState(world, hooks = {}) {
  return {
    applyPersistedMiningBatch(request, options) {
      world.counters.commits += 1;
      const existing = world.transactions.get(request.transactionID);
      if (existing) return { success: true, idempotent: true, data: existing };
      if (options.isSystemSceneLoaded(request.systemID)) return { success: false, errorMsg: "SCENE_ACTIVE" };
      const results = request.allocations.map((allocation) => {
        const rock = world.rocks[request.systemID][allocation.entityID];
        const acceptedQuantity = Math.min(allocation.requestedQuantity, rock ? rock.remainingQuantity : 0);
        if (rock) rock.remainingQuantity -= acceptedQuantity;
        return { entityID: allocation.entityID, requestedQuantity: allocation.requestedQuantity, acceptedQuantity };
      });
      // The committed transaction carries the system/belt it depleted: the
      // frozen intent's window books against those (item 87 Q8).
      const data = { transactionID: request.transactionID, systemID: request.systemID, beltID: request.beltID, results };
      world.transactions.set(request.transactionID, data);
      if (hooks.afterCommit) hooks.afterCommit(request);
      return { success: true, data };
    },
  };
}

// The real off-grid cycle service over a synthetic Miner I: 60 m3 a minute.
function offGridService(world) {
  return createMiningOffGridCycleService({
    buildMiningModuleSnapshot: ({ moduleItem }) => ({
      moduleID: moduleItem.itemID,
      family: "ore",
      miningAmountM3: 60,
      durationMs: 60_000,
    }),
    readPersistedSystemEntities: (systemID) => {
      world.counters.surveys += 1;
      return world.rocks[systemID] || {};
    },
  });
}

function fakeMarketDaemon(world, hooks = {}) {
  return {
    async call(method, payload) {
      if (world.marketDown) throw new Error("connect ECONNREFUSED");
      if (method === "GetSeedStocks") {
        world.counters.seedReads += 1;
        return payload.keys
          .map((key) => {
            const row = world.seedStock.get(`${key.station_id}:${key.type_id}`);
            return row ? { station_id: key.station_id, type_id: key.type_id, quantity: row.quantity, price: row.price } : null;
          })
          .filter(Boolean);
      }
      // As the daemon: a replayed key answers its receipt with applied false;
      // create_only leaves an existing row alone without spending the key; a
      // new row without new_price opens at the SDE base price.
      if (method === "AdjustSeedStock") {
        const prior = world.adjustments.get(payload.adjustment_id);
        if (prior) {
          if (prior.station_id !== payload.station_id) throw new Error("adjustment id already used for a different station");
          return { ...prior, applied: false };
        }
        const key = `${payload.station_id}:${payload.type_id}`;
        const existing = world.seedStock.get(key);
        if (existing && payload.create_only) {
          return { station_id: payload.station_id, type_id: payload.type_id, quantity: existing.quantity, price: existing.price, applied: false };
        }
        if (!existing && !payload.allow_create) throw new Error("seed stock not found");
        world.counters.deliveries += 1;
        const row = existing || { quantity: 0, price: SDE_BASE_PRICE };
        row.quantity += payload.delta_quantity;
        if (payload.new_price != null) row.price = payload.new_price;
        world.seedStock.set(key, row);
        const response = { station_id: payload.station_id, type_id: payload.type_id, quantity: row.quantity, applied: true };
        world.adjustments.set(payload.adjustment_id, response);
        if (hooks.afterDeliver) hooks.afterDeliver(payload);
        return response;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

const LADDERS = {
  getLadder: (role) => (role === "miner"
    ? [{ index: 0, rungID: "venture", hullTypeID: VENTURE, hullName: "Venture", modules: [{ typeID: MINER_I, quantity: 2 }], charges: [] }]
    : []),
  listCareers: () => ["miner", "logistics"],
};

// Builds one run of the simulation over a world. `hooks` inject crashes.
function buildSim(world, options = {}) {
  const hooks = options.hooks || {};
  const clock = options.clock || { nowMs: T0 };
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  const crashingStore = hooks.afterSimSave
    ? {
      ...store,
      saveSimulation(row) {
        const saved = store.saveSimulation(row);
        hooks.afterSimSave(row);
        return saved;
      },
    }
    : store;
  const realWallets = createMemberWallets({ store, now: () => clock.nowMs });
  const wallets = hooks.afterWalletPost
    ? { ...realWallets, post(request) { const posted = realWallets.post(request); hooks.afterWalletPost(request); return posted; } }
    : realWallets;
  const treasury = createTreasury({ store, now: () => clock.nowMs });
  // #485: the corp hangar, keyed by receipt as the item grant is.
  const home = {
    resolve: (corporationID) => ({ corporationID, stationID: HOME_STATION_ID, solarSystemID: HOME_SYSTEM_ID, office: { officeID: 77_000_501 } }),
    officeFor: () => ({ officeID: 77_000_501 }),
    dropToHangar: (request) => {
      if (hooks.stockRefuse) return { success: false, errorMsg: "NO_OFFICE" };
      if (hooks.stockAmbiguous) {
        // The write may have landed before the answer was lost.
        if (hooks.stockLanded && !world.deposits.has(request.key)) world.deposits.set(request.key, JSON.parse(JSON.stringify(request.items)));
        return { success: false, ambiguous: true, errorMsg: "AMBIGUOUS" };
      }
      if (!world.deposits.has(request.key)) {
        world.deposits.set(request.key, JSON.parse(JSON.stringify(request.items)));
        if (hooks.afterDeposit) hooks.afterDeposit(request);
      }
      return { success: true, data: { officeID: 77_000_501, flagID: 115 } };
    },
    releaseReceipt: () => {},
  };
  const purchases = [];
  const settled = [];
  const corpWallet = {
    getBalance: () => 1e12,
    async adjust(corporationID, division, delta, entryOptions, metadata) {
      if (hooks.taxDown) return { success: false, errorMsg: "WALLET_AUTHORITY_UNAVAILABLE" };
      if (hooks.refundDown && /:buyback-refund$/.test(metadata.commandID)) return { success: false, retry: true, errorMsg: "WALLET_AUTHORITY_UNAVAILABLE" };
      // P8: record every tax-post / buyback command ID so a test can prove the retry reuses the first one.
      if (/:tax$/.test(metadata.commandID)) world.taxCalls.push(metadata.commandID);
      if (/:buyback$/.test(metadata.commandID)) world.buybackCalls.push(metadata.commandID);
      // Production's wallet authority answers a commandID it has seen with its receipt.
      if (options.dedupeCommandIDs !== false && world.commandIDs.has(metadata.commandID)) {
        return { success: true, duplicate: true };
      }
      world.commandIDs.add(metadata.commandID);
      world.journal.push({ corporationID, division, delta, ...entryOptions, commandID: metadata.commandID });
      if (hooks.afterTax) hooks.afterTax(metadata.commandID);
      // P8: the wallet's save timed out AFTER it applied the move (a real FLUSH_ERROR): the row is written, then the caller sees an error.
      // The retry still answers from the receipt above, so the move lands once; the caller must log the fixed 'unsure' text.
      const suffix = /:tax$/.test(metadata.commandID) ? "tax" : /:buyback$/.test(metadata.commandID) ? "buyback" : null;
      if (suffix && world.throwAfterCommit[suffix] > 0) {
        world.throwAfterCommit[suffix] -= 1;
        throw new Error("FLUSH_ERROR");
      }
      return { success: true };
    },
  };
  const getCorporationRecord = (corporationID) => ({ corporationID, isNPC: false, taxRate: 0.1, ceoID: 1 });
  // #485: idle ore always goes to the corp buyback (default 90%).
  const programs = createPrograms({ store, corpWallet, getCorporationRecord, home, wallets: realWallets, systemName: () => "Jita", setTimer: () => ({}), clearTimer: () => {}, ...(options.log ? { log: options.log } : {}) });
  const sim = createSimulation({
    store: crashingStore,
    onGrid: options.onGrid || null,
    // 73: the danger map's mining pick (skip red, wait, allRedMine).
    danger: options.danger || null,
    ...(options.flights ? { flights: options.flights } : {}),
    ...(options.flightDeps ? { flightDeps: options.flightDeps } : {}),
    ...(options.flightMiner ? { flightMiner: options.flightMiner } : {}),
    ...(options.flightRoles ? { flightRoles: options.flightRoles } : {}),
    ...(options.flightOf ? { flightOf: options.flightOf } : {}),
    ...(options.flightsEnabled ? { flightsEnabled: options.flightsEnabled } : {}),
    ...(options.log ? { log: options.log } : {}),
    ...(options.corpActivity ? { corpActivity: options.corpActivity } : {}),
    systemSecurity: options.systemSecurity,
    miningHullClassOf: options.miningHullClassOf,
    members: {
      settleMember: (characterID, nowMs) => { settled.push([characterID, nowMs]); return { success: true }; },
      getMemberActor: () => ({ pilotSkills: [{ typeID: 3386, level: 1 }] }),
      // #485: ship orders; was considerPurchase.
      reviewShip: (characterID) => { purchases.push(characterID); return Promise.resolve({ success: false }); },
      // A ratting member can lose its hull: the loss is recorded (the member service does the rest), never a TypeError.
      // b33: a forced mining loss records the hull as lost (rows with a risk multiplier only).
      recordLoss: (request) => { (options.losses || []).push(request); return { success: true }; },
    },
    ladders: LADDERS,
    idleMining: (options.wrapIdleMining || ((belts) => belts))(createIdleMining({
      offGrid: offGridService(world),
      miningState: fakeMiningState(world, hooks),
      belts: options.belts || ((systemID) => (systemID === HOME_SYSTEM_ID ? [{ itemID: HOME_BELT_ID }] : systemID === NEXT_SYSTEM_ID ? [{ itemID: NEXT_BELT_ID }] : [])),
      neighbours: (systemID) => (systemID === HOME_SYSTEM_ID ? [NEXT_SYSTEM_ID] : [HOME_SYSTEM_ID]),
      getScene: (systemID) => (world.occupiedSystems.has(systemID) ? { sessions: new Map([[1, {}]]) } : null),
      skillMap: () => new Map(),
      holdCapacityM3: () => 5000,
    })),
    ...(options.miningChoice ? { miningChoice: options.miningChoice } : {}),
    oreMarket: createOreMarket({
      catalog: {
        getGood: (typeID) => (typeID === VELDSPAR ? { priceAnchor: 12, volume: 0.1 } : (options.goods && options.goods[typeID]) || null),
        STATIONS: [{ stationID: HOME_STATION_ID, regionID: REGION_ID }, { stationID: 60_000_001, regionID: REGION_ID }],
      },
      getStationByID: (stationID) => (stationID === HOME_STATION_ID ? { stationID, regionID: REGION_ID, solarSystemID: HOME_SYSTEM_ID } : null),
      marketDaemon: fakeMarketDaemon(world, hooks),
    }),
    wallets,
    corpWallet,
    treasury,
    getCorporationRecord,
    DeadlineQueue,
    createRandom,
    programs,
    moneyFlowByConfig: () => options.moneyFlowByConfig !== false,
    // The member wallet cap's pay gate and the decision fence (playerCorpWalletCap).
    ...(options.payGate ? { payGate: options.payGate } : {}),
    ...(options.durable ? { durable: options.durable } : {}),
    ...(options.walletLayout ? { walletLayout: options.walletLayout } : {}),
    // A ratting member needs its hull class and a system security (miners need neither).
    ...(options.hullClassOf ? { hullClassOf: options.hullClassOf, systemSecurity: options.systemSecurity || (() => 0.9) } : {}),
    now: () => clock.nowMs,
    setTimer: () => ({ fake: true }),
    clearTimer: () => {},
  });
  return { sim, store, wallets: realWallets, treasury, clock, purchases, settled, programs };
}

function addMiner(world, index, overrides = {}) {
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  const actorNumber = 9_000_001 + index;
  const characterID = 2_120_000_000 + actorNumber;
  store.saveMember({
    characterID,
    actorNumber,
    corporationID: CORP_ID,
    careerRole: "miner",
    tier: "rookie",
    state: "active",
    homeStationID: HOME_STATION_ID,
    homeSystemID: HOME_SYSTEM_ID,
    hangar: [{ hullID: `${characterID}-1`, typeID: VENTURE, name: "Venture", source: "purchased" }],
    activeHullID: `${characterID}-1`,
    movement: null,
    pilot: { characterName: `Miner ${index}` },
    ...overrides,
  });
  return characterID;
}

// Advances the clock a minute at a time to `untilMs`, running every pass
// that falls due, as the timer would.
// `stopWhen` ends the run the moment it turns true, as a dying process would.
async function runUntil(run, untilMs, stepMs = MINUTE, stopWhen = () => false) {
  while (run.clock.nowMs < untilMs && !stopWhen()) {
    run.clock.nowMs = Math.min(untilMs, run.clock.nowMs + stepMs);
    await drain(run, stopWhen);
  }
}

async function drain(run, stopWhen = () => false) {
  for (let guard = 0; guard < 500; guard += 1) {
    const before = run.sim.stats().pops;
    await run.sim.kick();
    if (stopWhen() || run.sim.stats().pops === before) return;
  }
  throw new Error("passes did not settle");
}

function simRow(world, characterID) {
  return createPlayerCorpMemberStore({ repo: world.repo }).getSimulation(characterID);
}

function treasuryOf(world, nowMs = T0) {
  return createTreasury({ store: createPlayerCorpMemberStore({ repo: world.repo }), now: () => nowMs }).describe(CORP_ID, nowMs);
}

// Every invariant a restart must keep: each member's windows are 1..n with no
// gap, each one paid exactly once by the corp's buyback, and the roids and
// the corp hangar moved exactly once per window (#485: was taxed once and
// delivered to seed stock once).
function assertWindowsExact(world, characterIDs) {
  const wallets = createMemberWallets({ store: createPlayerCorpMemberStore({ repo: world.repo }) });
  let windows = 0;
  let minedUnits = 0;
  for (const characterID of characterIDs) {
    const row = simRow(world, characterID);
    const settledCount = row.serial - 1;
    windows += settledCount;
    const keys = wallets.getWallet(characterID).journal.map((entry) => entry.key);
    assert.equal(new Set(keys).size, keys.length, "a member was paid twice for one window");
    assert.deepEqual(keys, Array.from({ length: settledCount }, (_, index) => `pcs:${characterID}:${index + 1}:net`),
      "member windows are contiguous");
    const lines = world.journal.filter((line) => line.ownerID2 === characterID).map((line) => line.commandID);
    assert.deepEqual(lines, Array.from({ length: settledCount }, (_, index) => `pcs:${characterID}:${index + 1}:buyback`),
      "one corp buyback payment per member window");
  }
  for (const transaction of world.transactions.values()) {
    for (const result of transaction.results) minedUnits += result.acceptedQuantity;
  }
  const treasury = treasuryOf(world);
  assert.equal(treasury.totals.windows, windows, "the treasury counts every window once");
  assert.equal(treasury.totals.tax, 0, "buyback sales are not taxed");
  assert.equal(world.transactions.size, windows, "one roid transaction per window");
  assert.equal(world.deposits.size, windows, "one corp hangar deposit per window");
  assert.equal(world.adjustments.size, 0, "no ore went to seed stock");
  return { windows, minedUnits };
}

// With paused windows in the mix: nothing repeats, and everything earned is
// counted once.
function assertNoRepeats(world, characterIDs) {
  const wallets = createMemberWallets({ store: createPlayerCorpMemberStore({ repo: world.repo }) });
  let earning = 0;
  for (const characterID of characterIDs) {
    const keys = wallets.getWallet(characterID).journal.map((entry) => entry.key);
    assert.equal(new Set(keys).size, keys.length);
    earning += keys.length;
  }
  const commandIDs = world.journal.map((line) => line.commandID);
  assert.equal(new Set(commandIDs).size, commandIDs.length);
  assert.equal(commandIDs.length, earning);
  assert.equal(treasuryOf(world).totals.windows, earning);
  assert.equal(world.transactions.size, earning);
}

test("corporation tax income lands in the wallet the layout names (order 57: any function, any wallet); without a layout the master wallet", async () => {
  const taxDivisions = async (walletLayout) => {
    const world = createWorld();
    // Idle ore goes to the untaxed corp buyback (#485), so a miner's window posts no tax line: the members here rat.
    [0, 1].map((index) => addMiner(world, index, { careerRole: "combat" }));
    const run = buildSim(world, { ...(walletLayout ? { walletLayout } : {}), hullClassOf: () => "frigate" });
    run.sim.start();
    await runUntil(run, T0 + 61 * MINUTE);
    return world.journal.filter((line) => /^Corporation tax/.test(line.description || "")).map((line) => line.division);
  };
  const chosen = await taxDivisions({ keyFor: (corp, role) => (role === "taxIncome" ? 1003 : 1000) });
  assert.ok(chosen.length > 0, "tax lines were posted");
  assert.deepEqual([...new Set(chosen)], [1003]);
  assert.deepEqual([...new Set(await taxDivisions(null))], [1000]);
});

test("window lengths are 15 to 30 whole minutes and fixed by member and serial", () => {
  const lengths = new Set();
  for (let serial = 1; serial <= 200; serial += 1) {
    const length = windowLengthMs(9_000_007, serial);
    assert.ok(length >= WINDOW_MIN_MS && length <= 30 * MINUTE, `window ${serial} is ${length}`);
    assert.equal(length % MINUTE, 0);
    assert.equal(length, windowLengthMs(9_000_007, serial));
    lengths.add(length);
  }
  assert.ok(lengths.size > 8, "windows vary");
});

test("after an hour idle miners' wallets grow, each member window posts one tax line, and the treasury totals them", async () => {
  const world = createWorld();
  const miners = [0, 1, 2].map((index) => addMiner(world, index));
  const startRocks = rockTotal(world);
  const run = buildSim(world);
  const started = run.sim.start();
  assert.equal(started.data.tracked, 3);
  await runUntil(run, T0 + 61 * MINUTE);

  for (const characterID of miners) {
    assert.ok(run.wallets.getBalance(characterID) > 0, `miner ${characterID} earned nothing`);
    const row = simRow(world, characterID);
    assert.ok(row.serial - 1 >= 2 && row.serial - 1 <= 4, `${row.serial - 1} windows in an hour`);
    assert.equal(row.pending, null);
    assert.equal(row.lastWindow.activity, "mining");
  }
  const { windows, minedUnits } = assertWindowsExact(world, miners);
  // Real cycle maths: 2 modules x 60 m3/min over the window less the trip,
  // capped by the hold; veldspar at 0.1 m3 a unit.
  // #485: the corp pays each window's buyback from its master wallet.
  const firstLine = world.journal[0];
  assert.equal(firstLine.entryTypeID, 10);
  assert.equal(firstLine.division, 1000);
  assert.ok(firstLine.delta < 0, "the corp pays");
  assert.ok(miners.includes(firstLine.ownerID2), "to the member");
  assert.match(firstLine.description, /^Ore buyback: Miner \d, /);
  assert.ok(minedUnits > 0);
  assert.equal(rockTotal(world), startRocks - minedUnits, "the roids lost what was mined");
  let deposited = 0;
  for (const items of world.deposits.values()) for (const item of items) deposited += Number(item.quantity) || 0;
  assert.equal(deposited, minedUnits, "the ore went into the corp hangar, all of it");
  const treasury = treasuryOf(world, run.clock.nowMs);
  assert.equal(treasury.totals.tax, 0);
  assert.equal(treasury.byMember.length, 3);
  assert.equal(treasury.byActivity[0].windows, windows);
  const paid = miners.reduce((sum, characterID) => sum + run.wallets.getBalance(characterID), 0);
  const corpPaid = -world.journal.reduce((sum, line) => sum + line.delta, 0);
  assert.equal(Math.round(paid * 100) / 100, Math.round(corpPaid * 100) / 100, "members got what the corp paid");
  assert.equal(run.purchases.length, windows, "each settled window reviews the member's ships");
  run.sim.stop();
});

// Crash points: after each stage's row write, and after each side effect but
// before the row records it.
const CRASH_POINTS = [
  { label: "after planning", hooks: (crash) => ({ afterSimSave: (row) => row.pending && row.pending.stage === "planned" && crash() }) },
  { label: "after the roid commit, before it is recorded", hooks: (crash) => ({ afterCommit: () => crash() }) },
  { label: "after mining is recorded", hooks: (crash) => ({ afterSimSave: (row) => row.pending && row.pending.stage === "mined" && crash() }) },
  { label: "after pricing", hooks: (crash) => ({ afterSimSave: (row) => row.pending && row.pending.stage === "priced" && crash() }) },
  // #485: the ore lands in the corp hangar, keyed by its receipt.
  { label: "after the ore lands in the corp hangar, before it is recorded", hooks: (crash) => ({ afterDeposit: () => crash() }) },
  { label: "after stocking", hooks: (crash) => ({ afterSimSave: (row) => row.pending && row.pending.stage === "stocked" && crash() }) },
  { label: "after the member is paid, before it is recorded", hooks: (crash) => ({ afterWalletPost: () => crash() }) },
  { label: "after paying", hooks: (crash) => ({ afterSimSave: (row) => row.pending && row.pending.stage === "paid" && crash() }) },
  // #485: the corp's buyback payment (was the tax line).
  { label: "after the corp's buyback payment, before it is recorded", hooks: (crash) => ({ afterTax: () => crash() }) },
  { label: "after taxing", hooks: (crash) => ({ afterSimSave: (row) => row.pending && row.pending.stage === "taxed" && crash() }) },
];

for (const point of CRASH_POINTS) {
  test(`a restart ${point.label} neither repeats nor loses a window`, async () => {
    const world = createWorld();
    const miners = [0, 1].map((index) => addMiner(world, index));
    let crashed = false;
    const crash = () => {
      if (crashed) return;
      crashed = true;
      throw new Error("process died");
    };
    const first = buildSim(world, { hooks: point.hooks(crash) });
    first.sim.start();
    await runUntil(first, T0 + 40 * MINUTE, MINUTE, () => crashed);
    assert.equal(crashed, true, "the crash point was reached");
    // The process is gone: nothing it had in memory survives, and the window
    // it was settling is still open on its row.
    await first.sim.stop();
    const open = miners.map((characterID) => simRow(world, characterID).pending).filter(Boolean);
    assert.equal(open.length, point.leavesOpen === false ? 0 : 1, "one window was left part way");
    const second = buildSim(world, { clock: { nowMs: first.clock.nowMs + 10 * MINUTE } });
    const restarted = second.sim.start();
    assert.ok(restarted.data.tracked === 2);
    await runUntil(second, T0 + 2 * HOUR);
    const { windows } = assertWindowsExact(world, miners);
    assert.ok(windows >= 8, `${windows} windows over two hours`);
    for (const characterID of miners) {
      const row = simRow(world, characterID);
      assert.equal(row.pending, null);
      assert.ok(row.settledThroughMs > T0 + 90 * MINUTE, "the member caught up to the clock");
    }
    second.sim.stop();
  });
}

test("an in-process wallet that ignores command IDs still gets one tax line per window across a restart after the taxed stage", async () => {
  const world = createWorld();
  const miners = [addMiner(world, 0)];
  let crashed = false;
  const first = buildSim(world, {
    dedupeCommandIDs: false,
    hooks: { afterSimSave: (row) => { if (!crashed && row.pending && row.pending.stage === "paid") { crashed = true; throw new Error("died"); } } },
  });
  first.sim.start();
  await runUntil(first, T0 + 31 * MINUTE, MINUTE, () => crashed);
  assert.equal(crashed, true);
  assert.equal(simRow(world, miners[0]).pending.stage, "paid");
  await first.sim.stop();
  const second = buildSim(world, { dedupeCommandIDs: false, clock: { nowMs: first.clock.nowMs + MINUTE } });
  second.sim.start();
  await runUntil(second, T0 + HOUR);
  assertWindowsExact(world, miners);
  second.sim.stop();
});

test("catch-up after downtime is capped and spread across passes", async () => {
  const world = createWorld();
  const miners = Array.from({ length: 30 }, (_, index) => addMiner(world, index));
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  // Down for ten hours since each member's last settled window.
  for (const characterID of miners) {
    store.saveSimulation({
      characterID, corporationID: CORP_ID, actorNumber: characterID - 2_120_000_000,
      serial: 1, settledThroughMs: T0 - 10 * HOUR, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null,
    });
  }
  const run = buildSim(world);
  run.sim.start();
  await run.sim.kick();
  const firstPass = run.sim.stats();
  assert.ok(firstPass.pops <= MAX_SETTLEMENTS_PER_PASS, "one pass is bounded");
  assert.ok(firstPass.settledWindows <= MAX_SETTLEMENTS_PER_PASS);
  await drain(run);
  for (const characterID of miners) {
    const row = simRow(world, characterID);
    assert.equal(row.skippedMs, 10 * HOUR - MAX_CATCHUP_MS, "time past the cap is skipped, not mined");
    assert.ok(row.serial - 1 >= 8 && row.serial - 1 <= 16, `${row.serial - 1} catch-up windows in four hours`);
    assert.ok(T0 - row.settledThroughMs < 30 * MINUTE, "caught up to within one window");
  }
  assert.ok(run.sim.stats().passes > 10, "the backlog took many short passes");
  assert.equal(treasuryOf(world).skippedSeconds, 30 * (10 * HOUR - MAX_CATCHUP_MS) / 1000);
  assertWindowsExact(world, miners);
  run.sim.stop();
});

test("the money-flow switch stops ISK and stock without stopping members, and parks a window part way through", async () => {
  const world = createWorld();
  const miners = [0, 1].map((index) => addMiner(world, index));
  // A window that stops after pricing, as if the switch flipped mid-window.
  let held = true;
  const first = buildSim(world, {
    hooks: { afterSimSave: (row) => { if (held && row.pending && row.pending.stage === "priced") { held = false; throw new Error("died"); } } },
  });
  first.sim.start();
  await runUntil(first, T0 + 31 * MINUTE, MINUTE, () => !held);
  await first.sim.stop();
  const run = buildSim(world, { clock: { nowMs: first.clock.nowMs } });
  const off = run.sim.setMoneyFlow(false, 1);
  run.sim.start();
  assert.deepEqual(off.data, { enabled: false, source: "override" });
  const journalBefore = world.journal.length;
  const balances = miners.map((characterID) => run.wallets.getBalance(characterID));
  const serials = miners.map((characterID) => simRow(world, characterID).serial);
  const parkedID = miners.find((characterID) => simRow(world, characterID).pending);
  assert.ok(parkedID, "one member has a window in progress");
  await runUntil(run, T0 + 2 * HOUR + 31 * MINUTE);
  assert.equal(world.journal.length, journalBefore, "no tax while money is stopped");
  assert.deepEqual(miners.map((characterID) => run.wallets.getBalance(characterID)), balances, "no income while stopped");
  const parked = simRow(world, parkedID);
  assert.equal(parked.pending.stage, "priced", "the window in progress waits");
  const flowing = miners.find((characterID) => characterID !== parkedID);
  assert.ok(simRow(world, flowing).serial > serials[miners.indexOf(flowing)] + 3, "the other member's windows kept passing");
  assert.equal(simRow(world, flowing).lastWindow.note, "money flow is stopped");
  assert.ok(run.settled.length > 3, "members kept training");
  // The override survives a restart, and `default` follows the config again.
  await run.sim.stop();
  const after = buildSim(world, { clock: { nowMs: run.clock.nowMs } });
  assert.equal(after.sim.moneyFlow().enabled, false);
  after.sim.setMoneyFlow(null);
  assert.deepEqual(after.sim.moneyFlow(), { enabled: true, source: "config" });
  after.sim.start();
  await runUntil(after, run.clock.nowMs + HOUR);
  assert.equal(simRow(world, parkedID).pending, null, "the parked window finished once money flowed");
  assert.ok(world.journal.length > journalBefore);
  assertNoRepeats(world, miners);
  after.sim.stop();
});

test("the money-flow config key alone stops income", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const run = buildSim(world, { moneyFlowByConfig: false });
  run.sim.start();
  await runUntil(run, T0 + HOUR);
  assert.equal(run.wallets.getBalance(miner), 0);
  assert.equal(world.journal.length, 0);
  assert.ok(simRow(world, miner).serial > 2);
  // #485 by design: a ship order costs the member nothing, so ship reviews
  // go on with money stopped (LU Corp bought hulls and stopped here).
  assert.ok(run.purchases.length > 0, "ship reviews go on while money is stopped");
  run.sim.stop();
});

test("members without mining work close their windows with a reason and earn nothing", async () => {
  const world = createWorld();
  // #485: the hauler career is merged into the industrialist's; a logistics
  // pilot with no salvage service has no idle work.
  const logistics = addMiner(world, 0, { careerRole: "logistics" });
  const shipless = addMiner(world, 1, { hangar: [], activeHullID: null });
  const podded = addMiner(world, 2, { movement: { kind: "podded", arrivesAtMs: T0 + 5 * HOUR } });
  const run = buildSim(world);
  run.sim.start();
  await runUntil(run, T0 + HOUR);
  assert.equal(simRow(world, logistics).lastWindow.note, "no idle work for a logistics yet");
  assert.equal(simRow(world, shipless).lastWindow.note, "no ship to mine in");
  assert.equal(simRow(world, podded).lastWindow.note, "flying its pod home");
  assert.equal(world.journal.length, 0);
  assert.equal(treasuryOf(world).totals.windows, 0);
  run.sim.stop();
});

test("a miner skips a belt system somebody is in and mines the next one in range", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  world.occupiedSystems.add(HOME_SYSTEM_ID);
  const run = buildSim(world);
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  const row = simRow(world, miner);
  assert.equal(row.lastWindow.systemID, NEXT_SYSTEM_ID);
  assert.ok(row.lastWindow.gross > 0);
  world.occupiedSystems.add(NEXT_SYSTEM_ID);
  await runUntil(run, T0 + 61 * MINUTE);
  assert.equal(simRow(world, miner).lastWindow.note, "every belt in range had a pilot in it");
  run.sim.stop();
});

test("73: the idle pick skips a red system, waits while every one is red, then mines the least-attacked", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const red = new Set([HOME_SYSTEM_ID]);
  let mode = "go";
  const picks = [];
  const run = buildSim(world, {
    danger: {
      pickMining: ({ candidates }) => {
        const answer = mode === "wait"
          ? { mode: "wait", untilMs: T0 + 3_600_000 }
          : { mode: "go", systemID: candidates.find((systemID) => !red.has(systemID)) };
        picks.push(`${mode}:${answer.mode}:${answer.systemID || 0}`);
        return answer;
      },
      isRedFor: (corporationID, systemID) => red.has(Number(systemID)),
      isBlocked: () => false,
    },
  });
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  assert.equal(simRow(world, miner).lastWindow.systemID, NEXT_SYSTEM_ID, "the red home system is skipped");
  assert.ok(simRow(world, miner).lastWindow.gross > 0, "the green system is mined as usual");
  // Every system red: the window waits, it does not roll ore or a loss. Two
  // windows must close after the switch (a window's plan is made at its END).
  mode = "wait";
  red.add(NEXT_SYSTEM_ID);
  await runUntil(run, T0 + 121 * MINUTE);
  const waitingRow = simRow(world, miner);
  assert.match(waitingRow.lastWindow.note, /red or blocked/,
    `picks=${picks.join(",")} note=${waitingRow.lastWindow.note} serial=${waitingRow.serial}`);
  run.sim.stop();

  // All red past the 2 h cap: the fallback system is allowed and mined.
  const fallback = createWorld();
  const fallbackMiner = addMiner(fallback, 0);
  const fallbackRun = buildSim(fallback, {
    danger: {
      pickMining: () => ({ mode: "allRedMine", systemID: HOME_SYSTEM_ID }),
      isRedFor: () => true,
      isBlocked: () => false,
    },
  });
  fallbackRun.sim.start();
  await runUntil(fallbackRun, T0 + 31 * MINUTE);
  assert.equal(simRow(fallback, fallbackMiner).lastWindow.systemID, HOME_SYSTEM_ID);
  assert.equal(simRow(fallback, fallbackMiner).lastWindow.activity, "mining", "the all-red fallback still mines");
  fallbackRun.sim.stop();
});

test("a sale that meant to open a row adds to the row another sale opened, once", async () => {
  const world = createWorld({ emptyStock: true });
  const market = createOreMarket({
    catalog: { getGood: () => ({ priceAnchor: 12 }), STATIONS: [{ stationID: HOME_STATION_ID, regionID: REGION_ID }] },
    getStationByID: (stationID) => ({ stationID, regionID: REGION_ID }),
    marketDaemon: fakeMarketDaemon(world),
  });
  const first = { stationID: HOME_STATION_ID, typeID: VELDSPAR, quantity: 100, unitPrice: 12, createRow: true };
  const second = { ...first, quantity: 40, unitPrice: 11 };
  assert.equal((await market.deliver(first, "a")).success, true);
  world.seedStock.get(`${HOME_STATION_ID}:${VELDSPAR}`).price = 14;
  assert.equal((await market.deliver(second, "b")).success, true);
  assert.equal((await market.deliver(second, "b")).success, true, "a retry is answered from its receipt");
  assert.deepEqual(world.seedStock.get(`${HOME_STATION_ID}:${VELDSPAR}`), { quantity: 140, price: 14 });
  assert.equal(world.adjustments.size, 2);
});

test("a buyback payment the wallet cannot take now is retried on the same command ID", async () => {
  // #485: was "a tax line the wallet cannot take now ..."; the corp's line
  // for an idle mining window is its buyback payment.
  const world = createWorld();
  const miner = addMiner(world, 0);
  const hooks = { taxDown: true };
  const run = buildSim(world, { hooks });
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  assert.equal(simRow(world, miner).pending.stage, "priced");
  assert.equal(world.journal.length, 0);
  hooks.taxDown = false;
  await runUntil(run, T0 + HOUR);
  assertWindowsExact(world, [miner]);
  run.sim.stop();
});

// P8 (boot pin 'wallet/scheduler non-ok outcome handled', money path): when the wallet commits a tax post and then answers an error
// (the real FLUSH_ERROR a save timeout produces), the caller must log the fixed 'fund move of N ISK unsure:' text, and the retry
// must reuse the same command ID so the authority answers from its receipt and the tax is posted once, never twice.
test("a tax post the wallet commits then answers an error on logs the fixed 'fund move of N ISK unsure' text, and the retry reuses the same command ID", async () => {
  const world = createWorld();
  // Idle ore sells to the untaxed corp buyback, so a ratting member is who posts tax.
  const member = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  world.throwAfterCommit.tax = 1;
  const lines = [];
  const log = { warn: (message) => lines.push(String(message)), info: (message) => lines.push(String(message)) };
  const run = buildSim(world, { hullClassOf: () => "frigate", log });
  run.sim.start();
  // Stop as soon as the first tax post has thrown and its retry has been sent (the member is parked at 'paid' until it lands).
  await runUntil(run, T0 + 2 * HOUR, MINUTE, () => world.taxCalls.length >= 2 && world.throwAfterCommit.tax === 0);
  assert.equal(world.taxCalls.length, 2, `the tax post was tried once, then retried once (${JSON.stringify(world.taxCalls)})`);
  const taxCommandID = world.taxCalls[0];
  assert.match(taxCommandID, new RegExp(`^pcs:${member}:\\d+:tax$`));
  assert.equal(world.taxCalls[1], taxCommandID, "the retry reused the same command ID");
  // The fixed wording the boot pin looks for, naming the amount and the retry key.
  const unsure = lines.filter((line) => /fund move of \d+ ISK unsure: FLUSH_ERROR/.test(line));
  assert.ok(unsure.length >= 1, `the fixed 'fund move of N ISK unsure:' text was logged (log: ${JSON.stringify(lines.slice(0, 6))})`);
  assert.ok(unsure.some((line) => line.includes(taxCommandID)), "the fixed line names the command ID the retry reuses");
  // One tax line only: the committed move is not posted a second time by the retry.
  const posted = world.journal.filter((line) => line.commandID === taxCommandID);
  assert.equal(posted.length, 1, "the tax was posted exactly once");
  assert.ok(posted[0].delta > 0, "the tax is a credit to the corp");
  run.sim.stop();
});

// P8: the same treatment for the other non-tax post the boot showed (the buyback the corp pays its member): a commit-then-error
// must log the fixed text, and the retry must reuse the same command ID so the corp is not charged twice.
test("a buyback payment the wallet commits then answers an error on logs the fixed 'fund move of N ISK unsure' text, and the retry reuses the same command ID", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  world.throwAfterCommit.buyback = 1;
  const lines = [];
  const log = { warn: (message) => lines.push(String(message)), info: (message) => lines.push(String(message)) };
  const run = buildSim(world, { log });
  run.sim.start();
  await runUntil(run, T0 + 2 * HOUR, MINUTE, () => world.buybackCalls.length >= 2 && world.throwAfterCommit.buyback === 0);
  assert.equal(world.buybackCalls.length, 2, `the buyback was tried once, then retried once (${JSON.stringify(world.buybackCalls)})`);
  const buybackCommandID = world.buybackCalls[0];
  assert.match(buybackCommandID, new RegExp(`^pcs:${miner}:\\d+:buyback$`));
  assert.equal(world.buybackCalls[1], buybackCommandID, "the retry reused the same command ID");
  const unsure = lines.filter((line) => /fund move of \d+ ISK unsure: FLUSH_ERROR/.test(line));
  assert.ok(unsure.length >= 1, `the fixed 'fund move of N ISK unsure:' text was logged (log: ${JSON.stringify(lines.slice(0, 6))})`);
  assert.ok(unsure.some((line) => line.includes(buybackCommandID)), "the fixed line names the command ID the retry reuses");
  const posted = world.journal.filter((line) => line.commandID === buybackCommandID);
  assert.equal(posted.length, 1, "the corp paid the buyback exactly once");
  run.sim.stop();
});

// P8 bite (R38 R-P8-1): the rows above print the tax amount the field-work roll gives them by chance; this row makes the
// case explicit with ISK cents and asserts the INSTALL pin's exact fixed-text regex (G1B2_FIXED_RE in g1b2-final-pins.py):
// 'fund move of [0-9]+ ISK unsure: ' - any decimal point in N fails it. The two amounts are deterministic:
// - the combat member's first window gross is 556558.99 ISK (roundIsk of the skill-scaled roll), tax 55655.9 (10%);
// - the miner's window prices an on-grid line of 1001 units at a cents seed price (15.05), so the buyback payment
//   carries cents too (roundIsk(gross * 90 / 100)); the virtual ore is whole ISK.
// RED on e3905bbd6 (the raw 2-dp amounts print in the text -> no regex match); green when the text prints whole ISK.
test("the fixed 'fund move of N ISK unsure' text matches the install pin's whole-ISK regex for a decimal tax and a decimal buyback", async () => {
  const world = createWorld();
  // A cents ore price, so the 1001-unit on-grid line is not a multiple of 100 ISK.
  world.seedStock.get(`${HOME_STATION_ID}:${VELDSPAR}`).price = 15.05;
  const rat = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  const miner = addMiner(world, 1);
  const onGrid = fakeOnGrid({ quantity: 1001 });
  world.throwAfterCommit.tax = 1;
  world.throwAfterCommit.buyback = 1;
  const lines = [];
  const log = { warn: (message) => lines.push(String(message)), info: (message) => lines.push(String(message)) };
  const run = buildSim(world, { hullClassOf: () => "frigate", onGrid, log });
  run.sim.start();
  await runUntil(run, T0 + 2 * HOUR, MINUTE, () => world.taxCalls.length >= 2 && world.buybackCalls.length >= 2 &&
    world.throwAfterCommit.tax === 0 && world.throwAfterCommit.buyback === 0);
  assert.ok(world.taxCalls.length >= 2, `the tax post was tried and retried (${JSON.stringify(world.taxCalls)})`);
  assert.ok(world.buybackCalls.length >= 2, `the buyback was tried and retried (${JSON.stringify(world.buybackCalls)})`);
  const taxCommandID = world.taxCalls[0];
  const buybackCommandID = world.buybackCalls[0];
  assert.match(taxCommandID, new RegExp(`^pcs:${rat}:\\d+:tax$`));
  assert.match(buybackCommandID, new RegExp(`^pcs:${miner}:\\d+:buyback$`));
  const taxPosted = world.journal.filter((line) => line.commandID === taxCommandID);
  const buybackPosted = world.journal.filter((line) => line.commandID === buybackCommandID);
  assert.equal(taxPosted.length, 1, "the tax was posted exactly once");
  assert.equal(buybackPosted.length, 1, "the buyback was paid exactly once");
  // The row exercises the decimal case: on the pre-fix head these exact amounts printed with a decimal point.
  assert.ok(!Number.isInteger(taxPosted[0].delta), `the posted tax amount is not whole ISK (${taxPosted[0].delta})`);
  assert.ok(!Number.isInteger(Math.abs(buybackPosted[0].delta)), `the posted buyback amount is not whole ISK (${buybackPosted[0].delta})`);
  // The install pin's exact fixed-text regex. A decimal amount (the e3905bbd6 text) does not match -> this row RED there.
  const PIN = /fund move of [0-9]+ ISK unsure: /;
  const pinLines = lines.filter((line) => PIN.test(line));
  assert.ok(pinLines.some((line) => line.includes(taxCommandID)), `the tax line matches the pin regex (tax log: ${JSON.stringify(lines.filter((line) => line.includes(taxCommandID)).slice(0, 2))})`);
  assert.ok(pinLines.some((line) => line.includes(buybackCommandID)), `the buyback line matches the pin regex (buyback log: ${JSON.stringify(lines.filter((line) => line.includes(buybackCommandID)).slice(0, 2))})`);
  // Log text only: the printed N is the posted amount rounded to whole ISK.
  assert.ok(pinLines.some((line) => line.includes(taxCommandID) && line.includes(`fund move of ${Math.round(taxPosted[0].delta)} ISK unsure: `)),
    "the tax text prints the posted amount rounded to whole ISK");
  assert.ok(pinLines.some((line) => line.includes(buybackCommandID) && line.includes(`fund move of ${Math.round(Math.abs(buybackPosted[0].delta))} ISK unsure: `)),
    "the buyback text prints the posted amount rounded to whole ISK");
  run.sim.stop();
});

test("work count: a pass reads only the due members' rows, however many unrelated members exist", async () => {
  const world = createWorld();
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  // 2,000 members of 100 other corps, none due for at least 15 minutes, and
  // the corp's own 40 members, one of them due now.
  const unrelated = [];
  for (let index = 0; index < 2000; index += 1) {
    unrelated.push(addMiner(world, 1000 + index, { corporationID: OTHER_CORP_BASE + (index % 100) }));
  }
  const ours = Array.from({ length: 40 }, (_, index) => addMiner(world, index));
  for (const characterID of [...unrelated, ...ours]) {
    store.saveSimulation({
      characterID, corporationID: CORP_ID, actorNumber: characterID - 2_120_000_000,
      serial: 1, settledThroughMs: T0, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null,
    });
  }
  const due = ours[0];
  store.saveSimulation({ ...store.getSimulation(due), settledThroughMs: T0 - 45 * MINUTE });
  // Nobody is due at start; start is the one whole-table read.
  const run = buildSim(world, { clock: { nowMs: T0 - 40 * MINUTE } });
  run.sim.start();
  await drain(run);
  assert.equal(run.sim.stats().settledWindows, 0);
  // At T0 only `due` is: count what the passes do.
  world.repo.reads.length = 0;
  const surveysBefore = world.counters.surveys;
  run.clock.nowMs = T0;
  await drain(run);
  const reads = [...world.repo.reads];
  const memberTableScans = reads.filter((pathArg) => pathArg === "/members" || pathArg === "/simulation" || pathArg === "/wallets");
  assert.deepEqual(memberTableScans, [], "a pass never reads a whole member table");
  const memberRowsRead = new Set(reads.filter((pathArg) => pathArg.startsWith("/members/")));
  assert.deepEqual([...memberRowsRead], [`/members/${due}`], "only the due member's row is read");
  const simRowsRead = new Set(reads.filter((pathArg) => pathArg.startsWith("/simulation/")));
  assert.deepEqual([...simRowsRead], [`/simulation/${due}`]);
  const settledWindows = run.sim.stats().settledWindows;
  assert.ok(settledWindows >= 1 && settledWindows <= 2, `the due member settled ${settledWindows} overdue window(s)`);
  assert.equal(world.counters.surveys - surveysBefore, settledWindows, "one belt survey per mining window");
  assert.equal(run.sim.stats().pops, settledWindows, "only the due member was popped");
  assert.ok(reads.length < 120, `a pass for one member did ${reads.length} reads`);

  // A pass with nothing due reads nothing at all.
  world.repo.reads.length = 0;
  await run.sim.kick();
  assert.deepEqual(world.repo.reads, []);
  run.sim.stop();
});

test("a member who joins is queued, and one who leaves is dropped", async () => {
  const world = createWorld();
  const run = buildSim(world);
  run.sim.start();
  assert.equal(run.sim.stats().queued, 0);
  const miner = addMiner(world, 0);
  run.sim.track(miner);
  assert.equal(run.sim.stats().queued, 1);
  await runUntil(run, T0 + 31 * MINUTE);
  assert.ok(simRow(world, miner).serial >= 2);
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  store.saveMember({ ...store.getMember(miner), state: "departed" });
  run.sim.untrack(miner);
  assert.equal(run.sim.stats().queued, 0);
  const serial = simRow(world, miner).serial;
  await runUntil(run, T0 + 2 * HOUR);
  assert.equal(simRow(world, miner).serial, serial);
  run.sim.stop();
});

// 101 B4-3 (A1-N1): a member dismissed while its paid buyback waits to stock: the corp's payment goes back once,
// but only on a definite refusal. An ambiguous drop may have landed: it retries under its key, never refunds.
async function dismissedWithPaidBuyback(hooks, afterDismiss = {}) {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const run = buildSim(world, { hooks });
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  const waiting = simRow(world, miner).pending;
  assert.equal(waiting && waiting.stage, "priced");
  assert.equal(waiting.buyback.paid, true, "the corp has paid");
  const paid = world.journal.filter((line) => /:buyback$/.test(line.commandID));
  assert.equal(paid.length, 1);
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  store.saveMember({ ...store.getMember(miner), state: "departed" });
  run.sim.untrack(miner);
  Object.assign(hooks, afterDismiss);
  return { world, miner, run, paid, refunds: () => world.journal.filter((line) => /:buyback-refund$/.test(line.commandID)) };
}

test("a dismissed member's paid buyback with a definite refusal: the corp is refunded exactly once", async () => {
  const hooks = { stockAmbiguous: true };
  const { world, miner, run, paid, refunds } = await dismissedWithPaidBuyback(hooks, { stockAmbiguous: false, stockRefuse: true });
  await runUntil(run, T0 + 2 * HOUR);
  assert.equal(refunds().length, 1, "the payment went back exactly once");
  assert.equal(refunds()[0].delta, -paid[0].delta);
  assert.equal(simRow(world, miner).pending.buyback, null, "the window is closed");
  assert.equal(world.deposits.size, 0, "no ore was stocked for a member who left");
  assert.equal(run.sim.stats().queued, 0, "and it is not queued any more");
  run.sim.stop();
});

test("a dismissed member's buyback drop still ambiguous: no refund yet, still owed and queued", async () => {
  const hooks = { stockAmbiguous: true };
  const { world, miner, run, refunds } = await dismissedWithPaidBuyback(hooks);
  await runUntil(run, T0 + 2 * HOUR);
  assert.equal(refunds().length, 0, "an ambiguous drop never refunds");
  assert.equal(simRow(world, miner).pending.buyback.paid, true, "the payment is still owed");
  assert.equal(run.sim.stats().queued, 1, "and retried later");
  run.sim.stop();
});

test("a dismissed member's ambiguous drop that had landed closes as stocked: no refund (the corp keeps the ore)", async () => {
  const hooks = { stockAmbiguous: true, stockLanded: true };
  const { world, miner, run, refunds } = await dismissedWithPaidBuyback(hooks);
  await runUntil(run, T0 + 2 * HOUR);
  assert.equal(refunds().length, 0);
  hooks.stockAmbiguous = false;
  await runUntil(run, T0 + 4 * HOUR);
  assert.equal(refunds().length, 0, "the ore landed: the corp is not paid back");
  assert.equal(world.deposits.size, 1, "the ore is in the hangar once");
  assert.equal(simRow(world, miner).pending.stage, "stocked");
  run.sim.stop();
});

test("a dismissed member's ambiguous drop that was then refused: refunded exactly once", async () => {
  const hooks = { stockAmbiguous: true };
  const { world, run, refunds } = await dismissedWithPaidBuyback(hooks);
  await runUntil(run, T0 + 2 * HOUR);
  assert.equal(refunds().length, 0);
  hooks.stockAmbiguous = false; hooks.stockRefuse = true;
  await runUntil(run, T0 + 4 * HOUR);
  assert.equal(refunds().length, 1);
  assert.equal(world.deposits.size, 0);
  run.sim.stop();
});

test("a refund the wallet cannot take yet is retried and lands once", async () => {
  const hooks = { stockAmbiguous: true };
  const { run, refunds } = await dismissedWithPaidBuyback(hooks, { stockAmbiguous: false, stockRefuse: true, refundDown: true });
  await runUntil(run, T0 + 2 * HOUR);
  assert.equal(refunds().length, 0, "the wallet refused");
  assert.equal(run.sim.stats().queued, 1, "the refund stays queued");
  hooks.refundDown = false;
  await runUntil(run, T0 + 4 * HOUR);
  assert.equal(refunds().length, 1, "the retry landed once");
  run.sim.stop();
});

test("a restart between the dismissal and the refund does not lose the refund", async () => {
  const hooks = { stockAmbiguous: true };
  const { world, miner, run, refunds } = await dismissedWithPaidBuyback(hooks, { stockAmbiguous: false, stockRefuse: true, refundDown: true });
  await runUntil(run, T0 + 2 * HOUR);
  assert.equal(refunds().length, 0);
  run.sim.stop();
  hooks.refundDown = false;
  const second = buildSim(world, { hooks, clock: { nowMs: run.clock.nowMs } });
  second.sim.start();
  await runUntil(second, run.clock.nowMs + 2 * HOUR);
  assert.equal(refunds().length, 1, "refunded exactly once after the restart");
  assert.equal(simRow(world, miner).pending.buyback, null);
  second.sim.stop();
});

test("the treasury records a window once, and wealth, kills and losses feed reputation", () => {
  const repo = memoryRepo();
  const store = createPlayerCorpMemberStore({ repo });
  let nowMs = T0;
  const treasury = createTreasury({ store, now: () => nowMs });
  const window = { corporationID: CORP_ID, characterID: 5, name: "A", serial: 1, key: "pcs:5:1", activity: "mining", gross: 1_000_000, tax: 100_000, net: 900_000, windowEndMs: T0 };
  assert.equal(treasury.recordWindow(window).data.duplicate, false);
  assert.equal(treasury.recordWindow(window).data.duplicate, true);
  assert.equal(treasury.describe(CORP_ID, T0).totals.tax, 100_000);
  treasury.recordLoss({ corporationID: CORP_ID, characterID: 5, typeID: VENTURE, name: "Venture" });
  treasury.recordLoss({ corporationID: CORP_ID, characterID: 5, typeID: VENTURE, name: "Venture" });
  treasury.recordKill({ corporationID: CORP_ID, characterID: 5 });
  const reputation = createReputation({ inputs: [] });
  for (const input of treasury.reputationInputs({ corpWalletTotal: () => 1_000_000_000 })) reputation.register(input);
  const context = { corporation: { corporationID: CORP_ID }, nowMs };
  const factors = Object.fromEntries(reputation.evaluate(context).factors.map((factor) => [factor.id, factor]));
  assert.equal(factors.wealth.points, 6, "1B ISK is two tenfolds above 10M");
  assert.equal(factors.kills.points, 1);
  assert.equal(factors.losses.points, -4);
  nowMs = T0 + 8 * 24 * HOUR;
  const later = Object.fromEntries(reputation.evaluate({ ...context, nowMs }).factors.map((factor) => [factor.id, factor]));
  assert.equal(later.losses.points, 0, "a loss counts for a week");
  assert.equal(later.kills.points, 0);
});

test("a buyback payment through the real corp wallet lands in the master wallet journal", async () => {
  // #485: was "a tax line through the real corp wallet ..."; an idle mining
  // window's corp line is the buyback payment, untaxed.
  const corpWalletState = require(path.join(src, "services/corporation/corpWalletState"));
  const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
  fixtures.ensureCoreFixtures();
  const corporationID = fixtures.PLAYER_CORPORATION_ID;
  assert.equal(corpWalletState.setCorporationWalletDivisionBalance(corporationID, 1000, 500_000_000).success, true);
  const before = corpWalletState.getCorporationWalletBalance(corporationID, 1000);
  const world = createWorld();
  const miner = addMiner(world, 0, { corporationID });
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  const clock = { nowMs: T0 };
  const realCorpWallet = {
    getBalance: corpWalletState.getCorporationWalletBalance,
    adjust: corpWalletState.adjustCorporationWalletDivisionBalanceAsync,
  };
  const getCorporationRecord = (id) => ({ corporationID: id, isNPC: false, taxRate: 0.1, ceoID: 1 });
  const home = {
    resolve: (id) => ({ corporationID: id, stationID: HOME_STATION_ID, office: { officeID: 77_000_501 } }),
    officeFor: () => ({ officeID: 77_000_501 }),
    dropToHangar: () => ({ success: true, data: { officeID: 77_000_501, flagID: 115 } }),
    releaseReceipt: () => {},
  };
  const wallets = createMemberWallets({ store });
  const programs = createPrograms({ store, corpWallet: realCorpWallet, getCorporationRecord, home, wallets, systemName: () => "Jita", setTimer: () => ({}), clearTimer: () => {} });
  const sim = createSimulation({
    store,
    members: {
      settleMember: () => ({ success: true }),
      getMemberActor: () => ({ pilotSkills: [] }),
      reviewShip: () => Promise.resolve({ success: false }),
    },
    ladders: LADDERS,
    idleMining: createIdleMining({
      offGrid: offGridService(world),
      miningState: fakeMiningState(world),
      belts: () => [{ itemID: HOME_BELT_ID }],
      neighbours: () => [],
      skillMap: () => new Map(),
      holdCapacityM3: () => 5000,
    }),
    oreMarket: createOreMarket({
      catalog: { getGood: () => ({ priceAnchor: 12, volume: 0.1 }), STATIONS: [{ stationID: HOME_STATION_ID, regionID: REGION_ID }] },
      getStationByID: () => ({ stationID: HOME_STATION_ID, regionID: REGION_ID }),
      marketDaemon: fakeMarketDaemon(world),
    }),
    wallets,
    corpWallet: realCorpWallet,
    treasury: createTreasury({ store }),
    getCorporationRecord,
    programs,
    DeadlineQueue,
    createRandom,
    systemName: () => "Jita",
    now: () => clock.nowMs,
    setTimer: () => ({}),
    clearTimer: () => {},
  });
  sim.start();
  clock.nowMs = T0 + 31 * MINUTE;
  for (let guard = 0; guard < 5; guard += 1) await sim.kick();
  const row = store.getSimulation(miner);
  assert.ok(row.serial >= 2, "a window settled");
  const payment = row.lastWindow.buyback.payment;
  assert.ok(payment > 0);
  assert.equal(row.lastWindow.tax, 0, "buyback sales are not taxed");
  const after = corpWalletState.getCorporationWalletBalance(corporationID, 1000);
  assert.equal(Math.round((before - after) * 100) / 100, Math.round(payment * 100) / 100);
  assert.equal(wallets.getBalance(miner), payment, "the member got what the corp paid");
  const line = corpWalletState.getCorporationWalletJournal(corporationID, { accountKey: 1000 }).slice(-1)[0];
  assert.equal(line.entryTypeID, 10);
  assert.equal(line.ownerID1, corporationID);
  assert.equal(line.ownerID2, miner);
  assert.match(line.description, /^Ore buyback: Miner 0, .* in Jita at 90% of /);
  sim.stop();
});

// ---- ops (Phase 8): the pro-rata cut and the hold ----

const OP_ID = `${CORP_ID}-1`;

test("an op call ends the idle window early and pro rata, holds the member, and the release resumes without backpay", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const run = buildSim(world);
  run.sim.start();
  const fullMs = windowLengthMs(9_000_001, 1);
  assert.ok(fullMs > 5 * MINUTE);

  run.clock.nowMs = T0 + 5 * MINUTE;
  const begun = run.sim.beginOp(miner, OP_ID, run.clock.nowMs);
  assert.equal(begun.success, true);
  assert.equal(begun.data.cutAtMs, T0 + 5 * MINUTE);
  await drain(run);

  let row = simRow(world, miner);
  assert.equal(row.serial, 2, "the cut window settled at once");
  assert.equal(row.pending, null);
  assert.equal(row.lastWindow.windowStartMs, T0);
  assert.equal(row.lastWindow.windowEndMs, T0 + 5 * MINUTE, "the window ends at the call");
  assert.equal(row.lastWindow.cutByOp, OP_ID);
  assert.ok(row.lastWindow.gross > 0, "five minutes of mining still paid");
  const cutUnits = [...world.transactions.values()][0].results.reduce((sum, result) => sum + result.acceptedQuantity, 0);
  assert.equal(run.sim.describeMemberWindow(miner, run.clock.nowMs).onOp, OP_ID);

  // Held: two hours pass and no window starts.
  await runUntil(run, T0 + 2 * HOUR);
  row = simRow(world, miner);
  assert.equal(row.serial, 2, "no idle window while on the op");
  assert.equal(world.transactions.size, 1);
  assert.equal(run.sim.describeMemberWindow(miner, run.clock.nowMs).nextWindowInSeconds, null);

  const ended = run.sim.endOp(miner, OP_ID, T0 + 2 * HOUR);
  assert.equal(ended.success, true);
  row = simRow(world, miner);
  assert.equal(run.sim.opHold(miner), null);
  assert.equal(row.settledThroughMs, T0 + 2 * HOUR, "idle time resumes from the release");
  assert.equal(row.opMs, 2 * HOUR - 5 * MINUTE, "op time is counted, not paid");
  assert.equal(run.sim.endOp(miner, OP_ID, T0 + 3 * HOUR).data.held, false, "a second release changes nothing");
  assert.equal(simRow(world, miner).settledThroughMs, T0 + 2 * HOUR);

  await runUntil(run, T0 + 2 * HOUR + 31 * MINUTE);
  row = simRow(world, miner);
  assert.equal(row.serial, 3);
  assert.equal(row.lastWindow.windowStartMs, T0 + 2 * HOUR, "no backpay for the op's time");
  assert.equal(row.lastWindow.cutByOp, undefined);
  assert.equal(row.skippedMs, 0);

  // Pro rata: a full window mines its length less the 3-minute home-belt trip,
  // and the five-minute cut mines its 2 minutes at the same rate.
  const fullUnits = [...world.transactions.values()][1].results.reduce((sum, result) => sum + result.acceptedQuantity, 0);
  const perMinute = fullUnits / ((windowLengthMs(9_000_001, 2) - 3 * MINUTE) / MINUTE);
  assert.ok(cutUnits < fullUnits, "the cut window mined less");
  assert.equal(cutUnits, Math.round(perMinute * 2), `cut ${cutUnits} at ${perMinute} a minute`);
  assertNoRepeats(world, [miner]);
  run.sim.stop();
});

test("an op that ends before its cut window settles resumes idle work from the op's end", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const run = buildSim(world);
  run.sim.start();
  // Called and released before the timer ever ran the cut window.
  run.sim.beginOp(miner, OP_ID, T0 + 5 * MINUTE);
  const ended = run.sim.endOp(miner, OP_ID, T0 + 40 * MINUTE);
  assert.equal(ended.success, true);
  assert.equal(run.sim.opHold(miner).endedAtMs, T0 + 40 * MINUTE, "kept until the cut window finishes");

  run.clock.nowMs = T0 + 41 * MINUTE;
  await drain(run);
  const row = simRow(world, miner);
  assert.equal(row.serial, 2);
  assert.equal(row.lastWindow.windowEndMs, T0 + 5 * MINUTE);
  assert.equal(run.sim.opHold(miner), null);
  assert.equal(row.settledThroughMs, T0 + 40 * MINUTE);
  assert.equal(row.opMs, 35 * MINUTE);
  run.sim.stop();
});

test("a call that arrives while the member's window is settling waits for it, then cuts the next one", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  let sim = null;
  let deferred = null;
  const clock = { nowMs: T0 };
  const run = buildSim(world, {
    clock,
    hooks: {
      afterCommit: () => {
        if (!deferred) deferred = sim.beginOp(miner, OP_ID, clock.nowMs);
      },
    },
  });
  sim = run.sim;
  sim.start();
  const fullMs = windowLengthMs(9_000_001, 1);
  await runUntil(run, T0 + fullMs + 2 * MINUTE);
  assert.equal(deferred.data.deferred, true);
  const row = simRow(world, miner);
  assert.equal(sim.opHold(miner).opID, OP_ID, "the call applied once the window finished");
  // The first window finished as it was; the next ran only to the call.
  const windows = createMemberWallets({ store: createPlayerCorpMemberStore({ repo: world.repo }) }).getWallet(miner).journal.length;
  assert.ok(windows <= 2);
  await runUntil(run, T0 + 3 * HOUR);
  assert.equal(simRow(world, miner).serial, row.serial, "held after the call");
  assertNoRepeats(world, [miner]);
  sim.stop();
});

// ---- b33 corp mining in view: the settle pays what was mined on grid ----

// A fake presence: the member was seen mining the home belt for `ms` and
// delivered `quantity` Veldspar, in window 1 only. Counts every take.
function fakeOnGrid({ ms = 10 * MINUTE, quantity = 1000, beltID = HOME_BELT_ID } = {}) {
  const calls = { takes: [], held: [], closed: 0 };
  return {
    calls,
    take(characterID, serial) {
      calls.takes.push(serial);
      return serial === 1
        ? { ms, ore: quantity > 0 ? [{ typeID: VELDSPAR, quantity }] : [], beltID, systemID: HOME_SYSTEM_ID }
        : { ms: 0, ore: [], beltID: 0, systemID: 0 };
    },
    memberHeld: (characterID) => calls.held.push(characterID),
    windowClosed: () => { calls.closed += 1; },
  };
}

function unitsOf(world) {
  let total = 0;
  for (const transaction of world.transactions.values()) for (const result of transaction.results) total += result.acceptedQuantity;
  return total;
}

test("on grid: the window pays the ore mined in view plus a virtual part that is shorter by the time seen", async () => {
  const plainWorld = createWorld();
  const plainMiner = addMiner(plainWorld, 0);
  const plain = buildSim(plainWorld);
  plain.sim.start();
  await runUntil(plain, T0 + 31 * MINUTE);
  plain.sim.stop();
  const plainUnits = unitsOf(plainWorld);

  const world = createWorld();
  const miner = addMiner(world, 0);
  const onGrid = fakeOnGrid();
  const run = buildSim(world, { onGrid });
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  run.sim.stop();
  const row = simRow(world, miner);
  assert.equal(row.lastWindow.serial, 1);
  const viewed = row.lastWindow.ore.find((line) => line.typeID === VELDSPAR).quantity;
  assert.equal(viewed, unitsOf(world) + 1000, "the paid ore is the virtual commit plus the 1000 seen");
  assert.ok(unitsOf(world) < plainUnits, "10 minutes seen are not mined again virtually");
  assert.equal(row.lastWindow.beltID, HOME_BELT_ID, "the window remembers its belt for the next presence");
  assert.equal(row.lastWindow.shipTypeID, VENTURE);
  assert.match(row.lastWindow.note || "", /10 min in view/);
  assert.equal(onGrid.calls.takes[0], 1);
  assert.ok(onGrid.calls.closed >= 1, "a closed window refreshes the presence list");
  assert.ok(plainMiner);
});

test("on grid: a system somebody is still in cannot take the virtual part, so only the ore seen is paid, with the watched note", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  world.occupiedSystems.add(HOME_SYSTEM_ID);
  const run = buildSim(world, { onGrid: fakeOnGrid() });
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  run.sim.stop();
  const row = simRow(world, miner);
  assert.equal(row.lastWindow.systemID, HOME_SYSTEM_ID, "mined where it was seen, not on the next belt");
  assert.deepEqual(row.lastWindow.ore, [{ typeID: VELDSPAR, quantity: 1000 }]);
  assert.match(row.lastWindow.note, /watched/);
  assert.equal(world.transactions.size, 0, "nothing was taken from the roids virtually");
});

test("on grid: a window with no sighting is exactly today's (a refused trip keeps its old note, not 'watched')", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const run = buildSim(world, { onGrid: fakeOnGrid({ ms: 0, quantity: 0 }) });
  world.occupiedSystems.add(HOME_SYSTEM_ID);
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  run.sim.stop();
  const row = simRow(world, miner);
  assert.equal(row.lastWindow.systemID, NEXT_SYSTEM_ID, "an unseen member still skips an occupied belt");
  assert.doesNotMatch(row.lastWindow.note || "", /watched|in view/);
});

for (const stage of ["planned", "mined"]) {
  test(`on grid, M-1: a restart after the ${stage} stage pays the ore seen once, from the saved window, with nothing left in the presence`, async () => {
    const world = createWorld();
    const miner = addMiner(world, 0);
    let crashed = false;
    const first = buildSim(world, {
      onGrid: fakeOnGrid(),
      hooks: { afterSimSave: (row) => { if (!crashed && row.pending && row.pending.stage === stage) { crashed = true; throw new Error("died"); } } },
    });
    first.sim.start();
    await runUntil(first, T0 + 31 * MINUTE, MINUTE, () => crashed);
    assert.equal(crashed, true);
    assert.equal(simRow(world, miner).pending.onGridOre[0].quantity, 1000, "the ore seen is in the saved window");
    await first.sim.stop();
    // The restarted presence knows nothing (memory only): the saved window is the only source.
    const second = buildSim(world, { onGrid: fakeOnGrid({ ms: 0, quantity: 0 }), clock: { nowMs: first.clock.nowMs + MINUTE } });
    second.sim.start();
    await runUntil(second, T0 + 31 * MINUTE);
    second.sim.stop();
    const row = simRow(world, miner);
    assert.equal(row.lastWindow.serial, 1);
    assert.equal(row.lastWindow.ore.find((line) => line.typeID === VELDSPAR).quantity, unitsOf(world) + 1000, "1000 paid once");
  });
}

test("on grid, C-2: nothing mined virtually means no loss roll; ore seen is kept even when the virtual rest is lost", async () => {
  const lossy = { systemSecurity: () => 0.1, miningHullClassOf: () => "barge" };
  // whole window on grid: no roll at all, even at a risk that always kills
  let world = createWorld();
  let miner = addMiner(world, 0);
  let run = buildSim(world, { ...lossy, onGrid: fakeOnGrid({ ms: 40 * MINUTE }) });
  run.sim.setRiskMultiplier(1000);
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  run.sim.stop();
  let row = simRow(world, miner);
  assert.equal(row.lastWindow.lost, false, "a hull seen flying the whole window is not lost virtually");
  assert.deepEqual(row.lastWindow.ore, [{ typeID: VELDSPAR, quantity: 1000 }]);
  // part on grid: the roll covers the remainder, the ore seen is still paid
  world = createWorld();
  miner = addMiner(world, 0);
  run = buildSim(world, { ...lossy, onGrid: fakeOnGrid({ ms: 10 * MINUTE }) });
  run.sim.setRiskMultiplier(1000);
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  run.sim.stop();
  row = simRow(world, miner);
  assert.equal(row.lastWindow.lost, true, "the virtual remainder can still be lost");
  assert.deepEqual(row.lastWindow.ore, [{ typeID: VELDSPAR, quantity: 1000 }], "the ore mined in view is not lost with it");
});

test("on grid, M-2: a hold tells the presence BEFORE the hold is saved, so the idle hull goes before the op squad's", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const onGrid = fakeOnGrid();
  const seen = [];
  onGrid.memberHeld = (characterID) => seen.push([characterID, simRow(world, miner) ? simRow(world, miner).hold || null : null]);
  const run = buildSim(world, { onGrid });
  run.sim.start();
  run.clock.nowMs = T0 + 5 * MINUTE;
  assert.equal(run.sim.beginOp(miner, OP_ID, run.clock.nowMs).success, true);
  assert.deepEqual(seen, [[miner, null]], "called once, with no hold on the row yet");
  assert.ok(simRow(world, miner).hold, "and the hold was saved after");
  run.sim.stop();
});

test("on grid, C-2 fallback: seen mining but no belt left to plan (all occupied): the ore seen is paid and no loss is rolled", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  world.occupiedSystems.add(HOME_SYSTEM_ID);
  world.occupiedSystems.add(NEXT_SYSTEM_ID);
  const run = buildSim(world, { systemSecurity: () => 0.1, miningHullClassOf: () => "barge", onGrid: fakeOnGrid({ ms: 10 * MINUTE, beltID: 999 }) });
  run.sim.setRiskMultiplier(1000);
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  run.sim.stop();
  const row = simRow(world, miner);
  assert.deepEqual(row.lastWindow.ore, [{ typeID: VELDSPAR, quantity: 1000 }]);
  assert.equal(row.lastWindow.lost, false, "nothing was mined virtually: nothing to lose");
  assert.equal(world.transactions.size, 0);
});

test("on grid, MU4: a trip refused because somebody warped in AFTER the plan, with no sighting, keeps its old note and is never called 'watched'", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  let occupied = false;
  const run = buildSim(world, {
    onGrid: fakeOnGrid({ ms: 0, quantity: 0 }),
    hooks: {
      afterSimSave: (row) => {
        if (!occupied && row.pending && row.pending.stage === "planned") {
          occupied = true;
          world.occupiedSystems.add(HOME_SYSTEM_ID);
          world.occupiedSystems.add(NEXT_SYSTEM_ID);
        }
      },
    },
  });
  run.sim.start();
  await runUntil(run, T0 + 31 * MINUTE);
  run.sim.stop();
  assert.equal(occupied, true, "the window was planned, then the system filled");
  const row = simRow(world, miner);
  assert.equal(row.lastWindow.serial, 1);
  assert.match(row.lastWindow.note, /refused the trip \(SCENE_ACTIVE\)/, "today's note for a refused trip");
  assert.doesNotMatch(row.lastWindow.note, /watched/, "nobody was seen mining: the note must not say so");
});

test("b35: every closed window is noted for the [CorpActivity] line, and each pass offers the flush", async () => {
  const world = createWorld();
  const miners = [0, 1].map((index) => addMiner(world, index));
  const notes = [], flushes = [];
  const run = buildSim(world, { corpActivity: {
    note: (member, window, summary) => notes.push({ id: member.characterID, activity: window.activity, summary }),
    flush: (nowMs) => { flushes.push(nowMs); return 0; },
  } });
  run.sim.start();
  await runUntil(run, T0 + 61 * MINUTE);
  for (const characterID of miners) {
    const mine = notes.filter((entry) => entry.id === characterID);
    assert.equal(mine.length, simRow(world, characterID).serial - 1, `a note per closed window for ${characterID}`);
    assert.ok(mine.every((entry) => entry.activity === "mining" && /Mined|mined/.test(entry.summary)), `mining windows named: ${JSON.stringify(mine[0])}`);
  }
  assert.ok(flushes.length >= 2, `the pass offers the flush (${flushes.length})`);
});

test("b35: a throwing [CorpActivity] note or flush never stops a window from closing", async () => {
  const world = createWorld();
  const miners = [0, 1].map((index) => addMiner(world, index));
  const run = buildSim(world, { corpActivity: {
    note() { throw new Error("note boom"); },
    flush() { throw new Error("flush boom"); },
  } });
  run.sim.start();
  await runUntil(run, T0 + 61 * MINUTE);
  for (const characterID of miners) {
    const row = simRow(world, characterID);
    assert.ok(row.serial - 1 >= 2, `${row.serial - 1} windows closed for ${characterID} despite the throwing log`);
    assert.equal(row.pending, null);
    assert.ok(run.wallets.getBalance(characterID) > 0, `miner ${characterID} was still paid`);
  }
});

test("73c: a combat hull killed between windows books one loss under the next window's key, and that window earns nothing", async () => {
  const world = createWorld();
  const rat = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  const losses = [];
  const run = buildSim(world, { hullClassOf: () => "frigate", systemSecurity: () => 0.9, losses });
  run.sim.start();
  // One normal window first, so the member is between windows with a last one.
  await runUntil(run, T0 + 2 * HOUR, MINUTE, () => Boolean(simRow(world, rat).lastWindow));
  const serial = simRow(world, rat).serial; // the next window's serial
  const killed = run.sim.markHullLost(rat, { atMs: run.clock.nowMs, systemID: HOME_SYSTEM_ID, shipTypeID: VENTURE });
  assert.equal(killed.success, true);
  assert.equal(simRow(world, rat).killed.systemID, HOME_SYSTEM_ID, "the marker is saved on the sim row");
  // The window that follows settles as lost, through its own settleLoss.
  await runUntil(run, run.clock.nowMs + 2 * HOUR, MINUTE, () => Boolean(simRow(world, rat).lastWindow && simRow(world, rat).lastWindow.lost));
  const row = simRow(world, rat);
  assert.equal(row.lastWindow.lost, true, "the killed window is a lost window");
  assert.equal(row.lastWindow.gross, 0, "nothing is earned after the hull dies between windows");
  assert.deepEqual(losses.map((loss) => loss.key), [`pcs:${rat}:${serial}`], "one loss, under the window's own key");
  assert.equal(row.killed, null, "the marker is cleared by the window's own settle");
  // Later windows book nothing more for this kill.
  run.sim.setRiskMultiplier(0);
  await runUntil(run, run.clock.nowMs + 3 * HOUR, MINUTE);
  assert.equal(losses.length, 1, "the kill is booked once");
  assert.ok(simRow(world, rat).lastWindow.lost === false, "the windows after it are normal");
  run.sim.stop();
});

test("73c: a restart between the kill and the window settle books the loss once", async () => {
  const world = createWorld();
  const rat = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  const losses = [];
  const run = buildSim(world, { hullClassOf: () => "frigate", systemSecurity: () => 0.9, losses });
  run.sim.start();
  await runUntil(run, T0 + 2 * HOUR, MINUTE, () => Boolean(simRow(world, rat).lastWindow));
  const serial = simRow(world, rat).serial;
  run.sim.markHullLost(rat, { atMs: run.clock.nowMs, systemID: HOME_SYSTEM_ID, shipTypeID: VENTURE });
  const nowMs = run.clock.nowMs;
  run.sim.stop(); // the process dies before the window settles
  const again = buildSim(world, { clock: { nowMs }, hullClassOf: () => "frigate", systemSecurity: () => 0.9, losses });
  again.sim.start();
  await runUntil(again, nowMs + 2 * HOUR, MINUTE, () => losses.length > 0);
  assert.deepEqual(losses.map((loss) => loss.key), [`pcs:${rat}:${serial}`], "the same window's key, once, after the restart");
  again.sim.setRiskMultiplier(0);
  await runUntil(again, again.clock.nowMs + 2 * HOUR, MINUTE);
  assert.equal(losses.length, 1, "a later pass books nothing more");
  again.sim.stop();
});

test("73c: a kill reported on a window whose own dice already lost it still books one record", async () => {
  const world = createWorld();
  const rat = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  const losses = [];
  let crashed = false;
  // Die right after the window is planned: the dice-lost window stays pending.
  const run = buildSim(world, {
    hullClassOf: () => "frigate", systemSecurity: () => 0.9, losses,
    hooks: { afterSimSave: (row) => { if (!crashed && row.pending && row.pending.stage === "planned") { crashed = true; throw new Error("died"); } } },
  });
  run.sim.setRiskMultiplier(100000); // the dice always loses
  run.sim.start();
  await runUntil(run, T0 + 2 * HOUR, MINUTE, () => crashed);
  const planned = simRow(world, rat).pending;
  assert.ok(planned && planned.outcome && planned.outcome.lost, "the window's dice already lost it");
  assert.equal(losses.length, 0, "nothing booked yet");
  const key = planned.key;
  const nowMs = run.clock.nowMs;
  run.sim.stop();
  // The presence reports the kill on that same window before it settles.
  const again = buildSim(world, { clock: { nowMs }, hullClassOf: () => "frigate", systemSecurity: () => 0.9, losses });
  const marked = again.sim.markHullLost(rat, { atMs: nowMs, systemID: HOME_SYSTEM_ID, shipTypeID: VENTURE });
  assert.equal(marked.success, true);
  assert.equal(simRow(world, rat).pending.outcome.lost, true, "the pending window stays lost");
  again.sim.start();
  await runUntil(again, nowMs + 2 * HOUR, MINUTE, () => losses.length > 0);
  assert.deepEqual(losses.map((loss) => loss.key), [key], "one record, the window's own key");
  assert.equal(simRow(world, rat).lastWindow.lost, true);
  assert.equal(simRow(world, rat).lastWindow.bounty, planned.outcome.bounty, "the bounty earned before the kill is kept");
  assert.equal(simRow(world, rat).lastWindow.loot, 0, "the loot goes down with the hull");
  assert.equal(simRow(world, rat).killed, null, "the marker is cleared by the settle");
  again.sim.setRiskMultiplier(0);
  await runUntil(again, again.clock.nowMs + 2 * HOUR, MINUTE);
  assert.equal(losses.length, 1, "a repeated path books nothing more");
  again.sim.stop();
});

test("73c: a kill between windows whose own roll is lost keeps the bounty that roll gives (killedWindow's lost branch)", async () => {
  const world = createWorld();
  const rat = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  const losses = [];
  const run = buildSim(world, { hullClassOf: () => "frigate", systemSecurity: () => 0.9, losses });
  run.sim.start();
  await runUntil(run, T0 + 2 * HOUR, MINUTE, () => Boolean(simRow(world, rat).lastWindow));
  const serial = simRow(world, rat).serial;
  // The killed window's own roll always loses: killedWindow must keep the
  // bounty that roll gave (its own worked share), not drop it to zero.
  run.sim.setRiskMultiplier(100000);
  run.sim.markHullLost(rat, { atMs: run.clock.nowMs, systemID: HOME_SYSTEM_ID, shipTypeID: VENTURE });
  await runUntil(run, run.clock.nowMs + 2 * HOUR, MINUTE, () => Boolean(simRow(world, rat).lastWindow && simRow(world, rat).lastWindow.lost));
  const settled = simRow(world, rat).lastWindow;
  assert.equal(settled.serial, serial, "the killed window");
  const expected = rollWindow({ activity: "ratting", hullClass: "frigate", security: 0.9, progress: 1,
    windowMs: settled.windowEndMs - settled.windowStartMs, random: createRandom(windowKey(rat, serial)), riskMultiplier: 100000 });
  assert.equal(expected.lost, true, "the window's own roll is a loss");
  assert.ok(expected.bounty > 0, "that roll's pre-kill bounty is positive");
  assert.equal(settled.bounty, expected.bounty, "the rolled lost bounty is kept, not zeroed");
  assert.deepEqual(losses.map((loss) => loss.key), [`pcs:${rat}:${serial}`], "one loss, under the window's key");
  run.sim.stop();
});

// ---- item 87 combined (fixC wings x fixB losses): the wing loss mirror ----

// fixC's A3 wing pass writes the member's wing-loss marker ({atMs, tripKey},
// playerCorpWings.onMemberLost); fixB's settle reads it, matching the member's
// own window serial out of that tripKey (flightKillOf). This row drives the
// REAL wings module over the REAL frozen foundation engine on the SAME store
// rows the simulation settles, so a shape or serial mismatch between the two
// halves shows up here: the member's mid-window kill must book exactly ONE
// loss under pcs:<member>:<serial>, and the wing must fly on with the rest.
test("item 87 combined: a wing member's hull lost mid-window books ONE loss and the wing continues", async () => {
  const world = createWorld();
  const lead = addMiner(world, 0);
  const mate = addMiner(world, 1);
  const third = addMiner(world, 2);
  const losses = [];
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  let run = null;
  const clockNow = () => (run ? run.clock.nowMs : T0);
  const journeys = {
    assign: () => ({ success: true }), divert: () => ({ success: true }),
    returnHome: () => ({ success: true }), tick: () => false,
    timing: () => ({ etaMs: MINUTE, jumps: 1, stepMs: 60_000 }),
    pathTo: (from, to) => [Number(from), Number(to)],
  };
  const engine = createCorpFlights({
    ownerPorts: {},
    createTravel: () => ({ journeys }),
    getMember: (id) => store.getMember(id),
    readRow: (id) => store.getSimulation(id),
    saveRow: (row) => store.saveSimulation(row),
    identity: {
      actorOf: (mover) => corpActorShape(store.getMember(mover && mover.characterID) || {}),
      fittedShipOf: () => null,
    },
    now: clockNow,
  });
  const wings = createCorpWings({
    engine, readRow: (id) => store.getSimulation(id), isEnabled: () => true, now: clockNow,
  });
  // The exact hook wiring.js builds the corp flight runtime with: fixB books
  // the 73c marker on the member's row, fixC takes it out of the wing.
  const lossHook = createCorpWingLossHook({
    getComposition: () => ({ wings: () => wings }),
    markHullLost: (characterID, info) => run.sim.markHullLost(characterID, info),
    hullOf: () => ({ typeID: VENTURE }),
  });
  run = buildSim(world, {
    flights: engine, flightOf: (id) => engine.get(id), flightsEnabled: () => true, losses,
  });
  run.sim.setRiskMultiplier(0);
  run.sim.start();
  await drain(run);
  const open = simRow(world, lead);
  const intent = open.flight && open.flight.windowIntent;
  assert.ok(intent && intent.planned.activity === "mining", "the window intent is saved at its start");
  assert.equal(open.serial, 1, "the window is still open");
  // The three same-role same-center pilots fly ONE wing (the real D2 planner
  // over the real foundation engine, the same objects the composition builds).
  for (const id of [lead, mate, third]) engine.ensure(store.getMember(id));
  const formed = wings.planAndForm([lead, mate, third].map((id) => ({
    characterID: id, role: "miner", centerID: HOME_STATION_ID, tripKey: `pcs:${id}:1`,
  })), { atMs: T0 });
  assert.equal(formed.success, true, "one wing forms");
  assert.deepEqual(engine.get(lead).members.map((entry) => entry.characterID), [lead, mate, third]);
  // Mid-window the member's hull dies: the production hook runs both halves.
  const killAtMs = Math.floor((intent.windowStartMs + intent.windowEndMs) / 2);
  run.clock.nowMs = killAtMs;
  lossHook(engine.get(mate), mate, killAtMs);
  assert.equal(simRow(world, mate).killed.atMs, killAtMs, "fixB: the 73c marker is on the member's sim row");
  assert.equal(engine.get(mate), null, "fixC: the lost member no longer flies");
  assert.deepEqual(engine.get(lead).members.map((entry) => entry.characterID), [lead, third],
    "fixC: the wing continues with the rest");
  const wing = wings.get(lead);
  assert.equal(wing.losses.length, 1);
  assert.equal(wing.losses[0].tripKey, `pcs:${mate}:1`, "the wing mirror keeps the member's own window key");
  // The window ends: the settle consumes the kill written through the wing
  // half and books the member's loss exactly once.
  await runUntil(run, intent.windowEndMs + MINUTE);
  const row = simRow(world, mate);
  assert.equal(row.serial, 2, "the window settled");
  assert.equal(row.lastWindow.lost, true, "the open window books the kill");
  assert.deepEqual(losses.map((loss) => loss.key), [`pcs:${mate}:1`],
    "exactly ONE loss, under the member's own window key (fixB's flightKillOf parse)");
  assert.equal(row.killed, null, "the consumed marker is cleared");
  // Nothing is booked twice, and the surviving wing is untouched by the settle.
  run.sim.setRiskMultiplier(0);
  await runUntil(run, row.lastWindow.windowEndMs + 31 * MINUTE);
  assert.equal(losses.length, 1, "a later window books no second loss for the same hull");
  assert.deepEqual(engine.get(lead).members.map((entry) => entry.characterID), [lead, third],
    "the wing still flies on with the surviving members");
  engine.stop();
  run.sim.stop();
});

// ---- item 87 P1 (lane A2): window intent + Q8 unwatched real ore + BC5 ----

// The frozen createCorpFlights surface, with the calls the simulation makes
// recorded; the mover's phase is all the modules read.
function fakeFlightDeps() {
  const movers = new Map();
  const calls = { assign: [], returnHome: [], setMember: [], beginWindow: [], endWindow: [], clearKill: [] };
  const flights = {
    get: (id) => movers.get(Number(id)) || null,
    assign(id, spec, at) { calls.assign.push({ id: Number(id), spec, at }); return { success: true }; },
    returnHome(id, ownerID, at) { calls.returnHome.push({ id: Number(id), ownerID, at }); return { success: true }; },
    setMember(id, memberID, fields) { calls.setMember.push({ id: Number(id), memberID: Number(memberID), fields }); return { success: true }; },
    registerRole() {},
  };
  const flightMiner = {
    beginWindow(request) {
      calls.beginWindow.push(request);
      const id = Number(request.member.characterID);
      if (!movers.has(id)) movers.set(id, { flightID: `corp:${id}`, characterID: id, leadCharacterID: id,
        members: [{ characterID: id, tripKey: "", killed: null }], phase: "docked" });
      movers.get(id).phase = "mission_waiting";
      return { success: true, data: { flightID: `corp:${id}`, etaMs: 6 * MINUTE } };
    },
    endWindow(characterID, at) {
      calls.endWindow.push({ characterID: Number(characterID), at });
      const mover = movers.get(Number(characterID));
      if (mover) mover.phase = "docked";
      return { success: true };
    },
    clearKill(characterID, serial) {
      calls.clearKill.push({ characterID: Number(characterID), serial: Number(serial) });
      const mover = movers.get(Number(characterID));
      const killed = mover && mover.members[0].killed;
      if (!killed || Number(killed.serial) !== Number(serial)) return { success: false };
      mover.members[0].killed = null;
      return { success: true };
    },
  };
  return { flights, flightMiner, calls, movers };
}

test("item 87: the miner's window intent is saved at its start and the settle books the frozen plan, not a new one (Q8)", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const flight = fakeFlightDeps();
  const run = buildSim(world, { flights: flight.flights, flightMiner: flight.flightMiner, flightsEnabled: () => true });
  run.sim.start();
  // The window opens at T0: the intent is taken then (the flight undocks),
  // and nothing is depleted before the window ends.
  await drain(run);
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  const opened = store.getSimulation(miner);
  assert.ok(opened.flight && opened.flight.windowIntent, "the intent is saved on the row at the window's start");
  assert.equal(opened.flight.windowIntent.serial, 1);
  assert.equal(opened.flight.windowIntent.planned.activity, "mining");
  assert.ok(opened.flight.windowIntent.planned.allocations.length > 0, "the frozen plan carries its rocks and yields");
  assert.equal(flight.calls.beginWindow.length, 1, "the miner's flight was ordered at the window's start");
  assert.equal(flight.calls.beginWindow[0].intent.planned.beltID, HOME_BELT_ID);
  assert.equal(world.transactions.size, 0, "no roid is touched before the window settles");
  assert.equal(simRow(world, miner).serial, 1, "the window is still open");
  // Move the frozen intent to the other belt: a settle that re-planned would
  // mine HOME again (it always picks the nearest belt), so this is the bite.
  opened.flight.windowIntent.planned.systemID = NEXT_SYSTEM_ID;
  opened.flight.windowIntent.planned.beltID = NEXT_BELT_ID;
  opened.flight.windowIntent.planned.allocations = opened.flight.windowIntent.planned.allocations
    .map((line, index) => ({ ...line, entityID: 500_000_000 + 101 * 1000 + (index % 20) }));
  opened.flight.windowIntent.planned.allocations = opened.flight.windowIntent.planned.allocations.filter((line) => line.requestedQuantity > 0);
  store.saveSimulation(opened);
  const homeBefore = Object.values(world.rocks[HOME_SYSTEM_ID]).reduce((sum, rock) => sum + rock.remainingQuantity, 0);
  const nextBefore = Object.values(world.rocks[NEXT_SYSTEM_ID]).reduce((sum, rock) => sum + rock.remainingQuantity, 0);
  await runUntil(run, T0 + 31 * MINUTE);
  const settled = simRow(world, miner);
  assert.equal(settled.serial, 2, "the window settled");
  assert.equal(settled.lastWindow.activity, "mining");
  const transaction = world.transactions.get(`pcs:${miner}:1`);
  assert.ok(transaction, "one roid transaction for the window");
  assert.equal(transaction.systemID, NEXT_SYSTEM_ID, "the deposit is the FROZEN intent's system");
  assert.equal(transaction.beltID, NEXT_BELT_ID, "the deposit is the FROZEN intent's belt");
  const homeAfter = Object.values(world.rocks[HOME_SYSTEM_ID]).reduce((sum, rock) => sum + rock.remainingQuantity, 0);
  const nextAfter = Object.values(world.rocks[NEXT_SYSTEM_ID]).reduce((sum, rock) => sum + rock.remainingQuantity, 0);
  assert.equal(homeAfter, homeBefore, "the belt a re-plan would have picked was not touched");
  assert.ok(nextAfter < nextBefore, "the frozen intent's belt was depleted");
  assert.equal(settled.pending, null);
  assert.ok(flight.calls.endWindow.length >= 1, "the closed window's flight was sent home");
  run.sim.stop();
});

// Lane B's role flight entry point (playerCorpRoleFlights): the simulation
// calls roleOf(member) and startForMember(member, request) at the window's
// start; the returned intent is what the settle books. The fake returns a
// well-formed intent and records every request.
function fakeRoleFlightDeps() {
  const calls = { startForMember: [] };
  const roleFlights = {
    roleOf: (member) => {
      const role = String(member && member.careerRole || "");
      return role === "combat" || role === "explorer" || role === "logistics" ? role : null;
    },
    startForMember(member, request) {
      calls.startForMember.push({ member, request });
      return {
        success: true,
        intent: {
          activity: request.activity || "ratting",
          systemID: Number(request.systemID) || 0,
          anchorID: -4_000_000_001,
          position: { x: 10, y: 20, z: 30 },
          hullTypeID: Number(request.hullTypeID) || 0,
          serial: Number(request.row && request.row.serial) || 0,
          ownerID: `corp_work:${Number(member.characterID) || 0}`,
          windowStartMs: Math.trunc(Number(request.windowStartMs) || 0),
          windowEndMs: Math.trunc(Number(request.windowEndMs) || 0),
        },
      };
    },
  };
  return { roleFlights, calls };
}

test("item 87 [87-window-start]: a role member's flight starts at the window start with the planned system", async () => {
  const world = createWorld();
  const rat = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  const flight = fakeFlightDeps();
  const role = fakeRoleFlightDeps();
  const run = buildSim(world, {
    hullClassOf: () => "frigate",
    systemSecurity: () => 0.9,
    flights: flight.flights, flightsEnabled: () => true, flightRoles: role.roleFlights,
  });
  run.sim.start();
  // The window opens at T0: the role flight is ordered then, with the system
  // the window's planner picked, and its intent is saved for the settle.
  await drain(run);
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  const opened = store.getSimulation(rat);
  assert.equal(role.calls.startForMember.length, 1, "the role flight is ordered at the window's start");
  const request = role.calls.startForMember[0].request;
  assert.equal(request.systemID, HOME_SYSTEM_ID, "it flies to the planned work system");
  assert.equal(request.windowStartMs, T0);
  assert.ok(request.windowEndMs > T0, "the request names the open window");
  assert.equal(request.hullTypeID, VENTURE, "the member's hull is handed to the flight");
  assert.ok(opened.flight && opened.flight.intent, "the returned intent is saved on row.flight at the start");
  assert.equal(opened.flight.intent.systemID, HOME_SYSTEM_ID);
  assert.equal(opened.flight.intent.serial, 1);
  assert.equal(opened.flight.windowIntent.planned.activity, "ratting", "the window plan is frozen at the start");
  assert.equal(opened.serial, 1, "the window is still open");
  assert.equal(world.journal.length, 0, "nothing is booked before the window ends");
  run.sim.stop();
});

test("item 87 [87-window-start]: the settle books the role flight's intent system, not a re-picked one", async () => {
  const world = createWorld();
  const rat = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  const flight = fakeFlightDeps();
  const role = fakeRoleFlightDeps();
  const run = buildSim(world, {
    hullClassOf: () => "frigate",
    systemSecurity: () => 0.9,
    flights: flight.flights, flightsEnabled: () => true, flightRoles: role.roleFlights,
  });
  run.sim.start();
  await drain(run);
  // The flight (or a dock/move) took the window to the other system: the
  // saved flight intent is the truth the settle books. A settle that re-picked
  // the system from the planner (home) would fail here.
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  const opened = store.getSimulation(rat);
  opened.flight.intent = { ...opened.flight.intent, systemID: NEXT_SYSTEM_ID };
  store.saveSimulation(opened);
  await runUntil(run, T0 + 31 * MINUTE);
  const row = simRow(world, rat);
  assert.equal(row.serial, 2, "the window settled");
  assert.equal(row.lastWindow.activity, "ratting");
  assert.equal(row.lastWindow.systemID, NEXT_SYSTEM_ID, "the settle books the flown intent's system, not the re-picked one");
  assert.ok(row.lastWindow.gross > 0, "the window is paid");
  run.sim.stop();
});

test("item 87 (BC5): a crash between the roid depletion and the ore record depletes and credits once", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const flight = fakeFlightDeps();
  let crashed = false;
  const crash = () => {
    if (crashed) return;
    crashed = true;
    throw new Error("process died");
  };
  const first = buildSim(world, {
    flights: flight.flights, flightMiner: flight.flightMiner,
    hooks: { afterCommit: () => crash() },
  });
  first.sim.start();
  await runUntil(first, T0 + 31 * MINUTE, MINUTE, () => crashed);
  assert.equal(crashed, true, "the crash point after the depletion was reached");
  const key = `pcs:${miner}:1`;
  const committed = world.transactions.get(key);
  assert.ok(committed, "the roid depletion committed before the crash");
  const applied = committed.results.reduce((sum, row) => sum + row.acceptedQuantity, 0);
  assert.ok(applied > 0, "rocks were depleted");
  const pendingAtCrash = simRow(world, miner).pending;
  assert.ok(pendingAtCrash && pendingAtCrash.stage === "planned", "the ore was not recorded before the crash");
  await first.sim.stop();
  // Restart: the same saved intent and the same window key drive the replay.
  const second = buildSim(world, {
    flights: flight.flights, flightMiner: flight.flightMiner,
    clock: { nowMs: first.clock.nowMs + 10 * MINUTE },
  });
  second.sim.start();
  await runUntil(second, T0 + 2 * HOUR);
  assert.ok(second.sim.stats().settledWindows >= 1);
  assert.equal(world.transactions.size, simRow(world, miner).serial - 1, "one committed transaction per settled window");
  // The crashed window's ore was credited exactly once: the hangar deposit's
  // units equal the accepted units of its one transaction.
  const deposit = world.deposits.get(`${key}:buyback`);
  assert.ok(deposit, "the window's ore reached the corp hangar once");
  const credited = deposit.reduce((sum, line) => sum + (Number(line.quantity) || 0), 0);
  assert.equal(credited, applied, "no double ore and no lost ore");
  second.sim.stop();
});

// ---- item 87 fixB: 73c/C3 (finding 3) kills on the OPEN window + F10 ----

test("73c/C3 (finding 3): a hull killed during an OPEN miner window books one loss under that window's key", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const flight = fakeFlightDeps();
  const losses = [];
  const run = buildSim(world, { flights: flight.flights, flightMiner: flight.flightMiner, flightsEnabled: () => true, losses });
  run.sim.setRiskMultiplier(0);
  run.sim.start();
  await drain(run);
  // The window is open and its intent was frozen at its start (lane A2): the
  // settle takes that intent, not a fresh plan, so the kill must be read too.
  const open = simRow(world, miner);
  const intent = open.flight && open.flight.windowIntent;
  assert.ok(intent && intent.planned.activity === "mining", "the intent is saved at the window's start");
  assert.equal(open.serial, 1, "the window is still open");
  const killAtMs = Math.floor((intent.windowStartMs + intent.windowEndMs) / 2);
  run.clock.nowMs = killAtMs;
  const marked = run.sim.markHullLost(miner, { atMs: killAtMs, systemID: HOME_SYSTEM_ID, shipTypeID: VENTURE });
  assert.equal(marked.success, true, "the presence reports the drawn hull destroyed mid-window");
  assert.equal(simRow(world, miner).killed.atMs, killAtMs, "the kill marker is on the sim row");
  // The window ends: its own settle consumes the frozen intent AND the kill.
  await runUntil(run, intent.windowEndMs + MINUTE);
  const row = simRow(world, miner);
  assert.equal(row.serial, 2, "the window settled");
  assert.equal(row.lastWindow.activity, "mining", "F8: the killed miner's window stays mining");
  assert.equal(row.lastWindow.lost, true, "the open window books the kill");
  assert.deepEqual(losses.map((loss) => loss.key), [`pcs:${miner}:1`], "one loss, under the open window's key, once");
  assert.equal(losses[0].hullItemID, undefined, "the loss names no hull item (a virtual miner hull)");
  assert.equal(row.killed, null, "the marker the settle consumed is cleared");
  // Money: a lost mining window sells nothing (only on-grid ore is kept, and
  // there is none): no income booked, and the one loss record is the only charge.
  assert.equal(row.lastWindow.gross, 0, "no ISK minted for the lost window");
  assert.equal(row.lastWindow.net, 0);
  // The next window is normal and books nothing more for this kill.
  run.sim.setRiskMultiplier(0);
  await runUntil(run, row.lastWindow.windowEndMs + 31 * MINUTE);
  assert.equal(losses.length, 1, "a later window books no second loss for the same hull");
  run.sim.stop();
});

test("73c/C3 (finding 3): a hull killed during an OPEN role window books one loss and pays only the share worked (combat)", async () => {
  const world = createWorld();
  const rat = addMiner(world, 0, { careerRole: "combat", pilot: { characterName: "Rat 0" } });
  const flight = fakeFlightDeps();
  const role = fakeRoleFlightDeps();
  const losses = [];
  const run = buildSim(world, {
    hullClassOf: () => "frigate", systemSecurity: () => 0.9,
    flights: flight.flights, flightsEnabled: () => true, flightRoles: role.roleFlights, losses,
  });
  run.sim.setRiskMultiplier(0);
  run.sim.start();
  await drain(run);
  const open = simRow(world, rat);
  const intent = open.flight && open.flight.windowIntent;
  assert.ok(intent && intent.planned.activity === "ratting", "the role window's plan is frozen at its start");
  assert.ok(open.flight.intent, "the role flight's own intent is saved for the settle");
  assert.ok(intent.planned.outcome && intent.planned.outcome.bounty > 0, "the window's roll has a bounty to share");
  const killAtMs = Math.floor((intent.windowStartMs + intent.windowEndMs) / 2);
  run.clock.nowMs = killAtMs;
  run.sim.markHullLost(rat, { atMs: killAtMs, systemID: HOME_SYSTEM_ID, shipTypeID: VENTURE });
  await runUntil(run, intent.windowEndMs + MINUTE);
  const row = simRow(world, rat);
  assert.equal(row.serial, 2, "the window settled");
  assert.equal(row.lastWindow.activity, "ratting");
  assert.equal(row.lastWindow.lost, true, "the role window books the kill it ignored before");
  assert.deepEqual(losses.map((loss) => loss.key), [`pcs:${rat}:1`], "one loss, under the open window's key, once");
  assert.equal(row.killed, null, "the consumed marker is cleared");
  // Money: only the share worked before the kill (the dice-loss rule), no
  // loot, so nothing beyond that share is minted and the loss is booked once.
  const share = (killAtMs - intent.windowStartMs) / (intent.windowEndMs - intent.windowStartMs);
  const expectedBounty = Math.round((intent.planned.outcome.bounty || 0) * share * 100) / 100;
  assert.equal(row.lastWindow.bounty, expectedBounty, "bounty only for the share worked before the kill");
  assert.equal(row.lastWindow.loot, 0, "the loot goes down with the hull");
  assert.equal(row.lastWindow.gross, expectedBounty, "the window is paid the pro-rata bounty, never the full roll");
  // The next window is normal and books nothing more for this kill.
  await runUntil(run, row.lastWindow.windowEndMs + 31 * MINUTE);
  assert.equal(losses.length, 1, "a later window books no second loss for the same hull");
  run.sim.stop();
});

test("F10/finding 5: a kill reported while the settle runs survives on the row and books on the NEXT window, once", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const flight = fakeFlightDeps();
  const losses = [];
  let fired = false;
  let simRef = null;
  const run = buildSim(world, {
    flights: flight.flights, flightMiner: flight.flightMiner, flightsEnabled: () => true, losses,
    hooks: {
      // The settle's own pending save is the await point: report a kill while
      // the settle is in flight, with a moment AFTER the window it is closing.
      afterSimSave: (row) => {
        if (fired || !simRef) return;
        if (!row || !row.pending || row.pending.stage !== "planned") return;
        fired = true;
        const atMs = Number(row.pending.windowEndMs) + 1;
        const marked = simRef.markHullLost(miner, { atMs, systemID: HOME_SYSTEM_ID, shipTypeID: VENTURE });
        assert.equal(marked.success, true, "the kill is reported mid-settle");
      },
    },
  });
  simRef = run.sim;
  run.sim.setRiskMultiplier(0);
  run.sim.start();
  await drain(run);
  const intent = simRow(world, miner).flight.windowIntent;
  await runUntil(run, intent.windowEndMs + MINUTE, MINUTE, () => Boolean(simRow(world, miner).lastWindow));
  assert.equal(fired, true, "the kill landed while the settle ran");
  const afterFirst = simRow(world, miner);
  assert.equal(afterFirst.serial, 2, "the first window settled");
  assert.equal(afterFirst.lastWindow.lost, false, "the kill after the window did not make THAT window lost");
  assert.ok(afterFirst.killed && afterFirst.killed.atMs === intent.windowEndMs + 1,
    "the marker the settle met during its await survived on the row (it was overwritten before)");
  assert.equal(losses.length, 0, "nothing is booked for the window the kill did not belong to");
  // The next window is the kill's: exactly one loss, under its own key.
  await runUntil(run, afterFirst.lastWindow.windowEndMs + 31 * MINUTE);
  const row = simRow(world, miner);
  assert.equal(row.serial, 3, "the next window settled");
  assert.deepEqual(losses.map((loss) => loss.key), [`pcs:${miner}:2`], "one loss under the NEXT window's key, once");
  assert.equal(row.killed, null, "the consumed marker is cleared by that window");
  run.sim.stop();
});

// ---- item 87 fixC2 (RV-87 re-check fixC 59/61): the wing's ONE duty site ----
// Design CORP-PRESENCE-DESIGN-20261207.md section 8a (owner ruled A3 IN): a wing
// has ONE shared duty site and its members work THAT site. These rows drive the
// REAL composition (createCorpFlightComposition) over the REAL frozen engine on
// the simulation's own rows: only the journey engine is a fake.

function buildWingSim(world, options = {}) {
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  const travel = { assign: [], divert: [], returnHome: [] };
  const clock = options.clock || { nowMs: T0 };
  const clockNow = () => clock.nowMs;
  let engine = null;
  const journeys = {
    assign(flightID, spec, at) {
      travel.assign.push({ flightID, spec: JSON.parse(JSON.stringify(spec)), at });
      const mover = engine.list().find((entry) => entry.flightID === String(flightID)) || null;
      if (!mover) return { success: false, errorMsg: "JOURNEY_FLIGHT_UNKNOWN" };
      mover.missionJourney = {
        ownerID: spec.ownerID, kind: spec.kind, destination: JSON.parse(JSON.stringify(spec.destination)),
        status: "outbound", systemIDs: [mover.currentSystemID, spec.destination.systemID], cursor: 0,
      };
      mover.nextTransitionAtMs = at + 1_000;
      return { success: true };
    },
    divert(flightID, ownerID, destination, at) {
      travel.divert.push({ flightID, ownerID, destination: JSON.parse(JSON.stringify(destination)), at });
      return { success: true };
    },
    returnHome(flightID, ownerID, at) {
      travel.returnHome.push({ flightID, ownerID, at });
      const mover = engine.list().find((entry) => entry.flightID === String(flightID)) || null;
      if (mover) { mover.phase = "mission_returning"; mover.nextTransitionAtMs = at + 1_000; }
      return { success: true };
    },
    timing: () => ({ etaMs: MINUTE, jumps: 1, stepMs: 60_000 }),
    pathTo: (from, to) => [Number(from), Number(to)],
    tick() { return false; },
  };
  engine = createCorpFlights({
    ownerPorts: {},
    createTravel: () => ({ journeys }),
    getMember: (id) => store.getMember(id),
    readRow: (id) => store.getSimulation(id),
    saveRow: (row) => store.saveSimulation(row),
    identity: {
      actorOf: (mover) => corpActorShape(store.getMember(mover && mover.characterID) || {}),
      fittedShipOf: () => null,
    },
    now: clockNow,
  });
  const composition = createCorpFlightComposition({
    store, flights: engine, log: null, now: clockNow,
    routes: createCorpRouteBook({
      getShortestPath: (from, to) => [Number(from), Number(to)],
      gateBetween: (from, to) => ({ sourceGateID: 50_000_000 + Number(from), destinationGateID: 50_000_000 + Number(to) }),
      now: clockNow,
    }),
    wingsEnabled: () => true,
    ...(options.basePlacement ? { basePlacement: options.basePlacement } : {}),
  });
  const run = buildSim(world, {
    clock,
    flights: engine,
    flightDeps: () => composition,
    flightOf: (id) => engine.get(id),
    flightsEnabled: () => true,
    ...(options.belts ? { belts: options.belts } : {}),
    ...(options.wrapIdleMining ? { wrapIdleMining: options.wrapIdleMining } : {}),
    ...(options.miningChoice ? { miningChoice: options.miningChoice } : {}),
    ...(options.goods ? { goods: options.goods } : {}),
    ...(options.hullClassOf ? { hullClassOf: options.hullClassOf, systemSecurity: options.systemSecurity || (() => 0.9) } : {}),
  });
  return { run, engine, composition, travel, clock, store };
}

test("item 87 fixC2: a riding miner depletes and credits the WING's belt, not its own (design 8a)", async () => {
  const world = createWorld();
  const WING_BELT = 40_009_002;
  // A second home-system belt: the lead's rotation pick is one belt, the
  // rider's own plan the other, so the two sites are distinguishable.
  world.rocks[HOME_SYSTEM_ID][WING_BELT] = {};
  for (let index = 0; index < 20; index += 1) {
    const entityID = 500_000_000 + 201_000 + index;
    world.rocks[HOME_SYSTEM_ID][entityID] = {
      entityID, beltID: WING_BELT, yieldTypeID: VELDSPAR, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 2_000_000,
    };
  }
  // spread = actorNumber + serial: 9_000_012 + 1 is odd -> WING_BELT;
  // 9_000_001 + 1 is even -> HOME_BELT_ID (the rider's own plan on the base).
  const lead = addMiner(world, 0, { actorNumber: 9_000_012 });
  const rider = addMiner(world, 1, { actorNumber: 9_000_001 });
  // The rider's window opens one minute after the lead's (the wing is formed
  // by its own window start), the order the production wave produces.
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  store.saveSimulation({
    characterID: rider, corporationID: CORP_ID, actorNumber: 9_000_001, serial: 1,
    settledThroughMs: T0 + MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
  });
  const belts = (systemID) => (systemID === HOME_SYSTEM_ID
    ? [{ itemID: HOME_BELT_ID }, { itemID: WING_BELT }] : []);
  const { run } = buildWingSim(world, { belts });
  run.sim.setRiskMultiplier(0);
  run.sim.start();
  await runUntil(run, T0 + 2 * MINUTE);

  const riderPlan = simRow(world, rider).flight.windowIntent.planned;
  assert.equal(riderPlan.activity, "mining");
  assert.equal(riderPlan.beltID, WING_BELT, "the riding miner's frozen plan is the wing's belt");

  const stopWhen = () => simRow(world, lead).serial >= 2 && simRow(world, rider).serial >= 2;
  await runUntil(run, T0 + 60 * MINUTE, MINUTE, stopWhen);
  const leadRow = simRow(world, lead);
  const riderRow = simRow(world, rider);
  assert.equal(leadRow.lastWindow.beltID, WING_BELT, "the lead works the wing's belt");
  assert.equal(riderRow.lastWindow.beltID, WING_BELT, "the rider BOOKS the wing's belt, not its own");
  assert.equal(riderRow.lastWindow.systemID, HOME_SYSTEM_ID);
  const riderTx = world.transactions.get(`pcs:${rider}:1`);
  assert.ok(riderTx, "the rider's window committed");
  assert.equal(riderTx.beltID, WING_BELT, "the rider DEPLETED the wing's belt");
  assert.equal(riderTx.systemID, HOME_SYSTEM_ID);
  for (const rock of Object.values(world.rocks[HOME_SYSTEM_ID])) {
    if (rock.beltID === HOME_BELT_ID) assert.equal(rock.remainingQuantity, 2_000_000, "the rider's own belt is untouched");
  }
  assert.ok(riderRow.lastWindow.ore.length > 0, "the rider is credited ore from the wing's belt");
  assert.ok(riderRow.lastWindow.net > 0, "and paid for it (Q2: pay not cut)");
  // Money unchanged: one payment, one buyback, one transaction per window.
  assertWindowsExact(world, [lead, rider]);
  run.sim.stop();
});

test("item 87 fixC2: a role wing (2 combat pilots, different planned systems) flies ONE journey and BOTH settle on the lead's site", async () => {
  const world = createWorld();
  const lead = addMiner(world, 0, { careerRole: "combat", actorNumber: 9_000_001 });
  // A different home system AND station, but the SAME corp center: only the
  // center grouping lets these two fly together (RV-87 60(b)).
  const rider = addMiner(world, 1, {
    careerRole: "combat", actorNumber: 9_000_012,
    homeSystemID: NEXT_SYSTEM_ID, homeStationID: 60_003_799,
  });
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  store.saveSimulation({
    characterID: rider, corporationID: CORP_ID, actorNumber: 9_000_012, serial: 1,
    settledThroughMs: T0 + MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
  });
  const basePlacement = { baseOf: () => ({ stationID: HOME_STATION_ID, solarSystemID: HOME_SYSTEM_ID }) };
  const { run, engine, travel } = buildWingSim(world, {
    basePlacement,
    hullClassOf: () => "frigate",
    systemSecurity: (systemID) => (Number(systemID) === HOME_SYSTEM_ID ? 0.9 : 0.5),
  });
  run.sim.setRiskMultiplier(0);
  run.sim.start();
  await runUntil(run, T0 + 2 * MINUTE);

  const leadPlan = simRow(world, lead).flight.windowIntent.planned;
  const riderPlan = simRow(world, rider).flight.windowIntent.planned;
  assert.equal(leadPlan.activity, "ratting");
  assert.equal(leadPlan.systemID, HOME_SYSTEM_ID, "the lead works its own planned system");
  assert.equal(riderPlan.activity, "ratting");
  assert.equal(riderPlan.systemID, NEXT_SYSTEM_ID, "the rider's OWN plan was the other system (its pay roll stays its own)");
  // ONE wing, ONE journey, to the LEAD's system.
  assert.equal(engine.get(lead).flightID, `corp_wing:${lead}`);
  assert.deepEqual(engine.get(lead).actorIDs, [lead, rider]);
  assert.deepEqual(travel.assign.map((entry) => entry.flightID), [`corp:${lead}`], "only the lead assigns a journey");
  assert.equal(travel.assign[0].spec.destination.systemID, HOME_SYSTEM_ID);
  const riderIntent = simRow(world, rider).flight.intent;
  assert.equal(riderIntent && riderIntent.systemID, HOME_SYSTEM_ID, "the rider's booking intent names the wing's system");

  const stopWhen = () => simRow(world, lead).serial >= 2 && simRow(world, rider).serial >= 2;
  await runUntil(run, T0 + 60 * MINUTE, MINUTE, stopWhen);
  const leadRow = simRow(world, lead);
  const riderRow = simRow(world, rider);
  assert.equal(leadRow.lastWindow.systemID, HOME_SYSTEM_ID);
  assert.equal(riderRow.lastWindow.systemID, HOME_SYSTEM_ID, "the rider SETTLES on the lead's site");
  // Q2: the pay is the member's own roll, unchanged by flying in a wing.
  assert.equal(riderRow.lastWindow.gross, riderPlan.outcome.gross, "the rider's own roll pays it (no cut)");
  assert.equal(leadRow.lastWindow.gross, leadPlan.outcome.gross);
  assert.equal(riderRow.lastWindow.lost, false, "no loss was rolled");
  run.sim.stop();
});

// ---- item 87 fixC3 (RV-87 70): a wing works its lead's ICE / GAS site too ----
// Design 8a: ice and gas wings work like ore. The forced-site path used to be
// ore-only (planForced hardcoded resourceFamily "ore" and the simulation passed
// only system/belt/jumps), so a rider silently kept its OWN ice/gas site. The
// rows run the real siteMining (plan + commit) over a fake luFleetCore.

function iceGasWorld(family) {
  const ice = family === "ice";
  const YIELD = ice ? 16265 : 25268;
  const SITE_A = ice ? "5400001200000" : "6550000120001";
  const SITE_B = ice ? "5400001200001" : "6550000120002";
  const sites = new Map([SITE_A, SITE_B].map((siteID) => [siteID, {
    siteID, systemID: HOME_SYSTEM_ID, family, active: true, name: `${family} site ${siteID}`, resourceTypeIDs: [YIELD],
  }]));
  const commits = [];
  const core = {
    sites: {
      listIceFields: (systemID) => (ice ? [...sites.values()].filter((site) => site.systemID === systemID) : []),
      listGasSites: (systemID) => (ice ? [] : [...sites.values()].filter((site) => site.systemID === systemID)),
      getSite: (siteID) => sites.get(String(siteID)) || null,
    },
    offGridMining: {
      sceneOccupied: () => false,
      buildYieldSnapshots: ({ modules, resourceFamily }) => (modules || [])
        .filter((entry) => entry.family === resourceFamily).map(() => ({ family: resourceFamily, miningAmountM3: 1000 })),
      holdCapacityM3: () => 10_000,
      listMineables: ({ siteID }) => (sites.has(String(siteID))
        ? [{ entityID: Number(String(siteID).slice(-4)) + 1, yieldTypeID: YIELD, unitVolume: ice ? 1000 : 10, remainingQuantity: 5000, yieldKind: family }]
        : []),
      runCycles: ({ mineables }) => ({
        cyclesRun: 3, stopReason: "elapsed",
        allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 3, transferredQuantity: 3,
          yieldTypeID: mineables[0].yieldTypeID, unitVolume: mineables[0].unitVolume }],
      }),
      commitBatch: (request) => {
        commits.push(JSON.parse(JSON.stringify(request)));
        return { success: true, data: { results: request.allocations.map((entry) => ({ entityID: entry.entityID, acceptedQuantity: entry.requestedQuantity })) } };
      },
    },
  };
  const siteMining = createSiteMining({
    getCore: () => core,
    systemsInRange: (home) => [{ systemID: home, jumps: 0 }],
    gasSites: () => [...sites.values()].map((site) => ({ siteID: site.siteID, systemID: site.systemID })),
  });
  const miningChoice = {
    attemptsFor: (member) => [{
      family,
      hull: { hullID: member.activeHullID, typeID: VENTURE, name: "Venture" },
      rung: { rungID: `${family}-rung`, modules: [{ typeID: 16278, quantity: 2, family }], charges: [] },
    }],
  };
  return {
    commits, SITE_A, SITE_B, YIELD,
    options: {
      wrapIdleMining: (belts) => withSiteMining(belts, siteMining),
      miningChoice,
      goods: { [YIELD]: { priceAnchor: 12, volume: ice ? 1000 : 10 } },
    },
  };
}

for (const family of ["ice", "gas"]) {
  test(`item 87 fixC3 (RV-87 70): a riding miner works and depletes the WING's ${family} site, not its own`, async () => {
    const world = createWorld();
    const g = iceGasWorld(family);
    // spread = actorNumber + serial: the odd one picks site B, the even one
    // site A, so the rider's OWN pick (A) differs from the lead's (B).
    const lead = addMiner(world, 0, { actorNumber: 9_000_012 });
    const rider = addMiner(world, 1, { actorNumber: 9_000_001 });
    const store = createPlayerCorpMemberStore({ repo: world.repo });
    store.saveSimulation({
      characterID: rider, corporationID: CORP_ID, actorNumber: 9_000_001, serial: 1,
      settledThroughMs: T0 + MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
    });
    const { run, engine } = buildWingSim(world, g.options);
    run.sim.setRiskMultiplier(0);
    run.sim.start();
    await runUntil(run, T0 + 2 * MINUTE);

    const leadPlan = simRow(world, lead).flight.windowIntent.planned;
    const riderPlan = simRow(world, rider).flight.windowIntent.planned;
    assert.equal(leadPlan.resourceFamily, family, "the lead mines the family");
    assert.equal(String(leadPlan.siteID), g.SITE_B);
    assert.equal(engine.get(lead).flightID, `corp_wing:${lead}`, "the two fly one wing");
    assert.equal(riderPlan.activity, "mining");
    assert.equal(riderPlan.resourceFamily, family);
    assert.equal(String(riderPlan.siteID), g.SITE_B, "the riding miner's frozen plan is the wing's site");

    const stopWhen = () => simRow(world, lead).serial >= 2 && simRow(world, rider).serial >= 2;
    await runUntil(run, T0 + 60 * MINUTE, MINUTE, stopWhen);
    const riderRow = simRow(world, rider);
    assert.equal(String(riderRow.lastWindow.siteID), g.SITE_B, "the rider BOOKS the wing's site");
    const riderCommits = g.commits.filter((entry) => entry.transactionID === `pcs:${rider}:1`);
    assert.equal(riderCommits.length, 1, "one depletion for the rider's window");
    assert.equal(String(riderCommits[0].siteID), g.SITE_B, "the rider DEPLETED the wing's site");
    assert.equal(riderCommits[0].systemID, HOME_SYSTEM_ID);
    assert.equal(g.commits.filter((entry) => String(entry.siteID) === g.SITE_A).length, 0, "the rider's own site is untouched");
    assert.deepEqual(riderRow.lastWindow.ore, [{ typeID: g.YIELD, quantity: 3 }], "the rider is credited the wing site's yield");
    run.sim.stop();
  });
}

// Item 87 fixR6 (FINAL-87 X1): an ORE-only rider whose wing is an ICE wing
// cannot re-plan at the wing's site. It must NOT stay in the wing flying
// somewhere it will not work and then be booked at the wing's system with its
// own belt (ENTITY_NOT_FOUND -> 0 ore, 0 pay): it leaves the wing at window
// start and flies its OWN plan solo, so the booking names where it mined.
// `leadDelayMs`: 0 = the rider's window start forms/joins the wing; > 0 = the
// rider's window starts first (solo) and the LEAD's later start forms the wing
// around it, so the rider's settle sees a wing site its own plan is not on.
for (const [label, leadDelayMs] of [["rider's start joins the wing", 0], ["the lead's later start forms the wing around a flying rider", 3 * MINUTE]]) {
  test(`item 87 fixR6 (FINAL-87 X1): an ore-only rider of an ice wing is paid for the ore it mines in its own system - ${label}`, async () => {
    let found = false;
    for (let actor = 9_000_001; actor < 9_000_120 && !found; actor += 1) {
      const world = createWorld();
      const g = iceGasWorld("ice");
      const lead = addMiner(world, 0, { actorNumber: 9_000_012 });
      const rider = addMiner(world, 1, { actorNumber: actor });
      const store = createPlayerCorpMemberStore({ repo: world.repo });
      store.saveSimulation({
        characterID: rider, corporationID: CORP_ID, actorNumber: actor, serial: 1,
        settledThroughMs: T0 + MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
      });
      if (leadDelayMs) {
        store.saveSimulation({
          characterID: lead, corporationID: CORP_ID, actorNumber: 9_000_012, serial: 1,
          settledThroughMs: T0 + leadDelayMs, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
        });
      }
      const iceAttempt = g.options.miningChoice.attemptsFor;
      const miningChoice = {
        attemptsFor: (member) => (Number(member.characterID) === lead
          ? iceAttempt(member)
          : [{ family: "ore", hull: { hullID: member.activeHullID, typeID: VENTURE, name: "Venture" }, rung: null }]),
      };
      const belts = (systemID) => (systemID === NEXT_SYSTEM_ID ? [{ itemID: NEXT_BELT_ID }] : []);
      const { run, engine } = buildWingSim(world, { ...g.options, miningChoice, belts });
      run.sim.setRiskMultiplier(0);
      run.sim.start();
      await runUntil(run, T0 + 2 * MINUTE + leadDelayMs);
      const li = simRow(world, lead).flight && simRow(world, lead).flight.windowIntent;
      const ri = simRow(world, rider).flight && simRow(world, rider).flight.windowIntent;
      if (!li || !ri || !(ri.windowEndMs < li.windowEndMs) || ri.planned.systemID !== NEXT_SYSTEM_ID) { run.sim.stop(); continue; }
      found = true;
      if (!leadDelayMs) {
        const riderFlight = engine.get(rider);
        assert.ok(!String(riderFlight.flightID).startsWith("corp_wing:"),
          "the rider that cannot work the wing's ice site leaves the wing at window start");
        assert.equal(riderFlight.missionJourney && riderFlight.missionJourney.destination.systemID, NEXT_SYSTEM_ID,
          "and flies its own plan's system");
      }
      const nextBefore = Object.values(world.rocks[NEXT_SYSTEM_ID]).reduce((sum, rock) => sum + rock.remainingQuantity, 0);
      await runUntil(run, T0 + 60 * MINUTE, MINUTE, () => simRow(world, rider).serial >= 2);
      const lw = simRow(world, rider).lastWindow || {};
      const tx = world.transactions.get(`pcs:${rider}:1`);
      const nextAfter = Object.values(world.rocks[NEXT_SYSTEM_ID]).reduce((sum, rock) => sum + rock.remainingQuantity, 0);
      assert.equal(lw.systemID, NEXT_SYSTEM_ID, "booked where its own belt is");
      assert.equal(lw.beltID, NEXT_BELT_ID, "booked on the belt it mined");
      assert.ok((lw.ore || []).length > 0 && lw.ore[0].quantity > 0, "its own-plan ore is credited (pay not cut by flying)");
      assert.ok(Number(lw.net) > 0, "and it is paid");
      assert.ok(tx && tx.results.every((entry) => entry.acceptedQuantity > 0), "the real transaction accepted the ore");
      assert.ok(nextAfter < nextBefore, "its own belt was depleted once");
      assertWindowsExact(world, [rider]);
      run.sim.stop();
    }
    assert.ok(found, "found an actor whose window ends before the lead's");
  });
}

// Item 87 fixR7 (FINAL-87-R6 N1): the lead's LATER start must not pull a flying
// SOLO rider into its wing when the rider's frozen plan is not at the lead's
// site. fixR6 X1 made the rider's BOOKING truthful (its own belt); this pins
// the HULL: the ship the snapshot shows flying (journey destination = the
// system Local lists it in) is the one its own belt is in. The wing must also
// not be formed around it (a rider the wing cannot carry is not a candidate).
// Reading the snapshot right after the lead's start is the point: reading the
// same mover object after the wing dissolved passed in the R6 repro.
test("item 87 fixR7 (FINAL-87-R6 N1): the lead's later start leaves a flying ore rider alone - its hull stays in its own belt's system", async () => {
  const leadDelayMs = 3 * MINUTE;
  let found = false;
  for (let actor = 9_000_001; actor < 9_000_120 && !found; actor += 1) {
    const world = createWorld();
    const g = iceGasWorld("ice");
    const lead = addMiner(world, 0, { actorNumber: 9_000_012 });
    const rider = addMiner(world, 1, { actorNumber: actor });
    const store = createPlayerCorpMemberStore({ repo: world.repo });
    store.saveSimulation({
      characterID: rider, corporationID: CORP_ID, actorNumber: actor, serial: 1,
      settledThroughMs: T0 + MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
    });
    store.saveSimulation({
      characterID: lead, corporationID: CORP_ID, actorNumber: 9_000_012, serial: 1,
      settledThroughMs: T0 + leadDelayMs, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
    });
    const iceAttempt = g.options.miningChoice.attemptsFor;
    const miningChoice = {
      attemptsFor: (member) => (Number(member.characterID) === lead
        ? iceAttempt(member)
        : [{ family: "ore", hull: { hullID: member.activeHullID, typeID: VENTURE, name: "Venture" }, rung: null }]),
    };
    const belts = (systemID) => (systemID === NEXT_SYSTEM_ID ? [{ itemID: NEXT_BELT_ID }] : []);
    const { run, engine } = buildWingSim(world, { ...g.options, miningChoice, belts });
    run.sim.setRiskMultiplier(0);
    run.sim.start();
    await runUntil(run, T0 + 2 * MINUTE + leadDelayMs);
    const li = simRow(world, lead).flight && simRow(world, lead).flight.windowIntent;
    const ri = simRow(world, rider).flight && simRow(world, rider).flight.windowIntent;
    if (!li || !ri || !(ri.windowEndMs < li.windowEndMs) || ri.planned.systemID !== NEXT_SYSTEM_ID) { run.sim.stop(); continue; }
    found = true;
    // SNAPSHOT of the hulls right after the lead's start (before any window ends).
    const hull = (id) => {
      const mover = engine.get(id);
      return {
        flightID: String(mover && mover.flightID || ""),
        members: mover && Array.isArray(mover.members) ? mover.members.map((entry) => entry.characterID) : [],
        destSystem: mover && mover.missionJourney ? mover.missionJourney.destination.systemID : 0,
      };
    };
    const riderHull = hull(rider);
    const leadHull = hull(lead);
    assert.equal(ri.planned.systemID, NEXT_SYSTEM_ID, "the rider's own belt is in the other system");
    assert.equal(li.planned.systemID, HOME_SYSTEM_ID, "the lead's ice site is in the home system");
    assert.ok(!riderHull.flightID.startsWith("corp_wing:"), `the rider's hull is not on the lead's wing (${JSON.stringify(riderHull)})`);
    assert.equal(riderHull.destSystem, ri.planned.systemID, "the rider's hull flies to the system of its own belt");
    assert.ok(!riderHull.members.includes(lead) && !leadHull.members.includes(rider), "no wing carries both");
    assert.equal(leadHull.destSystem, li.planned.systemID, "the lead flies its own ice site");
    // Booking unchanged (fixR6): the rider is paid for the ore of its own belt.
    await runUntil(run, T0 + 60 * MINUTE, MINUTE, () => simRow(world, rider).serial >= 2);
    const lw = simRow(world, rider).lastWindow || {};
    assert.equal(lw.systemID, NEXT_SYSTEM_ID);
    assert.equal(lw.beltID, NEXT_BELT_ID);
    assert.ok(Number(lw.net) > 0 && (lw.ore || []).length > 0, "paid for its own ore");
    assertWindowsExact(world, [rider]);
    run.sim.stop();
  }
  assert.ok(found, "found an actor whose window ends before the lead's");
});

// Mirror: a flying peer whose frozen plan IS at the lead's site still joins the
// lead's later-formed wing (the new filter drops only peers the wing's site
// cannot carry). Both pick ice site B (spread = actorNumber + serial: odd -> B).
test("item 87 fixR7 (FINAL-87-R6 N1): a flying peer whose plan is at the lead's site still joins the lead's later wing", async () => {
  const world = createWorld();
  const g = iceGasWorld("ice");
  const lead = addMiner(world, 0, { actorNumber: 9_000_012 });
  const peer = addMiner(world, 1, { actorNumber: 9_000_002 });
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  store.saveSimulation({
    characterID: peer, corporationID: CORP_ID, actorNumber: 9_000_002, serial: 1,
    settledThroughMs: T0 + MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
  });
  store.saveSimulation({
    characterID: lead, corporationID: CORP_ID, actorNumber: 9_000_012, serial: 1,
    settledThroughMs: T0 + 3 * MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
  });
  const { run, engine } = buildWingSim(world, g.options);
  run.sim.setRiskMultiplier(0);
  run.sim.start();
  await runUntil(run, T0 + 5 * MINUTE);
  const li = simRow(world, lead).flight.windowIntent;
  const pi = simRow(world, peer).flight.windowIntent;
  assert.equal(String(pi.planned.siteID), String(li.planned.siteID), "the earlier peer's own plan is the lead's site");
  assert.ok(pi.windowEndMs > T0 + 3 * MINUTE, "the peer's window was still open at the lead's start");
  assert.equal(engine.get(peer).flightID, `corp_wing:${lead}`, "the peer joins the lead's wing");
  assert.deepEqual(engine.get(lead).members.map((entry) => entry.characterID).sort(), [lead, peer].sort());
  run.sim.stop();
});

// Item 87 fixR8 (FINAL-87-R7 W): the same site test for WHOLE flying wings. An
// ore wing (two ore miners with higher ids) already flies to its belt in
// NEXT_SYSTEM when a LOWER-id ice miner's window starts later. R7 kept whole
// wings out of the filter, so the lead's formation pass re-formed the ore wing
// under the ice lead and flew both hulls to the ice site (their pay stayed on
// their own belt). The hull snapshot (flight, members, journey system AND
// anchor) is read right after the lead's start.
async function wholeWingScenario({ leadIce }) {
  let found = false;
  for (let actor = 9_000_001; actor < 9_000_150 && !found; actor += 1) {
    const world = createWorld();
    const g = iceGasWorld("ice");
    const lead = addMiner(world, 0, { actorNumber: 9_000_012 });
    const r1 = addMiner(world, 1, { actorNumber: actor });
    const r2 = addMiner(world, 2, { actorNumber: actor + 200 });
    const store = createPlayerCorpMemberStore({ repo: world.repo });
    const seed = (id, an, at) => store.saveSimulation({
      characterID: id, corporationID: CORP_ID, actorNumber: an, serial: 1,
      settledThroughMs: at, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
    });
    seed(r1, actor, T0 + MINUTE);
    seed(r2, actor + 200, T0 + 2 * MINUTE);
    seed(lead, 9_000_012, T0 + 5 * MINUTE);
    const iceAttempt = g.options.miningChoice.attemptsFor;
    const oreAttempt = (member) => [{ family: "ore", hull: { hullID: member.activeHullID, typeID: VENTURE, name: "Venture" }, rung: null }];
    const miningChoice = {
      attemptsFor: (member) => (Number(member.characterID) === lead && leadIce ? iceAttempt(member) : oreAttempt(member)),
    };
    const belts = (systemID) => (systemID === NEXT_SYSTEM_ID ? [{ itemID: NEXT_BELT_ID }] : []);
    const { run, engine } = buildWingSim(world, { ...g.options, miningChoice, belts });
    run.sim.setRiskMultiplier(0);
    run.sim.start();
    await runUntil(run, T0 + 4 * MINUTE);
    const before = { r1: engine.get(r1) && engine.get(r1).flightID, r2: engine.get(r2) && engine.get(r2).flightID };
    const i1 = simRow(world, r1).flight && simRow(world, r1).flight.windowIntent;
    const i2 = simRow(world, r2).flight && simRow(world, r2).flight.windowIntent;
    if (!i1 || !i2 || i1.planned.systemID !== NEXT_SYSTEM_ID || i2.planned.systemID !== NEXT_SYSTEM_ID ||
        before.r1 !== `corp_wing:${r1}` || before.r2 !== `corp_wing:${r1}` ||
        !(i1.windowEndMs > T0 + 8 * MINUTE && i2.windowEndMs > T0 + 8 * MINUTE)) { run.sim.stop(); continue; }
    await runUntil(run, T0 + 7 * MINUTE);
    const li = simRow(world, lead).flight && simRow(world, lead).flight.windowIntent;
    if (!li || !(li.windowStartMs > i2.windowStartMs) || (leadIce && li.planned.systemID !== HOME_SYSTEM_ID)) { run.sim.stop(); continue; }
    found = true;
    const hull = (id) => {
      const mover = engine.get(id);
      const dest = mover && mover.missionJourney ? mover.missionJourney.destination : {};
      return {
        flightID: String(mover && mover.flightID || ""),
        members: mover && Array.isArray(mover.members) ? mover.members.map((entry) => entry.characterID).sort() : [],
        system: dest.systemID, anchor: dest.anchorID,
      };
    };
    const snap = { lead: hull(lead), r1: hull(r1), r2: hull(r2) };
    const anchorOf = (planned) => Number(planned.siteID || planned.beltID);
    await runUntil(run, T0 + 60 * MINUTE, MINUTE, () => simRow(world, r1).serial >= 2);
    const lw = simRow(world, r1).lastWindow || {};
    run.sim.stop();
    return { snap, i1, i2, li, lw, lead, r1, r2, anchorOf, world };
  }
  assert.ok(found, "INCONCLUSIVE: setup (ore wing flying before the lower-id lead starts) not reached");
  return null;
}

test("item 87 fixR8 (FINAL-87-R7 W): a lower-id ICE lead's later start leaves a whole flying ORE wing alone - hulls stay in their own belt's system and anchor", async () => {
  const { snap, i1, i2, li, lw, lead, r1, r2, anchorOf, world } = await wholeWingScenario({ leadIce: true });
  assert.equal(i1.planned.systemID, NEXT_SYSTEM_ID, "the wing's own belt is in the other system");
  assert.equal(li.planned.systemID, HOME_SYSTEM_ID, "the lead's ice site is in the home system");
  for (const [name, h, i] of [["r1", snap.r1, i1], ["r2", snap.r2, i2]]) {
    assert.equal(h.flightID, `corp_wing:${r1}`, `${name} stays on the ore wing (${JSON.stringify(h)})`);
    assert.deepEqual(h.members, [r1, r2].sort(), `${name}: the wing is not re-formed around the lead`);
    assert.equal(h.system, i.planned.systemID, `${name}'s hull flies to the system of its own belt`);
    assert.equal(h.anchor, anchorOf(i.planned), `${name}'s hull flies to its own belt`);
  }
  assert.equal(snap.lead.system, li.planned.systemID, "the lead flies its own ice site");
  assert.equal(snap.lead.anchor, anchorOf(li.planned));
  assert.ok(!snap.lead.members.includes(r1) && !snap.lead.members.includes(r2), "no wing carries the lead and the ore miners");
  // Booking unchanged: paid for the ore of its own belt.
  assert.equal(lw.systemID, NEXT_SYSTEM_ID);
  assert.equal(lw.beltID, NEXT_BELT_ID);
  assert.ok(Number(lw.net) > 0 && (lw.ore || []).length > 0, "paid for its own ore");
  assertWindowsExact(world, [r1]);
});

// Mirror: the lead mines the SAME belt (all three ore miners): the lead's later
// start still forms one wing of three (the filter drops only what the lead's
// site cannot carry).
test("item 87 fixR8 (FINAL-87-R7 W): a lower-id lead at the SAME belt still takes the flying ore wing into one wing", async () => {
  const { snap, i1, li, lead, r1, r2, anchorOf } = await wholeWingScenario({ leadIce: false });
  assert.equal(String(li.planned.beltID), String(i1.planned.beltID), "the lead's belt is the wing's belt");
  for (const [name, h] of [["lead", snap.lead], ["r1", snap.r1], ["r2", snap.r2]]) {
    assert.equal(h.flightID, `corp_wing:${lead}`, `${name} is on the lead's wing`);
    assert.deepEqual(h.members, [lead, r1, r2].sort());
    assert.equal(h.system, NEXT_SYSTEM_ID);
    assert.equal(h.anchor, anchorOf(li.planned));
  }
});

// M2: a flying SOLO ice miner in the lead's SYSTEM but on the OTHER ice site is
// not pulled to the lead's site (a system-only compare joins them: the rider's
// hull would sit on another grid than its booking).
test("item 87 fixR8 (FINAL-87-R6 M2): a flying ice rider in the lead's system but on the other site stays on its own site", async () => {
  const world = createWorld();
  const g = iceGasWorld("ice");
  const lead = addMiner(world, 0, { actorNumber: 9_000_012 });
  const rider = addMiner(world, 1, { actorNumber: 9_000_001 });
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  store.saveSimulation({
    characterID: rider, corporationID: CORP_ID, actorNumber: 9_000_001, serial: 1,
    settledThroughMs: T0 + MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
  });
  store.saveSimulation({
    characterID: lead, corporationID: CORP_ID, actorNumber: 9_000_012, serial: 1,
    settledThroughMs: T0 + 3 * MINUTE, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null, createdAtMs: T0,
  });
  const { run, engine } = buildWingSim(world, g.options);
  run.sim.setRiskMultiplier(0);
  run.sim.start();
  await runUntil(run, T0 + 5 * MINUTE);
  const li = simRow(world, lead).flight.windowIntent;
  const ri = simRow(world, rider).flight.windowIntent;
  assert.equal(ri.planned.systemID, li.planned.systemID, "same system");
  assert.notEqual(String(ri.planned.siteID), String(li.planned.siteID), "other ice site");
  assert.ok(ri.windowEndMs > T0 + 3 * MINUTE, "the rider's window was still open at the lead's start");
  const riderMover = engine.get(rider);
  const leadMover = engine.get(lead);
  assert.equal(riderMover.flightID, `corp:${rider}`, "the rider is not on the lead's wing");
  assert.notEqual(riderMover, leadMover);
  assert.equal(String(riderMover.missionJourney.destination.anchorID), String(ri.planned.siteID), "its hull flies to its own site");
  assert.equal(String(leadMover.missionJourney.destination.anchorID), String(li.planned.siteID));
  run.sim.stop();
});

// Item 87 fixR13b: after a ship LOSS a member takes its next task only once it has a ship again. The shared release
// (playerCorpLossRelease.js) frees the old tasks; this row pins the other half - the sim opens no window for a member
// whose pod is flying home or that has no ship, and works again the moment the refit gives it one.
test("R73 (fixR13b) resume after refit: a podded member and a ship-less member open no work; once refit into a new ship it works again", async () => {
  const world = createWorld();
  const store = createPlayerCorpMemberStore({ repo: world.repo });
  const miner = addMiner(world, 0);
  const ship = { hullID: `${miner}-2`, typeID: VENTURE, name: "Venture", source: "purchased" };
  const lastActivity = () => (simRow(world, miner).lastWindow || {}).activity;
  const run = buildSim(world, {});
  // (a) the pod is flying home: even holding a hull it takes no task (the movement gate).
  assert.equal(store.saveMember({ ...store.getMember(miner), hangar: [ship], activeHullID: ship.hullID,
    movement: { kind: "podded", fromSystemID: HOME_SYSTEM_ID, toStationID: HOME_STATION_ID, toSystemID: HOME_SYSTEM_ID, startedAtMs: T0, arrivesAtMs: T0 + 9 * HOUR } }).success, true);
  run.sim.start();
  await runUntil(run, T0 + 3 * HOUR, MINUTE);
  assert.ok(simRow(world, miner).lastWindow, "its windows still close (as empty ones)");
  assert.equal(lastActivity(), "none", "(a) no work while the pod flies home");
  assert.match(simRow(world, miner).lastWindow.note || "", /pod home/);
  // (b) the pod landed but the refit has not given it a ship yet (the hull gate).
  assert.equal(store.saveMember({ ...store.getMember(miner), movement: null, hangar: [], activeHullID: null }).success, true);
  await runUntil(run, run.clock.nowMs + 3 * HOUR, MINUTE);
  assert.equal(lastActivity(), "none", "(b) no work before the refit gives it a ship");
  assert.match(simRow(world, miner).lastWindow.note || "", /no ship/);
  // (c) refit: what setActiveHull writes.
  assert.equal(store.saveMember({ ...store.getMember(miner), hangar: [ship], activeHullID: ship.hullID }).success, true);
  await runUntil(run, run.clock.nowMs + 3 * HOUR, MINUTE, () => lastActivity() === "mining");
  assert.equal(lastActivity(), "mining", "(c) after the refit the member works (mining) again");
  run.sim.stop();
});

// ---- the member wallet cap (playerCorpWalletCap): the buyback asks the pay gate once, when the window is priced ----

// A gate that answers per member, and counts the asks.
function capGate(answers) {
  const asks = [];
  return {
    asks,
    check(characterID, corporationID) {
      asks.push([characterID, corporationID]);
      const why = answers(characterID);
      return { pay: why === "under" || why === "nocap", why, cap: 1000, balance: why === "cap" ? 5000 : 10, atMs: T0 };
    },
  };
}

test("wallet cap: a miner at its cap is paid nothing for its buyback; the ore is stocked unpaid in the corp hangar", async () => {
  const world = createWorld();
  const capped = addMiner(world, 0);
  const under = addMiner(world, 1);
  const gate = capGate((id) => (id === capped ? "cap" : "under"));
  const run = buildSim(world, { payGate: gate, durable: () => ({ success: true, durable: true }) });
  run.sim.start();
  await runUntil(run, T0 + 61 * MINUTE);
  const keptWindows = simRow(world, capped).serial - 1;
  assert.ok(keptWindows >= 1, "the capped miner closed windows");
  assert.equal(run.wallets.getBalance(capped), 0, "nothing paid to the capped miner");
  assert.ok(run.wallets.getBalance(under) > 0, "the miner under its cap is paid");
  assert.equal(world.buybackCalls.filter((id) => id.startsWith(`pcs:${capped}:`)).length, 0, "no corp debit for the capped miner");
  const keptDeposits = [...world.deposits.keys()].filter((key) => key.includes(String(capped)));
  assert.equal(keptDeposits.length, keptWindows, "its ore went to the corp hangar, once per window");
  const last = simRow(world, capped).lastWindow;
  assert.equal(last.buyback.kept, "cap");
  assert.equal(last.net, 0);
  assert.equal(last.activity, "mining", "no buyback sale recorded");
  assert.equal(gate.asks.filter(([id]) => id === capped).length, keptWindows, "asked once per window");
  run.sim.stop();
});

test("wallet cap: a decided buyback waits for the fence, and a restart keeps the saved decision", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const fence = { pending: true };
  const gate = capGate(() => "under");
  const durable = () => (fence.pending ? { success: true, pending: true } : { success: true, durable: true });
  const first = buildSim(world, { payGate: gate, durable });
  first.sim.start();
  await runUntil(first, T0 + 30 * MINUTE, MINUTE, () => gate.asks.length >= 1 && simRow(world, miner).pending?.stage === "priced");
  first.sim.stop();
  const priced = simRow(world, miner).pending;
  assert.ok(priced && priced.buyback && priced.buyback.walletCap, "the decision is saved with the buyback");
  assert.equal(world.buybackCalls.length, 0, "no debit while the decision is not on disk");
  // Restart: the member is at its cap now, but the saved decision stands and is not asked again.
  fence.pending = false;
  const atCap = capGate(() => "cap");
  const second = buildSim(world, { payGate: atCap, durable, clock: first.clock });
  second.sim.start();
  await drain(second);
  assert.equal(world.buybackCalls[0], `${priced.key}:buyback`, "the saved decision paid after the restart");
  assert.equal(atCap.asks.filter(([id]) => id === miner).length, 0, "the saved window is not asked again");
  second.sim.stop();
});

// ---- rally batch 2a r2 (G1-1): the op call stops a flying mining window NOW, ore booked once ----

const sumOreUnits = (world) => [...world.transactions.values()].reduce((sum, tx) => sum + tx.results.reduce((s, r) => s + r.acceptedQuantity, 0), 0);

test("rally b2a G1-1: an op call mid-window cuts the OPEN flying window at once, pro rata, and books its ore exactly once", async () => {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const flight = fakeFlightDeps();
  const run = buildSim(world, { flights: flight.flights, flightMiner: flight.flightMiner, flightsEnabled: () => true });
  run.sim.start();
  await drain(run);
  const opened = simRow(world, miner);
  const intent = opened.flight.windowIntent;
  assert.ok(intent && intent.planned.activity === "mining", "a mining window is open");
  const fullMs = intent.windowEndMs - intent.windowStartMs;
  assert.equal(world.transactions.size, 0);
  const callAt = T0 + 5 * MINUTE;
  assert.ok(callAt < intent.windowEndMs - 3 * MINUTE);
  run.clock.nowMs = callAt;
  const described = run.sim.describeMemberWindow(miner, callAt);
  assert.equal(described.inProgress, null, "an open window is not a settle in progress");
  const begun = run.sim.beginOp(miner, OP_ID, callAt);
  assert.equal(begun.data.cutAtMs, callAt, "the cut is the call, not the window's end");
  await drain(run);
  const row = simRow(world, miner);
  assert.equal(row.serial, 2, "the window settled at the call");
  assert.equal(row.pending, null);
  assert.equal(row.lastWindow.windowEndMs, callAt);
  assert.equal(row.lastWindow.cutByOp, OP_ID);
  assert.ok(row.lastWindow.gross > 0);
  assert.equal(world.transactions.size, 1, "one roid transaction for the cut window");
  const units = sumOreUnits(world);
  const full = (await (async () => {
    const w2 = createWorld();
    const m2 = addMiner(w2, 0);
    const f2 = fakeFlightDeps();
    const r2 = buildSim(w2, { flights: f2.flights, flightMiner: f2.flightMiner, flightsEnabled: () => true });
    r2.sim.start();
    await runUntil(r2, T0 + 31 * MINUTE);
    r2.sim.stop();
    return { units: sumOreUnits(w2), m2 };
  })()).units;
  assert.ok(units > 0 && units < full, `pro rata: ${units} < full window ${full}`);
  assert.ok(flight.calls.endWindow.length >= 1, "the cut window's flight left its work point");
  // no second booking later
  await runUntil(run, T0 + 3 * HOUR);
  assert.equal(world.transactions.size, 1, "no second window, no second booking while held");
  assert.equal(simRow(world, miner).serial, 2);
  void fullMs;
  run.sim.stop();
});

async function openFlyingWindow() {
  const world = createWorld();
  const miner = addMiner(world, 0);
  const flight = fakeFlightDeps();
  const run = buildSim(world, { flights: flight.flights, flightMiner: flight.flightMiner, flightsEnabled: () => true });
  run.sim.start();
  await drain(run);
  const intent = simRow(world, miner).flight.windowIntent;
  return { world, miner, flight, run, intent };
}

test("rally b2a G1-1: a call in the LAST tick of the window books it once (no second booking, no loss)", async () => {
  const { world, miner, run, intent } = await openFlyingWindow();
  const callAt = intent.windowEndMs - 1000;
  run.clock.nowMs = callAt;
  const begun = run.sim.beginOp(miner, OP_ID, callAt);
  assert.equal(begun.success, true);
  assert.equal(begun.data.cutAtMs, callAt);
  await drain(run);
  await runUntil(run, T0 + 3 * HOUR);
  const row = simRow(world, miner);
  assert.equal(row.serial, 2, "settled exactly once");
  assert.equal(row.lastWindow.windowEndMs, callAt);
  assert.equal(world.transactions.size, 1, "one roid transaction");
  assert.equal(world.buybackCalls.length, 1, "the buyback paid once");
  assert.ok(sumOreUnits(world) > 0);
  run.sim.stop();
});

test("rally b2a G1-1: a restart between the call and its settle books the cut window once", async () => {
  const { world, miner, run, intent } = await openFlyingWindow();
  const callAt = T0 + 8 * MINUTE;
  assert.ok(callAt < intent.windowEndMs);
  run.clock.nowMs = callAt;
  assert.equal(run.sim.beginOp(miner, OP_ID, callAt).success, true);
  run.sim.stop(); // dies before any pass settles the cut
  assert.equal(simRow(world, miner).serial, 1, "not settled yet");
  assert.equal(world.transactions.size, 0);
  const second = buildSim(world, { clock: run.clock, flights: fakeFlightDeps().flights, flightMiner: fakeFlightDeps().flightMiner, flightsEnabled: () => true });
  second.sim.start();
  await drain(second);
  await runUntil(second, T0 + 3 * HOUR);
  const row = simRow(world, miner);
  assert.equal(row.serial, 2);
  assert.equal(row.lastWindow.windowEndMs, callAt, "the cut stands after the restart");
  assert.equal(world.transactions.size, 1);
  assert.equal(world.buybackCalls.length, 1);
  second.sim.stop();
});
