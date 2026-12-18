"use strict";

// Phantom NPC buy orders, on the secondary-service seam (plan: internal-docs/PLAN-phantom-buy-orders-20261107.md
// section 0).
//
// System-funded standing bids at a random, changing set of NPC stations. A player who sells into one is
// paid by the system (ISK created, item destroyed). Each station re-rolls every 24-48 h; per-order,
// per-station, per-player and world ISK caps bound the tap (see budgets.js, policy.js).
//
// **On by default since bundle 26.** `xeve.phantomBids.phantomBidsEnabled` (EVEJS_PHANTOM_BIDS=0 turns it
// off for one run). Turning it off while bids exist holds every phantom row at once (kill switch). An old market daemon without the
// phantom RPCs switches the service off with one log line.
//
// The market rows live in the market daemon (source = phantom); this service keeps only small cycle and
// counter records in the phantomBidState table and rebuilds any cycle exactly from salt + station + cycle.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const config = require(path.join(__dirname, "../../config"));
const log = require(path.join(__dirname, "../../utils/logger"));

const { policyFromConfig } = require("./policy");
const { createPhantomState } = require("./state");
const { createBudgetLedger } = require("./budgets");
const { createScheduler } = require("./scheduler");
const { loadUniverse } = require("./universe");
const { buildMarketSet } = require("./marketSet");
const { buildPhantomBlock } = require("./snapshot");
const saleHook = require("./saleHook");

const TABLE = "phantomBidState";
// World time is the Living Universe clock's, as for the economy: wall time on a played world, movable on an
// e2e-marked test world, so a test can run a day of cycles and a UTC rollover without waiting.
const simNow = () => engine.livingSimClock.simNow();
const UNIVERSE_FILE = path.join(__dirname, "phantomBidUniverse.json");

let service = null;
let timer = null;
let ticking = false;

// Always started (where this process may own the table): an OFF feature must still look once for
// phantom rows left on the market and hold them (kill switch), which needs one read-only daemon call.
function isEnabled() {
  return engine.gameStore.mayMutateTable(TABLE);
}

// b25 (R4 open point 5): true once the store's shutdown has begun; it refuses every write from then on.
function storeClosing() {
  try {
    return engine.gameStore.isShutdownInProgress() === true;
  } catch (error) {
    return false;
  }
}

function isFeatureOn() {
  return config.phantomBidsEnabled === true;
}

// The ownership-checked tableRepository behind the small store surface state.js expects.
function createTableAdapter(repo = engine.tableRepository.createTableRepository("service:phantomBids", { strict: true })) {
  let ensured = false;
  const ensure = () => {
    if (!ensured) {
      repo.ensureTable(TABLE);
      ensured = true;
    }
  };
  const ok = (result) => (result && result.success === true ? { success: true } : { success: false, errorMsg: String(result && result.errorMsg || "WRITE_FAILED") });
  return {
    read(group) {
      ensure();
      const result = repo.read(TABLE, `/${group}`);
      return result && result.success && result.data && typeof result.data === "object" ? result.data : {};
    },
    writeRow(group, key, value) {
      ensure();
      return ok(repo.write(TABLE, `/${group}/${key}`, value));
    },
    removeRow(group, key) {
      ensure();
      const result = repo.remove(TABLE, `/${group}/${key}`);
      return Boolean(result && (result.success === true || result.errorMsg === "ENTRY_NOT_FOUND"));
    },
    writeGroup(group, value) {
      ensure();
      return ok(repo.write(TABLE, `/${group}`, value));
    },
  };
}

// m3 per unit for items whose file entry carries no volume (row quantity is also bounded by volume).
function volumeOf(typeID) {
  try {
    return Number(engine.itemTypeRegistry.resolveItemByTypeID(typeID)?.volume) || 0;
  } catch (error) {
    return 0;
  }
}

function listNpcStations() {
  return engine.worldData.getStations().map((station) => ({
    stationID: Number(station.stationID),
    solarSystemID: Number(station.solarSystemID),
    regionID: Number(station.regionID),
    security: Number(station.security),
  }));
}

function listHubStationIDs() {
  try {
    return new Set(engine.livingEconomyCatalog.STATIONS
      .filter((station) => station.hubTier === "regional").map((station) => Number(station.stationID)));
  } catch (error) {
    return new Set();
  }
}

function build(options = {}) {
  const policy = options.policy || policyFromConfig(config);
  const state = createPhantomState({ repo: options.repo || createTableAdapter() });
  const ledger = createBudgetLedger({ policy, state });
  let universe = options.universe || null;
  if (!universe) {
    try {
      universe = loadUniverse(UNIVERSE_FILE, { volumeOf });
    } catch (error) {
      universe = null;
      if (policy.enabled) {
        log.err(`[PhantomBids] bid universe unavailable (${error.message}); phantom bids stay idle`);
      }
    }
  }
  const daemon = options.daemon || engine.marketDaemonClient.marketDaemonClient || engine.marketDaemonClient;
  const stations = options.stations || (universe ? listNpcStations() : []);
  const blockedReason = policy.enabled && !universe
    ? `the bid universe file (${path.basename(UNIVERSE_FILE)}) is missing or invalid` : null;
  const ores = (systemID) => {
    try {
      return engine.miningResourceIntelligence.getDefaultResourceIntelligenceService().asteroidTypesForSystem(systemID);
    } catch (error) {
      return [];
    }
  };
  const localCache = new Map();
  const hubStationIDs = options.hubStationIDs || listHubStationIDs();
  // The fixed market set: computed once here (O(stations)), held in memory, never recomputed per tick.
  if (policy.enabled) for (const warning of policy.configWarnings) log.warn(`[PhantomBids] ${warning}`);
  // One station per solar system (owner order 26/28 Nov): only each system's main station can be a member.
  const mainStation = options.isMainStation || require("../factionMarkets/mainStation").isMainStation;
  const mainStations = stations.filter((station) => mainStation(station.stationID));
  const marketSet = policy.concentrated && policy.enabled && mainStations.length > 0
    ? buildMarketSet({ stations: mainStations, hubStationIDs, config: policy.marketSet }) : null;
  const scheduler = createScheduler({
    policy, state, ledger, daemon, log, marketSet, isMainStation: mainStation,
    universe: universe || { ranges: [], rangeByID: new Map(), summary: {} },
    stations,
    hubStationIDs,
    localRangeIDsFor: (station) => {
      let local = localCache.get(station.solarSystemID);
      if (!local) {
        local = universe ? universe.localRangeIDs(ores(station.solarSystemID)) : new Set();
        localCache.set(station.solarSystemID, local);
      }
      return local;
    },
    blockedReason,
    isClosing: options.isClosing || storeClosing,
    ...(options.sleep ? { sleep: options.sleep } : {}),
    startGate: options.startGate || (() => {
      try {
        return engine.livingEconomyRuntime.isStarterSeedCleanupSettled() === true;
      } catch (error) {
        return true;
      }
    }),
  });
  return { policy, state, ledger, scheduler, universe, daemon };
}

async function runTick(closing = storeClosing) {
  if (ticking || !service) return;
  // b25: no tick starts once the store is closing.
  if (closing()) return;
  ticking = true;
  try {
    await service.scheduler.tick(simNow());
  } catch (error) {
    reportTickError(error, closing());
  } finally {
    ticking = false;
  }
}

// b25: a tick the store's shutdown cut short (a write refused after an answered market call) is a stop, not a
// fault: one INFO line per process, no ERROR. What the market took is recovered by the next start's reconciliation
// (cycle ids are idempotent), exactly as after a kill -9 at that point. Any other failure stays an ERROR.
let closingStopLogged = false;
function reportTickError(error, closing) {
  const message = String(error && error.message || error);
  if (closing) {
    if (!closingStopLogged) {
      closingStopLogged = true;
      log.info(`[PhantomBids] tick stopped by the shutdown (${message}); the next start reconciles with the market`);
    }
    return "closing";
  }
  log.err(`[PhantomBids] tick failed: ${message}`);
  return "error";
}

// The loader starts a service without awaiting it, so a failure here is logged, never unhandled.
function exec() {
  start().catch((error) => log.err(`[PhantomBids] failed to start: ${String(error && error.message || error)}`));
}

async function start() {
  if (!isEnabled()) return;
  if (!isFeatureOn()) {
    await startOffCheck();
    return;
  }
  service = build();
  // One station per solar system: the one-time seed move runs before the first roll (idempotent, shared with the economy
  // pulse stage). A failure is logged by the mover and never stops the service.
  if (service.policy.enabled) {
    try {
      await require("../factionMarkets/mainStationMove").runShared({ call: (method, params) => service.daemon.call(method, params), nowMs: simNow(), log });
    } catch (error) {
      log.warn(`[MarketOneStation] move at phantom start failed: ${String(error && error.message || error)}`);
    }
  }
  await service.scheduler.initialize(simNow());
  if (service.policy.enabled && service.universe) {
    // Only a running service may take sales into phantom bids; everything else fails closed.
    saleHook.setActive({ ledger: service.ledger, scheduler: service.scheduler, policy: service.policy, universe: service.universe, now: simNow });
  }
  if (service.policy.enabled && service.policy.follow && service.policy.follow.enabled) {
    // b23 C2: every committed player/faction order write reaches the price-follow queue (memory only).
    const scheduler = service.scheduler;
    engine.marketDaemonClient.setOrderWriteObserver((method, params, result) => scheduler.noteOrderWrite(method, params, result));
  }
  // b23 L3: a slow run is named in the [TickGap] line (utils/mainThreadBlockLedger.wrapTimer).
  // runTick is async: the part before its first await is what is measured.
  timer = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("phantomBids.tick", () => { void runTick(); }), service.policy.tickMs);
  if (typeof timer.unref === "function") timer.unref();
  log.info(`[PhantomBids] ${service.policy.enabled ? "running" : "off (kill switch pending)"}`);
}

// Feature OFF: no universe, no station list, no sales. One probe of the daemon (retried until it
// answers) that holds any phantom rows still on the market; then the timer stops itself.
async function startOffCheck() {
  service = build({ stations: [], hubStationIDs: new Set(), universe: { ranges: [], rangeByID: new Map(), summary: {}, localRangeIDs: () => new Set() } });
  await service.scheduler.initialize(simNow());
  await service.scheduler.tick(simNow());
  if (service.scheduler.isSettled()) return;
  timer = setInterval(() => {
    void runTick().then(() => {
      if (service && service.scheduler.isSettled() && timer) {
        clearInterval(timer);
        timer = null;
      }
    });
  }, 30_000);
  if (typeof timer.unref === "function") timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  saleHook.setActive(null);
  try { engine.marketDaemonClient.setOrderWriteObserver(null); } catch (error) { /* an engine without the hook */ }
  service = null;
}

// The Monitor block; null when the service never started (feature off and unused).
function getBlock(nowMs = simNow()) {
  if (!service) return null;
  const block = buildPhantomBlock({ scheduler: service.scheduler, ledger: service.ledger, state: service.state,
    policy: service.policy, universe: service.universe, nowMs, serviceRunning: timer !== null });
  // Names for the panel: a handful of rows, read once per cached Monitor answer.
  const stationName = (stationID) => {
    try { return engine.worldData.getStationByID(stationID)?.stationName || null; } catch (error) { return null; }
  };
  const typeName = (typeID) => {
    try { return engine.itemTypeRegistry.resolveItemByTypeID(typeID)?.name || null; } catch (error) { return null; }
  };
  block.nextRolls = block.nextRolls.map((row) => ({ ...row, name: stationName(row.stationID) }));
  block.budget.topStations = block.budget.topStations.map((row) => ({ ...row, name: stationName(row.stationID) }));
  block.budget.topItems = block.budget.topItems.map((row) => ({ ...row, name: typeName(row.typeID) }));
  return block;
}

module.exports = {
  get enabled() {
    return isEnabled();
  },
  serviceName: "phantomBids",
  exec,
  // b25: for tests (the shutdown guard of the timer tick).
  _test: { runTick, reportTickError, setService(value) { service = value; }, storeClosing },
  stop,
  getBlock,
  _testing: { build, start, createTableAdapter, runTick, isEnabled, UNIVERSE_FILE },
};
