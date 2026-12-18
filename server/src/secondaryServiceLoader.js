"use strict";

// Start the _secondary services: any `server.js` below a directory, one rule.
//
// The convention is fine and is not what changed here. What changed is what
// happens when one of them does not start.
//
// `docs/SEAM-PILOT.md:88-100` records this costing a real outage. Six extension
// hooks in space/runtime.js each had their own try/catch, so one failing left
// five running. The pilot converted them to register from a single `exec()`, and
// **one bad require silently killed all six while the server booted normally.**
// The pilot was reverted; the loader was not touched, so the failure mode stayed
// live for every service it starts.
//
// Two things were wrong, and they are different:
//
//   1. One try/catch wrapped *both* the require and the exec, so "this file is
//      not a service" and "this service was supposed to start and did not" came
//      out as the same single log line.
//   2. That line went out at `err` level in the middle of startup, which prints
//      hundreds of lines, and then the boot carried on looking normal. Nothing
//      at the end said a service was missing.
//
// So: the two failures are separated, both are counted, and a startup that lost
// a service says so once at the end in a block an operator cannot miss. The
// loader still does not isolate *inside* `exec` — whether a service should
// survive its own half-failure is a per-service question, and `luMonitor` has
// already answered it for itself with 14 `requireOrNull` calls. What the loader
// owes is an honest report, which is what this is.

const fs = require("fs");
const path = require("path");

const defaultLog = require("./utils/logger");

const SERVICE_ENTRY_FILE = "server.js";

// A service that fails to start leaves a hole an operator has to be told about.
// Printed after the sweep rather than during it, because during startup is
// exactly where a single line goes to die.
function reportFailures(log, failures) {
  if (failures.length === 0) return;

  const rows = failures.map((failure) =>
    `${failure.serviceName} (${failure.stage}): ${failure.message}`);

  if (typeof log.criticalAlert === "function") {
    log.criticalAlert("SECONDARY SERVICE DID NOT START", rows, {
      subtitle: `${failures.length} of the server's secondary services are not running`,
    });
    return;
  }
  // A log without criticalAlert is an injected test double. Still say it loudly.
  log.err(
    `${failures.length} secondary service(s) did not start: ${rows.join("; ")}`,
  );
}

/**
 * Load and start every secondary service under `dir`.
 *
 * Returns a summary — `{ started, disabled, failures }` — so a caller can act
 * on it and a test can assert on it. Nothing threw before and nothing throws
 * now: a server missing one secondary service is still a server, and refusing
 * to boot over a broken panel would be worse than booting without it. The
 * change is that the summary exists and that a failure is reported where it is
 * seen.
 */
function loadSecondaryServices(dir, runtimeContext, options = {}) {
  const fileSystem = options.fileSystem || fs;
  const loadModule = options.loadModule || ((fullPath) => require(fullPath));
  const log = options.log || defaultLog;
  // Recursion accumulates into one summary, so the report is per boot rather
  // than per directory level.
  const summary = options.summary
    || { started: [], disabled: [], failures: [] };
  const isRoot = !options.summary;

  if (!fileSystem.existsSync(dir)) {
    log.debug(`secondary services directory not found: ${dir}`);
    return summary;
  }

  for (const file of fileSystem.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, file.name);

    if (file.isDirectory()) {
      loadSecondaryServices(fullPath, runtimeContext, {
        fileSystem,
        loadModule,
        log,
        summary,
      });
      continue;
    }

    if (!file.isFile() || file.name !== SERVICE_ENTRY_FILE) continue;

    // The service's own name is only knowable after the require succeeds, so
    // until then the directory is the best label — and it is the one an
    // operator recognises anyway, because it is what they would go and look at.
    const directoryName = path.basename(dir);

    let service;
    try {
      service = loadModule(fullPath);
    } catch (err) {
      // Stage `load`: the file is there and could not be required. Almost
      // always a broken require inside it, which is the exact failure the seam
      // pilot hit.
      summary.failures.push({
        serviceName: directoryName,
        path: fullPath,
        stage: "load",
        message: err && err.message ? err.message : String(err),
        error: err,
      });
      log.err(`secondary service failed to load: ${fullPath}: ${err && err.message}`);
      log.spacer();
      continue;
    }

    if (!service || typeof service !== "object") {
      summary.failures.push({
        serviceName: directoryName,
        path: fullPath,
        stage: "shape",
        message: `${SERVICE_ENTRY_FILE} does not export a service object`,
        error: null,
      });
      log.err(`secondary service is not a service: ${fullPath}`);
      log.spacer();
      continue;
    }

    const serviceName = service.serviceName || directoryName;

    if (service.enabled !== true) {
      // Not a failure. A disabled service is a decision somebody made, and
      // telling them about it at boot every time trains them to ignore the
      // block that matters.
      summary.disabled.push(serviceName);
      log.debug(`skipping service: ${serviceName} as it is not enabled`);
      log.spacer();
      continue;
    }

    if (typeof service.exec !== "function") {
      summary.failures.push({
        serviceName,
        path: fullPath,
        stage: "shape",
        message: "enabled, but exports no exec() to start",
        error: null,
      });
      log.err(`secondary service ${serviceName} is enabled but has no exec()`);
      log.spacer();
      continue;
    }

    try {
      log.debug(`starting secondary service: ${serviceName}`);
      const execResult = service.exec(runtimeContext);
      summary.started.push(serviceName);
      // An exec that starts in the background (LU Corp's gives the thread
      // back during its boot pass) answers a promise. Its rejection is the
      // same stage `exec` failure as a throw, only later: it leaves `started`,
      // joins `failures` and gets the same alert, on its own, when it lands.
      if (execResult && typeof execResult.then === "function") {
        execResult.then(null, (err) => {
          const failure = {
            serviceName,
            path: fullPath,
            stage: "exec",
            message: err && err.message ? err.message : String(err),
            error: err,
          };
          const at = summary.started.indexOf(serviceName);
          if (at >= 0) summary.started.splice(at, 1);
          summary.failures.push(failure);
          log.err(`failed to start secondary service ${serviceName}: ${failure.message}`);
          reportFailures(log, [failure]);
        });
      }
    } catch (err) {
      // Stage `exec`: it loaded and it was meant to run. This is the one that
      // used to be indistinguishable from `load`.
      summary.failures.push({
        serviceName,
        path: fullPath,
        stage: "exec",
        message: err && err.message ? err.message : String(err),
        error: err,
      });
      log.err(`failed to start secondary service ${serviceName}: ${err && err.message}`);
    }
    log.spacer();
  }

  if (isRoot) {
    if (summary.started.length > 0) {
      log.success(
        `started ${summary.started.length} secondary service(s): ` +
        `${summary.started.join(", ")}`,
      );
    }
    reportFailures(log, summary.failures);
  }

  return summary;
}

module.exports = {
  loadSecondaryServices,
};
