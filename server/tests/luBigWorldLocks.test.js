"use strict";

// A saved world so big that one read of it takes longer than the maintenance lock lives (4 GB: ten minutes). The real
// migrate command on real typed stores with a lock of a few seconds and a read, copy or check that takes longer. Every
// lock is renewed from inside the long work; a lock that is really lost ends it at once, with nothing half done; a tool
// that died frees the world when its lock runs out; and what the saved rows looked like before is still what decides.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const Database = require("better-sqlite3");

const { installSharedSchema } = require("../src/gameStore/shared-schema/install");
const codec = require("../src/space/npc/ambientTraffic/livingUniverseStorage");
const audit = require("../../tools/lu-update/continuityAudit");
const backup = require("../../tools/lu-update/backup");
const contracts = require("../../tools/lu-update/worldContract");
const fences = require("../../tools/lu-update/storeFence");
const levels = require("../../tools/lu-update/worldLevel");
const population = require("../../tools/lu-update/populationCompatibility");
const progress = require("../../tools/lu-update/progress");
const readiness = require("../../tools/lu-update/worldReadiness");
const state = require("../../tools/lu-update/state");
const storeJob = require("../../tools/lu-update/storeJob");
const update = require("../../tools/lu-update/update");
const upgrade = require("../../tools/lu-update/worldUpgrade");

const { DEPS, MARKET, WORLD } = require("./helpers/luBigWorld");

const ROOT = path.resolve(__dirname, "../..");
// The lock lives LEASE_MS; the slowed work lasts SLOW_MS. Every other piece of work on this small world is shorter, on a
// busy computer too. The rows about something else than time use the normal lock.
const LEASE_MS = 30000, SLOW_MS = 36000, TIMES = Object.freeze({ leaseMs: LEASE_MS, everyMs: 300 });
const ROWS = 3000;

const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const later = ms => new Promise(resolve => { setTimeout(resolve, ms); });
function sql(file, run) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return run(db); } finally { db.close(); }
}
function change(file, run) {
  const db = new DatabaseSync(file);
  try { db.exec("PRAGMA busy_timeout=5000"); return run(db); } finally { db.close(); }
}
// Everything but the owner table: that one is LU's own, and every run writes it.
const contents = file => sql(file, db => db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all()
  .filter(({ name }) => name !== "_persistence_owners" && !name.startsWith("sqlite_"))
  .map(({ name, sql: definition }) => {
    const query = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
    query.setReadBigInts(true);
    return `${definition} ${crypto.createHash("sha256").update(query.all().map(row => Object.values(row).map(String).join("|")).join("\n")).digest("hex")}`;
  }));
// Could another program take this store now? Not while its owner row is in date, and not while its write lock is held.
function canBeTaken(file) {
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    return !db.prepare("SELECT 1 FROM _persistence_owners WHERE active=1 AND lease_expires_at>?").get(Date.now());
  } catch (error) {
    assert.equal(error.errcode & 0xff, 5, error.message);
    return false;
  } finally { db.close(); }
}
const ownerOf = file => sql(file, db => db.prepare("SELECT * FROM _persistence_owners WHERE active=1").get());

const scratch = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lu-big-world-"));
let made = null;
test.after(() => { if (made) fs.rmSync(made, { recursive: true, force: true }); });
// A level 1 world with one pilot, thousands of LU rows, a table without a primary key and holes between its rows.
function makeWorld(root) {
  const world = path.join(root, WORLD), market = path.join(root, MARKET);
  for (const [file, install] of [[world, installSharedSchema], [market, db => db.exec("CREATE TABLE market_orders(order_id INTEGER PRIMARY KEY,owner_id TEXT,escrow TEXT)")]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    try { db.pragma("foreign_keys = ON"); install(db); } finally { db.close(); }
  }
  const [step1] = levels.loadSteps();
  upgrade.migrate({ dbPath: world, codeRoot: ROOT, steps: [step1], targetLevel: 1 });
  change(world, db => {
    const pilots = { ...codec.buildDefaultState(), populationRevision: 21, populationSize: 1, createdAtMs: 5, updatedAtMs: 10,
      corporateTerritories: { version: 1, rules: {}, corporations: [] },
      actors: { a: { actorID: "a", characterID: 2120000001, flightID: "f", currentSystemID: 300, pilotSkills: { 3380: 3 } } },
      flights: { f: { flightID: "f", actorIDs: ["a"], currentSystemID: 300, phase: "virtual_transit", dynamicRouteSpec: { routeID: "freight", systemIDs: [300, 301] } } } };
    db.prepare("INSERT INTO npcRuntimeState (key, json) VALUES ('livingUniverse', ?)").run(JSON.stringify(pilots));
    population.writePopulationSnapshot({ db, state: population.readPopulationSnapshot({ db }).state });
    db.exec("BEGIN; CREATE TABLE lu_test_stock(key TEXT PRIMARY KEY, json TEXT); CREATE TABLE lu_test_log(kind, amount)");
    const stock = db.prepare("INSERT INTO lu_test_stock VALUES (?,?)"), log = db.prepare("INSERT INTO lu_test_log VALUES (?,?)");
    for (let index = 0; index < ROWS; index += 1) { stock.run(`row-${index}`, JSON.stringify({ index, units: index * 7 })); log.run("mined", index / 3); }
    db.exec("DELETE FROM lu_test_log WHERE rowid % 7 = 3; COMMIT");
  });
  change(market, db => {
    db.exec("BEGIN");
    const order = db.prepare("INSERT INTO market_orders VALUES (?,?,?)");
    for (let index = 1; index <= ROWS; index += 1) order.run(index, String(140000000 + index), "1500.625");
    db.exec("COMMIT");
  });
  for (const rel of ["config/version.json", ...readiness.PACKAGE_FILES, contracts.CONTRACT_REL]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), rel === "config/version.json" ? '{"evejsVersion":"261223.2","configSchemaVersion":1}\n' : fs.readFileSync(path.join(ROOT, rel)));
  }
}
function bigWorld(t, { journal = "DELETE" } = {}) {
  if (!made) { const root = scratch(); makeWorld(root); made = root; }
  const root = scratch();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(made, root, { recursive: true });
  const f = { root, world: path.join(root, WORLD), market: path.join(root, MARKET) };
  // A server that stopped cleanly leaves its store in WAL form; a copy made by VACUUM INTO is in the other form.
  for (const file of [f.world, f.market]) assert.equal(change(file, db => db.prepare(`PRAGMA journal_mode=${journal}`).get().journal_mode), journal.toLowerCase());
  f.before = { world: contents(f.world), market: contents(f.market) };
  return f;
}
const migrate = (f, extra = {}) => update.migrateSavedWorld(f.root, { codeRoot: ROOT, yes: true, deps: DEPS, ...extra });
const SHORT = Object.freeze({ lockTimes: TIMES });

/** Calls `during({ file, call })` while a full read of a store is under way; `file` is null inside a transaction. */
function whileReading(t, during) {
  const real = audit.captureDatabase;
  let reads = 0;
  audit.captureDatabase = (target, options) => {
    const read = (reads += 1);
    let call = 0;
    return real(target, { ...options, onRead(rows) { options.onRead?.(rows); during({ read, call: call += 1, file: typeof target === "string" ? target : null }); options.onRead?.(rows); } });
  };
  t.after(() => { audit.captureDatabase = real; });
  return () => reads;
}
/** Calls `before(job, args)` ahead of each long SQLite call that runs in a thread. */
function beforeJob(t, before) {
  const real = storeJob.runStoreJob;
  storeJob.runStoreJob = async (job, args, options = {}) => {
    const waiting = before(job, args);
    if (waiting) await (options.keeper ? Promise.race([waiting, options.keeper.lost]) : waiting);
    return real(job, args, options);
  };
  t.after(() => { storeJob.runStoreJob = real; });
}
function steal(file) {
  change(file, db => {
    const { changes } = db.prepare("UPDATE _persistence_owners SET instance_id='another-program', epoch=epoch+1, lease_expires_at=? WHERE active=1").run(Date.now() + 600000);
    assert.equal(Number(changes), 1, "there was a lock to take");
  });
}
function assertRaised(f, result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(levels.readWorldLevel(f.world).level, levels.codeWorldDataLevel(levels.loadSteps()));
  assert.equal(state.readState(f.root), null);
}
function assertUntouched(f) {
  assert.deepEqual(contents(f.world), f.before.world, "the world is as it was");
  assert.deepEqual(contents(f.market), f.before.market, "the market is as it was");
  assert.equal(levels.readWorldLevel(f.world).level, 1);
  assert.equal(state.readState(f.root), null, "no unfinished run");
}

for (const journal of ["DELETE", "WAL"]) {
  test(`1. a read that outlasts the lock keeps the locks of world and market (${journal} store)`, async t => {
    const f = bigWorld(t, { journal });
    const slow = new Set();
    let looked = 0;
    const reads = whileReading(t, ({ read, call }) => {
      if (call <= 10) nap(SLOW_MS / 10);
      if (call === 10) slow.add(read);
      // A lock runs out by the clock: a look after every pause and then every 100 ms misses nothing that thousands would see.
      if (call > 10 && Date.now() - looked < 100) return;
      looked = Date.now();
      for (const file of [f.world, f.market]) assert.equal(canBeTaken(file), false, `the lock of ${path.basename(file)} ran out in read ${reads()}`);
    });
    assertRaised(f, await migrate(f, SHORT));
    assert.deepEqual([...slow], [1, 2, 3, 4], "world and market before, market and world after: each read outlasted the lock");
    assert.deepEqual(contents(f.market), f.before.market);
  });
}

test("2. a copy that outlasts the lock keeps the locks, the one of the store being copied too", async t => {
  const f = bigWorld(t), copied = [];
  beforeJob(t, async (job, args) => {
    if (job !== "copySqlite") return;
    copied.push(path.basename(args[0]));
    const until = Date.now() + SLOW_MS;
    while (Date.now() < until) {
      await later(300);
      for (const file of [f.world, f.market]) assert.equal(canBeTaken(file), false, `the lock of ${path.basename(file)} ran out`);
    }
  });
  assertRaised(f, await migrate(f, SHORT));
  assert.deepEqual(copied.sort(), ["gamestore.sqlite", "market.sqlite"]);
});

for (const store of ["world", "market"]) {
  test(`3. the lock of the ${store} is taken during a read: the read stops at once, nothing is half done`, async t => {
    const f = bigWorld(t, { journal: "WAL" });
    let after = 0, stolen = false;
    whileReading(t, ({ call }) => {
      if (stolen) after += 1;
      assert.ok(after <= 2, "the read goes on after the lock was gone");
      if (call === 3 && !stolen) { steal(f[store]); stolen = true; }
      if (stolen) nap(TIMES.everyMs + 50);
    });
    const result = await migrate(f, SHORT);
    assert.equal(stolen, true);
    assert.equal(result.ok, false);
    assert.ok(after <= 2, `${after} pieces were still read after the lock was gone`);
    assert.match(result.refusals[0].message, /lost its lock on the saved world or market, so it stopped/);
    assertUntouched(f);
    assert.equal(ownerOf(f[store]).instance_id, "another-program", "the other program keeps its lock");
  });
}

test("4. the lock is taken while the backup is copied: no backup counts, nothing is changed", async t => {
  const f = bigWorld(t, { journal: "WAL" });
  beforeJob(t, async job => { if (job === "copySqlite") { steal(f.world); await later(SLOW_MS); assert.fail("the copy was not stopped"); } });
  const result = await migrate(f, SHORT);
  assert.equal(result.ok, false);
  assert.match(result.refusals[0].message, /lost its lock/);
  assertUntouched(f);
  assert.deepEqual(backup.listBackups(f.root).filter(entry => entry.ok), [], "no usable backup is left from a cut-off run");
});

test("5. the tool is killed in the middle of a read: the world is whole and free again when the lock runs out", async t => {
  const f = bigWorld(t);
  const child = spawn(process.execPath, [require.resolve("./helpers/luBigWorld"), f.root, JSON.stringify(TIMES)], { stdio: "ignore" });
  const [, signal] = await new Promise(resolve => child.once("exit", (...how) => resolve(how)));
  assert.equal(signal, "SIGKILL", "it died in the read");
  for (const file of [f.world, f.market]) assert.equal(fs.existsSync(`${file}-journal`), false, "no open journal is left; the next run would refuse it");
  assert.deepEqual(contents(f.world), f.before.world);
  const left = ownerOf(f.world);
  assert.ok(left && left.lease_expires_at <= Date.now() + LEASE_MS, "the lock of the dead tool is no longer than any other");
  await later(Math.max(0, left.lease_expires_at - Date.now()) + 100);
  if (state.readState(f.root)) assert.equal((await update.recover(f.root, { deps: DEPS })).ok, true);
  assertUntouched(f);
  assertRaised(f, await migrate(f));
});

test("6. a stop after the first read leaves nothing to undo but the journal", async t => {
  const f = bigWorld(t);
  const stopped = await migrate(f, { simulateCrashAt: at => at === "read-before" });
  assert.equal(stopped.crashed, true, JSON.stringify(stopped));
  if (state.readState(f.root)) assert.equal((await update.recover(f.root, { deps: DEPS })).ok, true);
  assertUntouched(f);
  assertRaised(f, await migrate(f));
});

const FAULTS = Object.freeze({
  "one row lost": "DELETE FROM lu_test_stock WHERE key='row-1234'",
  "one row doubled": "INSERT INTO lu_test_log SELECT * FROM lu_test_log WHERE rowid=1",
  "one number changed": "UPDATE lu_test_log SET amount=amount+0.0000001 WHERE rowid=1",
  "two rows swapped": "UPDATE lu_test_stock SET json=(SELECT other.json FROM lu_test_stock other WHERE other.key=CASE lu_test_stock.key WHEN 'row-1' THEN 'row-2' ELSE 'row-1' END) WHERE key IN ('row-1','row-2')",
});
for (const [name, fault] of Object.entries(FAULTS)) {
  test(`7. ${name} in the live world while it is raised: the last comparison finds it and the old world comes back`, async t => {
    const f = bigWorld(t);
    const result = await migrate(f, { onStep: at => { if (at === "migrated-world") change(f.world, db => db.exec(fault)); } });
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.refusals), /protected saved-world data|LU_WORLD_CONTINUITY_FAILED/);
    assertUntouched(f);
  });
  test(`8. ${name} in the backup copy: the trial finds it before the live world is touched`, async t => {
    const f = bigWorld(t);
    let touched = false;
    const verifyBackup = async (dir, options) => {
      const checked = await backup.verifyBackup(dir, options);
      change(path.join(dir, "data", WORLD), db => db.exec(fault));
      return checked;
    };
    const result = await migrate(f, { deps: { ...DEPS, backup: { ...backup, verifyBackup } }, onStep: at => { if (at === "migrated-world") touched = true; } });
    assert.equal(result.ok, false);
    assert.equal(touched, false, "the live world was not raised");
    assert.match(JSON.stringify(result.refusals), /protected saved-world data|LU_WORLD_CONTINUITY_FAILED/);
    assertUntouched(f);
  });
}

test("9. a damaged saved row is refused by the first read, before a backup is made", async t => {
  const f = bigWorld(t);
  change(f.world, db => db.exec("UPDATE lu_test_stock SET json='{\"index\":' WHERE key='row-77'"));
  f.before.world = contents(f.world);
  const steps = [];
  const result = await migrate(f, { onStep: at => steps.push(at) });
  assert.equal(result.ok, false);
  assert.ok(!steps.includes("read-before") && !steps.includes("backed-up"), steps.join(" "));
  assert.deepEqual(backup.listBackups(f.root), []);
  assertUntouched(f);
});

test("10. the player sees every step and a line in between, also while this program is busy reading", async t => {
  const f = bigWorld(t), said = [];
  let slowed = 0;
  whileReading(t, ({ read }) => { if (read === 1 && slowed < 5000) { nap(250); slowed += 250; } });
  assertRaised(f, await migrate(f, { tellEveryMs: 1000, log: line => said.push({ at: Date.now(), line }) }));
  const steps = said.filter(({ line }) => /^Step \d of 6: /.test(line)).map(({ line }) => Number(line[5]));
  assert.deepEqual(steps, [1, 2, 3, 4, 5, 6]);
  const first = said.findIndex(({ line }) => line.startsWith("Step 1")), next = said.findIndex(({ line }) => line.startsWith("Step 2"));
  const between = said.slice(first, next + 1);
  assert.ok(between.filter(({ line }) => /rows read/.test(line)).length >= 3, JSON.stringify(between));
  for (let index = 1; index < between.length; index += 1) assert.ok(between[index].at - between[index - 1].at < 3000, "a silence of over 3 seconds with a line every second");
  assert.ok(progress.TELL_EVERY_MS <= 10000);
  assert.match(said[0].line, /^Takes about \d+ to \d+ minutes: /);
});

test("11. the time a player is told follows the size and the speed measured on their computer", t => {
  const dir = scratch();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "data");
  fs.writeFileSync(file, Buffer.alloc(3 * 1024 ** 2 + 17, 7));
  const speed = progress.readSpeed([file]);
  assert.ok(speed.mbps > 0 && speed.hashMbps > 0);
  const GB = 1024 ** 3, pc = { mbps: 400, hashMbps: 1500 };
  assert.ok(Math.abs(progress.timeFor(8 * GB, pc) / progress.timeFor(4 * GB, pc) - 2) < 1e-9, "twice the data, twice the time");
  // Every pass over the data costs the drive its full time: a move reads it 14 times and writes it 4 times, a raise 8 and 2.
  for (const [job, passes] of [["move", 18], ["raise", 10]]) {
    const slower = progress.timeFor(4 * GB, { mbps: 100, hashMbps: 1500 }, { job }) - progress.timeFor(4 * GB, pc, { job });
    assert.ok(Math.abs(slower - passes * 4096 * (1000 / 100 - 1000 / 400)) < 1e-3, `a slow drive, ${job}: ${slower}`);
  }
  assert.ok(progress.timeFor(4 * GB, { mbps: 400, hashMbps: 500 }) > 1.3 * progress.timeFor(4 * GB, pc), "a slow processor");
  assert.match(progress.timeLine({ bytes: 4 * GB, files: [file], measure: () => pc }), /^Takes about \d+ to \d+ minutes: 4\.0 GB of saved data, read at 400 MB a second just now\.$/);
  assert.match(progress.timeLine({ bytes: 4 * GB, files: [path.join(dir, "gone")] }), /the drive's speed could not be measured/);
});

test("11b. a copy that has stopped growing is being checked; no line promises seconds that do not end", async t => {
  const dir = scratch(), said = [], file = path.join(dir, "copy");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const teller = progress.createTeller({ log: line => said.push(line), everyMs: 100 });
  t.after(() => teller.stop());
  teller.step("Making the backup");
  fs.writeFileSync(file, Buffer.alloc(3 * 1024 ** 2));
  teller.file(file, 10 * 1024 ** 2);
  await later(400);
  assert.match(said.at(-1), /3 MB of about 10 MB copied\.$/);
  fs.writeFileSync(file, Buffer.alloc(9 * 1024 ** 2));
  await later(600);
  assert.match(said.at(-1), /the copy is written, checking it/);
  assert.doesNotMatch(said.join(" "), /left in this step/);
});

test("12. the long jobs in a thread give the same answers and print nothing", async t => {
  const f = bigWorld(t), copy = path.join(f.root, "copy.sqlite");
  const heard = [];
  const listen = warning => heard.push(warning.message);
  process.on("warning", listen);
  t.after(() => process.off("warning", listen));
  const child = spawn(process.execPath, ["-e", `require(${JSON.stringify(require.resolve("../../tools/lu-update/storeJob"))}).runStoreJob("quickCheck", [${JSON.stringify(f.world)}]).then(r => console.log(JSON.stringify(r.ok)))`], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", data => { out += data; });
  child.stderr.on("data", data => { err += data; });
  await new Promise(resolve => child.once("close", resolve));
  assert.equal(out.trim(), "true");
  assert.doesNotMatch(err, /circular|non-existent/);
  await storeJob.runStoreJob("copySqlite", [f.world, copy]);
  assert.deepEqual(contents(copy), f.before.world);
  const read = file => upgrade.capture(file, { exactRows: true });
  upgrade.prove(read(f.world), read(copy));
  await assert.rejects(storeJob.runStoreJob("quickCheck", [path.join(f.root, "none.sqlite")]));
  await assert.rejects(storeJob.runStoreJob("eval", []), /Unknown store job/);
  const lost = Promise.reject(new Error("the lock is gone"));
  await assert.rejects(storeJob.runStoreJob("quickCheck", [f.world], { keeper: { lost } }), /the lock is gone/, "a lost lock ends the job; its result does not count");
});

test("13. the update command keeps its locks through the same long read", async t => {
  const P5 = require("./helpers/luUpdateP5Fakes");
  // The market's sources change too: that is the full path of an update, with its backup, trial and last comparison.
  const root = P5.makeInstall(t), pkg = P5.makePackage(t, { marketSource: true }), deps = { ...P5.fakeDeps(), backup };
  const world = P5.abs(root, P5.WORLD), market = P5.abs(root, P5.MARKET), start = contents(market);
  const real = audit.captureDatabase;
  t.after(() => { audit.captureDatabase = real; });
  let slowed = 0;
  audit.captureDatabase = (target, options) => {
    // Only the first read under a lock; the checks before it hold none.
    const slow = !slowed && options.maintenanceLease && target === world;
    return real(target, { ...options, onRead(rows) {
      if (slow && slowed < SLOW_MS) {
        nap(SLOW_MS / 2); slowed += SLOW_MS / 2;
        options.onRead(rows);
        for (const file of [world, market]) assert.equal(canBeTaken(file), false, `the lock of ${path.basename(file)} ran out`);
      }
      options.onRead(rows);
    } });
  };
  const result = await update.updateInstall(root, pkg, { yes: true, deps, now: P5.nextNow(), lockTimes: TIMES });
  assert.equal(slowed, SLOW_MS, "the read outlasted the lock");
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(contents(market), start);
});

for (const name of ["WORLD", "MARKET"]) {
  test(`14. the update's last check of the live ${name.toLowerCase()} may take long in a store that cannot be written while it is read`, async t => {
    const P5 = require("./helpers/luUpdateP5Fakes");
    const root = P5.makeInstall(t), pkg = P5.makePackage(t, { marketSource: true }), file = P5.abs(root, P5[name]);
    // The form every world has that was converted or came back from a backup, until LU is started again.
    for (const store of [P5.WORLD, P5.MARKET]) assert.equal(change(P5.abs(root, store), db => db.prepare("PRAGMA journal_mode=DELETE").get().journal_mode), "delete");
    let held = 0;
    beforeJob(t, async (job, args) => {
      if (job !== "quickCheck" || args[0] !== file) return;
      const reader = new DatabaseSync(file, { readOnly: true });
      try {
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM sqlite_master").get();
        // Another connection waits five seconds for a reader before it gives up.
        for (const until = Date.now() + 7000; Date.now() < until; await later(200)) {
          assert.equal(canBeTaken(file), false, "the lock is kept while the check reads");
        }
        held += 1;
      } finally { reader.close(); }
    });
    const result = await update.updateInstall(root, pkg, { yes: true, deps: { ...P5.fakeDeps(), backup }, now: P5.nextNow(), lockTimes: { everyMs: 300 } });
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    assert.equal(held, 1, "the live store was checked once, for longer than another connection waits");
    assert.equal(state.readState(root), null);
  });
}

test("15. a market row changed while the world is raised: the last comparison finds it and the old market comes back", async t => {
  const f = bigWorld(t);
  let after = null;
  const result = await migrate(f, { onStep: at => {
    if (at === "migrated-market") { change(f.market, db => db.exec("UPDATE market_orders SET escrow='1500.626' WHERE order_id=1234")); after = contents(f.market); }
  } });
  assert.notDeepEqual(after, f.before.market, "the row was changed");
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.refusals), /protected saved-world data|LU_WORLD_CONTINUITY_FAILED/);
  assertUntouched(f);
});

test("16. a dry run says what it does while it reads and tries, and the time of an update names what it does not count", async t => {
  const f = bigWorld(t), said = [], log = line => said.push(line);
  const dry = await migrate(f, { yes: false, dryRun: true, tellEveryMs: 1, log });
  assert.equal(dry.ok, true, JSON.stringify(dry.refusals));
  const reading = said.indexOf("Reading the saved world as it is now ..."), trying = said.indexOf("Trying the change on a copy ...");
  assert.ok(reading >= 0 && trying > reading, JSON.stringify(said.slice(0, 5)));
  assert.ok(said.slice(reading, trying).some(line => /rows read/.test(line)), "lines from inside the read");
  assert.ok(said.slice(trying + 1).some(line => /^ {2}Trying the change on a copy: /.test(line)), "lines from inside the trial");
  assertUntouched(f);

  const P5 = require("./helpers/luUpdateP5Fakes"), deps = { ...P5.fakeDeps(), backup }, TIME = /^The saved world takes about \d+ to \d+ minutes: .* just now\./;
  const root = P5.makeInstall(t), pkg = P5.makePackage(t, { deps: { x: "2.0.0" }, worldDataLevel: 1,
    steps: { "0001-ok.js": "module.exports = { level: 1, description: 'verify supported world', check() { return true; }, apply() {} };\n" } });
  said.length = 0;
  assert.equal((await update.updateInstall(root, pkg, { dryRun: true, deps, now: P5.nextNow(), log })).ok, true);
  assert.ok(said.includes("Trying the change on a copy ..."), JSON.stringify(said));
  let asked = null;
  await update.updateInstall(root, pkg, { deps, now: P5.nextNow(), confirm: lines => { asked = lines; return false; } });
  assert.match(asked.at(-1), TIME);
  assert.match(asked.at(-1), /More time on top for: installing the server packages\.$/);
  said.length = 0;
  assert.equal((await update.updateInstall(root, pkg, { yes: true, deps, now: P5.nextNow(), log })).ok, true);
  assert.ok(said.some(line => TIME.test(line)), "also said when no question is asked");
});
