"use strict";

// `node tools/lu-update.js move-world`: a played world from an older LU folder into a new one (tools/lu-update/moveWorld.js).
// Two small made-up folders, real stores, real copy, restore, migration, guard and journal: helpers/luMoveWorldFixture.js.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const sqliteStore = require("../src/gameStore/sqliteStore");
const { prepareSharedStore } = require("../src/gameStore/startupSharedStore");
const { assertLuWriterStartAllowed } = require("../src/_secondary/luWriterStartGuard");
const backup = require("../../tools/lu-update/backup");
const guard = require("../../tools/lu-update/guard");
const levels = require("../../tools/lu-update/worldLevel");
const { moveWorld, isInside, immutable, RECORD_REL, COPY_REL } = require("../../tools/lu-update/moveWorld");
const state = require("../../tools/lu-update/state");
const update = require("../../tools/lu-update/update");
const updateCli = require("../../tools/lu-update/updateCli");
const worldUpgrade = require("../../tools/lu-update/worldUpgrade");
const F = require("./helpers/luMoveWorldFixture");

const LEVEL = levels.codeWorldDataLevel();
const run = (f, extra = {}) => moveWorld(f.newRoot, f.oldRoot, { yes: true, codeRoot: F.ROOT, env: F.playersEnv(), ...extra, deps: F.deps(extra.deps) });
const start = (f) => guard.checkServerStart({ installRoot: f.newRoot, worldPath: f.newWorld });
const codes = (result) => (result.refusals || []).map((ref) => ref.code);
const show = (result) => JSON.stringify(result.refusals || result);
// What the test may compare after the run: the old world, read from a copy so that the old folder stays unopened.
function savedIn(f) {
  const dir = fs.mkdtempSync(path.join(f.parent, "look-")), file = path.join(dir, "world.sqlite");
  for (const suffix of ["", "-wal"]) if (fs.existsSync(f.oldWorld + suffix)) fs.copyFileSync(f.oldWorld + suffix, file + suffix);
  const market = path.join(dir, "market.sqlite");
  fs.copyFileSync(F.abs(f.oldRoot, F.MARKET), market);
  const out = { world: F.contents(file), saved: F.asSaved(file), market: F.contents(market) };
  fs.rmSync(dir, { recursive: true });
  return out;
}
function assertMoved(f, before) {
  assert.equal(levels.readWorldLevel(f.newWorld).level, LEVEL);
  assert.deepEqual(F.asSaved(f.newWorld), before.saved);
  assert.deepEqual(F.contents(f.newWorld), before.world);
  assert.deepEqual(F.contents(f.newMarket), before.market);
  for (const [rel, text] of Object.entries(F.TRAVELS)) assert.equal(fs.readFileSync(F.abs(f.newRoot, rel), "utf8"), text, rel);
  assert.deepEqual(fs.readFileSync(F.abs(f.newRoot, "config/xeve.json")), fs.readFileSync(F.abs(f.oldRoot, "config/xeve.json")), "LU settings byte for byte");
  for (const [rel, text] of Object.entries(F.NEW_OWN)) assert.equal(fs.readFileSync(F.abs(f.newRoot, rel), "utf8"), text, `${rel} is the new folder's own`);
  assert.equal(state.readState(f.newRoot), null);
  assert.equal(fs.existsSync(F.abs(f.newRoot, COPY_REL)), false, "the private copy is gone");
  assert.equal(JSON.parse(fs.readFileSync(F.abs(f.newRoot, RECORD_REL), "utf8")).from, f.oldRoot);
  const started = start(f);
  assert.equal(started.ok, true, started.message);
}

for (const wal of [false, true]) test(`a good move${wal ? ", newest saves still in the -wal" : ""}: everything saved is there, the old folder is as it was, a second run does nothing`, async (t) => {
  const f = F.pair(t, { old: { wal, layout: "old full" }, next: { layout: "full" } }), old = F.treeOf(f.oldRoot), before = savedIn(f), server = fs.readFileSync(F.abs(f.newRoot, "config/server.json"));
  assert.deepEqual(before.saved.map((row) => row[2]), F.SAVED.map((row) => row[2]), "the fixture saved what it says");
  const lines = [];
  const result = await run(f, { log: (line) => lines.push(line) });
  assert.equal(result.ok, true, show(result));
  assert.equal(result.action, "moved");
  assert.deepEqual(F.treeOf(f.oldRoot), old, "old folder: same files, sizes, times and bytes, no -wal or -shm made");
  assertMoved(f, before);
  assert.deepEqual(fs.readFileSync(F.abs(f.newRoot, "config/server.json")), server, "EveJS settings are not carried");
  const text = lines.join("\n");
  assert.match(text, /miningNpcJetcansRequireFullHold = /, "names the setting the old folder did not have");
  assert.match(text, /config\/server\.json: logging\.logRetentionHours = 99 \(new folder: 168\)/);
  assert.match(text, /certificates: Setup makes new ones/);
  assert.doesNotMatch(text, /not known to this command/);

  // The first open by the new server keeps every record.
  sqliteStore.init(f.newWorld);
  sqliteStore.close();
  assert.deepEqual(F.asSaved(f.newWorld), before.saved);
  const now = F.treeOf(f.newRoot);
  const again = await run(f);
  assert.equal(again.action, "already-moved", show(again));
  assert.deepEqual(F.treeOf(f.newRoot), now, "nothing done");
});

test("later versions: a world of this release's own level, with a medal award still open, moves by the same rule", async (t) => {
  const version = JSON.parse(fs.readFileSync(path.join(F.ROOT, "config/version.json"), "utf8")).evejsVersion;
  const f = F.pair(t, { old: { level: LEVEL, version, layout: "small" } });
  F.change(f.oldWorld, (db) => {
    const key = "corporations\u001f98000001", row = JSON.parse(db.prepare("SELECT json FROM corporationRuntime WHERE key=?").get(key).json);
    const [table] = db.prepare("PRAGMA table_info(corp_runtime_pending_medal_awards)").all();
    assert.ok(table, "the new layout has the award tables");
    row.medals.pendingAwards = { "award-1": { recipientIDs: [140000002] } };
    db.prepare("INSERT OR REPLACE INTO corporationRuntime(key, json) VALUES (?, ?)").run(key, JSON.stringify(row));
  });
  const before = savedIn(f);
  assert.match(JSON.stringify(before.saved), /award-1/);
  const result = await run(f);
  assert.equal(result.ok, true, show(result));
  assertMoved(f, before);
});

for (const crlf of [false, true]) test(`the new folder is a Git checkout (${crlf ? "CRLF" : "LF"} settings, no release record): the move works`, async (t) => {
  const f = F.pair(t, { next: { checkout: true, crlf } }), before = savedIn(f);
  const result = await run(f);
  assert.equal(result.ok, true, show(result));
  assertMoved(f, before);
});

test("Git never changes the line ends of the step files, and a tree changed some other way is refused with the cure", async (t) => {
  assert.match(fs.readFileSync(path.join(F.ROOT, ".gitattributes"), "utf8"), /^\* -text\r?$/m);
  const f = F.pair(t, { next: { checkout: true } });
  const step = F.abs(f.newRoot, "tools/lu-update/migrations/0001-world-continuity-baseline.js");
  fs.writeFileSync(step, fs.readFileSync(step, "utf8").replace(/\r?\n/g, "\r\n"));
  const result = await run(f, { codeRoot: f.newRoot });
  assert.deepEqual(codes(result), ["LU_MIGRATION_HISTORY_CHANGED"], show(result));
  assert.match(result.refusals[0].message, /line ends/);
  assert.match(result.refusals[0].next, /git clone/);
});

for (const wal of [false, true]) test(`--dry-run writes nothing in either folder or beside them${wal ? ", also with a -wal" : ""}`, async (t) => {
  const f = F.pair(t, { old: { wal } }), all = F.treeOf(f.parent);
  const result = await run(f, { dryRun: true });
  assert.equal(result.ok, true, show(result));
  assert.equal(result.action, "planned");
  assert.deepEqual(F.treeOf(f.parent), all);
  const text = result.lines.join("\n");
  assert.match(text, /saved world: _local\/gameStore\/gamestore\.sqlite, \d/);
  assert.match(text, /market: .*market\.sqlite, \d/);
  assert.match(text, /Needs \d.* free on the new folder's drive\./);
  assert.match(text, /Takes about \d+ to \d+ minutes: \d.* of saved data, read at \d+ MB a second just now\./);
});

// Windows and Linux runs of 1.0.3: files Setup, the launcher and the release put into every folder were named one by
// one as unknown, which reads like a loss.
test("the old folder's own program records stay behind by kind, counted; an unknown file is still named", async (t) => {
  const f = F.pair(t);
  for (const rel of ["_local/client-records/a.json", "_local/client-records/more/b.json", "_local/setup-state.json", "_local/setup.lock",
    "prebuilt/manifest.json", "prebuilt/market/win32-x64/market-server.exe", "_local/gameStore/lu-world-birth.json", "_local/mystery.bin"]) F.write(f.oldRoot, rel, "x");
  const result = await run(f, { dryRun: true });
  assert.equal(result.ok, true, show(result));
  const unknown = result.lines.filter((line) => line.includes("no part of the saved world"));
  assert.equal(unknown.length, 1, unknown.join("\n"));
  assert.match(unknown[0], / 1 file: .*_local\/mystery\.bin$/);
  for (const line of ["  2 files: EVE client records: the new folder makes its own", "  2 files: Setup's note and lock: the new folder makes its own",
    "  2 files: ready-built program parts: the new folder has its own"]) assert.ok(result.lines.includes(line), result.lines.join("\n"));
});

test("a setting this version no longer has: one line with its name when the player had changed it, nothing when not", async (t) => {
  for (const [value, told] of [[true, false], [false, true]]) {
    const f = F.pair(t), file = F.abs(f.oldRoot, "config/world.json"), json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.wormholes = { ...json.wormholes, wormholeSleeperGuardsEnabled: value };
    fs.writeFileSync(file, JSON.stringify(json, null, 2));
    const result = await run(f, { dryRun: true });
    assert.equal(result.ok, true, show(result));
    const text = result.lines.join("\n");
    assert.equal(result.lines.includes("1 setting you had changed no longer exists and is ignored: wormholes.wormholeSleeperGuardsEnabled"), told, text);
    assert.equal(text.includes("wormholeSleeperGuardsEnabled"), told, text);
    assert.doesNotMatch(text, /no such setting/);
    assert.match(text, /^  config\/server\.json: logging\.logRetentionHours = 99 \(new folder: \d+\)$/m, "a setting that still exists is listed");
  }
});

test("more than twelve removed settings: twelve names and how many more", async (t) => {
  const f = F.pair(t), file = F.abs(f.oldRoot, "config/server.json"), json = JSON.parse(fs.readFileSync(file, "utf8"));
  const names = Array.from({ length: 14 }, (_, i) => `gone${String(i + 1).padStart(2, "0")}`);
  json.former = Object.fromEntries(names.map((name) => [name, 1]));
  fs.writeFileSync(file, JSON.stringify(json));
  const result = await run(f, { dryRun: true });
  assert.equal(result.ok, true, show(result));
  assert.ok(result.lines.includes(`14 settings you had changed no longer exist and are ignored: ${names.slice(0, 12).map((name) => `former.${name}`).join(", ")}, and 2 more`),
    result.lines.join("\n"));
});

// Each change to a good pair, and the refusal it must meet. Nothing in either folder may differ afterwards.
const link = (root, rel, target) => { fs.rmSync(F.abs(root, rel), { recursive: true, force: true }); fs.symlinkSync(target, F.abs(root, rel), "junction"); };
const REFUSALS = {
  "the old folder is missing": ["OLD_FOLDER_MISSING", (f) => { f.oldRoot = path.join(f.parent, "nothing here"); }],
  "both are the same folder": ["SAME_FOLDER", (f) => { f.oldRoot = f.newRoot; }],
  "the old folder is a link to the new one": ["SAME_FOLDER", (f) => { const at = path.join(f.parent, "alias"); fs.symlinkSync(f.newRoot, at, "junction"); f.oldRoot = at; }],
  "the old folder is inside the new one": ["FOLDER_INSIDE", (f) => { const at = path.join(f.newRoot, "inside"); fs.renameSync(f.oldRoot, at); f.oldRoot = at; }],
  "the new folder is inside the old one": ["FOLDER_INSIDE", (f) => { const at = path.join(f.oldRoot, "inside"); fs.renameSync(f.newRoot, at); f.newRoot = at; }],
  "the old folder is not LU": ["OLD_NOT_LU", (f) => fs.rmSync(F.abs(f.oldRoot, "server/src/_secondary/luWriterStartGuard.js"))],
  "the old folder has no world": ["OLD_WORLD_MISSING", (f) => fs.rmSync(f.oldWorld)],
  "the old folder has a newer EveJS": ["OLD_IS_NEWER", (f) => F.write(f.oldRoot, "config/version.json", '{"evejsVersion":"270101.1","configSchemaVersion":1}')],
  "the old folder's version is unreadable": ["OLD_VERSION_UNKNOWN", (f) => F.write(f.oldRoot, "config/version.json", '{"evejsVersion":"?"}')],
  "an update in the old folder did not finish": ["OLD_UNFINISHED", (f) => state.writeState(f.oldRoot, { op: "update", phase: "applying" })],
  "the old world has no LU level": ["OLD_WORLD_TOO_OLD", (f) => F.change(f.oldWorld, "DROP TABLE _lu_world_level; DROP TABLE _lu_world_steps")],
  "the old world is newer than this release": ["WORLD_NEWER", (f) => F.change(f.oldWorld, `UPDATE _lu_world_level SET level=${LEVEL + 1}`)],
  "the old world is in use": ["LEASE_ACTIVE", (f) => F.change(f.oldWorld, (db) => {
    const lease = require("../../tools/lu-update/storeFence").acquireStoreFence(f.oldWorld); assert.equal(lease.ok, true); void db; })],
  "the old world has saves waiting": ["LU_CONTINUITY_OUTBOX_NOT_EMPTY", (f) => F.change(f.oldWorld, (db) => {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE name='_persistence_outbox'").all();
    if (!names.length) db.exec("CREATE TABLE _persistence_outbox(id INTEGER PRIMARY KEY, payload TEXT)");
    const cols = db.prepare("PRAGMA table_info(_persistence_outbox)").all().filter((col) => col.notnull && col.dflt_value === null);
    db.exec(cols.length ? `INSERT INTO _persistence_outbox(${cols.map((col) => col.name)}) VALUES(${cols.map(() => 1)})` : "INSERT INTO _persistence_outbox DEFAULT VALUES");
  })],
  "the old world was cut off in a save": ["OLD_STORE_NOT_CLEAN", (f) => fs.writeFileSync(`${f.oldWorld}-journal`, "half")],
  "the old images are a link": ["OLD_LINK", (f) => { fs.mkdirSync(path.join(f.parent, "elsewhere")); link(f.oldRoot, "_local/gameStore/images", path.join(f.parent, "elsewhere")); }],
  "the old data folder is a link": ["OLD_LINK", (f) => { const at = path.join(f.parent, "data"); fs.renameSync(F.abs(f.oldRoot, "_local"), at); fs.symlinkSync(at, F.abs(f.oldRoot, "_local"), "junction"); }],
  "the old market is kept elsewhere": ["OLD_MARKET_ELSEWHERE", (f) => fs.appendFileSync(F.abs(f.oldRoot, "externalservices/market-server/config/market-server.local.toml"), '\n[storage]\ndatabase_path = "data/generated/mine.sqlite"\n')],
  "a program of the old folder runs": ["SERVER_RUNNING", (f) => { f.deps = { launcherRunning: (root) => root === f.oldRoot }; }],
  "a tool works in the old folder": ["RUN_IN_PROGRESS", (f) => F.write(f.oldRoot, "_backup/lu-data/.run.lock", JSON.stringify({ pid: process.ppid, host: os.hostname(), command: "backup" }))],
  "the game client runs": ["CLIENT_RUNNING", (f) => { f.deps = { clientRunning: () => true }; }],
  "Setup did not make the game tables": ["NEW_NOT_SET_UP", (f) => { f.deps = { inspectStaticData: undefined }; }],
  "Setup did not install the modules": ["NEW_NOT_SET_UP", (f) => { f.deps = { hasModules: () => false }; }],
  "the new folder was started before": ["NEW_WORLD_PLAYED", (f) => worldUpgrade.initializeFreshWorld({ dbPath: f.newWorld, codeRoot: F.ROOT })],
  "one record in the new world": ["NEW_WORLD_PLAYED", (f) => F.change(f.newWorld, (db) => db.prepare("INSERT INTO characters(key, json) VALUES (?, ?)").run("1", '{"characterID":1}'))],
  "an update in the new folder did not finish": ["RUN_UNFINISHED", (f) => state.writeState(f.newRoot, { op: "update", phase: "applying" })],
  "a move from another folder did not finish": ["OTHER_MOVE_UNFINISHED", (f) => state.writeState(f.newRoot, { op: "move-world", phase: "copying", installRoot: f.newRoot, from: path.join(f.parent, "other") })],
  "another world was moved in": ["OTHER_WORLD_MOVED", (f) => F.write(f.newRoot, RECORD_REL, JSON.stringify({ format: 1, from: path.join(f.parent, "other") }))],
  "the new folder belongs to another release": ["NEW_VERSION_DIFFERS", (f) => F.write(f.newRoot, "config/version.json", '{"evejsVersion":"261224.1","configSchemaVersion":1}')],
  "the market program is not built": ["LU_WRITER_BASELINE_UNSUPPORTED", (f) => { f.deps = { checkWriterBaseline: undefined }; f.extra = { platform: "linux" }; }],
  "the new data folder is a link": ["NEW_LINK", (f) => { const at = path.join(f.parent, "data"); fs.renameSync(F.abs(f.newRoot, "_local"), at); fs.symlinkSync(at, F.abs(f.newRoot, "_local"), "junction"); }],
  "a file the new folder keeps is a link": ["NEW_LINK", (f) => link(f.newRoot, "_local/certs/server.pem", F.write(f.parent, "my.pem", "mine"))],
  "the note of an earlier move is empty": ["MOVE_RECORD_UNREADABLE", (f) => F.write(f.newRoot, RECORD_REL, "")],
  "the note of an earlier move does not say what was moved": ["MOVE_RECORD_UNREADABLE", (f) => F.write(f.newRoot, RECORD_REL, JSON.stringify({ format: 1, from: f.oldRoot }))],
  "a setting the new version does not know": ["SETTINGS_NOT_ACCEPTED", (f) => F.write(f.oldRoot, "evejs.config.x-eve.local.json", '{"noSuchSettingEver":1}')],
  "too little room": ["LOW_DISK_INSTALL", (f) => { f.deps = { checkDiskSpace: (o) => require("../../tools/lu-update/inventory").checkDiskSpace({ ...o, statfs: () => ({ bavail: 1, bsize: 1024 }) }) }; }],
  // The copy left in _local/gameStore is a good world, so only the pointer can stop the move.
  "the old folder plays a world at another place": ["OLD_WORLD_ELSEWHERE", (f) => F.write(f.oldRoot, "_local/gameStore.root", `${path.join(f.parent, "fast drive")}\r\n`)],
  "the new folder keeps its world at another place": ["NEW_WORLD_ELSEWHERE", (f) => F.write(f.newRoot, "_local/gameStore.root", path.join(f.parent, "fast drive"))],
  "the world is kept elsewhere": ["DATA_ROOT_OVERRIDE", (f) => { f.extra = { env: { ...F.playersEnv(), EVEJS_DATA_ROOT: f.parent } }; }],
};
for (const [name, [code, spoil]] of Object.entries(REFUSALS)) for (const dryRun of [false, true]) test(`refused${dryRun ? " (dry run)" : ""}: ${name}`, async (t) => {
  const f = F.pair(t);
  spoil(f);
  const all = F.treeOf(f.parent);
  // An undefined dep = the real check.
  const deps = F.deps(f.deps);
  for (const key of Object.keys(deps)) if (deps[key] === undefined) delete deps[key];
  const steps = [];
  const result = await moveWorld(f.newRoot, f.oldRoot, { yes: true, codeRoot: F.ROOT, env: F.playersEnv(), dryRun, onStep: (step) => steps.push(step), ...f.extra, deps });
  assert.equal(result.ok, false, "refused");
  assert.deepEqual(steps, [], "refused by the first look: before the question and before the journal");
  assert.deepEqual([...new Set(codes(result))], [code], show(result));
  for (const ref of result.refusals) {
    assert.notEqual(ref.nothingChanged, false, ref.code);
    assert.ok(ref.next, `${ref.code} names a next step`);
  }
  assert.deepEqual(F.treeOf(f.parent), all, "nothing changed");
});

// Which forms of the line mean the folder's own world is luWorldLevelGate.js's business (luWorldLevel2.test.js).
test("the old folder plays a world at another place: that place is named, and the way out it gives works", async (t) => {
  const f = F.pair(t), far = path.join(f.parent, "fast drive"), pointer = F.write(f.oldRoot, "_local/gameStore.root", `${far}\r\n`);
  fs.mkdirSync(far);
  const before = savedIn(f);
  fs.renameSync(f.oldWorld, path.join(far, "gamestore.sqlite"));
  fs.copyFileSync(f.newWorld, f.oldWorld); // an older copy left behind: it must never be the one that moves
  const refused = await run(f);
  assert.ok(codes(refused).includes("OLD_WORLD_ELSEWHERE"), show(refused));
  const ref = refused.refusals.find(({ code }) => code === "OLD_WORLD_ELSEWHERE");
  assert.ok(ref.message.includes(far) && ref.next.includes(far), "the real place is named");
  fs.renameSync(f.oldWorld, path.join(f.parent, "aside.sqlite"));
  fs.renameSync(path.join(far, "gamestore.sqlite"), f.oldWorld);
  fs.rmSync(pointer);
  assert.equal((await run(f)).ok, true);
  assertMoved(f, before);
});

test("a running server is found by its own port, whatever the port is", async (t) => {
  const f = F.pair(t), server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  F.setPorts(f.oldRoot, [server.address().port, 4, 5]);
  assert.deepEqual(codes(await run(f)), ["SERVER_PORT_OPEN"]);
});

test("every problem is named in one go", async (t) => {
  const f = F.pair(t);
  fs.writeFileSync(`${f.newWorld}-wal`, "x");
  F.change(f.oldWorld, "DROP TABLE _lu_world_level; DROP TABLE _lu_world_steps");
  F.write(f.oldRoot, "evejs.config.x-eve.local.json", '{"noSuchSettingEver":1}');
  const result = await run(f, { deps: { hasModules: () => false, clientRunning: () => true } });
  assert.deepEqual(codes(result).sort(), ["CLIENT_RUNNING", "NEW_NOT_SET_UP", "NEW_WORLD_PLAYED", "OLD_WORLD_TOO_OLD", "SETTINGS_NOT_ACCEPTED"], show(result));
});

test("a hold or a writer that shows only in the copied -wal is refused, and the new folder is as before", async (t) => {
  const f = F.pair(t, { old: { wal: true } });
  F.change(f.newWorld, "PRAGMA journal_mode"); // no side files left behind by the fixture
  const all = F.treeOf(f.newRoot);
  const busy = { ...F.deps(), checkServersStopped: async (root, options) => {
    const result = await require("../../tools/lu-update/inventory").checkServersStopped(root, options);
    if (root === f.oldRoot && options.readFile && String(options.readFile()).includes(COPY_REL.split("/").pop())) return { ...result, ok: false, refusals: [backup.refusal("LEASE_ACTIVE", "in use", "wait")] };
    return result;
  } };
  assert.deepEqual(codes(await run(f, { deps: busy })), ["LEASE_ACTIVE"]);
  assert.deepEqual(F.treeOf(f.newRoot), all);
  // Something writes to the old folder while it is copied.
  const result = await run(f, { onStep: (step) => { if (step === "copied") fs.appendFileSync(F.abs(f.oldRoot, "_local/chat/state.json"), " "); } });
  assert.deepEqual(codes(result), ["OLD_FOLDER_IN_USE"], show(result));
  assert.deepEqual(F.treeOf(f.newRoot), all);
});

// Between the first look and the answer hours may pass; with --yes there is a moment too. Everything is asked again when
// the journal stands. `during` runs in that gap; `wanted` null = the move goes on.
const play = (f, file, id) => F.change(file, (db) => db.prepare("INSERT INTO characters(key, json) VALUES (?, ?)").run(String(id), JSON.stringify({ characterID: id })));
const PORTRAIT = "_local/gameStore/images/Character/140000099_512.jpg";
const GAP = {
  "the new folder was started, played and stopped": ["NEW_WORLD_PLAYED", (f) => { worldUpgrade.initializeFreshWorld({ dbPath: f.newWorld, codeRoot: F.ROOT }); play(f, f.newWorld, 777); }],
  "the new folder's server runs": ["SERVER_RUNNING", (f) => { f.running = f.newRoot; }],
  "the old folder's server runs": ["SERVER_RUNNING", (f) => { f.running = f.oldRoot; }],
  "the old folder was played and stopped": [null, (f) => { play(f, f.oldWorld, 778); F.write(f.oldRoot, PORTRAIT, "new portrait"); fs.appendFileSync(F.abs(f.oldRoot, "_local/chat/state.json"), " "); }],
};
for (const [name, [wanted, during]] of Object.entries(GAP)) for (const yes of [false, true]) test(`between the look and the copy (${yes ? "--yes" : "the question stands"}): ${name}`, async (t) => {
  const f = F.pair(t), steps = [], lines = [];
  let then = null, first = null;
  const gap = () => { during(f); then = [F.treeOf(f.newRoot, { skip: ["_backup"] }), F.treeOf(f.oldRoot)]; };
  const deps = { launcherRunning: (root) => f.running === root,
    // The first thing the move does after the answer is asking again: by then the server must already refuse to start.
    buildInventory: (...args) => { if (then) first ||= start(f); return F.deps().buildInventory(...args); } };
  const result = await run(f, { yes, deps, log: (line) => lines.push(line), confirm: async () => { gap(); return true; },
    onStep: (step) => { steps.push(step); if (yes && step === "checked") gap(); } });
  assert.equal(first?.reason, "run-unfinished", "no server starts from the answer on");
  if (wanted) {
    assert.deepEqual(codes(result), [wanted], show(result));
    assert.equal(steps.includes("copied"), false, "refused before the copy");
    assert.deepEqual([F.treeOf(f.newRoot, { skip: ["_backup"] }), F.treeOf(f.oldRoot)], then, "nothing written");
    assert.equal(state.readState(f.newRoot), null);
    assert.equal(fs.existsSync(F.abs(f.newRoot, COPY_REL)), false);
  } else {
    assert.equal(result.ok, true, show(result));
    assert.match(lines.join("\n"), /old folder was used after the first check/);
    assert.equal(fs.readFileSync(F.abs(f.newRoot, PORTRAIT), "utf8"), "new portrait");
    assert.equal(fs.readFileSync(F.abs(f.newRoot, "_local/chat/state.json"), "utf8"), fs.readFileSync(F.abs(f.oldRoot, "_local/chat/state.json"), "utf8"));
    assert.equal(F.sql(f.newWorld, (db) => db.prepare("SELECT count(*) n FROM characters WHERE key='778'").get().n), 1);
    assert.deepEqual(F.treeOf(f.oldRoot), then[1]);
  }
});

test("a NEW file in the old folder during the copy is named and refused; after the copy it is told", async (t) => {
  const f = F.pair(t), all = F.treeOf(f.newRoot, { skip: ["_backup"] });
  const result = await run(f, { onStep: (step) => { if (step === "copied") F.write(f.oldRoot, PORTRAIT, "new portrait"); } });
  assert.deepEqual(codes(result), ["OLD_FOLDER_IN_USE"], show(result));
  assert.ok(result.refusals[0].message.includes(PORTRAIT), result.refusals[0].message);
  assert.deepEqual(F.treeOf(f.newRoot, { skip: ["_backup"] }), all);
  const late = PORTRAIT.replace("99_", "98_");
  const again = await run(f, { onStep: (step) => { if (step === "placed") F.write(f.oldRoot, late, "later"); } });
  assert.equal(again.ok, true, show(again));
  assert.equal(fs.readFileSync(F.abs(f.newRoot, PORTRAIT), "utf8"), "new portrait");
  assert.ok(again.lines.some((line) => line.includes(late) && /If you played there, that play is not in this folder/.test(line)), again.lines.join("\n"));
});

test("a server of the new folder that slipped in just before the journal and shows during the copy: its world is not overwritten", async (t) => {
  const f = F.pair(t);
  let then = null;
  const result = await run(f, { onStep: (step) => { if (step === "copied") { GAP["the new folder was started, played and stopped"][1](f); then = F.treeOf(f.newRoot, { skip: ["_backup"] }); } } });
  assert.deepEqual(codes(result), ["NEW_WORLD_PLAYED"], show(result));
  assert.deepEqual(F.treeOf(f.newRoot, { skip: ["_backup"] }), then);
  const g = F.pair(t), late = await run(g, { deps: { launcherRunning: (root) => g.running === root }, onStep: (step) => { if (step === "copied") g.running = g.newRoot; } });
  assert.deepEqual(codes(late), ["SERVER_RUNNING"], show(late));
});

// Every file of the new folder is what it was. Its own empty store may have LU's empty table of holders (storeFence.js)
// and empty folders may be left: it is still the store Setup made, and the server would start a new world on it.
function assertUnmoved(f, clean) {
  const files = (tree) => Object.fromEntries(Object.entries(tree).filter(([rel, kind]) => kind !== "folder" && rel !== F.WORLD));
  assert.deepEqual(files(F.treeOf(f.newRoot, { times: false, skip: ["_backup"] })), files(clean), "as before the move");
  assert.equal(start(f).fresh, true, "still the empty store of Setup");
}
// Every step of a run, in order; the same name comes back once for each file that is put in place.
async function stepsOf(t, options) {
  const f = F.pair(t, options), steps = [];
  const result = await run(f, { simulateCrashAt: (step) => { steps.push(step); return false; } });
  assert.equal(result.ok, true, show(result));
  return steps;
}
// Every step of a whole move, in order. The first row proves the list is the run's own; each step then is a row of its own
// (the gate gives each row 300 s; all stops in one row ran out of it).
const STEPS = ["checked", "copying", "copied", "copy-checked", "restore:verified", "restore:checked", "restore:leased", "restore:safety-backup",
  "restore:staged", "restore:level-checked", ...Array(Object.keys(F.TRAVELS).length + 3).fill("restore:swap"), "restore:swapped",
  "restore:installed-verified", "restore:committed", "placed", "recorded", "migrate:checked", "migrate:preparing", "migrate:read-before", "migrate:backed-up",
  "migrate:program-saved", "migrate:migrated-world", "migrate:migrated-market", "migrate:verified", "migrate:committed", "done"];
test("stopped at any step: the rows below stop at every step a whole move makes, in its order", async (t) => {
  const steps = await stepsOf(t);
  assert.deepEqual(steps, STEPS);
  for (const needed of ["checked", "copying", "copied", "copy-checked", "restore:staged", "restore:swap", "restore:committed", "placed", "recorded",
    "migrate:preparing", "migrate:backed-up", "migrate:migrated-world", "migrate:committed", "done"]) assert.ok(steps.includes(needed), `${needed} is a step`);
  assert.equal(steps.filter((step) => step === "restore:swap").length, Object.keys(F.TRAVELS).length + 3, "world, market, config/xeve.json and what travels");
});
for (let stop = 0; stop < STEPS.length; stop += 1) {
  test(`stopped at any step: ${stop + 1}. ${STEPS[stop]}: no start, no writer, then the same command brings the whole world over`, async (t2) => {
    const steps = STEPS, f = F.pair(t2), old = F.treeOf(f.oldRoot), before = savedIn(f);
    let at = -1;
    const stopped = await run(f, { simulateCrashAt: () => (at += 1) === stop });
    assert.equal(stopped.crashed, true, show(stopped));
    const guarded = start(f);
    if (steps[stop] === "checked") assert.equal(guarded.fresh, true, "nothing was begun");
    else if (steps[stop] === "done") assert.equal(guarded.ok, true, guarded.message);
    else {
      assert.equal(guarded.ok, false, "the server must not start");
      assert.equal(guarded.reason, "run-unfinished");
      assert.match(guarded.message, /The move of your LU world .* did not finish/);
      assert.ok(guarded.message.includes(`move-world --from "${f.oldRoot}"`), guarded.message);
      assert.throws(() => assertLuWriterStartAllowed({ dbPath: f.newWorld, installRoot: f.newRoot }), /LU update\/restore journal exists/);
    }
    assert.deepEqual(F.treeOf(f.oldRoot), old);
    const again = await run(f);
    assert.equal(again.ok, true, show(again));
    assertMoved(f, before);
    assert.deepEqual(F.treeOf(f.oldRoot), old);
  });
}

// The world is in place; then the old folder is played and the same line is run again. "raise failed" = full disk or the
// like: no journal is left, only the note; every other name is the step the run is cut off at.
const PLACED = ["raise failed", "restore:committed", "placed", "migrate:migrated-world", "migrate:committed", "finished"];
async function place(f, where) {
  const failing = { migrate: async () => ({ ok: false, refusals: [backup.refusal("ENOSPC", "no space left on device", "Free space.")] }) };
  const result = await run(f, where === "raise failed" ? { deps: failing } : { simulateCrashAt: (step) => step === where });
  assert.equal(Boolean(result.ok), where === "finished", show(result));
  if (where === "raise failed") assert.match(result.refusals[0].next, /Do not use the old folder until the move is finished \(no play, no server or market start, no backup with the LU tool\)/);
  assert.equal(state.readState(f.newRoot) === null, ["raise failed", "finished"].includes(where), "the journal");
}
const both = (f) => [F.treeOf(f.oldRoot), F.treeOf(f.newRoot)];
async function assertPlayedSince(f, where, options = {}) {
  const then = both(f), result = await run(f, options);
  assert.deepEqual(codes(result), ["OLD_WORLD_PLAYED_SINCE"], show(result));
  assert.deepEqual(both(f), then, "nothing written in either folder");
  const [ref] = result.refusals;
  assert.equal(ref.nothingChanged, true);
  assert.match(ref.message, /old folder is newer than the one that was moved\. The old folder was used after its world was copied.*: played, its server or market started, or a backup made with the LU tool\./);
  assert.ok(ref.next.includes(`in the old folder: ${f.oldRoot}.`) && ref.next.includes(`This folder (${f.newRoot}) has the world as it was at the copy`), ref.next);
  assert.ok(ref.next.includes("set up ANOTHER new, empty LU folder (Setup, no start)") && ref.next.includes(`move-world --from "${f.oldRoot}"`), ref.next);
  assert.equal(/this move is finished/.test(ref.next), where === "finished", ref.next);
  assert.equal(/Do not delete it: what you played here is only here\. The two cannot be joined/.test(ref.next), where === "finished", ref.next);
  return ref;
}
for (const where of PLACED) test(`played in the old folder after the world was in place (${where}): refused, both folders untouched, and the way it names brings the newer world over`, async (t) => {
  const f = F.pair(t);
  await place(f, where);
  play(f, f.oldWorld, 778);
  for (const options of [{}, { yes: false, confirm: async () => assert.fail("no question") }, { dryRun: true }]) await assertPlayedSince(f, where, options);
  if (!["raise failed", "finished"].includes(where)) return;
  const before = savedIn(f), next = { ...f, newRoot: F.newFolder(path.join(f.parent, "newer LU")) };
  Object.assign(next, { newWorld: F.abs(next.newRoot, F.WORLD), newMarket: F.abs(next.newRoot, F.MARKET) });
  const moved = await run(next);
  assert.equal(moved.ok, true, show(moved));
  assertMoved(next, before);
  assert.equal(F.sql(next.newWorld, (db) => db.prepare("SELECT count(*) n FROM characters WHERE key='778'").get().n), 1);
});

// The clock and the times of the files say nothing: only what is in the save and the market counts.
const times = (file, at) => fs.utimesSync(file, at, at);
const market = (f) => F.abs(f.oldRoot, F.MARKET);
const PLAYED = {
  "the clock was set back a year": (f) => { play(f, f.oldWorld, 778); times(f.oldWorld, new Date(Date.now() - 365 * 86400000)); },
  "same size and the same time as at the copy": (f) => {
    const was = fs.statSync(f.oldWorld);
    F.change(f.oldWorld, (db) => {
      const { json } = db.prepare("SELECT json FROM characters WHERE key='140000002'").get();
      assert.match(json, /"Mate"/);
      db.prepare("INSERT OR REPLACE INTO characters(key, json) VALUES ('140000002', ?)").run(json.replace('"Mate"', '"Nate"'));
      assert.match(db.prepare("SELECT json FROM characters WHERE key='140000002'").get().json, /"Nate"/);
    });
    fs.utimesSync(f.oldWorld, was.atime, was.mtime);
    const now = fs.statSync(f.oldWorld);
    assert.deepEqual([now.size, now.mtimeMs], [was.size, was.mtimeMs]);
  },
  "only the market": (f) => F.change(market(f), "UPDATE market_orders SET vol_remaining=99 WHERE order_id=9000000002"),
  "the newest play is still in the -wal": (f) => {
    const db = new DatabaseSync(f.oldWorld);
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.prepare("INSERT INTO characters(key, json) VALUES ('778', '{}')").run();
    fs.copyFileSync(`${f.oldWorld}-wal`, `${f.oldWorld}.keep`);
    const main = fs.readFileSync(f.oldWorld);
    db.close();
    fs.writeFileSync(f.oldWorld, main);
    fs.renameSync(`${f.oldWorld}.keep`, `${f.oldWorld}-wal`);
  },
  "it was cut off while it was saving": (f) => fs.writeFileSync(`${f.oldWorld}-journal`, "half"),
};
for (const [name, touch] of Object.entries(PLAYED)) test(`played in the old folder since the move: ${name}: refused`, async (t) => {
  const f = F.pair(t);
  times(f.oldWorld, new Date("2026-12-01T12:00:00Z")); // a whole second: a time JavaScript can put back exactly
  await place(f, "raise failed");
  touch(f);
  await assertPlayedSince(f, "raise failed");
});
const NOT_PLAYED = {
  "every file of the old folder has a new time, and a program left an empty -wal": (f) => {
    for (const [rel, kind] of Object.entries(F.treeOf(f.oldRoot))) if (kind !== "folder") times(F.abs(f.oldRoot, rel), new Date(Date.now() + 86400000));
    fs.writeFileSync(`${f.oldWorld}-wal`, "");
    fs.writeFileSync(`${f.oldWorld}-shm`, "x");
  },
  "the old folder is a copy of itself": (f) => {
    fs.cpSync(f.oldRoot, `${f.oldRoot} copy`, { recursive: true });
    fs.renameSync(f.oldRoot, path.join(f.parent, "aside"));
    fs.renameSync(`${f.oldRoot} copy`, f.oldRoot);
  },
  "the old folder's save and market are gone: the moved world is the only one": (f) => { fs.rmSync(f.oldWorld); fs.rmSync(market(f)); },
};
for (const [name, touch] of Object.entries(NOT_PLAYED)) test(`not played in the old folder since the move: ${name}: the same command goes on, then says that nothing is left to do`, async (t) => {
  const f = F.pair(t), before = savedIn(f);
  await place(f, "raise failed");
  touch(f);
  const old = F.treeOf(f.oldRoot), result = await run(f);
  assert.equal(result.action, "moved", show(result));
  assert.equal(result.lines[0], "Done: your world is in the new folder.");
  assertMoved(f, before);
  const then = both(f), again = await run(f);
  assert.equal(again.action, "already-moved", show(again));
  assert.match(again.lines[0], /was already moved into this folder\. Nothing was done\./);
  assert.deepEqual(both(f), then);
  assert.deepEqual(then[0], old);
});

test("the old folder keeps its world at another place since the move: named, nothing written", async (t) => {
  const f = F.pair(t);
  await place(f, "raise failed");
  F.write(f.oldRoot, "_local/gameStore.root", path.join(f.parent, "fast drive"));
  const then = both(f);
  assert.deepEqual(codes(await run(f)), ["OLD_WORLD_ELSEWHERE"]);
  assert.deepEqual(both(f), then);
});

test("played in the old folder while the world data was raised: the end of the move says so", async (t) => {
  const f = F.pair(t);
  await place(f, "raise failed");
  const result = await run(f, { deps: { migrate: async (...args) => { const raised = await update.migrateSavedWorld(...args); play(f, f.oldWorld, 778); return raised; } } });
  assert.equal(result.ok, true, show(result));
  assert.match(result.lines.join("\n"), /wrote to the old folder after it was copied: .*gamestore\.sqlite.*that play is not in this folder/);
});

test("the last write of the restore's journal fails: the journal stays, no server starts, the next run finishes", async (t) => {
  const f = F.pair(t), before = savedIn(f), write = state.writeState;
  const mock = t.mock.method(state, "writeState", (root, value) => {
    if (value.op === "move-world" && value.phase === "placed") throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return write(root, value);
  });
  const result = await run(f);
  mock.mock.restore();
  assert.equal(result.ok, false);
  assert.match(result.refusals[0].message, /ENOSPC/);
  assert.equal(result.refusals[0].nothingChanged, false);
  assert.deepEqual([state.readState(f.newRoot)?.op, state.readState(f.newRoot)?.phase], ["restore", "committed"], "the journal of the world in place stands");
  assert.equal(start(f).reason, "run-unfinished");
  assert.throws(() => assertLuWriterStartAllowed({ dbPath: f.newWorld, installRoot: f.newRoot }), /LU update\/restore journal exists/);
  const again = await run(f);
  assert.equal(again.ok, true, show(again));
  assertMoved(f, before);
});

test("a real kill (no cleanup of any kind) at five places, then the same command", async (t) => {
  for (const [step, nth] of [["copied", 1], ["restore:swap", 2], ["placed", 1], ["migrate:migrated-world", 1], ["migrate:committed", 1]]) await t.test(`${step} ${nth}`, async (t2) => {
    const f = F.pair(t2), before = savedIn(f);
    const child = spawnSync(process.execPath, [require.resolve("./helpers/luMoveWorldFixture"), f.oldRoot, f.newRoot, step, String(nth)], { encoding: "utf8", env: process.env });
    assert.ok(child.signal === "SIGKILL" || (process.platform === "win32" && child.status !== 0), `killed: ${child.status} ${child.stdout} ${child.stderr}`);
    assert.equal(start(f).ok, false);
    const again = await run(f);
    assert.equal(again.ok, true, show(again));
    assertMoved(f, before);
  });
});

test("`recover` puts a cut-off move in order too, and says how to go on", async (t) => {
  for (const [step, level] of [["copied", 0], ["restore:swapped", 0], ["restore:committed", 1], ["placed", 1]]) await t.test(step, async (t2) => {
    const f = F.pair(t2), clean = F.treeOf(f.newRoot, { times: false }), before = savedIn(f);
    assert.equal((await run(f, { simulateCrashAt: (at) => at === step })).crashed, true);
    const recovered = await update.recover(f.newRoot, { deps: F.deps().updateDeps, restoreDeps: { checkServersStopped: F.deps().checkServersStopped } });
    assert.equal(recovered.ok, true, show(recovered));
    assert.equal(state.readState(f.newRoot), null);
    assert.equal(fs.existsSync(F.abs(f.newRoot, COPY_REL)), false);
    if (level === 0) assertUnmoved(f, clean);
    else {
      assert.match(recovered.lines.join("\n"), /move-world --from/);
      assert.equal(start(f).reason, "migration-required");
    }
    assert.equal((await run(f)).ok, true);
    assertMoved(f, before);
  });
});

test("a stopped swap is undone: nothing of the moved-in world stays beside the old store, not even a -wal with saves", async (t) => {
  const f = F.pair(t), clean = F.treeOf(f.newRoot, { times: false });
  assert.equal((await run(f, { simulateCrashAt: (at) => at === "restore:swapped" })).crashed, true);
  // What a program that opened the moved-in world and was killed leaves there.
  const db = new DatabaseSync(f.newWorld);
  db.exec("PRAGMA wal_autocheckpoint=0");
  db.prepare("INSERT INTO characters(key, json) VALUES (?, ?)").run("140000009", '{"characterID":140000009}');
  fs.copyFileSync(`${f.newWorld}-wal`, `${f.newWorld}.keep`);
  db.close();
  fs.renameSync(`${f.newWorld}.keep`, `${f.newWorld}-wal`);
  assert.ok(fs.statSync(`${f.newWorld}-wal`).size > 0);
  const recovered = await update.recover(f.newRoot, { deps: F.deps().updateDeps, restoreDeps: { checkServersStopped: F.deps().checkServersStopped } });
  assert.equal(recovered.ok, true, show(recovered));
  assertUnmoved(f, clean);
});

test("read-only files of the player move, and stay read-only", async (t) => {
  const f = F.pair(t), before = savedIn(f), files = ["_local/gameStore/images/Character/140000001_512.jpg", "evejs.config.x-eve.local.json"];
  for (const rel of files) fs.chmodSync(F.abs(f.oldRoot, rel), 0o444);
  const result = await run(f);
  assert.equal(result.ok, true, show(result));
  assertMoved(f, before);
  for (const rel of files) assert.equal(fs.statSync(F.abs(f.newRoot, rel)).mode & 0o222, 0, rel);
});

test("stopped inside a write of the move's own lease: the new folder's store has an open -journal, the same command goes on", async (t) => {
  const f = F.pair(t), before = savedIn(f);
  assert.equal((await run(f, { simulateCrashAt: (step) => step === "restore:leased" })).crashed, true);
  const db = new DatabaseSync(f.newWorld), side = `${f.newWorld}-journal`, ino = fs.statSync(f.newWorld).ino;
  db.exec("PRAGMA journal_mode=DELETE; PRAGMA cache_size=1; BEGIN IMMEDIATE");
  const add = db.prepare("INSERT INTO characters(key, json) VALUES (?, ?)");
  for (let id = 1; id <= 300; id += 1) add.run(String(id), JSON.stringify({ characterID: id, characterName: "x".repeat(2000) }));
  for (const file of [f.newWorld, side]) fs.copyFileSync(file, `${file}.keep`);
  db.exec("ROLLBACK");
  db.close();
  // A real stop leaves the store file itself (the lease fence names its inode): its cut-off bytes go back into the same file.
  fs.copyFileSync(`${f.newWorld}.keep`, f.newWorld);
  fs.unlinkSync(`${f.newWorld}.keep`);
  fs.renameSync(`${side}.keep`, side);
  assert.equal(fs.statSync(f.newWorld).ino, ino, "the same store file, as after a real stop");
  assert.ok(fs.statSync(side).size > 0);
  assert.throws(() => F.sql(f.newWorld, (look) => look.prepare("SELECT 1 FROM characters").get()), "a read-only open cannot undo it");
  const again = await run(f);
  assert.equal(again.ok, true, show(again));
  assertMoved(f, before);
});

{
  const full = () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); };
  const places = {
    "while copying": (t) => t.mock.method(backup, "copyFileHashed", full),
    "while putting in place": (t) => t.mock.method(fs.promises, "copyFile", full),
    "while raising the world data": (t) => t.mock.method(worldUpgrade, "recordUpgradeChallenge", full),
  };
  for (const [name, fill] of Object.entries(places)) test(`the disk is full ${name}: the run ends with a reason, the folder is whole, and the next run finishes`, async (t2) => {
    // Setup's own check wants every table a real store has.
    const whole = name === "while raising the world data" ? { old: { layout: "old full" }, next: { layout: "full" } } : {};
    const f = F.pair(t2, whole), clean = F.treeOf(f.newRoot, { times: false }), before = savedIn(f), mock = fill(t2);
    const result = await run(f);
    mock.mock.restore();
    assert.equal(result.ok, false);
    assert.match(result.refusals[0].message, /ENOSPC/);
    assert.equal(state.readState(f.newRoot), null);
    assert.equal(fs.existsSync(F.abs(f.newRoot, COPY_REL)), false, "no copy left to fill the drive");
    if (name === "while raising the world data") {
      assert.equal(result.refusals[0].nothingChanged, false);
      assert.equal(start(f).reason, "migration-required");
      assert.equal(levels.readWorldLevel(f.newWorld).level, 1);
      // Setup, CreateDatabase and every tool of the new version leave it alone until the move has gone on.
      const left = F.treeOf(path.dirname(f.newWorld));
      assert.throws(() => prepareSharedStore(f.newWorld, { checkOnly: true }), { code: "LU_WORLD_MIGRATION_REQUIRED" });
      assert.throws(() => prepareSharedStore(f.newWorld), { code: "LU_WORLD_MIGRATION_REQUIRED" });
      assert.deepEqual(F.treeOf(path.dirname(f.newWorld)), left, "not one byte changed");
    } else assertUnmoved(f, clean);
    assert.equal((await run(f)).ok, true);
    assertMoved(f, before);
  });
}

async function command(f, argv) {
  const out = [];
  const code = await updateCli.run(["move-world", ...argv], { ownTree: f.newRoot, moveWorld: { codeRoot: F.ROOT, env: F.playersEnv(), deps: F.deps() },
    io: { out: (line) => out.push(line), err: (line) => out.push(line), stdin: { isTTY: false }, stdout: process.stdout } });
  return { code, text: out.join("\n") };
}
test("the command after later play in the old folder: plain words, with --json the same as fields, nothing written", async (t) => {
  const f = F.pair(t);
  assert.equal((await command(f, ["--from", f.oldRoot, "--yes"])).code, 0);
  play(f, f.oldWorld, 778);
  const then = both(f);
  for (const more of [[], ["--yes"], ["--dry-run"]]) {
    const told = await command(f, ["--from", f.oldRoot, ...more]);
    assert.equal(told.code, 2, told.text);
    assert.match(told.text, /The world in the old folder is newer than the one that was moved/);
    assert.match(told.text, /set up ANOTHER new, empty LU folder/);
    assert.match(told.text, /Nothing was changed\./);
    assert.doesNotMatch(told.text, /Done:|already moved/);
  }
  const { code, text } = await command(f, ["--from", f.oldRoot, "--yes", "--json"]), value = JSON.parse(text), [ref] = value.refusals;
  assert.equal(code, 2, text);
  assert.equal(value.ok, false);
  assert.deepEqual([ref.code, ref.nothingChanged, ref.details.oldFolder, ref.details.newFolder, ref.details.changed],
    ["OLD_WORLD_PLAYED_SINCE", true, f.oldRoot, f.newRoot, [F.WORLD]]);
  assert.ok(Date.parse(ref.details.copiedAt) > 0 && ref.message && ref.next);
  assert.deepEqual(both(f), then);
});

test("the command: --from is needed, --dry-run and the answer are honoured, nothing else is accepted", async (t) => {
  const f = F.pair(t), all = F.treeOf(f.parent), cli = (argv) => command(f, argv);
  assert.equal((await cli([])).code, 2);
  assert.equal((await cli(["--from", f.oldRoot, "--install", f.newRoot])).code, 2);
  assert.equal((await cli(["--from", "old", "LU"])).code, 2);
  const dry = await cli(["--from", f.oldRoot, "--dry-run"]);
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /Dry run: nothing was changed\./);
  assert.equal((await cli(["--from", f.oldRoot])).code, 2, "nobody there to say yes");
  assert.deepEqual(F.treeOf(f.parent), all);
  const real = await cli([`--from=${f.oldRoot}"`, "--yes"]); // the quote cmd.exe leaves behind a closing backslash
  assert.equal(real.code, 0, real.text);
  assert.match(real.text, /Done: your world is in the new folder\./);
});

test("Windows path forms: which folder is inside which, and the name SQLite gets", () => {
  const win = path.win32;
  assert.equal(isInside("D:\\LU Test\\old\\x", "D:\\LU Test\\old", win), true);
  assert.equal(isInside("d:\\lu test\\OLD\\x", "D:\\LU Test\\old", win), true);
  assert.equal(isInside("D:\\LU Test\\old 2", "D:\\LU Test\\old", win), false);
  assert.equal(isInside("D:\\LU Test\\..old", "D:\\LU Test", win), true);
  assert.equal(isInside("E:\\old", "D:\\old", win), false);
  assert.equal(isInside("\\\\nas\\lu\\old", "D:\\old", win), false);
  assert.equal(immutable("D:\\LU Ä #1 100%\\it's\\gamestore.sqlite", true).href,
    "file:///D:/LU%20%C3%84%20%231%20100%25/it's/gamestore.sqlite?immutable=1");
});
