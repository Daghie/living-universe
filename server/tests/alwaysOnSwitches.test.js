"use strict";

// 1.0.2 (owner, 19 Dec 2026): mining missions, the X-Eve load watchdog and traffic protection have no on/off
// switch. An old settings file or environment that says false changes nothing.

// Set BEFORE anything reads config: this is the old "off" a player or operator may still have. testEnv sets
// EVEJS_X_EVE_ENABLED to "false" on its own; the two retired variables are named here.
require("./helpers/testEnv")({ retiredMiningMissions: "false", retiredConflictProtection: "false" });

const Module = require("node:module");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const src = path.join(repoRoot, "server/src");
const schemaDefinitions = require(path.join(src, "config/schema"));
const { createConfigManager } = require(path.join(src, "config/manager"));

const SWITCHES = [
  ["miningMissions", "miningMissionsEnabled", "EVEJS_MINING_MISSIONS"],
  ["xEve", "xEveEnabled", "EVEJS_X_EVE_ENABLED"],
  ["livingConflict", "livingConflictProtectionEnabled", "EVEJS_LIVING_CONFLICT_PROTECTION_ENABLED"],
];
// Shipped in 1.0.1's profile: they stay there as ignored keys so the update keeps a player's file as it is.
const KEPT_IN_PROFILE = ["xEveEnabled", "livingConflictProtectionEnabled"];
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), "utf8"));

test("the environment of this file says false for all three switches", () => {
  for (const [, , env] of SWITCHES) assert.equal(process.env[env], "false", env);
});

test("the three switches are not settings, gates or shipped config/xeve.json keys", () => {
  const gates = require(path.join(src, "config/subsystemGates"));
  const shipped = readJson(repoRoot, "config", "xeve.json");
  for (const [section, key, env] of SWITCHES) {
    assert.equal(schemaDefinitions.some((entry) => entry.key === key || entry.envVar === env), false, `${key} is still in the schema`);
    assert.equal(Object.values(gates.GATES).some((gate) => gate.key === key), false, `${key} is still a gate`);
    assert.equal(key in (shipped[section] || {}), false, `${key} is still in config/xeve.json`);
  }
});

test("an old xeve.json and override profile saying false boot, and the keys are ignored", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-alwayson-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  createConfigManager({ rootDir: root, schemaDefinitions }).initializeConfigFiles();
  const file = path.join(root, "config", "xeve.json");
  const raw = readJson(file);
  for (const [section, key] of SWITCHES) raw[section] = { ...raw[section], [key]: false };
  // Settings trap: a section whose keys are ALL retired stops the boot, so each one must keep a live key.
  for (const [section] of SWITCHES) assert.ok(schemaDefinitions.some((entry) => entry.section === section), `${section} has no live key left`);
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + "\n");
  fs.writeFileSync(path.join(root, "evejs.config.x-eve.local.json"),
    JSON.stringify(Object.fromEntries(SWITCHES.map(([, key]) => [key, false]))));
  const config = createConfigManager({ rootDir: root, schemaDefinitions });
  for (const [, key] of SWITCHES) assert.equal(key in config, false, `${key} reappeared as a setting`);
});

test("an update keeps the player's profile byte-exact, false values included", () => {
  const { carryJson } = require(path.join(repoRoot, "tools/lu-update/fullTree"));
  const release = fs.readFileSync(path.join(repoRoot, "evejs.config.x-eve.json"), "utf8");
  let player = release;
  for (const key of KEPT_IN_PROFILE) {
    assert.equal(readJson(repoRoot, "evejs.config.x-eve.json")[key], true, `${key} must stay in the shipped profile`);
    player = player.replace(`"${key}": true`, `"${key}": false`);
    assert.ok(player.includes(`"${key}": false`));
  }
  const carried = carryJson(player, release, new Set(schemaDefinitions.map((entry) => entry.key)));
  assert.equal(carried.text, player);
  assert.deepEqual(carried.dropped, []);
});

// Who may still name a retired switch, and why. Anything else that ships or starts the server may not.
const TOMBSTONE_LIST = "server/src/config/manager.js";
const ALLOWED = [
  [TOMBSTONE_LIST, "the ignored-key list itself"],
  ["evejs.config.x-eve.json", "shipped profile tombstone: an update keeps the player's file as it is"],
  ["packaging/legacy/", "historical patch files"],
  ["packaging/patches/", "frozen overlay of the old installer: its own older code still has the switch"],
  ["packaging/internal/modules/classify.go", "module index of that overlay (listing marker and profile-key check only)"],
  ["server/scripts/verifyXEveCore.js", "already failing on 1.0.1 (shipped-default assert); listed, not repaired"],
  ["server/scripts/verifyLivingEconomyReplacementInputReservation.js", "already failing on 1.0.1 (station fixture); listed, not repaired"],
];
const SCANNED = /(\.(js|cjs|mjs|json|py|ps1|bat|sh|go|html|patch|ya?ml|toml|env)|(^|\/)Dockerfile)$/u;
const SKIPPED_DIRS = new Set([".git", "node_modules", "_local", "target", "docs", "doc", "nimbalyst-local", "content-packs"]);

function filesNaming(names) {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(repoRoot, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && rel !== "server/tests") walk(full);
      } else if (entry.isFile() && SCANNED.test(rel) && !/(\.test\.[cm]?js|_test\.go)$/u.test(rel)) {
        if (names.test(fs.readFileSync(full, "utf8"))) hits.push(rel);
      }
    }
  };
  walk(repoRoot);
  return hits;
}

for (const [, key, env] of SWITCHES) {
  test(`nothing that ships or starts the server reads ${key} (the Monitor cannot offer it)`, () => {
    const extra = key === "livingConflictProtectionEnabled" ? '|livingConflict\\.protection"' : "";
    const hits = filesNaming(new RegExp(`\\b${key}\\b|\\b${env}\\b${extra}`, "u"));
    assert.ok(hits.includes(TOMBSTONE_LIST), "the scan did not reach server/src");
    assert.deepEqual(hits.filter((rel) => !ALLOWED.some(([allowed]) => rel === allowed ||
      (allowed.endsWith("/") && rel.startsWith(allowed)))), []);
  });
}

// The real kernel start of server/bootstrap.js: every other stage off, the kernel and the heavy
// installers replaced, so only the code under `stages.startXEve` decides.
async function bootKernel(t, { start, reconcile = { success: true } }) {
  const realConfig = require(path.join(src, "config"));
  const seen = { startOptions: [], stops: 0, reconciles: 0, space: {} };
  const stubs = {
    // A copy: the real config object is read-only, and bootstrap must not write config files here.
    "src/config": { ...realConfig, initializeConfigFiles: () => ({ createdFiles: [], hydratedFiles: [], version: {} }) },
    "network/tcp": () => {}, // loading it pulls in the whole game
    installEventRuntime: { install() {} },
    contentPackManager: { initializeContentPacks: () => [] },
    installHomefront: { installHomefront() {} },
    installIncursions: { installIncursions() {} },
    installObservatoryFlashpoints: { installObservatoryFlashpoints() {} },
    dungeonAuthority: { initializeDungeonAuthority() {} },
    "space/runtime": seen.space,
    xEveRuntime: {
      start(options) { seen.startOptions.push(options); return start; },
      stop() { seen.stops += 1; },
    },
    xEveEventBridge: { reconcileRecentLivingEconomyEvents: () => { seen.reconciles += 1; return reconcile; } },
  };
  const bootstrap = path.join(repoRoot, "server/bootstrap.js");
  const load = Module._load;
  Module._load = function loadForBootstrap(request, parent, isMain) {
    if (parent?.filename === bootstrap) {
      const wanted = request.split(path.sep).join("/");
      const name = Object.keys(stubs).find((key) => wanted.endsWith(`/${key}`));
      if (name) return stubs[name];
    }
    return load.call(this, request, parent, isMain);
  };
  t.after(() => { Module._load = load; });
  const { bootWorld, PRODUCTION_STAGES } = require(bootstrap);
  const stages = Object.fromEntries(Object.keys(PRODUCTION_STAGES).map((key) => [key, key === "startXEve"]));
  let error = null;
  await bootWorld(stages).catch((caught) => { error = caught; });
  return { ...seen, error };
}

const READY = { success: true, data: { started: true, enabled: true, scheduler: { backlogTotal: 0 } } };

test("the server start gives the X-Eve kernel the space runtime and reconciles the journal", async (t) => {
  const boot = await bootKernel(t, { start: READY });
  assert.equal(boot.error, null);
  assert.equal(boot.startOptions.length, 1);
  assert.equal(boot.startOptions[0].spaceRuntime, boot.space, "the watchdog gets no space runtime");
  assert.equal(boot.reconciles, 1);
});

test("a kernel that fails to start stops the server start", async (t) => {
  const failed = await bootKernel(t, { start: { success: false, errorMsg: "X_BROKEN" } });
  assert.equal(failed.error?.message, "X_BROKEN");
  const idle = await bootKernel(t, { start: { success: true, data: { started: false } } });
  assert.equal(idle.error?.message, "X_EVE_RUNTIME_NOT_READY");
});

test("a failed journal check stops the kernel and the server start", async (t) => {
  const boot = await bootKernel(t, { start: READY, reconcile: { success: false, errorMsg: "X_JOURNAL" } });
  assert.match(String(boot.error?.message), /reconciliation failed: X_JOURNAL/);
  assert.equal(boot.stops, 1);
});

test("the X-Eve watchdog is on although the environment says false", () => {
  const bridge = require(path.join(src, "services/xEve/xEveEventBridge"));
  assert.equal(bridge.getStatus({ refresh: false }).enabled, true);
  // Not skipped as disabled: the bridge goes on to check the event itself.
  assert.equal(bridge.publishLivingUniverseEvent({}).errorMsg, "X_EVE_SOURCE_EVENT_ID_REQUIRED");
});

test("mining missions are on although the environment says false", () => {
  assert.equal(require(path.join(src, "_secondary/miningMissions/server")).enabled, true);
});

test("traffic protection runs whenever the conflict engine does", () => {
  const protection = require(path.join(src, "space/npc/ambientTraffic/livingModules/livingProtection"));
  assert.equal(protection.gateKey, "livingConflictEnabled");
  assert.equal(protection.gateOf, "livingConflict");
});
