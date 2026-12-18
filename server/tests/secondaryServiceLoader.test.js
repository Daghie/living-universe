"use strict";

// What the secondary-service loader does when a service does not start.
//
// docs/SEAM-PILOT.md:88-100 records the failure this is about. Six extension
// hooks in space/runtime.js each had their own try/catch, so one failing left
// five running. The seam pilot converted them to register from a single exec(),
// and one bad require silently killed all six while the server booted normally.
// The pilot was reverted; the loader was not, so the failure mode stayed live
// for every service it starts.
//
// The loader is injectable (fileSystem, loadModule, log), so none of this needs
// a real _secondary tree or a real boot.

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const { loadSecondaryServices } = require("../src/secondaryServiceLoader");

// A readdirSync/existsSync pair over `{ "<dir>": { files: [], dirs: [] } }`.
function fakeFileSystem(tree) {
  return {
    existsSync(dir) {
      return Object.prototype.hasOwnProperty.call(tree, dir);
    },
    readdirSync(dir) {
      const node = tree[dir] || { files: [], dirs: [] };
      return [
        ...(node.dirs || []).map((name) => ({
          name,
          isDirectory: () => true,
          isFile: () => false,
        })),
        ...(node.files || []).map((name) => ({
          name,
          isDirectory: () => false,
          isFile: () => true,
        })),
      ];
    },
  };
}

function recordingLog() {
  const lines = { debug: [], err: [], success: [], spacer: 0, critical: [] };
  return {
    lines,
    debug: (message) => lines.debug.push(message),
    err: (message) => lines.err.push(message),
    success: (message) => lines.success.push(message),
    spacer: () => { lines.spacer += 1; },
    criticalAlert: (title, rows, options) =>
      lines.critical.push({ title, rows, options }),
  };
}

const ROOT = path.join("X:", "_secondary");

function treeWith(...serviceDirectories) {
  const tree = { [ROOT]: { dirs: serviceDirectories, files: [] } };
  for (const name of serviceDirectories) {
    tree[path.join(ROOT, name)] = { dirs: [], files: ["server.js"] };
  }
  return tree;
}

function runLoader(serviceDirectories, modules, context = {}) {
  const log = recordingLog();
  const summary = loadSecondaryServices(ROOT, context, {
    fileSystem: fakeFileSystem(treeWith(...serviceDirectories)),
    loadModule: (fullPath) => {
      const name = path.basename(path.dirname(fullPath));
      const factory = modules[name];
      if (typeof factory === "function") return factory();
      return factory;
    },
    log,
  });
  return { summary, log };
}

test("one bad require does not take the other services with it", () => {
  const started = [];
  const { summary } = runLoader(["alpha", "broken", "beta"], {
    alpha: { serviceName: "alpha", enabled: true, exec: () => started.push("alpha") },
    broken: () => { throw new Error("Cannot find module './missingThing'"); },
    beta: { serviceName: "beta", enabled: true, exec: () => started.push("beta") },
  });

  assert.deepStrictEqual(started, ["alpha", "beta"]);
  assert.deepStrictEqual(summary.started, ["alpha", "beta"]);
  assert.strictEqual(summary.failures.length, 1);
});

test("a failed require and a failed exec are different stages", () => {
  // This is the distinction the single try/catch could not make: "this file is
  // not loadable" and "this service was supposed to start and did not" came out
  // as one line that read the same either way.
  const { summary } = runLoader(["willNotLoad", "willNotStart"], {
    willNotLoad: () => { throw new Error("Cannot find module './gone'"); },
    willNotStart: {
      serviceName: "willNotStart",
      enabled: true,
      exec: () => { throw new Error("port 8080 already in use"); },
    },
  });

  assert.deepStrictEqual(
    summary.failures.map((failure) => [failure.serviceName, failure.stage]),
    [["willNotLoad", "load"], ["willNotStart", "exec"]],
  );
  assert.match(summary.failures[0].message, /Cannot find module/);
  assert.match(summary.failures[1].message, /already in use/);
});

test("an exec whose promise rejects is a stage exec failure, reported when it lands", async () => {
  // LU Corp's exec starts in the background and answers a promise: a start
  // that fails later must not stay listed as started.
  let fail = null;
  const { summary, log } = runLoader(["startsLater", "startsFine"], {
    startsLater: {
      serviceName: "startsLater",
      enabled: true,
      exec: () => new Promise((resolve, reject) => { fail = reject; }),
    },
    startsFine: { serviceName: "startsFine", enabled: true, exec: () => Promise.resolve() },
  });
  assert.deepStrictEqual(summary.started, ["startsLater", "startsFine"]);
  assert.deepStrictEqual(summary.failures, []);
  fail(new Error("boot pass failed"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(summary.started, ["startsFine"]);
  assert.deepStrictEqual(
    summary.failures.map((failure) => [failure.serviceName, failure.stage, failure.message]),
    [["startsLater", "exec", "boot pass failed"]],
  );
  assert.strictEqual(log.lines.critical.length, 1, "the late failure gets the alert");
  assert.deepStrictEqual(log.lines.critical[0].rows, ["startsLater (exec): boot pass failed"]);
});

test("a service that fails to load is still named", () => {
  // The service's own serviceName is only knowable after the require succeeds,
  // so a load failure falls back to the directory -- which is the label an
  // operator recognises anyway, because it is what they would go and open.
  const { summary, log } = runLoader(["luMonitor"], {
    luMonitor: () => { throw new Error("boom"); },
  });

  assert.strictEqual(summary.failures[0].serviceName, "luMonitor");
  assert.ok(
    log.lines.err.some((line) => line.includes("luMonitor")),
    `no error line named the service: ${JSON.stringify(log.lines.err)}`,
  );
});

test("a lost service is reported once at the end, not only mid-startup", () => {
  // The old behaviour was one log.err in the middle of a startup that prints
  // hundreds of lines, and then a boot that looked normal. Nothing at the end
  // said a service was missing.
  const { log } = runLoader(["alpha", "broken"], {
    alpha: { serviceName: "alpha", enabled: true, exec: () => {} },
    broken: () => { throw new Error("boom") },
  });

  assert.strictEqual(log.lines.critical.length, 1);
  const alert = log.lines.critical[0];
  assert.match(alert.title, /SECONDARY SERVICE DID NOT START/);
  assert.ok(
    alert.rows.some((row) => row.includes("broken") && row.includes("load")),
    `the alert does not name the service and stage: ${JSON.stringify(alert.rows)}`,
  );
});

test("a clean boot raises no alert and says what started", () => {
  const { log, summary } = runLoader(["alpha", "beta"], {
    alpha: { serviceName: "alpha", enabled: true, exec: () => {} },
    beta: { serviceName: "beta", enabled: true, exec: () => {} },
  });

  assert.strictEqual(log.lines.critical.length, 0);
  assert.strictEqual(summary.failures.length, 0);
  assert.ok(
    log.lines.success.some((line) => line.includes("alpha") && line.includes("beta")),
    `no summary line named the started services: ${JSON.stringify(log.lines.success)}`,
  );
});

test("a disabled service is not a failure", () => {
  // A disabled service is a decision somebody made. Alerting on it every boot
  // trains an operator to ignore the block that matters.
  const { summary, log } = runLoader(["off"], {
    off: { serviceName: "off", enabled: false, exec: () => {
      throw new Error("must not be called");
    } },
  });

  assert.deepStrictEqual(summary.disabled, ["off"]);
  assert.deepStrictEqual(summary.failures, []);
  assert.strictEqual(log.lines.critical.length, 0);
});

test("enabled with no exec is a failure rather than a silent no-op", () => {
  const { summary } = runLoader(["halfWritten"], {
    halfWritten: { serviceName: "halfWritten", enabled: true },
  });

  assert.strictEqual(summary.failures.length, 1);
  assert.strictEqual(summary.failures[0].stage, "shape");
  assert.match(summary.failures[0].message, /no exec/);
});

test("a server.js that exports nothing is a failure, not a crash", () => {
  const { summary } = runLoader(["notAService"], { notAService: null });

  assert.strictEqual(summary.failures.length, 1);
  assert.strictEqual(summary.failures[0].stage, "shape");
});

test("services are found below nested directories and share one summary", () => {
  const log = recordingLog();
  const tree = {
    [ROOT]: { dirs: ["outer"], files: [] },
    [path.join(ROOT, "outer")]: { dirs: ["inner"], files: ["server.js"] },
    [path.join(ROOT, "outer", "inner")]: { dirs: [], files: ["server.js"] },
  };
  const summary = loadSecondaryServices(ROOT, {}, {
    fileSystem: fakeFileSystem(tree),
    loadModule: (fullPath) => ({
      serviceName: path.basename(path.dirname(fullPath)),
      enabled: true,
      exec: () => {},
    }),
    log,
  });

  assert.deepStrictEqual(summary.started.sort(), ["inner", "outer"]);
  // One alert-and-summary pass for the whole boot, not one per directory level.
  assert.strictEqual(log.lines.success.length, 1);
});

test("a missing directory is reported and returns an empty summary", () => {
  const log = recordingLog();
  const summary = loadSecondaryServices(path.join("X:", "nope"), {}, {
    fileSystem: fakeFileSystem({}),
    loadModule: () => { throw new Error("must not be called"); },
    log,
  });

  assert.deepStrictEqual(summary, { started: [], disabled: [], failures: [] });
  assert.strictEqual(log.lines.critical.length, 0);
});

test("the runtime context reaches exec unchanged", () => {
  const seen = [];
  const context = { serviceManager: {}, marker: "the-context" };
  runLoader(["alpha"], {
    alpha: {
      serviceName: "alpha",
      enabled: true,
      exec: (received) => seen.push(received),
    },
  }, context);

  assert.deepStrictEqual(seen, [context]);
});

// The tracked tree, not a fake: a Gridcheck vendor shim requires
// tools/gridcheck/bridge/entry.js, which this repository does not ship, so on
// a normal install it failed at stage `load` and raised the alert above on
// every start. Gridcheck installs its shim and its chat patch into a test tree
// itself, untracked (.git/info/exclude), as on dev: so only what git tracks is
// read here, from the index, and a Gridcheck test tree passes too.
test("the tracked _secondary tree carries no Gridcheck vendor shim or patch", (t) => {
  const { spawnSync } = require("child_process");
  const repoRoot = path.join(__dirname, "..", "..");
  const git = (args) => spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const listed = git(["ls-files", "--", "server/src/_secondary", "server/src/edge/chat/chatEdgeRuntime.js"]);
  if (listed.status !== 0) {
    t.skip("not a git checkout");
    return;
  }
  const offenders = [];
  for (const file of listed.stdout.split("\n").filter(Boolean)) {
    const shim = file.endsWith("/server.js");
    const chatEdge = file === "server/src/edge/chat/chatEdgeRuntime.js";
    if (!shim && !chatEdge) continue;
    const text = git(["show", `:${file}`]).stdout;
    if (shim && /["']tools["'],\s*["']gridcheck["']|tools\/gridcheck\//.test(text)) offenders.push(file);
    if (chatEdge && text.includes("gridcheck:patch")) offenders.push(file);
  }
  assert.deepStrictEqual(offenders, []);
});
