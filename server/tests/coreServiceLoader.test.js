"use strict";

// What the core game-service loader does when a service does not arrive.
//
// The loader that used to live inline in server/index.js:217 wrapped require,
// construction and registration in one try/catch, so every failure came out as
// the same `failed to load service from ...` line in the middle of a startup
// that prints hundreds of them. Boot then printed `registered N services` with
// nothing to compare N against, so a server missing a game feature looked
// exactly like a healthy one.
//
// The loader is injectable (fileSystem, loadModule, log), so none of this needs
// a real services tree or a real boot. The service manager is the real one --
// it is the collaborator under contract, not a detail to stub.

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const ServiceManager = require("../src/services/serviceManager");
const { loadCoreServices } = require("../src/coreServiceLoader");

const ROOT = path.join("X:", "services");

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
  const lines = { debug: [], warn: [], err: [], success: [], spacer: 0, critical: [] };
  return {
    lines,
    debug: (message) => lines.debug.push(message),
    warn: (message) => lines.warn.push(message),
    err: (message) => lines.err.push(message),
    success: (message) => lines.success.push(message),
    spacer: () => { lines.spacer += 1; },
    line: () => { lines.spacer += 1; },
    criticalAlert: (title, rows, options) =>
      lines.critical.push({ title, rows, options }),
  };
}

// A service class whose instances carry the name the manager registers under.
function serviceClass(name) {
  return class {
    constructor() {
      this.name = name;
    }
  };
}

// The fixtures' service classes are plain classes, not BaseService subclasses,
// so these cases recognise any class; the real rule has its own case below.
const isAnyClass = (value) =>
  typeof value === "function" && /^class[\s{]/.test(Function.prototype.toString.call(value));

// `modules` maps a file name to what requiring it yields; a function value that
// is not a service class is called to produce the export (or to throw).
function runLoader(files, modules, options = {}) {
  const log = recordingLog();
  const serviceManager = options.serviceManager || new ServiceManager();
  const summary = loadCoreServices(ROOT, serviceManager, {
    fileSystem: fakeFileSystem({ [ROOT]: { dirs: [], files } }),
    loadModule: (fullPath) => {
      const entry = modules[path.basename(fullPath)];
      return typeof entry === "function" && !entry.prototype ? entry() : entry;
    },
    log,
    isServiceClass: "isServiceClass" in options ? options.isServiceClass : isAnyClass,
  });
  return { summary, log, serviceManager };
}

test("by default only BaseService subclasses register; helper functions beside them do not", () => {
  const BaseService = require("../src/services/baseService");
  class EditorService extends BaseService {
    constructor() {
      super("editor");
    }
  }
  function isAuthorized() { return true; }
  const { summary, serviceManager, log } = runLoader(["editorService.js"], {
    "editorService.js": { EditorService, isAuthorized, getLevelEditor() {} },
  }, { isServiceClass: undefined });

  assert.ok(serviceManager.lookup("editor"));
  assert.deepStrictEqual(summary.registered, ["editor"]);
  assert.deepStrictEqual(summary.failures, []);
  assert.deepStrictEqual(log.lines.critical, []);
});

test("a constructor export is constructed and registered", () => {
  const { summary, serviceManager } = runLoader(["alphaService.js"], {
    "alphaService.js": serviceClass("alpha"),
  });

  assert.strictEqual(serviceManager.lookup("alpha").name, "alpha");
  assert.deepStrictEqual(summary.registered, ["alpha"]);
  assert.deepStrictEqual(summary.failures, []);
});

test("an object of constructors registers every service in it", () => {
  // Both export shapes are real and in the tree today. Neither is a proposed
  // abstraction, so neither is allowed to become the only one that works.
  const { summary, serviceManager } = runLoader(["pairService.js"], {
    "pairService.js": () => ({
      First: serviceClass("first"),
      Second: serviceClass("second"),
    }),
  });

  assert.deepStrictEqual(summary.registered, ["first", "second"]);
  assert.strictEqual(serviceManager.lookup("second").name, "second");
});

test("a failed require and a failed construction are different stages", () => {
  // This is the distinction the one try/catch in index.js could not make. "This
  // file will not load" and "this service threw while starting up" both came
  // out as `failed to load service from ...`, which sent an operator to read the
  // wrong file.
  const { summary } = runLoader(
    ["willNotLoadService.js", "willNotBuildService.js", "fineService.js"],
    {
      "willNotLoadService.js": () => { throw new Error("Cannot find module './gone'"); },
      "willNotBuildService.js": class {
        constructor() { throw new Error("market table missing"); }
      },
      "fineService.js": serviceClass("fine"),
    },
  );

  assert.deepStrictEqual(
    summary.failures.map((failure) => [failure.serviceName, failure.stage]),
    [["willNotLoadService", "load"], ["willNotBuildService", "construct"]],
  );
  assert.match(summary.failures[0].message, /Cannot find module/);
  assert.match(summary.failures[1].message, /market table missing/);
  // One broken service does not take the ones after it with it.
  assert.deepStrictEqual(summary.registered, ["fine"]);
});

test("a service the manager refuses is a registration failure, not a crash", () => {
  // The manager rejects a service with no `name`, because it would have nothing
  // to dispatch to. That is a third distinct stage: the file loaded and the
  // object built, and the manager still has not got it.
  const { summary, serviceManager } = runLoader(
    ["namelessService.js", "fineService.js"],
    {
      "namelessService.js": class { constructor() { this.title = "oops"; } },
      "fineService.js": serviceClass("fine"),
    },
  );

  assert.strictEqual(summary.failures.length, 1);
  assert.strictEqual(summary.failures[0].stage, "register");
  assert.strictEqual(summary.failures[0].serviceName, "namelessService");
  assert.deepStrictEqual(serviceManager.getServiceNames(), ["fine"]);
});

test("a *Service.js file that exports no service is rejected, not counted", () => {
  // The old loader's `else` branch fell through in silence, so a file renamed
  // to *Service.js by accident -- or one whose export was commented out mid-edit
  // -- left no trace at all. It is not a failure, but boot should not pretend it
  // discovered a service either.
  const { summary } = runLoader(["constantsService.js", "fineService.js"], {
    "constantsService.js": () => ({ MAX_JUMPS: 3 }),
    "fineService.js": serviceClass("fine"),
  });

  assert.deepStrictEqual(
    summary.rejected.map((entry) => entry.serviceName),
    ["constantsService"],
  );
  assert.deepStrictEqual(summary.registered, ["fine"]);
  assert.deepStrictEqual(summary.failures, []);
});

test("two services claiming one name are named in the summary", () => {
  // The manager lets the second overwrite the first and logs a warn about it,
  // which during a 205-service boot is a line nobody reads. The service the
  // operator thinks is running is then not the one dispatch reaches. The
  // overwrite is left alone -- that is dispatch behaviour, not the loader's --
  // but it stops being invisible.
  const { summary } = runLoader(["firstService.js", "secondService.js"], {
    "firstService.js": serviceClass("market"),
    "secondService.js": serviceClass("market"),
  });

  assert.deepStrictEqual(
    summary.duplicates.map((entry) => entry.serviceName),
    ["market"],
  );
  assert.match(summary.duplicates[0].path, /secondService\.js$/);
});

test("services are found below nested directories and share one summary", () => {
  // The real tree is a directory per domain -- market, mining, corporation --
  // and some of those nest again. All of it is one boot, so all of it is one
  // summary rather than one per directory level.
  const log = recordingLog();
  const serviceManager = new ServiceManager();
  const tree = {
    [ROOT]: { dirs: ["market"], files: ["serviceManager.js", "topService.js"] },
    [path.join(ROOT, "market")]: { dirs: ["orders"], files: ["baseService.js", "marketService.js"] },
    [path.join(ROOT, "market", "orders")]: { dirs: [], files: ["orderService.js"] },
  };
  const summary = loadCoreServices(ROOT, serviceManager, {
    fileSystem: fakeFileSystem(tree),
    loadModule: (fullPath) =>
      serviceClass(path.basename(fullPath, "Service.js")),
    log,
    isServiceClass: isAnyClass,
  });

  assert.deepStrictEqual(summary.registered.sort(), ["market", "order", "top"]);
  // baseService.js and serviceManager.js are framework, not services, and are
  // never discovered in the first place.
  assert.strictEqual(summary.discovered.length, 3);
});

test("a lost service is reported once at the end, not only mid-startup", () => {
  // The old behaviour was one log.err in the middle of a startup that prints
  // hundreds of lines, followed by `registered N services` with nothing to
  // compare N against. A server missing a game feature read as a healthy one.
  const { log } = runLoader(["aliveService.js", "brokenService.js"], {
    "aliveService.js": serviceClass("alive"),
    "brokenService.js": () => { throw new Error("Cannot find module './gone'"); },
  });

  assert.strictEqual(log.lines.critical.length, 1);
  const alert = log.lines.critical[0];
  assert.match(alert.title, /CORE SERVICE DID NOT REGISTER/);
  assert.ok(
    alert.rows.some((row) => row.includes("brokenService") && row.includes("load")),
    `the alert does not name the service and stage: ${JSON.stringify(alert.rows)}`,
  );
});

test("a clean boot raises no alert and says what it registered", () => {
  const { log, summary } = runLoader(["alphaService.js", "betaService.js"], {
    "alphaService.js": serviceClass("alpha"),
    "betaService.js": serviceClass("beta"),
  });

  assert.strictEqual(log.lines.critical.length, 0);
  assert.deepStrictEqual(summary.failures, []);
  assert.ok(
    log.lines.success.some((line) => /\b2\b.*\b2\b/.test(line)),
    `no line reported the registered count against what was found: ` +
      `${JSON.stringify(log.lines.success)}`,
  );
});

test("a boot that lost a service does not print a healthy-looking count", () => {
  // `registered N services` was the whole problem: with nothing to compare N
  // against, a boot two services short read exactly like a complete one.
  const { log } = runLoader(
    ["aliveService.js", "brokenService.js", "alsoBrokenService.js"],
    {
      "aliveService.js": serviceClass("alive"),
      "brokenService.js": () => { throw new Error("boom"); },
      "alsoBrokenService.js": () => { throw new Error("boom"); },
    },
  );

  assert.deepStrictEqual(
    log.lines.success, [],
    `a lossy boot printed a success line: ${JSON.stringify(log.lines.success)}`,
  );
  assert.ok(
    log.lines.warn.some((line) => line.includes("1") && line.includes("3")),
    `no line reported 1 registered out of 3 found: ${JSON.stringify(log.lines.warn)}`,
  );
});

test("an unreadable services directory is an alert, not a boot stack trace", () => {
  // A server with no game services at all is the loudest version of the same
  // failure, and it used to surface as an unhandled ENOENT out of readdirSync.
  const log = recordingLog();
  const summary = loadCoreServices(path.join("X:", "nope"), new ServiceManager(), {
    fileSystem: fakeFileSystem({}),
    loadModule: () => { throw new Error("must not be called"); },
    log,
  });

  assert.deepStrictEqual(summary.registered, []);
  assert.strictEqual(summary.failures.length, 1);
  assert.strictEqual(summary.failures[0].stage, "scan");
  assert.strictEqual(log.lines.critical.length, 1);
});
