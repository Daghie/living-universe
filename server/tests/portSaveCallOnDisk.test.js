"use strict";

// Port 261223.2, LU decision. Stock refuses every direct save call in a running server
// (GAMESTORE_SAVE_CALL_REFUSED); LU's save engine answers them. This process plays the world's part.
// Each row looks at the save file through a second connection: absent before the call, present when it answers.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true, gameStoreOwnerRole: "world" });

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");

const store = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");

const A = "shipDirt", B = "shipKillCounters"; // two tables only the world writes, none of LU's own
let disk = null;

test.before(() => {
  for (const table of [A, B]) {
    store.ensureTable(table);
    assert.equal(store.flushTableSync(table).success, true);
  }
  disk = new Database(sqliteStore.getDatabasePath(), { readonly: true });
});
test.after(() => { disk?.close(); store._closeSqliteForTests(); });

function onDisk(table, name) {
  try {
    return disk.prepare(`SELECT count(*) AS n FROM "${table}" WHERE key LIKE ?`).get(`${name}%`).n;
  } catch (error) {
    if (/no such table/.test(error.message)) return 0; // made with its first row
    throw error;
  }
}
function put(table, name) {
  assert.equal(store.write(table, `/${name}/x`, { n: 1 }).success, true);
  assert.equal(onDisk(table, name), 0, `${name}: not on disk before the save call`);
}

test("this process is a running server: the role in which stock refuses the call", () => {
  assert.equal(store._processRole, "world");
});

test("flushTableSync, flushTablesSync and flushAllSync are not refused, and the row is on disk when they answer", () => {
  put(A, "one");
  assert.equal(store.flushTableSync(A).success, true);
  assert.equal(onDisk(A, "one"), 1);

  put(A, "two"); put(B, "two");
  assert.equal(store.flushTablesSync([A, B]).success, true);
  assert.deepEqual([onDisk(A, "two"), onDisk(B, "two")], [1, 1]);

  put(A, "three"); put(B, "three");
  assert.equal(store.flushAllSync().success, true);
  assert.deepEqual([onDisk(A, "three"), onDisk(B, "three")], [1, 1]);
});

test("flushTableAsync and flushTablesAsync are not refused either", async () => {
  put(A, "handoff");
  assert.equal(store.flushTableAsync(A).success, true);
  await store.waitForTableFlush(A);
  assert.equal(onDisk(A, "handoff"), 1);
  put(B, "handoffs");
  store.flushTablesAsync([B]);
  await store.waitForTableFlush(B);
  assert.equal(onDisk(B, "handoffs"), 1);
});

test("flushDurable: every table written before the call is on disk when it answers", async () => {
  put(A, "all"); put(B, "all");
  assert.equal((await store.flushDurable()).success, true);
  assert.deepEqual([onDisk(A, "all"), onDisk(B, "all")], [1, 1]);
});

// Medal awards (corporationRuntime) and den operations throw on "not saved". Going by "the table is clean", this
// waits 20 s and answers busy although the caller's row was saved at once.
test("flushTableDurable answers for the caller's own row while others keep writing the same table", { timeout: 60_000 }, async () => {
  put(A, "mine");
  let writing = true, writes = 0;
  const writer = () => {
    if (!writing) return;
    store.write(A, "/others/x", { n: writes += 1 });
    setImmediate(writer);
  };
  const answer = store.flushTableDurable(A);
  writer();
  const startedAt = Date.now();
  const result = await answer;
  const dirtyAtAnswer = store._isTableDirtyForTests(A);
  writing = false;
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(onDisk(A, "mine"), 1);
  assert.ok(writes > 0 && dirtyAtAnswer, "the table really was busy when the answer came");
  assert.ok(Date.now() - startedAt < 10_000, "no wait for a clean table");
});

// The other side: an older batch in flight must not answer for a row written after it was taken.
test("flushTableDurable does not take an older batch for the caller's row", async () => {
  assert.equal(store.flushTableSync(A).success, true);
  put(A, "older");
  assert.equal(store.flushTableAsync(A).success, true);
  assert.equal(store.isTableFlushInFlight(A), true, "the older batch is on its way");
  assert.equal(store.write(A, "/newer/x", { n: 1 }).success, true);
  assert.equal((await store.flushTableDurable(A)).success, true);
  assert.equal(onDisk(A, "newer"), 1);
});

// The save file refuses the caller's row while a second writer keeps the table busy: that must never read as "saved".
test("flushTableDurable never answers 'saved' when the caller's own batch was refused", { timeout: 60_000 }, async () => {
  put(A, "refused");
  const other = new Database(sqliteStore.getDatabasePath());
  other.pragma("busy_timeout = 5000");
  other.exec(`CREATE TRIGGER refuse_own BEFORE INSERT ON "${A}" WHEN new.key LIKE 'refused%' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  let writing = true, writes = 0;
  const writer = () => {
    if (!writing) return;
    store.write(A, "/others/x", { n: writes += 1 });
    setImmediate(writer);
  };
  try {
    const answer = store.flushTableDurable(A);
    writer();
    const result = await answer;
    assert.equal(result.success, false, JSON.stringify(result));
    assert.ok(writes > 0, "the second writer ran");
    assert.equal(onDisk(A, "refused"), 0, "the row is not on disk, and the answer says so");
  } finally {
    writing = false;
    other.exec("DROP TRIGGER refuse_own");
    other.close();
  }
  assert.equal(store.flushTableSync(A).success, true, "saved once the file takes it again");
  assert.equal(onDisk(A, "refused"), 1);
});

test("flushDurable is bounded: a hold nobody ends gives 'not saved', never an endless wait", { timeout: 60_000 }, async () => {
  put(A, "held"); put(B, "free");
  const release = store.holdTableFlush(A);
  try {
    const result = await store.flushDurable();
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "TABLE_FLUSH_HELD");
    assert.equal(onDisk(A, "held"), 0, "and it says so truthfully");
    assert.equal(onDisk(B, "free"), 1, "the other table is saved");
  } finally { release(); }
  assert.equal((await store.flushDurable()).success, true);
  assert.equal(onDisk(A, "held"), 1);
});

// Stock's own save stays in both files, parked below LU's take-over lines, so nothing runs it. It must still load:
// no name it uses may be gone, neither in the file itself nor in the store modules it calls.
test("an offline tool that awaits flushDurable stays alive until the save has its answer", { timeout: 60_000 }, () => {
  // The importers do exactly this (importPlayers.js, migrateJsonToSqlite.js). The save worker and every wait timer are
  // unref'd: with nothing else to do, Node would end the process in the middle of the wait, with exit code 0.
  // The child inherits the test runner's mark, so the store guard asks it for an attested throwaway store of its own:
  // it takes one first (ISOLATED emptied: otherwise it would reuse this file's store, which this process holds open).
  const tool = `require(${JSON.stringify(require.resolve("./helpers/isolatedGameStore"))});
    const store = require(${JSON.stringify(require.resolve("../src/gameStore"))});
    (async () => {
      store.ensureTable("shipDirt");
      store.write("shipDirt", "/offline/x", { n: 1 });
      const answer = await store.flushDurable();
      const row = store.readPersisted("shipDirt", "/offline/x");
      require("node:fs").writeSync(1, "ANSWER " + JSON.stringify([answer.success, row.success, row.data]) + "\\n");
      await store.shutdown("offline-tool-test");
    })();`;
  const child = spawnSync(process.execPath, ["-e", tool], { encoding: "utf8", timeout: 45_000, env: { ...process.env,
    EVEJS_TEST_STORE_ISOLATED: "", EVEJS_GAMESTORE_OWNER_ROLE: "maintenance" } });
  assert.match(child.stdout, /^ANSWER \[true,true,\{"n":1\}\]$/m, `exit ${child.status} ${child.signal} ${child.stderr}`);
});

// One writer only: the lease lets in the save worker of the process that holds it, and nobody else.
test("an offline tool's lease lets in only its own save worker: no second tool, no stale fence, no bare writer", { timeout: 60_000 }, () => {
  const tool = `require(${JSON.stringify(require.resolve("./helpers/isolatedGameStore"))});
    const { spawnSync } = require("node:child_process");
    const store = require(${JSON.stringify(require.resolve("../src/gameStore"))});
    const fence = store.acquirePersistenceOwnerLease({ recover: true });
    const open = (ownerFence) => spawnSync(process.execPath, ["-e",
      'const s = require(' + JSON.stringify(${JSON.stringify(require.resolve("../src/gameStore/sqliteStore"))}) + ');' +
      'try { s.init(process.argv[1], { ownerFence: JSON.parse(process.argv[2]) }); process.stdout.write("IN"); }' +
      'catch (error) { process.stdout.write(String(error.code)); }',
      store._sqliteDbPath, JSON.stringify(ownerFence)], { encoding: "utf8", timeout: 20_000 }).stdout;
    const second = spawnSync(process.execPath, ["-e",
      'const s = require(' + JSON.stringify(${JSON.stringify(require.resolve("../src/gameStore"))}) + ');' +
      'try { s.acquirePersistenceOwnerLease({ recover: true }); process.stdout.write("IN"); }' +
      'catch (error) { process.stdout.write("REFUSED " + error.code); }'], { encoding: "utf8", timeout: 20_000 }).stdout;
    require("node:fs").writeSync(1, "OWN " + open(fence) + "\\nSTALE " + open({ ...fence, instanceId: "someone-else" }) +
      "\\nBARE " + open(null) + "\\nSECOND " + second.trim().split("\\n").pop() + "\\n");
    store.shutdown("offline-tool-test");`;
  const child = spawnSync(process.execPath, ["-e", tool], { encoding: "utf8", timeout: 45_000, env: { ...process.env,
    EVEJS_TEST_STORE_ISOLATED: "", EVEJS_GAMESTORE_OWNER_ROLE: "maintenance" } });
  const seen = `\n${child.stdout}\n${child.stderr}`;
  assert.match(child.stdout, /^OWN IN$/m, seen);
  assert.match(child.stdout, /^STALE PERSISTENCE_/m, seen);
  assert.match(child.stdout, /^BARE PERSISTENCE_OWNER_CONFLICT$/m, seen);
  assert.match(child.stdout, /^SECOND .*REFUSED PERSISTENCE_/m, seen);
});

// A server START whose save worker needs longer to open than the lease lasts (120 s; persistenceHelperRestart plays it with 3 s
// and a jumped clock). A stall in play does not do it: the worker is open by then. The owner's row is unchanged, so the worker
// gets in and its writes check the lease; a row that changed hands, or an updater that holds the file, refuses it.
test("a save worker of a server whose lease lapsed gets in; after a takeover or a release, or beside a live updater, it does not", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lapsed-lease-"));
  try {
    const script = `const s = require(${JSON.stringify(require.resolve("../src/gameStore/sqliteStore"))});
      const file = process.argv[1], out = [];
      const open = fence => { s.close(); try { s.init(file, { ownerFence: fence }); return "IN"; } catch (error) { return error.code; } };
      const exec = sql => { const db = new (require("better-sqlite3"))(file); db.exec(sql); db.close(); };
      const set = sql => exec("UPDATE _persistence_owners SET " + sql);
      s.init(file);
      const fence = s.acquirePersistenceOwner("world", "server-1");
      set("lease_expires_at = 1"); out.push("LAPSED " + open(fence));
      let write = "SAVED"; try { s.renewPersistenceOwner(fence); } catch (error) { write = error.code; } out.push("RENEW " + write);
      set("active = 0"); out.push("RELEASED " + open(fence));
      set("active = 1, epoch = epoch + 1"); out.push("TAKEN " + open(fence));
      set("epoch = epoch - 1, instance_id = 'server-2'"); out.push("OTHER " + open(fence));
      set("instance_id = 'server-1'"); out.push("AGAIN " + open(fence));
      // The updater's fence (tools/lu-update/storeFence.js) leaves the server's lapsed row as it is.
      exec("INSERT INTO _persistence_owners(owner_role, epoch, instance_id, active, exclusive, lease_expires_at, acquired_at) " +
        "VALUES ('maintenance', 1, 'updater', 1, 1, " + (Date.now() + 600000) + ", '2026-12-25')");
      out.push("UPDATER " + open(fence));
      process.stdout.write(out.join("\\n") + "\\n");`;
    const run = spawnSync(process.execPath, ["-e", script, path.join(dir, "gamestore.sqlite")],
      { encoding: "utf8", timeout: 45_000, cwd: path.join(__dirname, "..") });
    assert.deepEqual(run.stdout.split("\n").filter(line => /^[A-Z]+ (IN|SAVED|[A-Z]+_[A-Z_]+)$/.test(line)), ["LAPSED IN",
      "RENEW PERSISTENCE_OWNER_STALE", "RELEASED PERSISTENCE_OWNER_STALE", "TAKEN PERSISTENCE_OWNER_STALE",
      "OTHER PERSISTENCE_OWNER_STALE", "AGAIN IN", "UPDATER PERSISTENCE_OWNER_CONFLICT"], run.stdout + run.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ResetNPCWorld's pay-off closes the store last: a closing save that failed must not read as done.
test("the NPC world reset tells a failed closing save from a good one", async () => {
  const { releaseGameStore } = require("../../tools/living-universe/reset-npc-world");
  const closes = (answer) => releaseGameStore("test", { shutdown: async () => answer });
  assert.equal(await closes({ success: true }), true);
  assert.equal(await closes({ success: false, errorMsg: "FLUSH_ERROR" }), false);
  assert.equal(await releaseGameStore("test", { shutdown: async () => { throw new Error("refused"); } }), false);
});

// A tool that stood still past its lease (console selection, a slow disk) must not take the file back once another
// writer had it (review F1 of the save-tool cure). The tool freezes its own main thread: nothing renews its lease.
function child(script, env) {
  const run = spawn(process.execPath, ["-e", script], { env: { ...process.env, ...env } });
  run.out = "";
  for (const stream of [run.stdout, run.stderr]) stream.on("data", data => { run.out += data; });
  run.done = new Promise(resolve => run.on("close", resolve));
  return run;
}
async function said(run, pattern) {
  for (let i = 0; !pattern.test(run.out); i += 1) {
    assert.ok(i < 600 && run.exitCode === null, run.out);
    await delay(50);
  }
}
async function frozenTool(t, meanwhile) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "frozen-tool-"));
  const go = path.join(dir, "go"), stop = path.join(dir, "stop");
  // Both processes share one attested throwaway store.
  const common = `const fs = require("node:fs");
    const store = require(${JSON.stringify(require.resolve("../src/gameStore"))});
    const say = text => fs.writeSync(1, text + "\\n");
    const save = async name => { store.write("shipDirt", "/" + name + "/x", { n: 1 }); return (await store.flushDurable()).success; };
    store.acquirePersistenceOwnerLease({ recover: true });
    store.ensureTable("shipDirt");`;
  const env = { EVEJS_PERSISTENCE_OWNER_LEASE_MS: "3000", EVEJS_GAMESTORE_OWNER_ROLE: "maintenance",
    EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_TEST_STORE_ROOT: dir, EVEJS_GAMESTORE_DATA_DIR: path.join(dir, "data") };
  fs.mkdirSync(env.EVEJS_GAMESTORE_DATA_DIR);
  fs.writeFileSync(path.join(dir, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: dir,
    dataDir: env.EVEJS_GAMESTORE_DATA_DIR }));
  const tool = child(`${common}
    (async () => {
      say("BEFORE " + await save("before"));
      while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      let after = false;
      try { after = await save("after"); } catch (error) { say("THREW " + error.code); }
      say("AFTER " + after);
      try { await store.shutdown("frozen-tool"); } catch (error) { say("THREW " + error.code); }
      process.exit(after ? 0 : 1);
    })();`, env);
  const others = [tool];
  t.after(() => { for (const run of others) run.kill("SIGKILL"); fs.rmSync(dir, { recursive: true, force: true }); });
  await said(tool, /BEFORE true/);
  await delay(3_500); // past the lease
  await meanwhile({ others, world: hold => child(`${common}
    (async () => {
      say("WORLD " + await save("world"));
      if (${hold}) while (!fs.existsSync(${JSON.stringify(stop)})) await new Promise(r => setTimeout(r, 50));
      await store.shutdown("world");
    })();`, { ...env, EVEJS_GAMESTORE_OWNER_ROLE: "world" }) });
  fs.writeFileSync(go, "");
  const code = await tool.done;
  fs.writeFileSync(stop, "");
  await Promise.all(others.map(run => run.done));
  const file = new Database(path.join(dir, "gamestore.sqlite"), { readonly: true });
  const has = name => file.prepare(`SELECT count(*) AS n FROM "shipDirt" WHERE key LIKE ?`).get(`${name}%`).n;
  const seen = { code, before: has("before"), after: has("after"), out: tool.out };
  file.close();
  return seen;
}
function assertLost(seen) {
  assert.equal(seen.after, 0, `the woken tool wrote after another writer had the file\n${seen.out}`);
  assert.equal(seen.code, 1, seen.out);
  assert.match(seen.out, /THIS TOOL LOST THE GAME DATABASE.*Nothing was saved after that/, seen.out);
  assert.equal(seen.before, 1, "what it had saved before the freeze stays");
}

test("F1a a frozen tool does not take the file back beside a running server", { timeout: 60_000 }, async t => {
  assertLost(await frozenTool(t, async ({ world, others }) => {
    const server = world(true);
    others.push(server);
    await said(server, /WORLD true/);
  }));
});

test("F1b nor after that server has stopped again: the tool's picture is old", { timeout: 60_000 }, async t => {
  assertLost(await frozenTool(t, async ({ world, others }) => {
    const server = world(false);
    others.push(server);
    await said(server, /WORLD true/);
    await server.done;
  }));
});

test("F1d a frozen tool that nobody replaced still saves", { timeout: 60_000 }, async t => {
  const seen = await frozenTool(t, async () => {});
  assert.equal(seen.after, 1, seen.out);
  assert.equal(seen.code, 0, seen.out);
});

// The mirror: a server that stood still while a tool ran must not go on with its old memory.
test("F1c a server's lapsed lease is over once a tool has had the file; its peers never retire it", { timeout: 60_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lapsed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = child(`const s = require(${JSON.stringify(require.resolve("../src/gameStore/sqliteStore"))});
    const say = text => require("node:fs").writeSync(1, text + "\\n");
    s.init(${JSON.stringify(path.join(dir, "gamestore.sqlite"))});
    const world = s.acquirePersistenceOwner("world", "server", { leaseMs: 1000 });
    const wallet = s.acquirePersistenceOwner("wallet", "purse", { leaseMs: 1000 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    s.releasePersistenceOwner(s.acquirePersistenceOwner("scheduler", "clock"));
    s.releasePersistenceOwner(s.reclaimPersistenceOwnerIfUnclaimed(wallet));
    say("PEERS KEPT");
    s.releasePersistenceOwner(s.acquirePersistenceOwner("maintenance", "tool", { leaseMs: 1000 }));
    try { s.reclaimPersistenceOwnerIfUnclaimed(world); say("BACK"); }
    catch (error) { say("REFUSED " + error.code); }`, {});
  await run.done;
  assert.match(run.out, /^PEERS KEPT$/m, run.out);
  assert.match(run.out, /^REFUSED PERSISTENCE_OWNER_SUPERSEDED$/m, run.out);
});

test("a store that is closed and opened again answers the prefix read from the new file", () => {
  // directRowsWithPrefix keeps its prepared statement per table; close() must forget it with the others.
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "reopen-"));
  const child = spawnSync(process.execPath, ["-e", `
    const fs = require("node:fs"), path = require("node:path");
    const store = require(${JSON.stringify(require.resolve("../src/gameStore/sqliteStore"))});
    const [first, second] = ["a", "b"].map(name => path.join(process.env.TOOL_DIR, name + ".sqlite"));
    const rows = [];
    for (const file of [first, second]) {
      store.init(file);
      store.ensureSqlTable("shipDirt");
      rows.push(store.directRowsWithPrefix("shipDirt", "x").length);
      store.close();
    }
    fs.writeSync(1, "ROWS " + rows + "\\n");`], { encoding: "utf8", timeout: 45_000,
    env: { ...process.env, TOOL_DIR: dir } });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(child.stdout, /^ROWS 0,0$/m, `exit ${child.status} ${child.stderr}`);
});

test("every name stock's index.js and save worker use is defined", () => {
  const { Linter } = require("eslint"), acorn = require("acorn");
  const modules = {
    sqliteStore, persistenceWorker: require("../src/gameStore/persistenceWorker"), persistenceRoles: require("../src/gameStore/persistenceRoles"),
  };
  const globals = Object.fromEntries(["process", "console", "Buffer", "__dirname", "__filename", "performance", "structuredClone",
    "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"].map(name => [name, "readonly"]));
  const read = file => fs.readFileSync(path.join(__dirname, "../src/gameStore", file), "utf8").replace(/\r/g, "");
  const undefinedNames = source => new Linter().verify(source, {
    languageOptions: { ecmaVersion: "latest", sourceType: "commonjs", globals }, rules: { "no-undef": "error" },
  }).map(({ line, message }) => `${line}: ${message}`);

  for (const [file, luFile] of [["index.js", "luSaveEngine.js"], ["persistenceWorker.worker.js", "luDirectLane.js"]]) {
    const source = read(file), luSource = read(luFile);
    assert.deepEqual(undefinedNames(source), [], file);
    const given = new Set([...luSource.slice(luSource.lastIndexOf("\n  return {")).matchAll(/^ {4}(\w+)[,:]/gm)].map(([, name]) => name));
    const words = [...acorn.tokenizer(source, { ecmaVersion: "latest" })].map(token => token.value ?? token.type.label);
    let checked = 0;
    words.forEach((word, at) => {
      if (words[at + 1] !== "." || words[at - 1] === "." || !(word === "lu" || Object.hasOwn(modules, word))) return;
      checked += 1;
      const name = words[at + 2];
      assert.ok(word === "lu" ? given.has(name) : name in modules[word], `${file}: ${word}.${name} is gone`);
    });
    assert.ok(checked >= 20, `${file}: ${checked} calls looked at`);
  }
  // The check bites: stock's text without one of its functions.
  assert.notDeepEqual(undefinedNames(read("index.js").replace("function runGroupSave(", "function gone(")), []);
});
