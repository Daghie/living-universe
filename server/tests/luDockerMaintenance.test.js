"use strict";
// Packaging/layout and real child dispatch only; never calls the Docker engine.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const net = require("node:net");
const { DatabaseSync } = require("node:sqlite");
const { spawnSync } = require("node:child_process");
const yaml = require("yaml");
const wrapper = require("../../docker/lu-maintenance");
const identity = require("../../docker/lu-image-identity");
const writerGuard = require("../src/_secondary/luWriterStartGuard");
const backup = require("../../tools/lu-update/backup");
const root = path.resolve(__dirname, "../..");
const read = name => fs.readFileSync(path.join(root, name), "utf8");
const compose = yaml.parse(read("compose.yaml"));
const dockerfile = read("Dockerfile");

function mounts(service) {
  return new Map((service.volumes || []).map(text => {
    const [source, target, mode] = text.split(":"); return [target, { source, mode }];
  }));
}
function storage(service, file) {
  const entries = [...mounts(service)].filter(([target]) => file === target || file.startsWith(target + "/"));
  entries.sort((a, b) => b[0].length - a[0].length);
  assert.ok(entries.length, `unmounted path ${file}`);
  return entries[0][1].source + file.slice(entries[0][0].length);
}
function fixture(t, stamp = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-docker-maint-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const folder of ["_local", "_backup", "config", "docker", "tools"]) fs.mkdirSync(path.join(dir, folder));
  fs.writeFileSync(path.join(dir, "config/version.json"), '{"evejsVersion":"261115.2","configSchemaVersion":3}');
  if (stamp) fs.writeFileSync(path.join(dir, "config/lu-version.json"), JSON.stringify(stamp));
  identity.recordImageIdentity(dir);
  return dir;
}

test("Docker packages every LU backend module/step and the policy/stock marker", () => {
  const ignore = read(".dockerignore").split(/\r?\n/);
  for (const rule of ["!StartServer.bat", "!tools/lu-update.js", "!tools/lu-update/", "!tools/lu-update/**", "!tools/Updater/", "!tools/Updater/update-policy.json"])
    assert.ok(ignore.includes(rule), rule);
  assert.ok(ignore.indexOf("docker/lu-image-identity.json") > ignore.indexOf("!docker/**"), "a host-generated identity must never shadow the image proof");
  for (const name of fs.readdirSync(path.join(root, "tools/lu-update"))) {
    if (name.endsWith(".js")) assert.doesNotThrow(() => new vm.Script(read(`tools/lu-update/${name}`)));
  }
  assert.ok(fs.existsSync(path.join(root, "tools/lu-update/migrations/0001-world-continuity-baseline.js")));
});

test("the market build stage copies every file its build step requires", () => {
  const stage = dockerfile.slice(dockerfile.indexOf("AS rust-builder"), dockerfile.indexOf("AS node-dependencies"));
  const run = stage.indexOf("\nRUN ");
  const copied = [];
  for (const line of stage.slice(0, run).split("\n")) {
    if (!line.startsWith("COPY ") || line.includes("--from=")) continue;
    const sources = line.slice(5).trim().split(/\s+/), target = sources.pop();
    for (const source of sources) {
      copied.push(path.posix.normalize(target.endsWith("/") ? target + path.posix.basename(source) : target));
    }
  }
  const queue = [...stage.slice(run).matchAll(/require\('(\.\/[^']+)'\)/g)].map(match => require.resolve(path.join(root, match[1])));
  assert.ok(queue.length, "the build step loads a repository file");
  const seen = new Set();
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const rel = path.relative(root, file).split(path.sep).join("/");
    assert.ok(copied.some(entry => rel === entry || rel.startsWith(`${entry}/`)), `no COPY line before the build step brings ${rel}`);
    // Every relative require in the text, the lazy ones inside functions too.
    for (const [, spec] of fs.readFileSync(file, "utf8").matchAll(/\brequire\(\s*["'`](\.{1,2}\/[^"'`]+)["'`]\s*\)/g)) {
      queue.push(require.resolve(path.resolve(path.dirname(file), spec)));
    }
  }
});

test("real build API is invoked without test seams at /app, then reverified after final copies as node", async () => {
  const programs = [...dockerfile.matchAll(/node -e "([^"]+)"/g)].map(match => match[1]);
  assert.equal(programs.length, 2);
  assert.match(dockerfile, /FROM node:26\.13\.1-bookworm-slim AS node-runtime/);
  assert.match(dockerfile, /COPY --from=node-runtime \/usr\/local\/bin\/node/);
  let built = false;
  const processStub = { stdout: { write() {} } };
  await vm.runInNewContext(programs[0], { process: processStub, console, require(name) {
    assert.equal(name, "./tools/lu-update/marketProgram");
    return { async buildNativeMarket(target, options) { assert.equal(target, "/app"); assert.equal(options.runCargo, undefined); assert.equal(options.runBinary, undefined); built = true; return { ok: true }; } };
  } });
  assert.equal(built, true);
  await vm.runInNewContext(programs[0], { process: processStub, console: { error() {} }, require: () => ({ buildNativeMarket: async () => ({ ok: false }) }) });
  assert.equal(processStub.exitCode, 1, "a real build failure fails the image step");
  const user = dockerfile.indexOf("USER node"), verify = dockerfile.indexOf(programs[1]);
  assert.ok(user < verify && dockerfile.lastIndexOf("COPY ") < verify);
  assert.match(dockerfile.slice(user, verify), /test -w \/app\s/, "the runtime user can stage restores beside root-level settings");
  assert.match(dockerfile, /COPY --from=rust-builder --chown=node:node .*market-server\.lu-build\.json/);
  vm.runInNewContext(programs[1], { require: () => ({ checkWriterFenceBaseline: target => { assert.equal(target, "/app"); return { ok: true, how: "lu-native-receipt" }; } }) });
  assert.throws(() => vm.runInNewContext(programs[1], { require: () => ({ checkWriterFenceBaseline: () => ({ ok: false, detail: "changed final source/version/binary" }) }) }));
  assert.match(dockerfile, /ln -s \/app\/externalservices\/market-server\/target\/release\/market-server \/usr\/local\/bin\/market-server/);
});

test("Compose world/readiness paths and both SQL views resolve to the same volume data", () => {
  const server = compose.services.server, helper = compose.services["lu-maintenance"];
  assert.equal(server.environment.EVEJS_GAMESTORE_DATA_DIR, "/app/_local/gameStore/data");
  assert.match(dockerfile, /EVEJS_DATA_ROOT=\/var\/lib\/evejs/);
  assert.match(dockerfile, /EVEJS_GAMESTORE_DATA_DIR=\/var\/lib\/evejs\/gameStore\/data/, "plain docker run retains its old mounted save root");
  const world = "/app/_local/gameStore/gamestore.sqlite";
  assert.equal(storage(server, world), "evejs-data/gameStore/gamestore.sqlite");
  assert.equal(storage(helper, world), storage(server, world));
  const runtimeMarket = /database_path\s*=\s*"([^"]+)"/.exec(read("docker/market-server.toml"))[1];
  const viewMarket = /database_path\s*=\s*"([^"]+)"/.exec(read("docker/market-maintenance.toml"))[1];
  assert.equal(storage(compose.services.market, runtimeMarket), storage(helper, viewMarket));
  assert.equal(helper.environment.EVEJS_DATA_ROOT, "");
  assert.equal(helper.environment.EVEJS_GAMESTORE_DATA_DIR, "");
  assert.match(helper.entrypoint.join(" "), /node \/app\/docker\/lu-maintenance\.js$/);
  assert.equal(helper.ports, undefined);
  for (const service of Object.values(compose.services)) {
    assert.equal(service.image, "${EVEJS_IMAGE:-evejs-local}", "one image selector covers runtime and helper");
    for (const target of ["/app/_backup", "/var/lib/evejs/_backup"]) assert.equal(mounts(service).get(target).source, "evejs-lu-backups");
    assert.equal(mounts(service).has("/app/_local/_backup"), false);
  }
});

test("helper overlays preserve actual server config/log/logo/certs, writable for recovery", () => {
  const runtime = mounts(compose.services.server), helper = mounts(compose.services["lu-maintenance"]);
  for (const [target, entry] of runtime) {
    if (!entry.source.startsWith("./")) continue;
    const view = target === "/var/lib/evejs/certs" ? "/app/_local/certs" : target;
    assert.equal(helper.get(view).source, entry.source, view);
    assert.notEqual(helper.get(view).mode, "ro");
  }
  assert.equal(helper.get("/app/_local/logs").source, runtime.get("/var/lib/evejs/logs").source);
  assert.equal(runtime.get("/app/server/certs").mode, "ro");
  assert.equal(runtime.get("/app/server/src/_secondary/express/certs").mode, "ro");
});

test("image metadata hidden or changed by config bind refuses without altering host settings", async t => {
  const f = fixture(t, { format: 1, luRelease: "1.0.0", bundle: 1 });
  const version = path.join(f, "config/version.json"), original = fs.readFileSync(version);
  fs.writeFileSync(version, '{"evejsVersion":"wrong"}');
  const changed = fs.readFileSync(version);
  let called = false;
  assert.equal(await wrapper.run(["migrate", "--yes"], { installRoot: f, write() {}, runChild() { called = true; } }), 2);
  assert.equal(called, false); assert.deepEqual(fs.readFileSync(version), changed);
  fs.writeFileSync(version, original); fs.unlinkSync(path.join(f, "config/lu-version.json"));
  assert.throws(() => identity.assertImageIdentity(f), /differs from this image/);
});

test("wrapper delegates only data commands, fixed target and cleared root environment to an actual child", async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f, "tools/lu-update.js"), "process.stdout.write(JSON.stringify({args:process.argv.slice(2),data:process.env.EVEJS_DATA_ROOT,store:process.env.EVEJS_GAMESTORE_DATA_DIR}));");
  let result;
  const code = await wrapper.run(["check", "--json"], { installRoot: f, write() {}, env: { ...process.env, EVEJS_DATA_ROOT: "external", EVEJS_GAMESTORE_DATA_DIR: "external/data" },
    acquireLock() {},
    runChild(args, options) { const child = spawnSync(process.execPath, args, { ...options, encoding: "utf8" }); assert.equal(child.status, 0, child.stderr); result = JSON.parse(child.stdout); return child.status; } });
  assert.equal(code, 0); assert.deepEqual(result, { args: ["migrate", "--json", "--dry-run", "--install", f], data: "", store: "" });
  for (const command of ["update", "install", "undo-update", "build-market", "moon-pack", "node"]) {
    assert.equal(await wrapper.run([command], { write() {}, runChild() { assert.fail("unsafe command dispatched"); } }), 2);
  }
  for (const args of [["status", "--install", "/other"], ["restore", "../other", "--yes"], ["restore", "/external/backup"]])
    assert.equal(await wrapper.run(args, { write() {}, runChild() { assert.fail("escaped target dispatched"); } }), 2);
});

test("pending journal blocks normal writers but not the recovery dispatcher", async t => {
  const f = fixture(t), journal = path.join(f, "_backup/lu-data/.lu-update-state.json");
  fs.mkdirSync(path.dirname(journal)); fs.writeFileSync(journal, "{interrupted");
  assert.throws(() => writerGuard.assertLuWriterStartAllowed({ dbPath: path.join(f, "_local/gameStore/gamestore.sqlite"), installRoot: f }), { code: "LU_UPDATE_IN_PROGRESS" });
  let called = false;
  assert.equal(await wrapper.run(["recover", "--json"], { installRoot: f, write() {}, acquireLock() {},
    runChild(args) { called = true; assert.equal(args[1], "recover"); return 0; } }), 0);
  assert.equal(called, true);
  const entrypoint = read("docker/entrypoint.sh");
  assert.ok(entrypoint.indexOf("lu-image-identity.js check") < entrypoint.indexOf('case "${1:-all}"'));
  assert.ok(entrypoint.indexOf("luWriterStartGuard") < entrypoint.indexOf('case "${1:-all}"'));
});

test("stock upgrade uses the fixed LU volume with the same inherited descriptor", async t => {
  const f = fixture(t), stockStore = path.join(f, "_local/gameStore");
  const script = path.join(f, "tools/Maintenance/upgrade-legacy-save.js");
  const observed = path.join(f, "stock-save-observed.json");
  fs.mkdirSync(path.dirname(script));
  fs.writeFileSync(script, `
    const fs = require("node:fs");
    const lock = fs.fstatSync(3, { bigint: true });
    fs.writeFileSync("stock-save-observed.json", JSON.stringify({
      args: process.argv.slice(2), scope: process.env.EVEJS_LU_LOCK_SCOPE, inode: String(lock.ino)
    }));
  `);
  const shared = backup.composeLockPath(f);
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  let descriptor;
  const code = await wrapper.runStockSaveUpgrade(stockStore, { installRoot: f, write() {},
    acquireLock(root) { assert.equal(root, f); descriptor = fs.openSync(shared, "a+"); return descriptor; },
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(observed, "utf8")), {
    args: ["--store-root", stockStore], scope: backup.COMPOSE_LOCK_SCOPE,
    inode: String(fs.statSync(shared, { bigint: true }).ino),
  });
  assert.throws(() => fs.fstatSync(descriptor), { code: "EBADF" });

  assert.equal(await wrapper.runStockSaveUpgrade(path.join(f, "_backup/gameStore"), {
    installRoot: f, write() {}, acquireLock() { assert.fail("unrelated volume acquired the lock"); },
  }), 2);
  let reported = "";
  assert.equal(await wrapper.runStockSaveUpgrade(stockStore, { installRoot: f, write(text) { reported += text; },
    acquireLock() {
      // The first shell preflight could have run before this journal appeared.
      fs.writeFileSync(path.join(f, "_backup/lu-data/.lu-update-state.json"), "{interrupted");
      descriptor = fs.openSync(shared, "a+");
      return descriptor;
    },
    runChild() { assert.fail("stock Setup ignored the LU recovery journal"); },
  }), 2);
  assert.match(reported, /update\/restore journal exists/);
  assert.throws(() => fs.fstatSync(descriptor), { code: "EBADF" });
  const entrypoint = read("docker/entrypoint.sh");
  assert.match(entrypoint, /upgrade-save\)\s+if \[\[ \$# -eq 1 && "\$1" == "--check" \]\]; then\s+node \/app\/tools\/Maintenance\/upgrade-legacy-save\.js[^\n]* --check/);
  assert.match(entrypoint, /runStockSaveUpgrade\(process\.argv\[1\]\)/);
});

test("mapped native view backs up and restores player/corporation/market progress using the real core", async t => {
  const f = fixture(t);
  const put = (name, content) => { const file = path.join(f, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
  put("StartServer.bat", "@echo off\n"); put("server/index.js", "// image marker\n");
  put("tools/Updater/update-policy.json", read("tools/Updater/update-policy.json"));
  put("tools/lu-update.js", `require(${JSON.stringify(path.join(root, "tools/lu-update.js"))}).main(process.argv.slice(2)).then(code=>{process.exitCode=code;});`);
  const listeners = await Promise.all(Array.from({ length: 5 }, () => new Promise(resolve => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => resolve(s)); })));
  const ports = listeners.map(s => s.address().port);
  await Promise.all(listeners.map(s => new Promise(resolve => s.close(resolve))));
  put("config/server.json", JSON.stringify({ network: { serverPort: ports[0] }, gateway: { microservicesPort: ports[1] }, images: { imageServerUrl: `http://127.0.0.1:${ports[2]}/` } }));
  put("externalservices/market-server/config/market-server.local.toml", `[network]\nport=${ports[3]}\n[rpc]\nport=${ports[4]}\n[storage]\ndatabase_path="${path.join(f, "_local/market/market.sqlite")}"\n`);
  const world = path.join(f, "_local/gameStore/gamestore.sqlite"), market = path.join(f, "_local/market/market.sqlite");
  for (const file of [world, market]) fs.mkdirSync(path.dirname(file), { recursive: true });
  const sql = (file, statement) => { const db = new DatabaseSync(file); try { db.exec(statement); } finally { db.close(); } };
  sql(world, "CREATE TABLE characters(key TEXT PRIMARY KEY,json TEXT); INSERT INTO characters VALUES ('pilot','{\"wallet\":777}'); CREATE TABLE playerCorporations(key TEXT PRIMARY KEY,json TEXT); INSERT INTO playerCorporations VALUES ('corp','{\"queue\":[{\"progress\":0.7}],\"customFit\":\"keep\"}')");
  sql(market, "CREATE TABLE orders(id INTEGER PRIMARY KEY,remaining INTEGER); INSERT INTO orders VALUES (1,7)");
  const rows = (file, table) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare(`SELECT * FROM ${table}`).all().map(row => ({ ...row })); } finally { db.close(); } };
  const before = { player: rows(world, "characters"), corp: rows(world, "playerCorporations"), orders: rows(market, "orders") };
  const invoke = async args => {
    let output = "";
    const code = await wrapper.run(args, { installRoot: f, write: text => { output += text; }, acquireLock() {}, runChild(argv, options) {
      const child = spawnSync(process.execPath, argv, { cwd: options.cwd, env: options.env, encoding: "utf8", timeout: 30000 });
      assert.ifError(child.error); output += child.stdout + child.stderr; return child.status;
    } });
    return { code, output };
  };
  const backed = await invoke(["backup", "--label", "container-view"]);
  assert.equal(backed.code, 0, backed.output);
  const backupRoot = path.join(f, "_backup/lu-data");
  const name = fs.readdirSync(backupRoot).find(entry => fs.existsSync(path.join(backupRoot, entry, "manifest.json")));
  assert.ok(name);
  const verified = await invoke(["verify", name]); assert.equal(verified.code, 0, verified.output);
  sql(world, "UPDATE characters SET json='{}'; UPDATE playerCorporations SET json='{}'"); sql(market, "UPDATE orders SET remaining=0");
  const restored = await invoke(["restore", name, "--yes"]); assert.equal(restored.code, 0, restored.output);
  assert.deepEqual({ player: rows(world, "characters"), corp: rows(world, "playerCorporations"), orders: rows(market, "orders") }, before);
  const manifestPath = path.join(backupRoot, name, "manifest.json"), manifest = JSON.parse(fs.readFileSync(manifestPath));
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, evejsVersion: "different-image" }));
  const refused = await invoke(["restore", name, "--yes"]); assert.equal(refused.code, 2, refused.output);
  assert.match(refused.output, /other program versions/);
});

test("preexisting nested backup data is retained and refused; empty underlying mountpoint is safe", t => {
  const f = fixture(t), nested = path.join(f, "_local/_backup"); fs.mkdirSync(nested);
  assert.doesNotThrow(() => wrapper.assertLayout(f));
  fs.writeFileSync(path.join(nested, "old-backup"), "keep me");
  assert.throws(() => wrapper.assertLayout(f), /contains data/);
  assert.equal(fs.readFileSync(path.join(nested, "old-backup"), "utf8"), "keep me");
});

test("a recursive bind mount is refused even when its shared backup directory is empty", t => {
  const f = fixture(t), nested = path.join(f, "_local/_backup"); fs.mkdirSync(nested);
  const stat = fs.lstatSync, outer = fs.statSync(path.join(f, "_backup"));
  t.mock.method(fs, "lstatSync", (file, ...args) => file === nested ? outer : stat(file, ...args));
  assert.throws(() => wrapper.assertLayout(f), /mounted recursively/);
});

test("a Compose recovery ignores an expired container PID only with the inherited shared lock descriptor", t => {
  const f = fixture(t), lock = backup.runLockPath(f), shared = backup.composeLockPath(f);
  fs.mkdirSync(path.dirname(lock));
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: "previous-container", scope: backup.COMPOSE_LOCK_SCOPE }));
  assert.equal(backup.acquireRunLock(f).ok, false, "native caller preserves the container marker");
  const locker = fs.openSync(shared, "w+");
  try {
    const child = spawnSync(process.execPath, ["-e", `
      const backup = require(process.argv[1]);
      const lock = backup.acquireRunLock(process.argv[2], { command: "recover" });
      if (!lock.ok) throw new Error(JSON.stringify(lock));
      lock.release();
    `, path.join(root, "tools/lu-update/backup.js"), f], {
      env: { ...process.env, EVEJS_LU_LOCK_SCOPE: backup.COMPOSE_LOCK_SCOPE },
      stdio: ["ignore", "pipe", "pipe", locker], encoding: "utf8", timeout: 10000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
  } finally { fs.closeSync(locker); }
  assert.equal(fs.existsSync(lock), false);
});

test("Linux flock excludes both LU and stock Setup helpers until the original descriptor closes", {
  skip: process.platform !== "linux" && "Linux flock is provided by the container image",
}, async t => {
  const f = fixture(t), stockStore = path.join(f, "_local/gameStore");
  const first = wrapper.acquireComposeLock(f);
  try {
    assert.throws(() => wrapper.acquireComposeLock(f), /holds the lock/);
    assert.equal(await wrapper.runStockSaveUpgrade(stockStore, { installRoot: f, write() {},
      runChild() { assert.fail("stock Setup bypassed the LU lock"); } }), 2);
  }
  finally { fs.closeSync(first); }
  assert.equal(await wrapper.runStockSaveUpgrade(stockStore, { installRoot: f, write() {}, runChild() {
    assert.throws(() => wrapper.acquireComposeLock(f), /holds the lock/);
    return 0;
  } }), 0);
  fs.closeSync(wrapper.acquireComposeLock(f));
});
