"use strict";

// The NPC world reset, run end to end against a real SQLite world.
//
// The fast lane proves the decisions; this proves the plumbing. It builds a
// disposable world with the shape of a played one -- a living universe, a living
// economy beside it, player characters, a blueprint library with its genesis
// receipts, an open crew contract -- and then drives the actual CLI adapters
// over it: the SQLite catalog, the read-only crew reader, the backup inspector
// and its restore rehearsal.
//
// It is deliberately not a gameStore test. The reset's execute path opens the
// database file directly and holds no store cache, so verifying it through the
// store would be verifying a different program. The world here is built with
// better-sqlite3 for the same reason.
//
// What it asserts, in order:
//   1. A stale backup, a live lease, an unclassifiable character and an open
//      crew contract each block the run, and a blocked run deletes nothing.
//   2. A clean run clears the living universe and leaves the living economy,
//      player characters, items, market and killmails untouched.
//   3. The blueprint genesis receipts survive, so the next boot grants no
//      second library, while the hull ledger's genesis plan does not, so
//      deployment genesis re-runs exactly once.
//   4. The backup still restores everything the run cleared.

process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "../..");

const {
  ROW_KEY_SEPARATOR,
  ACTIVATION_PHRASE,
  createWorldReset,
} = require(path.join(REPO_ROOT, "server/src/space/npc/ambientTraffic/livingWorldReset"));
const {
  createBackups,
  createReadOnlyCrews,
  createSqliteCatalog,
} = require(path.join(REPO_ROOT, "tools/living-universe/reset-npc-world"));

const Database = require(path.join(REPO_ROOT, "server/node_modules/better-sqlite3"));

const SEP = ROW_KEY_SEPARATOR;
const RECEIPTS = "__evejsInventoryGrantReceipts";

const checks = [];
function check(name, run) {
  checks.push({ name, run });
}

// ── A world with the shape of a played one ─────────────────────────────────

const TABLES = [
  "npcRuntimeState", "livingCorporationStock", "npcEntities", "npcModules",
  "npcRuntimeControllers", "npcCargo", "npcWrecks", "npcWreckItems",
  "livingEconomyEventJournal", "characters", "items", "marketRuntime",
  "killmails", "industrialHirelingContracts",
];

function buildWorld(worldPath, options = {}) {
  const db = new Database(worldPath);
  db.pragma("journal_mode = WAL");
  for (const table of TABLES) {
    db.exec(`CREATE TABLE "${table}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  }
  db.exec(`CREATE TABLE _persistence_owners (
    owner_role TEXT PRIMARY KEY, epoch INTEGER NOT NULL, instance_id TEXT NOT NULL,
    active INTEGER NOT NULL, exclusive INTEGER NOT NULL DEFAULT 0,
    lease_expires_at INTEGER NOT NULL, acquired_at TEXT NOT NULL, released_at TEXT)`);

  const insert = (table, key, value) => {
    db.prepare(`INSERT OR REPLACE INTO "${table}" (key, json) VALUES (?, ?)`)
      .run(key, JSON.stringify(value));
  };

  // The living universe: meta, a few hundred actors and the flights they crew.
  insert("npcRuntimeState", "livingUniverseMetaV2", { populationRevision: 1, populationSize: 400 });
  insert("npcRuntimeState", "livingUniverseStorageV2", { actorCount: 400, flightCount: 120 });
  for (let i = 0; i < 400; i += 1) {
    insert("npcRuntimeState", `livingUniverseActorsV2${SEP}living_actor_${String(i).padStart(4, "0")}`,
      { actorID: `living_actor_${i}`, characterID: 2_120_000_000 + i });
  }
  for (let i = 0; i < 120; i += 1) {
    insert("npcRuntimeState", `livingUniverseFlightsV2${SEP}living_flight_${String(i).padStart(4, "0")}`,
      { flightID: `living_flight_${i}`, family: "hauler" });
  }

  // The living economy beside it, which the population scope must not touch.
  insert("npcRuntimeState", "livingEconomyMetaV2", { schemaVersion: 1 });
  for (let i = 0; i < 50; i += 1) {
    insert("npcRuntimeState", `livingEconomyJobsV2${SEP}LEJ-${i}`, { jobID: `LEJ-${i}` });
  }
  for (let i = 0; i < 30; i += 1) {
    insert("livingEconomyEventJournal", `eventsByID${SEP}LEE-${i}`, { eventID: `LEE-${i}` });
  }

  // The hull ledger, including the genesis plan whose removal is what makes
  // deployment genesis re-run once against the new population.
  insert("livingCorporationStock", "meta", { schemaVersion: 3, genesisAtMs: 1 });
  insert("livingCorporationStock", "deploymentGenesis", { grants: [{ corporationID: 1000005, onHand: 12 }] });
  insert("livingCorporationStock", `stockByCorporationID${SEP}1000005:582`, { corporationID: 1000005, onHand: 12 });

  // Physical residue on grid.
  insert("npcEntities", "entities", { "1": { entityID: 1 } });
  insert("npcEntities", "nextEntityID", 2);
  insert("npcModules", "modules", {});
  insert("npcRuntimeControllers", "controllers", {});
  insert("npcCargo", "cargo", {});
  insert("npcWrecks", "wrecks", {});
  insert("npcWreckItems", "items", {});

  // Player property, none of which the reset may touch.
  for (const characterID of options.characterIDs || [140000001, 140000002]) {
    insert("characters", String(characterID), { characterID, name: `Player ${characterID}` });
  }
  insert("marketRuntime", "orders", { "1": { orderID: 1, ownerID: 140000001 } });
  insert("killmails", "records", { "1": { killID: 1 } });

  // The blueprint library and the receipts that make its grant one-time. The
  // receipts are a row group, one per corporation, which is the detail a naive
  // reader gets wrong.
  const library = options.libraryCorporations || [1000005, 1000015, 1000051];
  const originals = options.originals === undefined ? 30 : options.originals;
  insert("items", RECEIPTS, {});
  if (options.dropReceipts !== true) {
    for (const corporationID of library) {
      const key = encodeURIComponent(`living-economy:bpo-genesis:v1:corp:${corporationID}`);
      insert("items", `${RECEIPTS}${SEP}${key}`, { receiptKey: key, granted: originals });
    }
  }
  for (let i = 0; i < originals * library.length; i += 1) {
    insert("items", String(9_988_400_000_001 + i), {
      itemID: 9_988_400_000_001 + i,
      ownerID: library[i % library.length],
      singleton: 1,
      typeID: 1000 + i,
    });
  }

  // A hired crew, and the delivered load it is still holding.
  if (options.contract !== null) {
    insert("industrialHirelingContracts", "contracts", {});
    insert("industrialHirelingContracts", `contracts${SEP}industrial-hireling-00000001`,
      options.contract || {
        contractID: "industrial-hireling-00000001",
        ownerCharacterID: 140000001,
        crewName: "Venture Crew #0001",
        state: "active",
        refundableLossEscrowISK: 2_500_000,
        contractBalanceISK: 500_000,
        statistics: { hullLosses: 0 },
      });
    insert("industrialHirelingContracts", "manifests", {});
    insert("industrialHirelingContracts", `manifests${SEP}industrial-haul-00000001`, {
      manifestID: "industrial-haul-00000001",
      contractID: "industrial-hireling-00000001",
      status: options.manifestStatus || "delivered",
    });
  }

  if (options.liveLease === true) {
    db.prepare(
      "INSERT INTO _persistence_owners VALUES ('world', 1, 'world:1', 1, 0, ?, '', NULL)",
    ).run(Date.now() + 60_000);
  }
  db.close();
}

function countRows(worldPath, table) {
  const db = new Database(worldPath, { readonly: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
  } finally {
    db.close();
  }
}

function countLike(worldPath, table, pattern) {
  const db = new Database(worldPath, { readonly: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE key LIKE ?`).get(pattern).n;
  } finally {
    db.close();
  }
}

// A workflow bound to a world file, exactly the way the CLI binds one.
function openWorkflow(worldPath, { readonly = true } = {}) {
  const db = new Database(worldPath, { readonly, fileMustExist: true });
  const catalog = createSqliteCatalog(db, { readonly });
  const crews = createReadOnlyCrews(catalog);
  return {
    db,
    catalog,
    crews,
    workflow: createWorldReset({ catalog, crews, backups: createBackups(worldPath) }),
    close: () => db.close(),
  };
}

// Windows refuses to unlink a SQLite file whose handle has closed but whose
// lock has not yet been released, and `force: true` suppresses ENOENT rather
// than EPERM. A throw from this `finally` would replace the assertion failure
// from the `try` -- which is the failure mode tools/xeve-port/win-temp-cleanup-shim.js
// exists for, and the reason the removal is swallowed here rather than retried:
// a leftover directory under the OS temp dir is litter, and a rewritten test
// result is a lie.
let leakedScratchDirs = 0;
function withScratch(name, run) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `lu-world-reset-${name}-`));
  try {
    return run(scratch);
  } finally {
    try {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      if (error && error.code === "EPERM") leakedScratchDirs += 1;
      else throw error;
    }
  }
}

// A backup of the world, stamped after it so freshness is not the thing under
// test in cases that are about something else.
function takeBackup(worldPath, backupPath) {
  const db = new Database(worldPath, { readonly: true });
  try {
    db.prepare(`VACUUM INTO '${backupPath.replace(/\\/g, "/")}'`).run();
  } finally {
    db.close();
  }
  const later = new Date(Date.now() + 120_000);
  fs.utimesSync(backupPath, later, later);
  return backupPath;
}

function codesOf(blockers) {
  return blockers.map((row) => row.code);
}

function goodOptions(backupPath, extra = {}) {
  return {
    backupPath,
    activation: ACTIVATION_PHRASE,
    allowUnsupplied: true,
    ...extra,
  };
}

// ── Cases ──────────────────────────────────────────────────────────────────

check("an open crew contract blocks the reset, and the world is untouched", () => withScratch("open-crew", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world);
  const backup = takeBackup(world, path.join(scratch, "backup.sqlite"));

  const before = countRows(world, "npcRuntimeState");
  const session = openWorkflow(world, { readonly: false });
  try {
    const gate = session.workflow.preflight({
      ...goodOptions(backup),
      settled: session.crews.listContracts().length === 0,
    });
    assert.ok(codesOf(gate.blockers).includes("SETTLEMENT_NOT_RUN"),
      `expected SETTLEMENT_NOT_RUN, got ${codesOf(gate.blockers)}`);
    const attempt = session.workflow.execute({
      ...goodOptions(backup),
      settled: session.crews.listContracts().length === 0,
    });
    assert.equal(attempt.success, false);
  } finally {
    session.close();
  }
  assert.equal(countRows(world, "npcRuntimeState"), before, "a blocked run deleted rows");
}));

check("cargo still in flight blocks the settlement", () => withScratch("in-flight", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { manifestStatus: "in_transit" });
  const backup = takeBackup(world, path.join(scratch, "backup.sqlite"));
  const session = openWorkflow(world);
  try {
    const plan = session.workflow.planSettlement();
    assert.equal(plan.blockers.length, 1);
    assert.equal(plan.blockers[0].code, "SETTLEMENT_INCOMPLETE");
    assert.ok(codesOf(session.workflow.preflight(goodOptions(backup)).blockers)
      .includes("SETTLEMENT_INCOMPLETE"));
  } finally {
    session.close();
  }
}));

check("a character in neither identity range blocks the reset", () => withScratch("ambiguous", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { contract: null, characterIDs: [140000001, 2_050_000_000] });
  const backup = takeBackup(world, path.join(scratch, "backup.sqlite"));
  const session = openWorkflow(world);
  try {
    const gate = session.workflow.preflight({ ...goodOptions(backup), settled: true });
    assert.ok(codesOf(gate.blockers).includes("OWNERSHIP_AMBIGUOUS"),
      `expected OWNERSHIP_AMBIGUOUS, got ${codesOf(gate.blockers)}`);
  } finally {
    session.close();
  }
}));

check("a live persistence lease blocks the reset", () => withScratch("live-lease", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { contract: null, liveLease: true });
  const backup = takeBackup(world, path.join(scratch, "backup.sqlite"));
  const session = openWorkflow(world);
  try {
    const gate = session.workflow.preflight({ ...goodOptions(backup), settled: true });
    assert.ok(codesOf(gate.blockers).includes("SERVER_RUNNING"));
  } finally {
    session.close();
  }
}));

check("a backup older than the world is refused, a fresh one is not", () => withScratch("stale-backup", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { contract: null });
  const stale = takeBackup(world, path.join(scratch, "stale.sqlite"));
  const earlier = new Date(Date.now() - 3_600_000);
  fs.utimesSync(stale, earlier, earlier);
  const fresh = takeBackup(world, path.join(scratch, "fresh.sqlite"));

  const session = openWorkflow(world);
  try {
    assert.ok(codesOf(session.workflow.preflight({ ...goodOptions(stale), settled: true }).blockers)
      .includes("BACKUP_STALE"));
    assert.ok(!codesOf(session.workflow.preflight({ ...goodOptions(fresh), settled: true }).blockers)
      .includes("BACKUP_STALE"));
  } finally {
    session.close();
  }
}));

check("a backup of a different database does not pass the restore rehearsal", () => withScratch("wrong-backup", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { contract: null });

  const impostor = path.join(scratch, "impostor.sqlite");
  const other = new Database(impostor);
  other.exec("CREATE TABLE unrelated (key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  other.close();
  const later = new Date(Date.now() + 120_000);
  fs.utimesSync(impostor, later, later);

  const session = openWorkflow(world);
  try {
    const gate = session.workflow.preflight({ ...goodOptions(impostor), settled: true });
    assert.ok(codesOf(gate.blockers).includes("RESTORE_UNTESTED"),
      `expected RESTORE_UNTESTED, got ${codesOf(gate.blockers)}`);
  } finally {
    session.close();
  }
}));

check("a library with no genesis receipts blocks the reset", () => withScratch("no-receipts", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { contract: null, dropReceipts: true });
  const backup = takeBackup(world, path.join(scratch, "backup.sqlite"));
  const session = openWorkflow(world);
  try {
    const gate = session.workflow.preflight({ ...goodOptions(backup), settled: true });
    assert.ok(codesOf(gate.blockers).includes("GENESIS_RECEIPTS_MISSING"),
      `expected GENESIS_RECEIPTS_MISSING, got ${codesOf(gate.blockers)}`);
  } finally {
    session.close();
  }
}));

check("a clean run clears the population and spares everything else", () => withScratch("clean", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { contract: null });
  const backup = takeBackup(world, path.join(scratch, "backup.sqlite"));

  const beforeReceipts = countLike(world, "items", `${RECEIPTS}${SEP}%`);
  const beforeItems = countRows(world, "items");
  const beforeEconomy = countRows(world, "livingEconomyEventJournal");

  const session = openWorkflow(world, { readonly: false });
  let result;
  try {
    const apply = session.db.transaction(
      () => session.workflow.execute({ ...goodOptions(backup), settled: true }),
    );
    result = apply();
  } finally {
    session.close();
  }
  assert.equal(result.success, true, JSON.stringify(result.blockers || []));
  assert.equal(result.scope, "population");

  // Gone.
  assert.equal(countLike(world, "npcRuntimeState", "livingUniverse%"), 0);
  assert.equal(countRows(world, "livingCorporationStock"), 0,
    "the hull ledger, and with it the deployment genesis plan, must be gone so genesis re-runs");
  assert.equal(countRows(world, "npcEntities"), 0);

  // Untouched.
  assert.equal(countLike(world, "npcRuntimeState", "livingEconomy%"), 51,
    "the living economy is out of population scope");
  assert.equal(countRows(world, "livingEconomyEventJournal"), beforeEconomy);
  assert.equal(countRows(world, "characters"), 2);
  assert.equal(countRows(world, "items"), beforeItems);
  assert.equal(countRows(world, "marketRuntime"), 1);
  assert.equal(countRows(world, "killmails"), 1);

  // The receipts that keep the blueprint grant one-time survived, so a boot
  // after this reset mints no second library.
  assert.equal(countLike(world, "items", `${RECEIPTS}${SEP}%`), beforeReceipts);
  assert.ok(beforeReceipts > 0);

  // And running the whole thing again is a no-op rather than an error: there is
  // nothing left to clear, and the gates still pass.
  const second = openWorkflow(world, { readonly: false });
  try {
    const again = second.db.transaction(
      () => second.workflow.execute({ ...goodOptions(backup), settled: true }),
    )();
    assert.equal(again.success, true);
    assert.equal(again.rowsRemoved, 0, "a second reset has nothing to remove");
  } finally {
    second.close();
  }
}));

check("the economy scope additionally clears the living economy", () => withScratch("economy", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { contract: null });
  const backup = takeBackup(world, path.join(scratch, "backup.sqlite"));

  const session = openWorkflow(world, { readonly: false });
  let result;
  try {
    result = session.db.transaction(
      () => session.workflow.execute({ ...goodOptions(backup), settled: true, scope: "economy" }),
    )();
  } finally {
    session.close();
  }
  assert.equal(result.success, true, JSON.stringify(result.blockers || []));
  assert.equal(countRows(world, "npcRuntimeState"), 0);
  assert.equal(countRows(world, "livingEconomyEventJournal"), 0);
  assert.equal(countRows(world, "characters"), 2, "players survive an economy-scope reset too");
}));

check("the backup restores everything the reset cleared", () => withScratch("restore", (scratch) => {
  const world = path.join(scratch, "world.sqlite");
  buildWorld(world, { contract: null });
  const backup = takeBackup(world, path.join(scratch, "backup.sqlite"));
  const beforeUniverse = countLike(world, "npcRuntimeState", "livingUniverse%");

  const session = openWorkflow(world, { readonly: false });
  try {
    const result = session.db.transaction(
      () => session.workflow.execute({ ...goodOptions(backup), settled: true }),
    )();
    assert.equal(result.success, true);
  } finally {
    session.close();
  }
  assert.equal(countLike(world, "npcRuntimeState", "livingUniverse%"), 0);

  // The restore an operator would actually perform: put the backup back.
  const restored = path.join(scratch, "restored.sqlite");
  fs.copyFileSync(backup, restored);
  assert.equal(countLike(restored, "npcRuntimeState", "livingUniverse%"), beforeUniverse);
  assert.equal(countRows(restored, "livingCorporationStock"), 3);
}));

// ── Runner ─────────────────────────────────────────────────────────────────

function main() {
  let failures = 0;
  for (const { name, run } of checks) {
    try {
      run();
      console.log(`PASS  ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL  ${name}`);
      console.error(`      ${error.message}`);
    }
  }
  console.log(`\n${checks.length - failures}/${checks.length} passed.`);
  if (leakedScratchDirs) {
    console.log(`(${leakedScratchDirs} temp world(s) left behind: Windows EPERM on rmSync.)`);
  }
  return failures === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { buildWorld, main };
