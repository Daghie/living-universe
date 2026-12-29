"use strict";

// Port to stock 261126.2, piece P2d: the shipped config, the world bootstrap and the package files
// are stock's with LU's additions on top. Each row names one decision of that merge and fails if
// the decision is undone (a stage re-added, an LU key lost, a stock-removed key back, a lock that
// no longer matches its package.json).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
const readJson = (...parts) => JSON.parse(read(...parts));

test("bootstrap: stock's stages are present, the removed sovereignty reset is gone, LU's stages are kept", () => {
  const bootstrap = read("server", "bootstrap.js");
  const stages = /const PRODUCTION_STAGES = \{([\s\S]*?)\n\};/.exec(bootstrap);
  assert.ok(stages, "stage table found");
  for (const stage of ["validateStaticTables", "startLiveEvents", "startXEve", "preloadDatabase"]) {
    assert.match(stages[1], new RegExp(`\\b${stage}:`), `${stage} stage`);
  }
  assert.doesNotMatch(bootstrap, /resetSovereignty|sovResetMarker|sovereigntyOneTimeParityReset|applySovereigntyResetAtStartup/);
  assert.doesNotMatch(bootstrap, /syncStaticTables/, "stock replaced the sync stage with validation");
  // Port 261223.2: stock's own loader runs as it is; LU only checks after it what did not register.
  const register = /\nfunction registerServices\(serviceManager\) \{([\s\S]*?)\r?\n\}/.exec(bootstrap);
  assert.ok(register, "registerServices found");
  const stockLoad = register[1].search(/^ {2}loadServices\(servicesDir\);/m);
  const luCheck = register[1].search(/^ {2}require\("\.\/src\/coreServiceLoader"\)\.reportUnregistered\(servicesDir, serviceManager\);/m);
  assert.ok(stockLoad > 0, "stock's core service loader");
  assert.ok(luCheck > stockLoad, "LU's missing-service alert runs after stock's loader");
});

test("a game service that is on disk but did not register raises one alert that names it", (t) => {
  const BaseService = require("../src/services/baseService");
  const { reportUnregistered } = require("../src/coreServiceLoader");
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "unregistered-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "deep"));
  const files = ["goodService.js", path.join("deep", "brokenService.js"), "silentService.js", "helperService.js", "baseService.js", "other.js"]
    .map((name) => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, "");
  class Good extends BaseService {}
  class Silent extends BaseService {}
  const manager = { _services: new Map([["good", new Good("good")]]) };
  // brokenService is not in the cache (its require threw); silentService loaded but no instance is registered.
  const cache = { [files[0]]: { exports: Good }, [files[2]]: { exports: { Silent } }, [files[3]]: { exports: { help() {} } } };
  const alerts = [];
  const log = { criticalAlert: (title, rows) => alerts.push(rows.map((row) => row.split(":")[0]).sort()) };
  assert.deepEqual(reportUnregistered(dir, manager, { cache, log }).map((row) => row.serviceName).sort(), ["brokenService", "silentService"]);
  assert.deepEqual(alerts, [["brokenService (load)", "silentService (start)"]], "one alert, both named");

  cache[files[1]] = { exports: {} };
  manager._services.set("silent", new Silent("silent"));
  assert.deepEqual(reportUnregistered(dir, manager, { cache, log }), []);
  assert.equal(alerts.length, 1, "a complete start raises nothing");
});

test("gameplay.json: LU's keys kept, stock's new section taken, stock-removed sections gone", () => {
  const gameplay = readJson("config", "gameplay.json");
  assert.equal(gameplay.characters.newCharacterStartingIsk, 2000000, "LU starting ISK");
  assert.equal(gameplay.sandbox.sandboxRatLootChanceMultiplier, 1, "LU sandbox section");
  assert.equal(gameplay.characters.newCharacterExperienceMode, "disabled", "stock's shipped default");
  assert.equal(gameplay.academyShips.academyShipsEnabled, true, "stock's academy ships section");
  // 261130.2 re-added a sovereignty section, but it is not the removed one-time reset: only the two index
  // multipliers, and the reset key itself stays out (bootstrap + LEGACY_TOMBSTONES hold the rest).
  assert.deepEqual(Object.keys(gameplay.sovereignty || {}).sort(),
    ["sovereigntyIndexDecayMultiplier", "sovereigntyIndexGainMultiplier"], "stock's sovereignty section, not the removed reset");
  assert.equal("sovereigntyOneTimeParityReset" in (gameplay.sovereignty || {}), false,
    "the removed sovereignty one-time parity reset stays out of gameplay.json");
  assert.equal("combat" in gameplay, false, "stock removed turretHitChanceAdditive");
});

test("config manager: the three keys stock removed are refused tombstones, not live settings", () => {
  const manager = read("server", "src", "config", "manager.js");
  const tombstones = /const LEGACY_TOMBSTONES = new Set\(\[([\s\S]*?)\]\);/.exec(manager);
  assert.ok(tombstones);
  for (const key of ["playerConnectToken", "sovereigntyOneTimeParityReset", "turretHitChanceAdditive"]) {
    assert.match(tombstones[1], new RegExp(`"${key}"`), key);
  }
});

test("package files: Node 26 engines on both packages, and the server lock is the lock of server/package.json", () => {
  for (const file of [["package.json"], ["server", "package.json"]]) {
    const pkg = readJson(...file);
    if (pkg.engines) assert.equal(pkg.engines.node, "^26.13.1", file.join("/"));
  }
  assert.equal(readJson("package.json").engines.node, "^26.13.1");
  const pkg = readJson("server", "package.json");
  const lock = readJson("server", "package-lock.json");
  const root = lock.packages[""];
  assert.equal(root.name, pkg.name);
  assert.equal(root.version, pkg.version);
  assert.deepEqual(root.dependencies, pkg.dependencies, "lock dependencies equal package.json");
  assert.deepEqual(root.devDependencies || {}, pkg.devDependencies || {}, "lock devDependencies equal package.json");
  assert.equal(root.engines && root.engines.node, pkg.engines && pkg.engines.node);
  for (const name of Object.keys(pkg.dependencies)) {
    assert.ok(lock.packages[`node_modules/${name}`], `${name} is locked`);
  }
  assert.match(lock.packages["node_modules/better-sqlite3"].version, /^13\./, "stock's native SQLite 13");
});
