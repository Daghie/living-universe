"use strict";
// C50 F3 game side: the real gameStore (and, for the ore rows, the real mining journal) on a throw-away store that the parent made.
// C50_MODE names the scenario; each one reports with process.send and the parent asserts. See c50RockRowFlush/Crash tests.
require("../helpers/testEnv")({ durableFenceQueue: true });
const crypto = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const reference = require("../helpers/referenceData").linkReferenceData();
const store = require("../../src/gameStore");
const sqliteStore = require("../../src/gameStore/sqliteStore");
const persistenceWorker = require("../../src/gameStore/persistenceWorker");
const ledger = require("../../src/utils/mainThreadBlockLedger");
const { parseRockRowKey } = require("../../src/gameStore/rockRowKey");

const TABLE = "miningRuntimeState", SEP = "\u001f";
const env = process.env, mode = env.C50_MODE;
const A = 30000000, B = 30000001, C = 30000002, D = 30000003;
const send = row => process.send?.(row);

// ---- counters: what was handed to the store, what was packed on this thread ----
const batches = [];
let waits = 0, packed = 0;
const tap = (object, name, before) => {
  const original = object[name];
  object[name] = function tapped(...args) { before(...args); return original.apply(this, args); };
};
tap(persistenceWorker, "submitDirect", (db, table, upserts, deletes, options) => {
  if (table !== TABLE) return;
  batches.push({ keys: upserts.map(row => row[0]), bytes: upserts.reduce((sum, row) => sum + row[1].length, 0),
    deletes: [...(deletes || [])], jumpable: options?.jumpable === true });
});
tap(persistenceWorker, "waitDirect", () => { waits += 1; });
tap(sqliteStore, "enqueuePersistenceOperation", (table, upserts, deletes) => {
  if (table === TABLE) batches.push({ keys: upserts.map(row => row[0]), bytes: 0, deletes: [...(deletes || [])], outbox: true });
});
tap(ledger, "recordFlushRows", (table, rows, bytes) => { if (table === TABLE) packed += bytes; });
// The longest text JSON.stringify produced on this thread while `run` ran: a packed system row cannot hide from it.
// The test lanes' lost-write detector (node:test processes only) packs the whole table at every fence, so it is off while measuring.
function biggestText(run) {
  const detector = store.isMutationDetectorEnabled();
  store.setMutationDetectorEnabled(false);
  const original = JSON.stringify;
  let biggest = 0;
  JSON.stringify = function measured(...args) {
    const text = original.apply(this, args);
    if (typeof text === "string" && text.length > biggest) biggest = text.length;
    return text;
  };
  try { run(); } finally { JSON.stringify = original; store.setMutationDetectorEnabled(detector); }
  return biggest;
}

// ---- store helpers ----
const rockID = (systemID, index) => systemID * 100000 + index + 1;
const rock = (id, remaining = 5000, extra = {}) => ({ version: 1, revision: 0, entityID: id, beltID: 40000001, yieldTypeID: 1230,
  yieldKind: "ore", unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: remaining, originalRadius: 10,
  updatedAtMs: 1764300000000, ...extra });
const system = (systemID, rocks) => ({ entities: Object.fromEntries(Array.from({ length: rocks },
  (_, index) => [String(rockID(systemID, index)), rock(rockID(systemID, index))])), belts: {}, moonBelts: {} });
const rockPath = (systemID, index) => `/systems/${systemID}/entities/${rockID(systemID, index)}`;
const segments = (systemID, index) => ["systems", String(systemID), "entities", String(rockID(systemID, index))];
const ok = (result, label) => { if (!result || result.success !== true) throw Error(`${label}: ${JSON.stringify(result)}`); return result; };
const put = (path, value, options) => ok(store.write(TABLE, path, value, options), path);
const mine = (systemID, index, remaining, extra) => put(rockPath(systemID, index), rock(rockID(systemID, index), remaining, extra));
function full() {
  let result = store.flushTableSync(TABLE);
  for (let i = 0; i < 24 && result?.timedOut === true; i += 1) result = store.flushTableSync(TABLE);
  return ok(result, "full flush");
}
const fence = paths => ok(store.flushTableSync(TABLE, { caller: "mining.cargoDepletion", onlyPaths: paths }), "fence");
const seed = sizes => { for (const [systemID, rocks] of sizes) put(`/systems/${systemID}`, system(systemID, rocks)); full(); };
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => crypto.createHash("sha1").update(JSON.stringify(canonical(value)) || "absent").digest("hex");
const memoryOf = systemID => store.read(TABLE, `/systems/${systemID}`).data;
const diskOf = systemID => store.readPersisted(TABLE, `/systems/${systemID}`).data;
const same = systemID => hash(memoryOf(systemID)) === hash(diskOf(systemID));
const remainingOnDisk = (systemID, index) => diskOf(systemID)?.entities?.[rockID(systemID, index)]?.remainingQuantity;
// How one system travelled in the batches since `from`: "whole", "rocks:N", "chunks" (legacy split rows), "delete" or "none".
function form(systemID, from = 0) {
  const prefix = `systems${SEP}${systemID}`;
  const list = batches.slice(from);
  if (list.some(batch => batch.keys.includes(prefix))) return "whole";
  if (list.some(batch => batch.deletes.includes(prefix))) return "delete";
  const keys = list.flatMap(batch => batch.keys);
  const rocks = keys.filter(key => parseRockRowKey(TABLE, key)?.systemRowKey === prefix);
  if (rocks.length) return `rocks:${rocks.length}`;
  return keys.some(key => key.startsWith(`${prefix}${SEP}`)) ? "chunks" : "none";
}

// ---- the real mining journal: NPC ore, held in npcCargo ----
const AMOUNT = 10;
const minerID = index => 7_000_000_100 + index * 10;
let journal;
function mining() {
  if (!journal) {
    if (!reference.available) throw Error(reference.reason);
    journal = { commits: require("../../src/services/mining/miningCargoCommits"),
      cargo: require("../../src/services/mining/npcMiningCargo"),
      runtime: require("../../src/services/mining/miningRuntimeState") };
  }
  return journal;
}
function cycle(systemID, index, cycleMs = 1000) {
  const state = { ...store.read(TABLE, rockPath(systemID, index)).data };
  return mining().commits.commit({ scene: { systemID }, entity: { itemID: minerID(index), transient: true, ownerID: 90_000_001 },
    target: { itemID: rockID(systemID, index) }, state, moduleID: minerID(index) + 1, cycleMs, transferred: AMOUNT, mined: AMOUNT, wasted: 0 });
}
const held = () => Object.values(store.read("npcCargo", "/cargo").data || {})
  .reduce((sum, row) => sum + Number(row.quantity || 0) + Number(row.miningRetiredQuantity || 0), 0);
const records = () => Object.values(mining().commits.listRecords()).map(row => row.status).sort();
// Ore that left the rocks of one system, as the store holds it.
const taken = (systemID, rocks) => Array.from({ length: rocks }, (_, i) => 5000 - remainingOnDisk(systemID, i)).reduce((a, b) => a + b, 0);
const forever = () => setInterval(() => {}, 1000);
// The direct-lane counters (chunkedBatches, smallJumps) move when the worker's answer is DELIVERED, one event-loop turn at least. A sync
// wait releases its batch without that turn, so "queue empty" alone is not enough: turn the loop first, then wait for the queue.
async function settled() {
  let turns = 0;
  do { await delay(20); turns += 1; } while (turns < 500 && store.getPersistenceCounters().oldestBatchAgeMs > 0);
}

// An npc batch big enough to be cut into one transaction per row: 40 jobs of 300 KB, all updates of saved rows (new rows never cut).
const npcJobs = stamp => {
  for (let i = 0; i < 40; i += 1) {
    ok(store.write("npcRuntimeState", `/livingEconomyJobsV2/j${i}`, { jobID: `j${i}`, pad: stamp.padEnd(300000, "x") }), "job");
  }
};
const warmTrain = () => { npcJobs("old"); ok(store.flushTableSync("npcRuntimeState"), "warm jobs"); };
const sendTrain = stamp => { npcJobs(stamp); store.flushTableAsync("npcRuntimeState"); };
const npcCargoRow = quantity => ok(store.write("npcCargo", "/cargo/9000000001",
  { cargoID: 9000000001, entityID: 7000000999, ownerID: 90000001, typeID: 1230, quantity }), "cargo row");

const scenarios = {
  // B1: 126 deliveries due in one pass in one loaded system with a 7 MB row.
  async deliveries() {
    const rocks = Number(env.C50_ROCKS || 32000);
    seed([[A, rocks]]);
    const rowBytes = JSON.stringify(memoryOf(A)).length;
    let maxText = 0, maxPacked = 0, maxHanded = 0, maxKeys = 0;
    const waitsBefore = waits;
    for (let i = 0; i < 126; i += 1) {
      const from = batches.length, packedBefore = packed;
      maxText = Math.max(maxText, biggestText(() => { mine(A, i, 4990); fence([segments(A, i)]); }));
      maxPacked = Math.max(maxPacked, packed - packedBefore);
      maxHanded = Math.max(maxHanded, batches.slice(from).reduce((sum, batch) => sum + batch.bytes, 0));
      maxKeys = Math.max(maxKeys, batches.slice(from).reduce((sum, batch) => sum + batch.keys.length, 0));
    }
    const waited = waits - waitsBefore;
    full();
    send({ phase: "done", rowBytes, maxText, maxPacked, maxHanded, maxKeys, waited, same: same(A),
      mined: Array.from({ length: 126 }, (_, i) => remainingOnDisk(A, i)).filter(v => v === 4990).length });
  },

  // B2: the same with an open budgeted diff of the same big system and 3 others.
  async opendiff() {
    seed([[A, 4000], [B, 40], [C, 40], [D, 40]]);
    mine(A, 0, 4000); mine(B, 0, 4100); mine(C, 0, 4200); put(`/systems/${D}/belts/40000001`, { beltID: 40000001 });
    store.flushTableAsync(TABLE, { budgeted: true });
    const open = store._diffCursorStateForTests(TABLE);
    let maxText = 0, scoped = 0;
    const from = batches.length;
    for (let i = 1; i <= 5; i += 1) {
      maxText = Math.max(maxText, biggestText(() => { mine(A, i, 4990); scoped += fence([segments(A, i)]).scoped === true ? 1 : 0; }));
    }
    const fenced = batches.length;
    const stillOpen = store._diffCursorStateForTests(TABLE).active;
    const tail = biggestText(() => full());
    send({ phase: "done", open: open.active === true, stillOpen, scoped, maxText, tail,
      fencedKeys: batches.slice(from, fenced).flatMap(batch => batch.keys).length,
      fenced: batches.slice(from, fenced).map(batch => batch.keys.map(key => key.split(SEP).join("/"))),
      committedA: form(A, fenced), others: [form(B, fenced), form(C, fenced), form(D, fenced)],
      same: [A, B, C, D].map(same), mined: [0, 1, 2, 3, 4, 5].map(i => remainingOnDisk(A, i)) });
  },

  // B3: the drone way: no fence, only the budgeted background save.
  async drone() {
    seed([[A, 4000]]);
    const from = batches.length;
    const maxText = biggestText(() => { mine(A, 1, 4000); store.flushTableAsync(TABLE, { budgeted: true }); });
    const taken = form(A, from);
    full();
    send({ phase: "done", maxText, form: taken, same: same(A), remaining: remainingOnDisk(A, 1) });
  },

  // B4: every line of the design's section 3 table, one after the other.
  async table() {
    const rows = [];
    seed([[A, 300], [B, 20]]);
    const step = (name, systems, writes) => {
      const from = batches.length;
      writes();
      full();
      rows.push({ name, forms: systems.map(id => form(id, from)), same: systems.every(same), entries: store._rockRowEntriesForTests() });
    };
    step("one rock", [A], () => mine(A, 0, 4900));
    step("three rocks of one system", [A], () => { mine(A, 1, 4900); mine(A, 2, 4900); mine(A, 3, 4900); });
    step("two systems in one save: rock + belt", [A, B], () => { mine(A, 4, 4900); put(`/systems/${B}/belts/40000001`, { beltID: 40000001 }); });
    step("new rock", [A], () => mine(A, 300, 5000));
    step("nested rock field", [A], () => put(`${rockPath(A, 0)}/remainingQuantity`, 4700));
    step("used-up rock", [A], () => mine(A, 1, 0));
    step("removed rock", [A], () => ok(store.remove(TABLE, rockPath(A, 2)), "remove"));
    step("belt written", [A], () => put(`/systems/${A}/belts/40000001`, { beltID: 40000001 }));
    step("moon belt written", [A], () => put(`/systems/${A}/moonBelts/40000002`, { phase: "ready" }));
    step("off-grid mining writes the system", [A], () => put(`/systems/${A}`, { ...memoryOf(A) , entities: { ...memoryOf(A).entities, [rockID(A, 5)]: rock(rockID(A, 5), 4000) } }));
    step("entities map written", [A], () => put(`/systems/${A}/entities`, { ...memoryOf(A).entities, [rockID(A, 5)]: rock(rockID(A, 5), 3900) }));
    step("rock after whole", [A], () => mine(A, 0, 4600));
    step("system not on disk", [C], () => mine(C, 0, 4900));
    put(`/systems/${D}`, { belts: {}, moonBelts: {} }); full();
    step("first rock of a system without entities", [D], () => mine(D, 0, 4900));
    step("128 rocks", [A], () => { for (let i = 10; i < 138; i += 1) mine(A, i, 4800); });
    step("129 rocks", [A], () => { for (let i = 10; i < 139; i += 1) mine(A, i, 4700); });
    step("over 256 KB of rocks", [A], () => mine(A, 6, 4700, { resourceSource: "x".repeat(270 * 1024) }));
    step("group write: full diff owed", [A, B], () => { mine(A, 7, 4700); put("/systems", { ...store.read(TABLE, "/systems").data,
      [B]: { ...memoryOf(B), belts: { 40000009: { beltID: 40000009 } } } }); });
    // A rock waits to be saved; then the whole root is written with a hint for a second rock: whole row.
    step("root write with path hints", [A], () => {
      mine(A, 8, 4600);
      const root = store.read(TABLE, "/").data;
      root.systems[A].entities[rockID(A, 9)] = rock(rockID(A, 9), 4650);
      ok(store.write(TABLE, "/", root, { knownChangedPaths: [rockPath(A, 9)] }), "root");
    });
    step("rock while a transient path is marked", [A], () => { store.setTransientPath(TABLE, `/systems/${B}/belts`, true); mine(A, 9, 4700); });
    send({ phase: "done", rows });
  },

  // The rollback switches and an untyped store: always the whole row.
  async plain() {
    seed([[A, 100]]);
    const from = batches.length;
    mine(A, 0, 4900);
    full();
    const first = form(A, from), firstSame = same(A);
    mine(A, 1, 4800);
    ok(store.remove(TABLE, rockPath(A, 2)), "remove");
    full();
    send({ phase: "done", form: first, same: firstSame && same(A), typed: sqliteStore.isSharedSchemaTable(TABLE) });
  },

  // B5: a rock write and a belt write of the same system before one save.
  async belt() {
    seed([[A, 100]]);
    const from = batches.length;
    mine(A, 0, 4900);
    put(`/systems/${A}/belts/40000001`, { beltID: 40000001 });
    mine(A, 1, 4800);
    full();
    send({ phase: "done", form: form(A, from), same: same(A), belt: diskOf(A).belts?.[40000001]?.beltID ?? null,
      rocks: [remainingOnDisk(A, 0), remainingOnDisk(A, 1)] });
  },

  // B6: small, whole, small: disk = memory after each. The whole save brings back the bytes of the last whole save.
  async sequence() {
    seed([[A, 100]]);
    const before = JSON.parse(JSON.stringify(memoryOf(A)));
    const rows = [];
    const step = (name, write) => {
      const from = batches.length;
      write();
      full();
      rows.push({ name, form: form(A, from), same: same(A), entries: store._rockRowEntriesForTests(), rock0: remainingOnDisk(A, 0) });
    };
    step("small", () => mine(A, 0, 4900));
    step("whole, equal to the last whole save", () => put(`/systems/${A}`, before));
    step("small again", () => mine(A, 0, 4800));
    step("whole belt write", () => put(`/systems/${A}/belts/40000001`, { beltID: 40000001 }));
    step("small after whole", () => mine(A, 1, 4700));
    send({ phase: "done", rows });
  },

  // B7: a refused row fails the batch. The retry must carry everything, also what was on disk only as a whole row.
  async failed() {
    seed([[A, 100], [B, 100]]);
    const bad = () => mine(B, 0, "many");   // the store refuses a text where a quantity belongs
    mine(A, 0, 4900); bad();
    const refused = store.flushTableSync(TABLE);
    mine(B, 0, 4500);                // repaired; B is owed whole since the failure, so this write does not narrow it
    const from = batches.length;
    full();
    const first = { refused: refused?.success === false, forms: [form(A, from), form(B, from)], same: [same(A), same(B)] };
    // A whole row in flight, a rock of that system written meanwhile, and the batch fails.
    put(`/systems/${A}/belts/40000001`, { beltID: 40000001 }); bad();
    store.flushTableAsync(TABLE);
    mine(A, 1, 4700);
    for (let i = 0; i < 200 && (store.getPersistenceCounters().dirtyKeys[TABLE] || 0) < 3; i += 1) await delay(10);
    const dirtyAfterFailure = store.getPersistenceCounters().dirtyKeys[TABLE] || 0;
    mine(B, 0, 4400);
    const again = batches.length;
    full();
    send({ phase: "done", first, dirtyAfterFailure, form: form(A, again), same: [same(A), same(B)],
      belt: diskOf(A).belts?.[40000001]?.beltID ?? null, rock1: remainingOnDisk(A, 1) });
  },

  // B8: the rock's fence gives up (the worker holds the transaction), the mining code rolls the rock back, the batch lands late.
  async gaveup() {
    const rocks = Number(env.C50_ROCKS || 50);
    if (env.C50_STEP === "seed") { seed([[A, rocks]]); send({ phase: "done" }); return; }
    store.ensureTable(TABLE);
    memoryOf(A);
    const result = cycle(A, 0);
    const afterTimeout = store.read(TABLE, rockPath(A, 0)).data.remainingQuantity;
    full();
    send({ phase: "done", success: result.success === true, result: result.errorMsg || null, afterTimeout, same: same(A),
      taken: taken(A, rocks), held: held(), records: records() });
  },

  // Crash rows. seed: a durable system. crash: dies where EVEJS_TEST_DIRECT_KILL (or the scenario) says. recover: a new process.
  async seed() {
    seed([[A, Number(env.C50_ROCKS || 50)], [B, 5]]);
    for (const table of ["npcCargo", "miningCargoCommits"]) store.ensureTable(table);
    send({ phase: "done" });
  },
  async crash() {
    store.ensureTable(TABLE);
    memoryOf(A);
    const { runtime, cargo } = mining();
    const deplete = runtime.commitCargoDepletion;
    const point = env.C50_CRASH;
    if (point === "jump") warmTrain();
    send({ phase: "armed" });
    if (point === "between-rock-and-cargo") {
      cargo.apply = () => { process.kill(process.pid, "SIGKILL"); };
      cycle(A, 0);
    } else if (point === "jump") {
      // A cut-up npc batch is on the worker when the rock's fence arrives; a second dirty system makes the fence row-scoped.
      mine(B, 0, 5000 - 0, { revision: 1 });
      runtime.commitCargoDepletion = (record, options = {}) => {
        if (!options.validateOnly) sendTrain("new");
        return deplete(record, options);
      };
      cycle(A, 0);
    } else if (point === "chunks") {
      // Twelve deliveries whose rocks travel in one background batch (cut into transactions of at most 8 rows).
      runtime.commitCargoDepletion = (record, options = {}) => {
        if (options.validateOnly) return deplete(record, options);
        put(`/systems/${record.systemID}/entities/${record.resourceID}`, record.state);
        return { success: false, errorMsg: "HELD_FOR_ONE_BATCH" };
      };
      for (let i = 0; i < 12; i += 1) cycle(A, i);
      send({ phase: "batch", keys: store.getDirtyRowCount(TABLE) });
      store.flushTableAsync(TABLE);
      forever(); return;
    } else if (point === "whole-after-small") {
      // The worker holds every mining transaction for a second (EVEJS_TEST_DIRECT_HOLD): the kill lands inside the second one.
      send({ phase: "small", success: cycle(A, 0).success === true });
      put(`/systems/${A}/belts/40000001`, { beltID: 40000001 });
      mine(A, 1, 4000);
      store.flushTableAsync(TABLE);
      await delay(400);
      process.kill(process.pid, "SIGKILL");
    } else {
      cycle(A, 0);
    }
    send({ phase: "survived" }); forever();
  },
  async recover() {
    const rocks = Number(env.C50_ROCKS || 50);
    store.ensureTable(TABLE);
    memoryOf(A);
    const before = { taken: taken(A, rocks), held: held(), records: records(), belt: diskOf(A).belts?.[40000001]?.beltID ?? null };
    const first = mining().commits.reconcile();
    full();
    const after = { taken: taken(A, rocks), held: held(), records: records(), same: same(A) };
    const second = mining().commits.reconcile();
    full();
    send({ phase: "done", before, first: first.success === true, after, second: second.success === true,
      again: { taken: taken(A, rocks), held: held() } });
  },

  // B10: a rock of a 7 MB system passes a cut-up npc batch, and does not while an npcCargo batch is queued.
  async jump() {
    seed([[A, Number(env.C50_ROCKS || 32000)], [B, 5]]);
    store.ensureTable("npcCargo");
    // The lost-write detector (node:test only) packs the 7 MB table around each fence; the npc batch would be done by then.
    store.setMutationDetectorEnabled(false);
    warmTrain();
    await settled();
    const jumps = () => store.getPersistenceCounters().direct.smallJumps;
    const out = [];
    for (const [i, queuedCargo] of [[0, false], [1, true]]) {
      mine(B, i, 5000 - i - 1);                  // a second dirty system: the fence is row-scoped
      const before = jumps();
      sendTrain(`new${i}`);
      if (queuedCargo) { npcCargoRow(i + 1); store.flushTableAsync("npcCargo"); }
      mine(A, i, 4990);
      const from = batches.length;
      fence([segments(A, i)]);
      full();
      await settled();
      out.push({ jumpable: batches[from].jumpable, keys: batches[from].keys.length, jumped: jumps() - before });
    }
    send({ phase: "done", out, same: same(A) });
  },

  // B11: the setting players run (world role: mining batches are cut up). 126 real deliveries one after the other, in a process
  // that loads the saved system like a server after boot. Every delivery must send its rock alone: none may fall back to the system.
  async daily() {
    const others = Array.from({ length: 12 }, (_, i) => B + i);
    if (env.C50_STEP === "seed") {
      seed([[A, Number(env.C50_ROCKS || 32000)], ...others.map(id => [id, 5])]);
      for (const table of ["npcCargo", "miningCargoCommits"]) store.ensureTable(table);
      send({ phase: "done" }); return;
    }
    store.ensureTable(TABLE);
    memoryOf(A);
    const systemKey = `systems${SEP}${A}`;
    const forms = {};
    let delivered = 0;
    const start = batches.length;
    for (let i = 0; i < 126; i += 1) {
      const from = batches.length;
      delivered += cycle(A, i).success === true ? 1 : 0;
      const sent = form(A, from);
      forms[sent] = (forms[sent] || 0) + 1;
      // Between game ticks the event loop turns: acknowledgments arrive and due background saves run.
      if (i % 10 === 9) await delay(150); else await new Promise(resolve => setImmediate(resolve));
    }
    const keys = batches.slice(start).flatMap(batch => batch.keys);
    const small = keys.filter(key => parseRockRowKey(TABLE, key)?.systemRowKey === systemKey).length;
    const whole = keys.filter(key => key === systemKey).length;
    const baseline = store._flushBaselineEntryForTests(TABLE, systemKey);
    // The proof that this process cuts mining batches up: 12 systems in one save.
    for (const id of others) put(`/systems/${id}/belts/40000001`, { beltID: 40000001 });
    full();
    await settled();
    send({ phase: "done", delivered, forms, small, whole, baseline, cutUp: store.getPersistenceCounters().direct.chunkedBatches,
      same: same(A), taken: taken(A, 126), held: held() });
  },

  // F5: 50 row-scoped fences on each of 2 tables while their budgeted diffs are open.
  async warn() {
    const tables = [TABLE, "livingCorporationStock"];
    const row = (table, key, n) => table === TABLE
      ? [`/systems/${key}`, system(Number(key), 1 + (n % 2))] : [`/${key}`, { n }];
    const fenceOf = (table, key) => [table === TABLE ? ["systems", String(key)] : [String(key)]];
    for (const table of tables) {
      for (let i = 0; i < 60; i += 1) ok(store.write(table, ...row(table, 1000 + i, 0)), "seed");
      ok(store.flushTableSync(table), "seed flush");
      for (let i = 0; i < 60; i += 1) ok(store.write(table, ...row(table, 1000 + i, 1)), "backlog");
      store.flushTableAsync(table, { budgeted: true });
    }
    const open = tables.map(table => store._diffCursorStateForTests(table).active === true);
    const real = Date.now, frozen = real();
    let offset = 0, scoped = 0;
    Date.now = () => frozen + offset;
    const once = (table, key) => {
      ok(store.write(table, ...row(table, key, 2)), "write");
      scoped += ok(store.flushTableSync(table, { onlyPaths: fenceOf(table, key) }), "fence").scoped === true ? 1 : 0;
    };
    for (let i = 0; i < 50; i += 1) for (const table of tables) once(table, 2000 + i);
    console.log("C50-WARN-MARK");
    offset = 10001;
    for (const table of tables) once(table, 3000);
    Date.now = real;
    send({ phase: "done", open, scoped });
  },
};

scenarios[mode]().catch(error => { console.error(error.stack); process.exitCode = 1; });
