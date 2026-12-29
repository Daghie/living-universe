"use strict";

// Runs the persistence worker file and LU's lane beside it (luDirectLane.js) in ONE vm sandbox, so a test's fake clock,
// timers and Atomics reach both. `sandbox.require` answers the test's own fakes; the names below are added here.
const fs = require("node:fs"), vm = require("node:vm"), path = require("node:path");
const STORE = path.join(__dirname, "../../src/gameStore");
const REAL = new Set(["./persistenceRoles", "./persistenceFlushTiming"]);

function runWorker(sandbox) {
  const run = file => fs.readFileSync(path.join(STORE, file), "utf8");
  const context = vm.createContext({
    ...sandbox,
    require(name) {
      if (name === "./luDirectLane") {
        context.module = { exports: {} };
        vm.runInContext(`(function () {${run("luDirectLane.js")}\n})();`, context, { filename: "luDirectLane.js" });
        return context.module.exports;
      }
      return REAL.has(name) ? require(path.join(STORE, name)) : sandbox.require(name);
    },
  });
  vm.runInContext(run("persistenceWorker.worker.js"), context, { filename: "persistenceWorker.worker.js" });
}

module.exports = { runWorker };
