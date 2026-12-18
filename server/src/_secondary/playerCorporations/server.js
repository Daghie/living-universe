"use strict";

// LU Corp: NPC members in player corporations, their careers on the corp's
// own [Auto Corp] ladders, the corp's industry and work (planner, job board,
// work queue, couriers, kits, PI, reprocessing, operation centers),
// recruitment, programs, ops and the LU Corp window's server side. The
// pieces are built and joined in wiring.js; this is the secondary service
// the loader starts.

const path = require("node:path");

const log = require("./log");
const { loadSettings } = require("./config");
const { setServiceManager } = require("./coreBridge");

let runtime = null;
let state = "waiting";

function getRuntime() {
  return runtime;
}

function getState() {
  return state;
}

// wiring.start resolves the runtime: it gives the thread back inside the
// member boot pass (pace.js), so a large world does not hold the server for
// the whole start. exec returns at once with the state "starting" (which
// /corpmember answers) and a promise that settles when the start is done. A
// start that fails is logged, leaves the state "failed" and rejects the
// promise, which secondaryServiceLoader reports as an `exec` failure.
function exec(runtimeContext = {}) {
  setServiceManager(runtimeContext && runtimeContext.serviceManager);
  const { settings } = loadSettings();
  state = "starting";
  let starting;
  try {
    starting = Promise.resolve(require("./wiring").start({ settings }));
  } catch (error) {
    starting = Promise.reject(error);
  }
  return starting.then((started) => {
    runtime = started;
    state = "running";
    probeEngineModules();
  }, (error) => {
    state = "failed";
    log.error("LU Corp failed to start; /corpmember will say so", error);
    probeEngineModules();
    throw error;
  });
}

function probeEngineModules() {
  try {
    const report = require("./runtimeAccess").probe().filter((row) => row.status !== "ok");
    for (const row of report) {
      log.warn(`engine module ${row.key}: ${row.status}${row.missing.length ? ` (${row.missing.join(", ")})` : ""}`);
    }
  } catch (error) {
    log.error("engine module probe failed", error);
  }
}

module.exports = {
  serviceName: "playerCorporations",
  enabled: true,
  exec,
  getRuntime,
  getState,
  // For tests that build the corp without the loader.
  _path: path.join(__dirname, "wiring.js"),
};
