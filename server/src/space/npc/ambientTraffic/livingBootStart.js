"use strict";

// b29 perf gate A (owner-approved 20 Nov 2026 15:15): start the Living Universe population BEFORE the game
// listener opens. network/tcp/index.js chains server.listen on beforeListen() (its one anchored line).
//
// WHY. A start-up (a new world, a restart, a resize) is 4-11 s of work, and its largest single units -- the
// reconcile plan, corporation stock, industry access, the durable fences -- run 0.5-3 s each. Spread over the
// first passes (L15) they still land in the ticks players and the health check see, and a restart runs the
// reconcile path every time. Here they run while nobody can be connected: the listener opens once the
// population is up, so the first tick already has it. The cost is that logins open that much later.
//
// SAME START-UP, SAME SLICES. The runtime's own start-up is driven slice by slice (livingUniverseGenesisSliceMs,
// the not-ready throw between units, L15) with a turn of the event loop between slices, as a sliced pass gives
// it. So the garbage check between slices (genesisGarbageCheck) and the BootGc collection at the end still run,
// and the memory peak is the sliced one, not the one-call one. Ticking has not started, so no pass interleaves.
// Logins open once initialize() has returned, i.e. after completeStartup and all of its durable fences (F1).
//
// THEN THE BOOT SAVES SETTLE. The start-up leaves a large write batch with the persistence worker; the first
// pass's synchronous checkpoint used to wait behind it (1,673 ms in the 10k proof, the ice expedition stage).
// So the listener also waits, without blocking the event loop, until the LU state and stock tables are
// written (gameStore.waitForTableFlush), at most SETTLE_MAX_MS.
//
// ANYTHING ELSE IS RETRIED AS A PASS WOULD, THEN FALLS BACK. Any other throw (a pending start-up such as
// LIVING_UNIVERSE_STARTUP_*_PENDING behind the persistence worker, or an error) is retried a second later, as the
// next pass would, at most RETRIES times in a row. A start-up that is not up after MAXIMUM_MS of wall time
// stops too. Either way it is logged and the listener opens anyway, and the first sliced pass resumes the
// start-up from where it stopped, as it always has. beforeListen() never rejects.
//
// SLOW IS NOT FAILED. A start-up stopped by the time cap, or boot saves still writing, is not known yet: the outcome says
// `slow` and carries whenUp(), which the update's readiness check (_secondary/luUpdateGuard.js) waits on. Any other give-up
// stays a failed start-up.
//
// Off: Living Universe gated off, a process that does not own the simulation, or
// EVEJS_LIVING_UNIVERSE_BOOT_START=0 (a run that compares against the in-tick start).
//
// REAL TIME ONLY: the clock below measures this boot step's own slices and caps, never world time.

const path = require("path");
const { performance } = require("perf_hooks");

// More slices than any start-up has units: a guard against a runtime that stops making progress, never a limit.
const MAXIMUM_SLICES = 10_000;
// Wall-time cap on the start-up before logins (R7): a 20k new world is ~25 s; past this the passes take over.
const MAXIMUM_MS = 120_000;
// Wall-time cap on waiting for the boot saves to be written.
const SETTLE_MAX_MS = 30_000;
const SETTLE_TABLES = ["npcRuntimeState", "livingCorporationStock"];
const BUILDING = /^LIVING_UNIVERSE_GENESIS_BUILDING\b/;
// A failed slice is retried after a pass interval, this many times in a row, before the passes take over.
const RETRIES = 3;
const RETRY_DELAY_MS = 1_000;
// W5 BT-2': a start-up fence waiting for the persistence worker's acknowledgement (error.waitingForWorker) is polled at this
// interval, without blocking the event loop and without counting a failed attempt; the wall-time cap (MAXIMUM_MS) still ends it.
const WORKER_WAIT_POLL_MS = 250;
// How often whenUp() looks again: a pass runs about once a second.
const LATER_POLL_MS = 1_000;

function createLivingBootStart(deps) {
  const {
    skipReason,
    getRuntime,
    notReadyCode,
    log,
    // Issue 16: build the NPC spawn catalogs before the listener opens, so no
    // tick ever pays their cold build (5,588 ms measured on a fresh process's
    // first hull spawn). Tests drive the runtime directly and never run this
    // path; the caller below keeps it a no-op unless asked.
    warmSpawnCatalogs = () => {},
    settleSaves = () => Promise.resolve(),
    maxMs = MAXIMUM_MS,
    settleMaxMs = SETTLE_MAX_MS,
    clock = () => performance.now(),
    yieldTurn = () => new Promise(resolve => setImmediate(resolve)),
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
    // Unref'd: a cap that did not fire must not keep a process alive.
    settleCap = ms => new Promise(resolve => setTimeout(resolve, ms).unref()),
    // For whenUp(): "everything written so far is on disk" for the boot tables, and those of them whose save was refused.
    durableSaves = () => Promise.resolve([]),
    blockedSaves = () => [],
    idle = ms => new Promise(resolve => setTimeout(resolve, ms).unref()),
  } = deps;

  // The boot saves, bounded: "settled in N ms", "still writing after N ms", or the error. Never throws.
  async function settle() {
    const startedAt = clock();
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(settleSaves).then(result => {
          const results = Array.isArray(result) ? result : [result];
          if (results.some(item => item === false || item && (item.success === false || item.pending === true ||
            item.blocked === true || item.pendingDirty === true))) throw new Error("boot save flush refused");
          return "settled";
        }),
        settleCap(settleMaxMs).then(() => "capped"),
      ]);
      const ms = Math.round(clock() - startedAt);
      return { settled: outcome === "settled", slow: outcome === "capped", description: outcome === "settled"
        ? `boot saves settled in ${ms} ms` : `boot saves still writing after ${ms} ms` };
    } catch (error) {
      return { settled: false, description: `boot saves not awaited (${error && error.message})` };
    }
  }

  // After a slow start, with logins open: the passes finish the start-up and this waits for it, by the same rules as above.
  // -> the outcome of the start-up as it ended, or null when stopped() says the game is stopping. It has no time cap: the
  // update's watcher keeps its own. tell() hears each time what is still waited for.
  async function whenUp(stopped = () => false, tell = () => {}) {
    const failed = (error, extra = {}) => ({ ran: true, done: false, ...extra, error });
    for (;;) {
      await idle(LATER_POLL_MS);
      if (stopped()) return null;
      const refused = blockedSaves();
      if (refused.length > 0) return failed(`the save of ${refused.join(", ")} was refused`);
      const state = getRuntime().getBootStartState();
      if (state.failedInRow > RETRIES) return failed(state.error);
      if (!state.up) { tell("start"); continue; }
      const results = await durableSaves();
      // Still writing (busy) or held for a moment is asked again; anything else is a refusal.
      const bad = results.find(item => !item || item.success !== true && item.busy !== true && item.errorMsg !== "TABLE_FLUSH_HELD");
      if (bad !== undefined) return failed(`boot save flush refused (${bad && bad.errorMsg})`, { persistenceSettled: false });
      if (results.every(item => item.success === true)) return { ran: true, done: true, persistenceSettled: true };
      // Busy without a timeout: a write refused for now, not merely slow.
      tell(results.some(item => item.busy === true && item.timedOut !== true) ? "refused" : "writing");
    }
  }

  async function beforeListen() {
    let reason;
    try {
      reason = skipReason();
    } catch (error) {
      reason = `gate check failed: ${error && error.message}`;
    }
    if (reason) return { ran: false, reason };
    const startedAt = clock();
    let slices = 0;
    let retries = 0;
    let failedInRow = 0;
    let largestMs = 0;
    let workerWaits = 0;
    let workerWaitStartedAt = null;
    const summary = () => `${Math.round(clock() - startedAt)} ms in ${slices} slice(s), largest ${Math.round(largestMs)} ms` +
      (retries > 0 ? `, ${retries} retried` : "") +
      (workerWaits > 0 ? `, ${workerWaits} poll(s) waiting for the persistence worker` : "");
    try {
      const runtime = getRuntime();
      while (slices < MAXIMUM_SLICES) {
        if (clock() - startedAt >= maxMs) throw Object.assign(new Error(`not up after ${Math.round(maxMs)} ms`), { slow: true });
        slices += 1;
        const sliceStartedAt = clock();
        let up = false;
        try {
          up = runtime.startUpSlice() === true;
        } catch (error) {
          largestMs = Math.max(largestMs, clock() - sliceStartedAt);
          if (error && error.code === notReadyCode && BUILDING.test(String(error.message))) {
            failedInRow = 0;
            await yieldTurn();
            continue;
          }
          if (error && error.waitingForWorker === true) {
            failedInRow = 0;
            workerWaits += 1;
            if (workerWaitStartedAt === null) {
              workerWaitStartedAt = clock();
              log.info(`[LivingUniverse] Start-up before logins: ${error.message}; waiting for the persistence worker to acknowledge ` +
                "the batch (the game thread is not blocked).");
            }
            await wait(WORKER_WAIT_POLL_MS);
            continue;
          }
          if (failedInRow >= RETRIES) throw error;
          failedInRow += 1;
          retries += 1;
          log.info(`[LivingUniverse] Start-up before logins: ${error && error.message}; retrying in ${RETRY_DELAY_MS} ms.`);
          await wait(RETRY_DELAY_MS);
          continue;
        }
        largestMs = Math.max(largestMs, clock() - sliceStartedAt);
        if (!up) throw new Error("start-up returned without finishing");
        // Issue 16: the population is up and no player can be connected yet.
        // Build the NPC spawn catalogs now; a failure is logged by the warm
        // itself and never stops logins.
        try {
          warmSpawnCatalogs();
        } catch (error) {
          log.warn(`[LivingUniverse] NPC spawn catalog warm failed: ${error && error.message}`);
        }
        const started = summary();
        const saves = await settle();
        log.info(`[LivingUniverse] AI pilots started before logins opened: ${started}; ${saves.description}.`);
        return { ran: true, done: saves.settled, slices, persistenceSettled: saves.settled,
          ...(!saves.settled ? { error: saves.description } : {}), ...(saves.slow ? { slow: true, whenUp } : {}) };
      }
      throw new Error(`no end after ${MAXIMUM_SLICES} slices`);
    } catch (error) {
      log.warn(`[LivingUniverse] Start-up before logins stopped (${error && error.message}) after ${summary()}; ` +
        "logins open now and the first passes finish it.");
      return { ran: true, done: false, slices, error: error && error.message,
        ...(error && error.slow === true ? { slow: true, whenUp } : {}) };
    }
  }

  return { beforeListen, whenUp };
}

let processInstance = null;
function forProcess() {
  if (processInstance) return processInstance;
  const host = require(path.join(__dirname, "./livingModuleHost"));
  processInstance = createLivingBootStart({
    skipReason() {
      if (process.env.EVEJS_LIVING_UNIVERSE_BOOT_START === "0") return "EVEJS_LIVING_UNIVERSE_BOOT_START=0";
      const config = require(path.join(__dirname, "../../../config"));
      if (!require(path.join(__dirname, "../../../config/subsystemGates")).isEnabled("livingUniverse", config)) return "off";
      if (!require(path.join(__dirname, "../../runtime/runtimeModuleBoundary")).OWNS_WORLD_SIMULATION) {
        return "not the simulation owner";
      }
      return null;
    },
    getRuntime: () => require(path.join(__dirname, "./livingUniverseRuntime")).getDefaultLivingUniverseRuntime(),
    // The warm module lives in space/npc/, one directory above this file: a
    // `./` here resolves against ambientTraffic/ and every boot logs a
    // MODULE_NOT_FOUND WARN instead of warming (the 4d05fdc1c bug).
    warmSpawnCatalogs: () => require(path.join(__dirname, "../npcSpawnCatalogWarm")).warmNpcSpawnCatalogs(),
    settleSaves: () => {
      const database = require(path.join(__dirname, "../../../gameStore"));
      return Promise.all(SETTLE_TABLES.map(table => database.waitForTableFlush(table)));
    },
    durableSaves: () => {
      const database = require(path.join(__dirname, "../../../gameStore"));
      return Promise.all(SETTLE_TABLES.map(table => database.flushTableDurable(table)));
    },
    blockedSaves: () => require(path.join(__dirname, "../../../gameStore")).getBlockedTables()
      .filter(table => SETTLE_TABLES.includes(table)),
    notReadyCode: host.NOT_READY_CODE,
    log: require(path.join(__dirname, "../../../utils/logger")),
  });
  return processInstance;
}

// Async, so even a failure to build the instance is a resolved outcome, never a throw into the listener's start.
async function beforeListen() {
  try {
    return await forProcess().beforeListen();
  } catch (error) {
    console.warn(`[LivingUniverse] Start-up before logins not run: ${error && error.message}`);
    return { ran: false, error: error && error.message };
  }
}

module.exports = {
  createLivingBootStart,
  forProcess,
  beforeListen,
};
