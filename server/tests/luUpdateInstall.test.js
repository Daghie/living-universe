"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const { WORLD, MARKET, abs, dbRows, makePackage, makeWorld, readText, tempDir, writeFile } = require("./helpers/luUpdateP5Fakes");
const { installRelease } = require("../../tools/lu-update/install");
const { detectInstallShape } = require("../../tools/lu-update/inventory");
const { readStamp } = require("../../tools/lu-update/stamp");

const CLI = path.resolve(__dirname, "../../tools/lu-update.js");
const RECEIPT = "_local/lu-install/install.json";
const BIRTH = "_local/gameStore/lu-world-birth.json";
const TRACKED = ".evejs-installed-files.json";
const LIVE_EVENT_CATALOG = "server/src/gameStore/data/liveEventDefinitions/data.json";
const GENERATED_TABLE = "server/src/gameStore/data/characters/data.json";

function run(...args) {
  const env = { ...process.env };
  delete env.EVEJS_DATA_ROOT;
  delete env.EVEJS_GAMESTORE_DATA_DIR;
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env, timeout: 30_000 });
}

async function runWithWriterCapability(...args) {
  // This fixture never compiles or runs Rust. Keep the public CLI dispatch and
  // real inventory/SQL, modeling only the external writer capability response.
  const output = [];
  const status = await require("../../tools/lu-update.js").main(args, {
    interactive: false, write: (text) => output.push(text),
    updateDeps: { checkWriterBaseline: () => ({ ok: true, protocol: 1 }), checkWorldWriterBaseline: () => ({ ok: true, protocol: 1 }) },
  });
  return { status, stdout: output.join(""), stderr: "" };
}

function succeeds(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

function refuses(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stdout + result.stderr);
}

function json(root, rel) {
  return JSON.parse(readText(root, rel));
}

test("first install previews, then copies only the release and records its identity", (t) => {
  const pkg = makePackage(t, {
    guard: true,
    worldDataLevel: 1,
    steps: { "0001-schema.js": "module.exports = { level: 1, description: 'first schema', check() { return true; }, apply() {} };\n" },
    extraFiles: {
      "tools/install-hooks.js": "// development-only npm prepare helper\n",
      "tools/install-hooks.ps1": "# development-only hook helper\n",
      ".env": "OWNER_SETTING=personal\n",
      "evejs.config.local.json": "{\"personal\":true}\n",
      "tools/ClientSETUP/scripts/EvEJSConfig.bat": "set LOCAL_PATH=owner\n",
      "node_modules/stale.txt": "source dependencies\n",
      "server/node_modules/stale.txt": "source server dependencies\n",
      "_local/certs/owner.pem": "not for distribution\n",
      "_backup/source-note.txt": "existing backup\n",
      [MARKET]: "source market\n",
      [LIVE_EVENT_CATALOG]: "{\"events\":[]}\n",
      [GENERATED_TABLE]: "{\"sourceCharacter\":true}\n",
    },
  });
  const incomingManifest = { ...json(pkg, "package.json"), scripts: { prepare: "node tools/install-hooks.js", start: "node server" } };
  writeFile(pkg, "package.json", JSON.stringify(incomingManifest));
  makeWorld(abs(pkg, WORLD));
  const parent = tempDir(t, "lu-first-install");
  const target = path.join(parent, "Living Universe Test");

  succeeds(run("install", pkg, "--install", target, "--dry-run"));
  assert.deepEqual(fs.readdirSync(parent), []);
  refuses(run("install", pkg, "--install", target));
  assert.deepEqual(fs.readdirSync(parent), []);

  succeeds(run("install", pkg, "--install", target, "--yes"));
  assert.deepEqual(fs.readdirSync(parent), ["Living Universe Test"]);
  for (const rel of [
    "StartServer.bat", "package-lock.json", "server/package.json", "server/package-lock.json",
    "tools/lu-update.js", "config/version.json", "config/server.json", "config/xeve.json",
    "evejs.config.x-eve.json", "server/src/a.js", LIVE_EVENT_CATALOG,
  ]) {
    assert.deepEqual(fs.readFileSync(abs(target, rel)), fs.readFileSync(abs(pkg, rel)), rel);
  }
  for (const rel of [
    WORLD, MARKET, ".env", "evejs.config.local.json", "tools/ClientSETUP/scripts/EvEJSConfig.bat",
    "node_modules", "server/node_modules", "_local/certs/owner.pem", "_backup",
    "tools/install-hooks.js", "tools/install-hooks.ps1", GENERATED_TABLE,
  ]) {
    assert.equal(fs.existsSync(abs(target, rel)), false, rel);
  }
  assert.deepEqual(json(target, "package.json"), { ...incomingManifest, scripts: { start: "node server" } });
  assert.deepEqual(json(pkg, "package.json"), incomingManifest);
  const expectedStamp = readStamp(pkg).stamp;
  const installedStamp = readStamp(target);
  assert.equal(installedStamp.present, true);
  assert.deepEqual(installedStamp.stamp, expectedStamp);
  const receipt = json(target, RECEIPT);
  assert.equal(receipt.schema, "lu.full-install.v1");
  assert.equal(receipt.luRelease, expectedStamp.luRelease);
  assert.equal(receipt.bundle, expectedStamp.bundle);
  assert.equal(receipt.sourceCommit, expectedStamp.commit);
  assert.equal(receipt.evejsVersion, expectedStamp.evejsVersion);
  assert.equal(json(target, BIRTH).level, expectedStamp.worldDataLevel);
  assert.equal(detectInstallShape(target).shape, "full-install");
  const tracked = json(target, TRACKED);
  assert.equal(tracked.schema, "evejs.installed-files.v1");
  assert.ok(tracked.files.includes("server/src/a.js"));
  assert.ok(tracked.files.includes(LIVE_EVENT_CATALOG));
  for (const rel of ["config/lu-version.json", RECEIPT, BIRTH, WORLD, MARKET, GENERATED_TABLE]) {
    assert.equal(tracked.files.includes(rel), false, rel);
  }
});

test("first install refuses missing arguments, unsafe destinations, and shipped links", (t) => {
  const pkg = makePackage(t, { guard: true });
  const parent = tempDir(t, "lu-install-refused");
  const empty = path.join(parent, "existing empty");
  fs.mkdirSync(empty);
  const missingParent = path.join(parent, "missing", "target");

  refuses(run("install", pkg, "--yes"));
  refuses(run("install", pkg, "--install", empty, "--yes"));
  refuses(run("install", pkg, "--install", missingParent, "--yes"));
  assert.deepEqual(fs.readdirSync(empty), []);
  assert.deepEqual(fs.readdirSync(parent), ["existing empty"]);

  const linked = path.join(parent, "linked destination");
  const linkedRelease = path.join(parent, "linked release");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(empty, linked, linkType);
  fs.symlinkSync(pkg, linkedRelease, linkType);
  const newPath = path.join(parent, "should not exist");
  refuses(run("install", pkg, "--install", linked, "--yes"));
  refuses(run("install", linkedRelease, "--install", newPath, "--yes"));
  assert.deepEqual(fs.readdirSync(empty), []);

  fs.symlinkSync(empty, abs(pkg, "server/shipped-link"), linkType);
  refuses(run("install", pkg, "--install", newPath, "--yes"));
  assert.deepEqual(fs.readdirSync(parent).sort(), ["existing empty", "linked destination", "linked release"]);
});

test("first install accepts a linked parent for both the release and the destination", (t) => {
  const pkg = makePackage(t, { guard: true });
  const root = tempDir(t, "lu-install-linked-home");
  const realHome = path.join(root, "var home");
  const home = path.join(root, "home");
  const release = path.join(realHome, "unpacked release");
  fs.mkdirSync(path.join(realHome, "Games"), { recursive: true });
  fs.cpSync(pkg, release, { recursive: true });
  fs.symlinkSync(realHome, home, process.platform === "win32" ? "junction" : "dir");

  const dest = path.join(home, "Games", "Living Universe");
  const source = path.join(home, "unpacked release");
  const preview = run("install", source, "--install", dest, "--dry-run");
  succeeds(preview);
  assert.match(preview.stdout, /additional disk space/);
  assert.equal(fs.existsSync(dest), false);
  const result = run("install", source, "--install", dest, "--yes");
  succeeds(result);
  if (process.platform === "linux") assert.match(result.stdout, /Linux runtime setup.*docs\/LU-UPDATE-TOOL\.md/);
  assert.deepEqual(readStamp(dest).stamp, readStamp(release).stamp);
  assert.ok(fs.existsSync(path.join(realHome, "Games", "Living Universe", RECEIPT)));
  refuses(run("install", source, "--install", path.join(home, "unpacked release", "inside"), "--yes"));
});

test("status lists interrupted install staging beside the target without touching it", (t) => {
  const parent = tempDir(t, "lu-install-leftovers");
  const stage = fs.mkdtempSync(path.join(parent, ".lu-install-"));
  writeFile(stage, "partial.txt", "keep for inspection\n");
  const unrelated = path.join(parent, ".lu-install-personal");
  fs.mkdirSync(unrelated);
  fs.symlinkSync(stage, path.join(parent, ".lu-install-AbCd99"), process.platform === "win32" ? "junction" : "dir");
  const target = path.join(parent, "not installed yet");
  const result = run("status", "--install", target, "--json");
  succeeds(result);
  assert.deepEqual(JSON.parse(result.stdout).installStaging, [fs.realpathSync.native(stage)]);
  assert.equal(fs.existsSync(target), false);
  assert.equal(readText(stage, "partial.txt"), "keep for inspection\n");
});

test("first install rejects missing or conflicting package identity without staging", (t) => {
  const parent = tempDir(t, "lu-install-metadata");
  const target = path.join(parent, "target");
  for (const options of [
    { stamp: false }, { bundle: 0 }, { commit: "short" }, { stampEvejs: "251110.1" }, { worldDataLevel: 1 },
  ]) {
    const pkg = makePackage(t, { guard: true, ...options });
    refuses(run("install", pkg, "--install", target, "--yes"));
    assert.deepEqual(fs.readdirSync(parent), []);
  }
});

test("first install rejects a prior install as a release and market data outside the market folder", (t) => {
  const parent = tempDir(t, "lu-install-source-boundaries");
  const target = path.join(parent, "target");
  const receipt = { schema: "lu.full-install.v1", sourceCommit: "b".repeat(40), luRelease: "261114.1",
    bundle: 23, evejsVersion: "261108.1" };
  const caseFiles = [
    [RECEIPT, JSON.stringify(receipt), /existing installation/],
    [TRACKED, JSON.stringify({ schema: "evejs.installed-files.v1", files: ["server/index.js"] }), /existing installation/],
    ["externalservices/market-server/config/market-server.local.toml",
      "[storage]\ndatabase_path = \"../../outside-market.sqlite\"\n", /outside its own market folder/],
  ];
  for (const [rel, contents, reason] of caseFiles) {
    const pkg = makePackage(t, { guard: true });
    writeFile(pkg, rel, contents);
    writeFile(pkg, "outside-market.sqlite", "do not touch\n");
    const result = run("install", pkg, "--install", target, "--yes");
    refuses(result);
    assert.match(result.stderr + result.stdout, reason);
    assert.deepEqual(fs.readdirSync(parent), []);
    assert.equal(readText(pkg, rel), contents);
    assert.equal(readText(pkg, "outside-market.sqlite"), "do not touch\n");
  }
});

test("first-install preview does not execute migration code", (t) => {
  const parent = tempDir(t, "lu-install-preview");
  const target = path.join(parent, "target");
  const marker = path.join(parent, "migration-loaded.txt");
  const migration = [
    "require(\"node:fs\").writeFileSync(" + JSON.stringify(marker) + ", \"loaded\");",
    "module.exports = { level: 1, description: \"first schema\", check() { return true; }, apply() {} };",
  ].join("\n");
  const pkg = makePackage(t, { guard: true, worldDataLevel: 1, steps: { "0001-schema.js": migration } });

  succeeds(run("install", pkg, "--install", target, "--dry-run"));
  assert.deepEqual(fs.readdirSync(parent), []);
  refuses(run("install", pkg, "--install", target));
  assert.deepEqual(fs.readdirSync(parent), []);

  succeeds(run("install", pkg, "--install", target, "--yes"));
  assert.equal(fs.readFileSync(marker, "utf8"), "loaded");
  assert.deepEqual(fs.readdirSync(parent).sort(), ["migration-loaded.txt", "target"]);
  assert.equal(json(target, BIRTH).level, 1);
});

test("a release file disappearing after confirmation rolls back only the staged install", async (t) => {
  const missing = "server/src/zz-missing.js";
  const pkg = makePackage(t, { guard: true, extraFiles: { [missing]: "// staged late\n" } });
  const parent = tempDir(t, "lu-install-copy-failed");
  const target = path.join(parent, "target");
  writeFile(parent, "existing/save.txt", "keep this\n");
  const original = readText(pkg, "server/src/a.js");

  const result = await installRelease(target, pkg, {
    async confirm() {
      fs.unlinkSync(abs(pkg, missing));
      return true;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "INSTALL_FAILED");
  assert.match(result.refusals[0].message, /zz-missing\.js/);
  assert.deepEqual(fs.readdirSync(parent), ["existing"]);
  assert.equal(readText(parent, "existing/save.txt"), "keep this\n");
  assert.equal(readText(pkg, "server/src/a.js"), original);
});

async function pickLoopbackPorts(count) {
  const listeners = Array.from({ length: count }, () => net.createServer());
  try {
    for (const listener of listeners) {
      await new Promise((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(0, "127.0.0.1", resolve);
      });
    }
    return listeners.map((listener) => listener.address().port);
  } finally {
    await Promise.all(listeners.filter((listener) => listener.listening)
      .map((listener) => new Promise((resolve) => listener.close(resolve))));
  }
}

test("the updater accepts a first-time install receipt and undo restores its world and stamp", async (t) => {
  const oldPkg = makePackage(t, { guard: true, extraFiles: { "server/src/a.js": "module.exports = 'before';\n" } });
  const newPkg = makePackage(t, { guard: true, release: "261115.1", bundle: 24, commit: "c".repeat(40) });
  writeFile(oldPkg, LIVE_EVENT_CATALOG, "{\"events\":[]}\n");
  writeFile(newPkg, LIVE_EVENT_CATALOG, "{\"events\":[{\"id\":\"new-event\"}]}\n");
  writeFile(newPkg, GENERATED_TABLE, "{\"packageCharacter\":true}\n");
  const [game, gateway, images, marketHttp, marketRpc] = await pickLoopbackPorts(5);
  for (const pkg of [oldPkg, newPkg]) {
    writeFile(pkg, "config/server.json", JSON.stringify({
      network: { serverPort: game },
      gateway: { microservicesPort: gateway },
      images: { imageServerUrl: "http://127.0.0.1:" + images + "/" },
    }));
    writeFile(pkg, "externalservices/market-server/config/market-server.local.toml",
      "[network]\nport = " + marketHttp + "\n\n[rpc]\nport = " + marketRpc + "\n");
  }
  const oldManifest = readText(oldPkg, "package.json");
  const oldLockfile = readText(oldPkg, "package-lock.json");
  const updatedManifest = { ...JSON.parse(oldManifest), description: "Updated release", scripts: { start: "node server" } };
  writeFile(newPkg, "package.json", JSON.stringify({
    ...updatedManifest, scripts: { ...updatedManifest.scripts, prepare: "node tools/install-hooks.js" },
  }));
  const updatedLockfile = JSON.stringify({ ...JSON.parse(oldLockfile), lockfileVersion: 3 });
  writeFile(newPkg, "package-lock.json", updatedLockfile);
  // The changed root files keep the same dependency fingerprints, so npm and the network stay idle.
  writeFile(newPkg, "server/package-lock.json", fs.readFileSync(abs(oldPkg, "server/package-lock.json")));
  const target = path.join(tempDir(t, "lu-install-update"), "install");
  succeeds(run("install", oldPkg, "--install", target, "--yes"));

  makeWorld(abs(target, WORLD));
  const originalRows = dbRows(abs(target, WORLD));
  const generatedData = "{\"localCharacter\":true}\n";
  writeFile(target, GENERATED_TABLE, generatedData);
  succeeds(await runWithWriterCapability("update", newPkg, "--install", target, "--dry-run"));
  succeeds(await runWithWriterCapability("update", newPkg, "--install", target, "--yes"));
  assert.equal(readStamp(target).stamp.bundle, 24);
  assert.equal(readStamp(target).stamp.evejsVersion, readStamp(oldPkg).stamp.evejsVersion);
  assert.deepEqual(json(target, "package.json"), updatedManifest);
  assert.equal(readText(target, "package-lock.json"), updatedLockfile);
  assert.equal(readText(target, "server/src/a.js"), readText(newPkg, "server/src/a.js"));
  assert.equal(readText(target, LIVE_EVENT_CATALOG), readText(newPkg, LIVE_EVENT_CATALOG));
  assert.ok(json(target, TRACKED).files.includes(LIVE_EVENT_CATALOG));
  assert.equal(readText(target, GENERATED_TABLE), generatedData);
  assert.deepEqual(dbRows(abs(target, WORLD)), originalRows);

  const world = new DatabaseSync(abs(target, WORLD));
  try {
    world.prepare("INSERT INTO characters VALUES (?, ?)").run("140000002", JSON.stringify({ name: "After update" }));
  } finally {
    world.close();
  }
  assert.notDeepEqual(dbRows(abs(target, WORLD)), originalRows);

  succeeds(await runWithWriterCapability("undo-update", "--install", target, "--yes"));
  assert.deepEqual(readStamp(target).stamp, readStamp(oldPkg).stamp);
  assert.equal(readText(target, "package.json"), oldManifest);
  assert.equal(readText(target, "package-lock.json"), oldLockfile);
  assert.equal(readText(target, "server/src/a.js"), readText(oldPkg, "server/src/a.js"));
  assert.equal(readText(target, LIVE_EVENT_CATALOG), readText(oldPkg, LIVE_EVENT_CATALOG));
  assert.equal(readText(target, GENERATED_TABLE), generatedData);
  assert.deepEqual(dbRows(abs(target, WORLD)), originalRows);
  assert.equal(detectInstallShape(target).shape, "full-install");
});
