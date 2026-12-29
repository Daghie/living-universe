"use strict";

// Discover and register the core game services: any `*Service.js` below a
// directory, one rule.

const fs = require("fs");
const path = require("path");

const defaultLog = require("./utils/logger");

const SERVICE_FILE_SUFFIX = "Service.js";
const NOT_A_SERVICE = new Set(["baseService.js", "serviceManager.js"]);

// Every failure is recorded against the stage it happened in, so "this file
// will not load" and "this service threw while starting up" stop being the
// same log line.
function recordFailure(summary, log, failure) {
  const message = failure.error && failure.error.message
    ? failure.error.message
    : String(failure.error);
  summary.failures.push({ ...failure, message, error: failure.error || null });
  log.err(
    `core service failed to ${failure.stage}: ${failure.path}: ${message}`,
  );
}

// `registered N services` was the whole problem: with nothing to compare N
// against, a boot two services short read exactly like a complete one. The
// count is now stated against what discovery actually found, and a boot that
// came up short does not get to print a success line at all.
function reportCounts(log, summary) {
  const expected = summary.discovered.length - summary.rejected.length;
  const line =
    `registered ${summary.registered.length} of ${expected} game service(s) ` +
    `found in ${summary.discovered.length} entry file(s)`;

  if (summary.failures.length === 0) {
    log.success(line);
  } else {
    log.warn(`${line}; ${summary.failures.length} did not register`);
  }

  if (summary.duplicates.length > 0) {
    // The later registration wins, so the service an operator expects to be
    // answering may not be the one dispatch reaches.
    log.warn(
      `${summary.duplicates.length} service name(s) registered twice: ` +
      `${summary.duplicates.map((entry) => entry.serviceName).join(", ")}`,
    );
  }
}

// A game service that never registered leaves a hole an operator has to be told
// about. Printed after the sweep rather than during it, because during a boot
// that prints hundreds of lines is exactly where a single line goes to die.
function reportFailures(log, failures) {
  if (failures.length === 0) return;

  const rows = failures.map((failure) =>
    `${failure.serviceName} (${failure.stage}): ${failure.message}`);

  if (typeof log.criticalAlert === "function") {
    log.criticalAlert("CORE SERVICE DID NOT REGISTER", rows, {
      subtitle: `${failures.length} of the server's game services are not running`,
    });
    return;
  }
  // A log without criticalAlert is an injected test double. Still say it loudly.
  log.err(
    `${failures.length} core service(s) did not register: ${rows.join("; ")}`,
  );
}

// Only BaseService subclasses are services, as in EveJS 261028.1's own loader: a
// *Service.js module may also export helpers (dungeonLevelEditorService exports
// three), and constructing those raised a critical alert on every boot.
function isBaseServiceClass(candidate) {
  const BaseService = require("./services/baseService");
  return typeof candidate === "function" && candidate.prototype instanceof BaseService;
}

// Two export shapes are real and in the tree today: the module is the service
// constructor, or the module is an object whose values are. Both stay
// supported; neither is the one the other should have been.
function constructorsIn(exported, isServiceClass) {
  if (typeof exported === "function") return isServiceClass(exported) ? [exported] : [];
  if (typeof exported === "object" && exported !== null) {
    return Object.values(exported).filter((value) => isServiceClass(value));
  }
  return [];
}

function scan(dir, serviceManager, summary, adapters) {
  const { fileSystem, loadModule, log, isServiceClass } = adapters;

  let entries;
  try {
    if (!fileSystem.existsSync(dir)) {
      throw new Error(`services directory not found: ${dir}`);
    }
    entries = fileSystem.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // A directory that cannot be read is the loudest version of the same
    // failure -- every service below it is gone -- and it used to surface as an
    // unhandled ENOENT out of readdirSync.
    recordFailure(summary, log, {
      serviceName: path.basename(dir),
      path: dir,
      stage: "scan",
      error: err,
    });
    return summary;
  }

  for (const file of entries) {
    const fullPath = path.join(dir, file.name);

    if (file.isDirectory()) {
      // Recursion accumulates into the one summary, so the report is per boot
      // rather than per directory level.
      scan(fullPath, serviceManager, summary, adapters);
      continue;
    }

    if (!file.isFile() || !file.name.endsWith(SERVICE_FILE_SUFFIX)) continue;
    if (NOT_A_SERVICE.has(file.name)) continue;

    summary.discovered.push(fullPath);
    // Until the require succeeds nothing knows the service's own name, and the
    // file is the label an operator recognises anyway -- it is what they would
    // go and open.
    const entryName = file.name.slice(0, -".js".length);

    let exported;
    try {
      exported = loadModule(fullPath);
    } catch (err) {
      recordFailure(summary, log, {
        serviceName: entryName,
        path: fullPath,
        stage: "load",
        error: err,
      });
      continue;
    }

    const constructors = constructorsIn(exported, isServiceClass);
    if (constructors.length === 0) {
      // Not a failure -- nothing was ever going to start -- but boot should not
      // pretend it discovered a service either.
      summary.rejected.push({
        serviceName: entryName,
        path: fullPath,
        reason: "exports no service constructor",
      });
      log.debug(`core service file exports no service constructor: ${fullPath}`);
      continue;
    }

    for (const Constructor of constructors) {
      let instance;
      try {
        instance = new Constructor();
      } catch (err) {
        recordFailure(summary, log, {
          serviceName: entryName,
          path: fullPath,
          stage: "construct",
          error: err,
        });
        continue;
      }
      // The manager lets the second registration overwrite the first and warns
      // about it, which during a 205-service boot is a line nobody reads. The
      // overwrite is dispatch behaviour and is left alone; being told is not.
      if (instance && instance.name && serviceManager.lookup(instance.name)) {
        summary.duplicates.push({
          serviceName: instance.name,
          path: fullPath,
        });
      }

      try {
        serviceManager.register(instance);
      } catch (err) {
        recordFailure(summary, log, {
          serviceName: instance && instance.name ? instance.name : entryName,
          path: fullPath,
          stage: "register",
          error: err,
        });
        continue;
      }
      summary.registered.push(instance.name);
    }
  }

  return summary;
}

/**
 * Discover, construct and register every core game service under `dir`.
 *
 * Returns a summary -- `{ discovered, registered, rejected, duplicates,
 * failures }` -- so a caller can act on it and a test can assert on it.
 * Nothing throws: a server missing one game service is still a server, and
 * refusing to boot over it would be the bigger outage. What changed is that
 * the summary exists and that a boot which lost a service says so once, at the
 * end, in a block an operator cannot scroll past.
 */
function loadCoreServices(dir, serviceManager, options = {}) {
  const adapters = {
    fileSystem: options.fileSystem || fs,
    loadModule: options.loadModule || ((fullPath) => require(fullPath)),
    log: options.log || defaultLog,
    isServiceClass: options.isServiceClass || isBaseServiceClass,
  };
  const summary = {
    discovered: [],
    registered: [],
    rejected: [],
    duplicates: [],
    failures: [],
  };

  scan(dir, serviceManager, summary, adapters);
  reportCounts(adapters.log, summary);
  reportFailures(adapters.log, summary.failures);

  return summary;
}

// The *Service.js files below `dir`, by the loader's own rule.
function serviceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((file) => {
    const fullPath = path.join(dir, file.name);
    if (file.isDirectory()) return serviceFiles(fullPath);
    return file.isFile() && file.name.endsWith(SERVICE_FILE_SUFFIX) && !NOT_A_SERVICE.has(file.name)
      ? [fullPath] : [];
  });
}

/**
 * After stock's own loader (server/bootstrap.js loadServices) ran: compare what is on disk with
 * what the manager holds, and raise one alert naming what is missing. Loads and constructs
 * nothing: a file that is not in the require cache failed to load, a service class with no
 * instance in the manager failed to start (stock's log line above holds the message).
 */
function reportUnregistered(dir, serviceManager, options = {}) {
  const cache = options.cache || require.cache;
  const log = options.log || defaultLog;
  const instances = new Set(
    [...serviceManager._services.values()].map((service) => service.constructor));
  const failures = [];
  for (const file of serviceFiles(dir)) {
    const loaded = cache[file];
    const serviceName = path.basename(file, ".js");
    if (!loaded) {
      failures.push({ serviceName, stage: "load", message: file });
      continue;
    }
    for (const Constructor of constructorsIn(loaded.exports, isBaseServiceClass)) {
      if (!instances.has(Constructor)) failures.push({ serviceName, stage: "start", message: file });
    }
  }
  reportFailures(log, failures);
  return failures;
}

module.exports = {
  loadCoreServices,
  reportUnregistered,
};
