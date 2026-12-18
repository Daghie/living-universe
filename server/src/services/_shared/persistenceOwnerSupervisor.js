"use strict";

// The stock transport retains its command IDs and committed-receipt retry contract.
// This owner only brings an idle authority back after its process exits.
function createPersistenceOwnerSupervisor({ name, startClient, shutdownClient, logger,
  restartDelayMs = 250, maxStartupRestartAttempts = 3 }) {
  let desiredRunning = false, closing = false, state = "idle";
  let startPromise = null, shutdownPromise = null, timer = null;
  let lastStartResult = null;
  let restartCount = 0, startupRestartAttempts = 0, lastExit = null, lastRestartError = null;
  function clearRestart() {
    if (timer) clearTimeout(timer);
    timer = null;
  }
  function start() {
    if (closing) return Promise.reject(Error(`${name} authority is shutting down`));
    desiredRunning = true;
    if (startPromise) return startPromise;
    if (state === "started") return Promise.resolve(lastStartResult);
    clearRestart();
    state = "starting";
    startPromise = Promise.resolve().then(startClient).then(result => {
      lastStartResult = result;
      state = closing ? "closing" : "started";
      startupRestartAttempts = 0;
      lastRestartError = null;
      return result;
    }).catch(error => {
      state = closing ? "closing" : timer ? "restarting" : "failed";
      throw error;
    }).finally(() => { startPromise = null; });
    return startPromise;
  }
  function onExit(exit) {
    if (!exit?.unexpected || !desiredRunning || closing) return;
    lastExit = Object.freeze({ ...exit });
    if (exit.previousState === "starting") {
      if (startupRestartAttempts >= maxStartupRestartAttempts) {
        state = "failed";
        logger.error(`[${name}] startup restart limit reached`);
        return;
      }
      startupRestartAttempts++;
    } else if (exit.previousState === "ready") startupRestartAttempts = 0;
    else { state = "failed"; return; }
    if (timer) return;
    state = "restarting";
    logger.warn(`[${name}] authority exited unexpectedly (code=${exit.code}, signal=${exit.signal}); scheduling restart`);
    timer = setTimeout(() => {
      timer = null;
      if (closing || !desiredRunning) return;
      restartCount++;
      void start().catch(error => {
        lastRestartError = { code: error.code || "AUTHORITY_RESTART_FAILED", message: error.message };
        logger.error(`[${name}] authority restart failed: ${error.message}`);
      });
    }, restartDelayMs);
    timer.unref?.();
  }
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    closing = true; desiredRunning = false; state = "closing";
    clearRestart();
    shutdownPromise = (async () => {
      if (startPromise) await startPromise.catch(() => null);
      return shutdownClient();
    })().finally(() => { state = "closed"; });
    return shutdownPromise;
  }
  return { start, shutdown, onExit, health: () => Object.freeze({ desiredRunning, state,
    restartCount, startupRestartAttempts, lastExit, lastRestartError }) };
}

module.exports = { createPersistenceOwnerSupervisor };
