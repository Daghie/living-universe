"use strict";

const path = require("node:path");

const database = require(path.join(__dirname, "../../gameStore"));
const walletCommandAuthority = require(path.join(
  __dirname,
  "./walletCommandAuthority",
));

// Port 261130.2 BOOTBUSY (COORD FINAL 5 Dec): stock 261130.2 removed this preflight (the wallet process reads nothing of the
// game's) and P7b c3774d410 retired it. It is RESTORED verbatim from installed 34390aca8 for start-up ORDER only: the production
// owners (wallet, then the scheduler started after it in bootstrap.js) start only after the world's start-up saves have landed.
// Without it the scheduler child's first owner acquire met the world's boot mining backlog holding the write lock and the
// owner-size boot died: '[Startup] Failed while starting production owners: database is locked'.
// Startup-only wait for the preflight flush (ms); EVEJS_STARTUP_FLUSH_RETRY_MS overrides, 0 = no retry (old behaviour).
const DEFAULT_STARTUP_FLUSH_RETRY_MS = 300000;
function startupFlushRetryBudgetMs(env = process.env) {
  const raw = env.EVEJS_STARTUP_FLUSH_RETRY_MS;
  if (raw === undefined || raw === "") return DEFAULT_STARTUP_FLUSH_RETRY_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : DEFAULT_STARTUP_FLUSH_RETRY_MS;
}

// Resolves once every dirty / in-flight table has been acknowledged by the worker ("landed"), or the budget is spent
// ("capped"; "skipped" when there is nothing to wait with). Never rejects.
async function waitForBootSaves(store, budgetMs) {
  if (!store || typeof store.waitForDirtyTableFlushes !== "function" || !(budgetMs > 0)) return "skipped";
  const startedAt = Date.now();
  let timer = null;
  try {
    const outcome = await Promise.race([
      Promise.resolve().then(() => store.waitForDirtyTableFlushes()).then((tables) => ({ tables })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ capped: true }), budgetMs); timer.unref?.(); }),
    ]);
    const waitedMs = Date.now() - startedAt;
    if (outcome.capped) {
      console.warn(`[Startup] preflight: boot saves still writing after ${Math.round(waitedMs / 1000)} s (the startup budget): startup fails`);
      return "capped";
    } else if (waitedMs >= 1000 && Array.isArray(outcome.tables)) {
      console.warn(`[Startup] preflight: waited ${(waitedMs / 1000).toFixed(1)} s for ${outcome.tables.length} boot save(s) ` +
        "without blocking the game thread");
    }
  } catch (error) {
    console.warn(`[Startup] preflight: boot saves not awaited (${error && error.message}); the synchronous flush decides`);
    return "skipped";
  } finally {
    if (timer) clearTimeout(timer);
  }
  return "landed";
}

function createProductionWalletAuthorityRuntime(options = {}) {
  const store = options.database || database;
  const authority = options.walletCommandAuthority || walletCommandAuthority;
  let state = "idle";
  let startPromise = null;
  let shutdownPromise = null;
  let startResult = null;

  function start() {
    if (state === "started") {
      return Promise.resolve(startResult);
    }
    if (startPromise) {
      return startPromise;
    }
    if (state === "closing" || state === "closed") {
      return Promise.reject(new Error("production wallet authority is shutting down"));
    }

    state = "starting";
    startPromise = Promise.resolve().then(async () => {
      // B-b (R26, port blocker 11): at boot a legitimate first save (the belt reset rewrites every depleted mining
      // system: 187 rows, 14 s on a quiet disk) can outlast the 5 s per-wait sync fence. Startup only: wait for it with
      // a bounded retry (the shutdown flush's machinery), one log line per round; in-game sync fences keep 5 s.
      // A save that never lands inside the budget still fails startup loudly and the authority is NOT enabled.
      const budgetMs = startupFlushRetryBudgetMs();
      // W5 BT-1' (strict G1-B2 bar: no game-thread fence >= 1 s, boot included). The first save of a boot can take 5 s
      // (the belt reset: 187 rows / 3.1 MB). Wait for it WITHOUT blocking the game thread (the persistence worker writes it,
      // the event loop keeps running); the synchronous flush below then finds nothing in flight, so its fence is milliseconds.
      // Boot is not faster: the same save takes the same time, the game thread just stops blocking. Bounded by the same
      // startup budget; a save that does not land in it is left to the synchronous flush, which fails loudly as before.
      if ((await waitForBootSaves(store, budgetMs)) === "capped") {
        // The save did not land inside the startup budget: the contract is a loud failure with the authority not enabled
        // (as before). Failing here, not after a synchronous flush, keeps the game thread free in that case too.
        const error = new Error("wallet authority preflight could not durably flush parent-owned state");
        error.code = "WALLET_AUTHORITY_PREFLIGHT_FLUSH_FAILED";
        throw error;
      }
      const flushStartedAt = Date.now();
      const flushResult = store.flushAllSync({ retryBudgetMs: budgetMs, retryLabel: "[Startup] preflight flush" });
      const flushMs = Date.now() - flushStartedAt;
      if (flushMs >= 1000) {
        const tables = Array.isArray(flushResult && flushResult.results) ? flushResult.results : [];
        console.warn(`[Startup] preflight flush took ${(flushMs / 1000).toFixed(1)} s (${tables.length} table(s), ` +
          `${tables.filter((entry) => entry && entry.success !== true).length} not committed, budget ${Math.round(budgetMs / 1000)} s)`);
      }
      if (!flushResult || flushResult.success !== true) {
        const error = new Error(
          "wallet authority preflight could not durably flush parent-owned state",
        );
        error.code = "WALLET_AUTHORITY_PREFLIGHT_FLUSH_FAILED";
        throw error;
      }

      await authority.enableWalletAuthorityProcess();
      startResult = Object.freeze({
        processEnabled: true,
        preflightTables: Array.isArray(flushResult.results)
          ? flushResult.results.length
          : 0,
      });
      state = "started";
      return startResult;
    }).catch((error) => {
      state = "idle";
      startPromise = null;
      throw error;
    });
    return startPromise;
  }

  function shutdown() {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    state = "closing";
    shutdownPromise = Promise.resolve(startPromise)
      .catch(() => null)
      .then(() => authority.shutdownWalletAuthorityProcess())
      .finally(() => {
        state = "closed";
      });
    return shutdownPromise;
  }

  return Object.freeze({
    getState: () => state,
    shutdown,
    start,
  });
}

module.exports = {
  createProductionWalletAuthorityRuntime,
};
