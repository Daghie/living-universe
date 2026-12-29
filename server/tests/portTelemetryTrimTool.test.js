"use strict";

// W26 P6 trim-tool rows (R38 30 Nov 05:38 T5, 05:39 (a)/(b), 05:41 S7b, 06:12 PLAN RULING (1)-(4)): the
// offline tools/lu-update/trim-telemetry-snapshots.js proved on a scratch TYPED store at owner size.
//
// The fixture is a whole mini NEW folder, because the tool runs the PRODUCTION stack (config resolution
// included) against the folder it lives in: <rehearsal>/EveJS <ver> rehearsal <sha9>/ gets server/src
// hardlinked from this tree (hardlinks, never symlinks: node would realpath a symlinked module back to
// this tree and the config would resolve here, not to the scratch), server/node_modules symlinked
// (package resolution only - the tool's symlink refusal walks the STORE path, not the code), a real
// config/ with the retention the row pins, the tool file COPIED into tools/lu-update/ (a copy resolves
// the tool's own REPO_ROOT to the scratch, exactly like a real NEW folder), and a store seeded through
// the production writeState by a plain child process (a node:test process cannot open a store outside
// its attested scratch, and the fixture must not be that scratch).
//
// The fixture lives under the tool's own ACCEPTED rehearsal form and is removed by the last row:
// /srv/drive1/lu/port-<ver>/rehearsal-261130.1-w26rows-<pid>-<n>-<tag>/
// EveJS <ver> rehearsal 38b369432/ - there is no test-only path override, the production guard is
// the one every refusal row exercises.
//
// Refdata (TO/coord/R38 30 Nov): _local/sde is a symlink (read-only SDE), but the shared 1.1G
// refdata gameStore-data is NEVER linked: _local/gameStore/data is a PRIVATE dir inside the fixture
// with real COPIES (fs.cpSync; never cp -al/hardlinks) of the static tables the loader + tool
// path read. The last row also snapshots the shared refdata (file list, sizes, mtimes) at
// module load and fails on ANY difference, so a write into the share turns the row RED.
//
// The seeded store carries the owner-size 31 MB telemetry row (1008 snapshots) AND the economy orphan
// backlog R38 06:12 names: 300 jobs, 120 tombstoned deposits and 60 industry jobs that the production
// retention prune would remove, plus young/active rows that must survive and 10 delivered deposits
// that must become tombstones (rewritten, not deleted). The trim must cut the telemetry to 24 AND
// clear the backlog through one production full economy write, printing 'orphans deleted=480', with
// the manifest field diff printed and every other row byte-identical.
//
// Runtime shape: ~2-4 minutes (two owner-size typed-row rewrites offline plus child processes);
// the TO books it beside the other offline-tool rows, not the fast lane. RED on 38b369432: the whole
// file, which requires the tool module that does not exist there.
//
// W33 (R38 09:20 + 09:22 Q1/Q2) - THE CLASS FIX, not another hand mapping. The tool derives every
// durable row key from the store's own code and the split writer's own prefixed-document rows
// (livingEconomySplitStorage.js:334-338): a ROW_GROUPS collection is a skeleton row plus
// '<group>\u001f<id>' rows; industryDailyTotals and the event ring's chunks are '<prefix><id>' rows
// ('livingEconomyIndustryDailyV1:<totalID>', 'livingEconomyEventChunkV1:<chunk>'); stationTrades is
// ONE whole row holding the whole collection. R0.5 seeds >= 1 entity in EVERY COLLECTION_SPECS
// collection (stationTrades and industryDailyTotals included), every V2_PATHS flat row (the
// telemetry flat row is { storageSchemaVersion, telemetry: <doc> }, which the loader assembles through
// that 'telemetry' key), the event ring's chunk rows, and untouched actor/flight rows, through the
// production writeState; the seed then proves readState() -> writeState() is a no-op for every row
// but the manifest, so the tool's byte-identity proof is not excused by a normalizer stamping a
// record. The tool must exit 0, trim 30 -> 24, delete the job orphan AND prune the whole-row trade,
// pass the live-row check (a whole collection compared as one parsed row) and print the flat-row
// proof. RED on 1d900e55f: the telemetry row was read as the document (exit 2), and behind it the
// live-row check hand-built '<path>\u001f<id>' keys for stationTrades/industryDailyTotals.
// Q2b pins the other half of Q2: a flat row the full write changes outside the named written-at
// family refuses.

require("./helpers/testEnv")({ isolate: false });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const TREE = path.resolve(__dirname, "..", "..");
const TOOL_PATH = path.join(TREE, "tools", "lu-update", "trim-telemetry-snapshots.js");
const trimTool = require(TOOL_PATH);
const Database = require(path.join(TREE, "server", "node_modules", "better-sqlite3"));

const TABLE = "npcRuntimeState";
// DURABLE ROW KEYS, not the split writer's V2 PATHS. A row's key in the store is the cache key
// database.write lands after getSegments strips the path's leading slash, group rows joined on
// \u001f (gameStore/index.js write -> sqliteStore explodeToRows), and the typed view projects
// legacy_key AS key unchanged, so raw SQL and sqliteStore.loadRows see the same keys. The
// Monitor's shipped reader pins them (tools/lu-monitor/gamestoreRows.js: ECONOMY_MANIFEST_KEY =
// "livingEconomyStorageV2", ECONOMY_TELEMETRY_KEY = "livingEconomyTelemetryV2"), and the leftover
// store of gate wslot-p6rows7 holds exactly these keys with the manifest the seed's production
// writeState wrote (status complete, countsAuthoritative, jobsCount 302). The V2 PATHS with the
// leading slash never match a durable row; matching them here made the seed verify and every
// row-level assert below a false negative (R1's 'rows=511 manifest=0' - the manifest WAS written).
const ROW_KEY_SEP = "\u001f";
const TELEMETRY_KEY = "livingEconomyTelemetryV2";
const MANIFEST_KEY = "livingEconomyStorageV2";
// R38 W33: the durable layouts the tool must model, each pinned here from the writer's own
// declarations (livingEconomySplitStorage FLAT_ROWS + V2_PATHS, industryHistoryRows.ROW_PREFIX,
// livingEconomyEventChunks.CHUNK_ROW_PREFIX). The telemetry FLAT ROW is
// { storageSchemaVersion, telemetry: <doc> } (buildKeyedRow); stationTrades is ONE whole row;
// industryDailyTotals is one 'livingEconomyIndustryDailyV1:<totalID>' row per entity.
const TELEMETRY_DOC_KEY = "telemetry";
const STATION_TRADES_KEY = "livingEconomyStationTradesV2";
const INDUSTRY_DAILY_PREFIX = "livingEconomyIndustryDailyV1:";
const EVENT_CHUNK_PREFIX = "livingEconomyEventChunkV1:";
// Every V2_PATHS flat row (the manifest and telemetry included: both must exist and be byte-identical
// unless their own proof says otherwise).
const FLAT_ROW_KEYS = Object.freeze([
  "livingEconomyStorageV2", "livingEconomyMetaV2", "livingEconomyEventsV2", "livingEconomyTelemetryV2",
  "livingEconomyClocksV2", "livingEconomyMineralPolicyV2", "livingEconomyCareerCoverageV2",
  "livingEconomyProcurementV2", "livingEconomyStockInputWatchV2", "livingEconomyNpcRestockV1",
  "livingEconomyMetaHotV1", "livingEconomyMetricsV1", "livingEconomyIndustryHistoryV1",
  "livingEconomyFactionMarketsV1", "livingEconomyStationTradingV1", "livingEconomyTradeWarMetaV1",
]);
const RETENTION_KEY = "livingEconomyTelemetryRetentionSnapshots";
const RETENTION_ENV = "EVEJS_LIVING_ECONOMY_TELEMETRY_RETENTION_SNAPSHOTS";
const ROW_BYTES_LIMIT = 1024 * 1024;

// The tool's accepted rehearsal form: /srv/drive1/lu/port-<ver>/
// rehearsal-<yymmdd.n>[-tag]/EveJS <ver> rehearsal <sha9>, <ver> = this tree's config/version.json
// (owner 5 Dec 02:42: no fixed folder name; the fixture follows the tree's own version).
const STOCK_VERSION = JSON.parse(fs.readFileSync(path.join(TREE, "config", "version.json"), "utf8")).evejsVersion;
const REHEARSAL_PARENT = `/srv/drive1/lu/port-${STOCK_VERSION}`;
const REHEARSAL_TAG = `rehearsal-261130.1-w26rows-${process.pid}`;
const REHEARSAL_NAME = `EveJS ${STOCK_VERSION} rehearsal 38b369432`;
let fixtureCounter = 0;
// Every rehearsal-form scratch this FILE created (exact paths), removed by the last row even if a
// row above threw.
const createdParents = [];

// cpSync copies the refdata's read-only modes (555 dirs / 444 files) into the fixture's OWN
// static-table copies, and rmSync then fails EACCES unlinking inside them (wslot-p6rows7: R4/R5/
// the cleanup row). chmod -R u+w ONLY the exact fixture-created path handed in (never the shared
// refdata; u+w only ever ADDS the owner-write bit, and every file this tree hardlinks/copies from
// server/src and config/ is already u+w, so no shared inode's mode changes) before the rm.
// A failed chmod fails the row loudly rather than leaving the scratch behind.
function removeScratch(dir) {
  if (!fs.existsSync(dir)) return;
  const changed = spawnSync("chmod", ["-R", "u+w", dir]);
  assert.equal(changed.status, 0, `chmod -R u+w ${dir} failed: ${changed.stderr}`);
  fs.rmSync(dir, { recursive: true, force: true });
}

// Refdata (TO 30 Nov): _local/sde is LINKED (read-only SDE), but _local/gameStore/data is NOT:
// that dir is ~1.1G of per-table world data and the store's per-table writes would land in the
// shared refdata every port tree uses. The fixture gets its OWN data dir holding real COPIES (never
// hardlinks) of the static tables the loader + tool path read - the COMPLETE 'not found' set the
// gates logged: the ReferenceData fallbacks shipDogmaAttributes + typeDogma (wslot-p6rows4 INFO)
// and the gameStore load-time read npcHostileUtilities (wslot-p6rows4/6/7 WARN, via
// space/npc/npcHostileUtilityCatalog). The unexecuted remainder of the tool path was traced and
// reads no static data dir: readState reads typed rows, the prune predicates are state-only,
// livingEconomyIndustry loads at require time, and the post-tombstone telemetry
// (corporationStockLedger.deployments.topRows) is an in-memory map over the sqlite stock table.
function refdataTarget(relPath) {
  const link = path.join(TREE, relPath);
  try {
    return fs.realpathSync(link);
  } catch (error) {
    throw new Error(`the gate tree's refdata link ${link} is required (port 261126.2 refdata set): ${error.message}`);
  }
}
const REFDATA_DATA = refdataTarget(path.join("_local", "gameStore", "data"));
const REFDATA_SDE = refdataTarget(path.join("_local", "sde"));
const STATIC_TABLES_READ_AT_LOAD = Object.freeze(["shipDogmaAttributes", "typeDogma", "npcHostileUtilities"]);

// R38 07:17 (a): the shared refdata must be UNTOUCHED by this file - the fixture only COPIES the
// static tables it needs. Snapshot the shared dir's file list + sizes + mtimes before any fixture
// exists; the last row re-walks it and fails on ANY difference, so a write turns the row RED.
const REFDATA_SHARED = "/srv/drive1/lu/refdata-261126.2/gameStore-data";
function snapshotTree(root) {
  const lines = [];
  const walk = directory => {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute);
      if (entry.isDirectory()) {
        lines.push(`d ${relative}`);
        walk(absolute);
      } else {
        const stat = fs.lstatSync(absolute);
        lines.push(`f ${relative} ${stat.size} ${Math.trunc(stat.mtimeMs)}`);
      }
    }
  };
  walk(root);
  return lines;
}
const REFDATA_BEFORE = snapshotTree(REFDATA_SHARED);

// NVMe ban: the non-accepted scratch roots never land under /tmp.
function scratchRoot() {
  const t = process.env.TMPDIR;
  if (t && !/^\/tmp(\/|$)/.test(t)) return t;
  return "/srv/drive1/lu/test-tmp";
}

// The owner-size telemetry document, W5's varying-shape form (portNpcTelemetryShrink.test.js):
// station counts and per-system arrays differ per snapshot, so the stored row really is a
// shape-changing 1008-element array at ~31 MB - the class the offline trim exists for.
function telemetryDoc(snapshotCount) {
  const doc = { schemaVersion: 1, intervalMs: 600000, retentionSnapshots: 1008, lastSnapshotAtMs: 0, nextSequence: snapshotCount, metricBaseline: { a: 1, b: "two" }, snapshots: [] };
  for (let s = 0; s < snapshotCount; s += 1) {
    const stations = 96 - (s % 13);
    const systems = (s * 7) % 151;
    const snap = {
      atMs: s * 600000, sequence: s,
      miners: { active: s % 50, ore: s * 10, trips: s % 7, bySystem: [] }, traders: { active: s % 20, isk: s * 100, hauls: s % 5 },
      industry: { jobs: s % 30, units: s * 3, runs: s % 11 }, salvage: { sites: s % 10, wrecks: s % 13 },
      market: { stations: [], spread: s % 9 }, population: { pilots: 1000 + s, systems: 300, docked: s % 100, bySystem: [] },
      metricDeltas: { a: 1, b: 2, c: s }, cumulativeMetrics: { c: s, d: s * 2, e: s + 1, f: s % 100 },
    };
    for (let k = 0; k < stations; k += 1) {
      snap.market.stations.push({
        stationID: k + 1, typeID: 34 + (k % 5), buy: 5.5 + k, sell: 6.25 + k, stock: s * k, demand: (s + k) % 90,
        supply: (s * 2 + k) % 90, minPrice: 1, maxPrice: 99, isk: s * k * 3, units: (s + k) % 50, orders: k % 7,
        buyOrders: k % 13, sellOrders: k % 17, avgPrice: 5.5 + k / 2, lastPrice: 6 + k, volume: (s * k) % 1000,
        minStock: 0, maxStock: 500, label: `st${k}-t${s % 40}`,
      });
    }
    for (let k = 0; k < systems; k += 1) {
      snap.population.bySystem.push({ systemID: 30000000 + k, pilots: (s + k) % 50, npc: (s * 2 + k) % 80 });
      snap.miners.bySystem.push({ systemID: 30000000 + k, active: (s + k) % 20, ore: (s * k) % 500 });
    }
    doc.snapshots.push(snap);
  }
  return doc;
}

// The child environment is built from scratch: the test process's EVEJS_* gates must not leak into the
// tool or the seed (EVEJS_TEST_STORE_ISOLATED would flip the child to the standalone role; a retention
// env or a data-root env would make the tool refuse for the right reason in the wrong row). The child's
// own EVEJS_ values (owner role, fixture data dir, inline worker) are passed here at the spawn site, not
// set inside the script text: the testEnv harness guard forbids a hand-set EVEJS_ gate in a test file.
function childEnv(extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME || os.homedir(),
    LANG: process.env.LANG,
    ...extra,
  };
}

function runTool(newRoot, toolArgs, extraEnv = {}) {
  return spawnSync(
    process.execPath,
    [path.join(newRoot, "tools", "lu-update", "trim-telemetry-snapshots.js"), ...toolArgs],
    { cwd: path.join(newRoot, "server"), env: childEnv(extraEnv), timeout: 300000,
      maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
  );
}

// Build the whole mini NEW folder under the accepted rehearsal form. `retention` is what
// NEW/config/xeve.json pins; the tag keeps fixtures apart and the last row deletes them by exact path.
function buildScratchNew({ tag, retention }) {
  fixtureCounter += 1;
  const parent = path.join(REHEARSAL_PARENT, `${REHEARSAL_TAG}-${fixtureCounter}-${tag}`);
  fs.mkdirSync(parent, { recursive: false });
  createdParents.push(parent);
  try {
    const newRoot = path.join(parent, REHEARSAL_NAME);
    fs.mkdirSync(path.join(newRoot, "tools", "lu-update"), { recursive: true });
    // Hardlink the production code (never a symlink: node realpaths a symlinked module back to this
    // tree and config/manager would resolve THIS tree's config, not the scratch's).
    fs.mkdirSync(path.join(newRoot, "server"), { recursive: true });
    const hardlinked = spawnSync("cp", ["-al", path.join(TREE, "server", "src"), path.join(newRoot, "server", "src")]);
    assert.equal(hardlinked.status, 0, `cp -al server/src failed: ${hardlinked.stderr}`);
    fs.copyFileSync(path.join(TREE, "server", "package.json"), path.join(newRoot, "server", "package.json"));
    fs.symlinkSync(path.join(TREE, "server", "node_modules"), path.join(newRoot, "server", "node_modules"));
    fs.cpSync(path.join(TREE, "config"), path.join(newRoot, "config"), { recursive: true });
    const configPath = path.join(newRoot, "config", "xeve.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    // The NEW folder's shipped config is SECTIONED (the real owner/rehearsal file carries the key
    // under "livingEconomy"); a top-level write is an unknown setting the production config loader
    // refuses before the seed can write, and it must not be used to paper over the tool's own read.
    assert.ok(config.livingEconomy && typeof config.livingEconomy === "object",
      "the copied config carries its livingEconomy section");
    config.livingEconomy[RETENTION_KEY] = retention;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    // The whole tools/lu-update directory, like a real NEW folder: the hardlinked production code reaches into it
    // (gameStore/sharedSaveSwap.js requires ../../../tools/lu-update/backup and state since #696), and a copy still
    // resolves the tool's own REPO_ROOT to the scratch.
    fs.cpSync(path.join(TREE, "tools", "lu-update"), path.join(newRoot, "tools", "lu-update"), { recursive: true });
    fs.mkdirSync(path.join(newRoot, "_local", "gameStore"), { recursive: true });
    // Own data dir with real copies of the read-only static tables the modules read at load (TO:
    // never link the shared refdata dir; never hardlink - hardlinks share inodes with the share).
    const dataDir = path.join(newRoot, "_local", "gameStore", "data");
    fs.mkdirSync(dataDir, { recursive: true });
    for (const table of STATIC_TABLES_READ_AT_LOAD) {
      const source = path.join(REFDATA_DATA, table);
      assert.ok(fs.existsSync(source), `the gate tree's static table ${table} is present`);
      fs.cpSync(source, path.join(dataDir, table), { recursive: true });
    }
    fs.symlinkSync(REFDATA_SDE, path.join(newRoot, "_local", "sde"));
    return { parent, newRoot, storePath: path.join(newRoot, "_local", "gameStore", "gamestore.sqlite"), configPath };
  } catch (error) {
    removeScratch(parent);
    throw error;
  }
}

// Seed the scratch store through the production path, in a plain child process: shared schema the way
// a real start installs it (startupSharedStore.prepareSharedStore), then the economy's own writeState
// (full rewrite: the store is empty, so this also builds the split manifest + counts). The state
// carries the owner-size telemetry row, the orphan backlog the tool must clear offline, and (R38 W33
// Q2) at least one entity in EVERY COLLECTION_SPECS collection plus every V2_PATHS flat row and the
// event ring's chunk rows. It then proves the fixture is stable under readState() -> writeState()
// for every row but the manifest, which is the property the tool's byte-identity proof relies on.
const SEED_SCRIPT = `
const path = require("node:path");
const fs = require("node:fs");
const NEW = process.env.TRIM_NEW_ROOT;
const NOW = Date.now();
const sqliteStore = require(path.join(NEW, "server", "src", "gameStore", "sqliteStore"));
const startupSharedStore = require(path.join(NEW, "server", "src", "gameStore", "startupSharedStore"));
const database = require(path.join(NEW, "server", "src", "gameStore"));
const stateModule = require(path.join(NEW, "server", "src", "space", "npc", "ambientTraffic", "livingEconomyState"));
const splitStorage = require(path.join(NEW, "server", "src", "space", "npc", "ambientTraffic", "livingEconomySplitStorage"));
const eventChunks = require(path.join(NEW, "server", "src", "space", "npc", "ambientTraffic", "livingEconomyEventChunks"));
const refineEarmarks = require(path.join(NEW, "server", "src", "space", "npc", "ambientTraffic", "livingRefineEarmarks"));
const storePath = path.join(NEW, "_local", "gameStore", "gamestore.sqlite");
startupSharedStore.prepareSharedStore(storePath);
sqliteStore.init(storePath);
database.acquirePersistenceOwnerLease({ recover: false });
// The prune's own read path (industryHistory.ensure -> livingEconomyIndustry getOnlineMs) reads the
// WORLD table livingCorporationStock /factionUsageClock, which every played NEW store carries. The
// fixture creates it through the production ensure path, the same way the sibling port fixtures do
// (tests/fixtures/b22ShipLossQueueOnWorker.cjs, custodyCheckpointWorker.cjs): without it the tool's
// read throws SQLITE_TABLE_NOT_FOUND and R0.5/R1 die before the trim.
database.ensureTable("livingCorporationStock");
const state = stateModule.buildDefaultState();
state.createdAtMs = 1_700_000_000_000;
state.updatedAtMs = 1_700_000_000_000;
// The industry history row exists on a played world; without it the prune's ensure() would CREATE it
// and that creation would be an unnamed row change in the byte-identity proof (correctly refused).
state.industryHistory = { revision: 1, startedAtMs: 1, startedOnlineMs: 0, onlineMs: 0, allocatedThrough: 0, awaiting: {} };
// The orphan backlog R38 06:12 names: old completed jobs, old tombstoned deposits, old industry jobs.
const orphanJobsCount = Number(process.env.TRIM_ORPHAN_JOBS_COUNT || 300);
for (let i = 0; i < orphanJobsCount; i += 1) state.jobs["LEJ-" + i] = { jobID: "LEJ-" + i, status: "completed", completedAtMs: 1 };
for (let i = 0; i < 120; i += 1) state.miningDeposits["LEM-" + i] = { depositID: "LEM-" + i, status: "delivered", tombstone: true, tombstonedAtMs: 1, cycleCompletedAtMs: 1 };
for (let i = 0; i < 60; i += 1) state.industryJobs["LEI-" + i] = { jobID: "LEI-" + i, status: "completed", completedAtMs: 1 };
// Rows that must survive: a young job, an active job, a young delivered deposit. And 10 old delivered
// deposits (no tombstone yet): the prune turns those into tombstones - rewritten, not deleted.
state.jobs["LEJ-YOUNG"] = { jobID: "LEJ-YOUNG", status: "completed", completedAtMs: NOW };
state.jobs["LEJ-ACTIVE"] = { jobID: "LEJ-ACTIVE", status: "running" };
for (let i = 0; i < 10; i += 1) state.miningDeposits["LEZ-" + i] = { depositID: "LEZ-" + i, status: "delivered", deliveredAtMs: 1, cycleCompletedAtMs: 1, cycleID: "", corporationID: 1 };
state.miningDeposits["LEZ-YOUNG"] = { depositID: "LEZ-YOUNG", status: "delivered", deliveredAtMs: NOW, cycleCompletedAtMs: NOW };
// R38 W33 Q2 coverage. The two classes the hand-built '<path>\\u001f<id>' key got wrong are here:
// stationTrades (ONE whole row) and industryDailyTotals ('livingEconomyIndustryDailyV1:<totalID>'
// rows). Records the normalizers rebuild are seeded in their normalized form, so the loader reads
// back exactly these rows (the idempotence pass below proves it).
state.stationTrades = { "LTR-LIVE": { tradeID: "LTR-LIVE", status: "open", kind: "buy", createdAtMs: NOW } };
if (process.env.TRIM_STATION_TRADE_ORPHAN === "1") {
  state.stationTrades["LTR-OLD"] = { tradeID: "LTR-OLD", status: "filled", kind: "buy", closedAtMs: 1, createdAtMs: 1 };
}
state.industryDailyTotals = { "LID-1": { totalID: "LID-1", factionID: 500001, typeID: 34, activity: "manufacturing", onlineDay: 0, jobs: 0, units: 0, successes: 0, failures: 0, copies: 0, copyRuns: 0 } };
state.industryPilots = { "LIP-1": { pilotID: "LIP-1", idleReason: "AWAITING_SCHEDULER", idleSinceMs: 0 } };
state.industryBlueprints = { "LBP-1": { blueprintAssetID: "LBP-1" } };
state.replacementDemands = { "LRD-1": { demandID: "LRD-1", status: "pending" } };
state.campaignDemands = { "LCD-1": { demandID: "LCD-1", status: "pending" } };
state.salvageSites = { "LSS-1": { siteID: "LSS-1" } };
state.salvageJobs = { "LSJ-1": { jobID: "LSJ-1" } };
state.procurement.orders = { "LPO-1": { orderID: "LPO-1" } };
// Market lane B: the trade-war stamp row and one campaign row (both are split rows of their own).
state.factionMarkets = { tradeWars: { checkedAtMs: 1, campaigns: { "LWC-1": { id: "LWC-1", status: "open" } } } };
state.npcRestockLines = { "LNR-1": { lineKey: "LNR-1", atMs: 1 } };
state.reprocessingRuns = { "LRR-1": { runID: "LRR-1", status: "pending" } };
state.miningDemands = { "LMD-1": { demandID: "LMD-1", status: "open" } };
state.industryT1AccessGrants = { "LT1-1": { factionID: 500001 } };
// refineEarmarks.normalize recomputes the key from the four values (keyOf: dock:dest:typeID).
state.refineEarmarks = { [refineEarmarks.keyOf(60000001, 60000002, 34)]: { dockStationID: 60000001, destStationID: 60000002, typeID: 34, quantity: 10, atMs: 1 } };
state.miningDemandWatch = { "LMW-1": { shortSinceMs: 1, shortage: 0, observations: { global: { shortSinceMs: 1, shortage: 0 } } } };
// The event ring: a header flat row and one chunk row (Q2: "events + chunks").
state.events = [{ eventID: "LEE-00000001", kind: "coverage" }, { eventID: "LEE-00000002", kind: "coverage" }];
state.telemetry = JSON.parse(fs.readFileSync(process.env.TRIM_SEED_TELEMETRY, "utf8"));
const write = stateModule.writeState(state, { fullRewrite: true, trustedNormalizedState: true, borrowReference: true });
if (!write || write.success !== true) { console.error("seed write failed: " + JSON.stringify(write)); process.exit(1); }
// Q2: an untouched row class beside the economy, through the production document path.
database.write("npcRuntimeState", "/livingUniverseActorsV2/ACT-COVERAGE", { actorID: "ACT-COVERAGE", role: "miner" });
database.write("npcRuntimeState", "/livingUniverseFlightsV2/FLT-COVERAGE", { flightID: "FLT-COVERAGE", phase: "docked" });
const flush = database.flushTablesSync(["npcRuntimeState"]);
if (!flush || flush.success !== true) { console.error("seed flush failed: " + JSON.stringify(flush)); process.exit(1); }
// Q2's idempotence property: readState() -> writeState() must move no row but the manifest. The
// telemetry row is kept clean on purpose: the loader cuts the in-memory document to the configured
// retention, and restating it would destroy the owner-size 1008-snapshot fixture before the tool
// ever runs.
const rowsOne = sqliteStore.loadRows("npcRuntimeState");
const loaded = stateModule.readState();
const writeAgain = stateModule.writeState(loaded, { fullRewrite: true, borrowReference: true, trustedNormalizedState: true, telemetryDirty: false });
if (!writeAgain || writeAgain.success !== true) { console.error("seed idempotence write failed: " + JSON.stringify(writeAgain)); process.exit(1); }
const flushAgain = database.flushTablesSync(["npcRuntimeState"]);
if (!flushAgain || flushAgain.success !== true) { console.error("seed idempotence flush failed: " + JSON.stringify(flushAgain)); process.exit(1); }
const rowsTwo = sqliteStore.loadRows("npcRuntimeState");
const byKey = (rows) => new Map(rows.map((row) => [row.key, row.json]));
const first = byKey(rowsOne), second = byKey(rowsTwo);
const manifestRowKey = splitStorage.V2_PATHS.manifest.slice(1);
const moved = [];
for (const key of new Set([...first.keys(), ...second.keys()])) {
  if (key === manifestRowKey) continue;
  if (first.get(key) !== second.get(key)) moved.push(key);
}
if (moved.length) { console.error("SEED NOT IDEMPOTENT: " + moved.slice(0, 12).join(", ")); process.exit(1); }
// Q2 coverage: at least one entity in every collection the production loader assembles.
let covered = 0;
const missing = [];
for (const spec of splitStorage.COLLECTION_SPECS) {
  if (spec.stateKey === eventChunks.CHUNKS_STATE_KEY) continue;
  // A collection's container can be top-level (state.procurement.orders) or nested
  // (state.factionMarkets.tradeWars.campaigns: containerPath).
  const holder = Array.isArray(spec.containerPath)
    ? spec.containerPath.reduce((current, key) => (current && typeof current === "object" ? current[key] : undefined), loaded)
    : (spec.container ? (loaded[spec.container] || {}) : loaded);
  const collection = spec.containerPath || spec.container
    ? ((holder || {})[spec.containerKey] || {})
    : (loaded[spec.stateKey] || {});
  if (collection && typeof collection === "object" && Object.keys(collection).length > 0) covered += 1;
  else missing.push(spec.stateKey);
}
if (missing.length) { console.error("SEED-COVERAGE missing collections: " + missing.join(",")); process.exit(1); }
database.shutdown("trim-seed").then((stopped) => {
  if (!stopped || stopped.success !== true) { console.error("seed shutdown failed: " + JSON.stringify(stopped)); process.exit(1); }
  const Database = require(path.join(NEW, "server", "node_modules", "better-sqlite3"));
  const db = new Database(storePath);
  let rows = -1, manifest = -1, chunks = -1, flat = 0;
  const flatMissing = [];
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
    rows = db.prepare("SELECT COUNT(*) AS n FROM npcRuntimeState").get().n;
    // The DURABLE ROW KEY (no leading slash - the cache key database.write lands after getSegments
    // strips the V2 path's slash): the seed's production writeState DID write the manifest; the
    // wslot-p6rows4-7 verify counted the V2 PATH form and read a false manifest=0.
    manifest = db.prepare("SELECT COUNT(*) AS n FROM npcRuntimeState WHERE key = ?").get(manifestRowKey).n;
    const keys = new Set(db.prepare("SELECT key FROM npcRuntimeState").all().map((row) => row.key));
    for (const v2Path of Object.values(splitStorage.V2_PATHS)) {
      if (keys.has(v2Path.slice(1))) flat += 1; else flatMissing.push(v2Path.slice(1));
    }
    chunks = [...keys].filter((key) => key.startsWith(eventChunks.CHUNK_ROW_PREFIX)).length;
  } catch (error) {
    console.error("seed verify threw: " + (error && error.stack || error));
    try { db.close(); } catch (_) { /* exit below */ }
    process.exit(1);
  }
  db.close();
  if (manifest !== 1 || flatMissing.length || chunks < 1) {
    console.error("seed verify failed: npcRuntimeState rows=" + rows + " manifest=" + manifest + " flat=" + flat + " missing=" + flatMissing.join(","));
    process.exit(1);
  }
  console.log("SEEDED rows=" + rows + " manifest=" + manifest);
  console.log("SEED-IDEMPOTENT rows=" + second.size + " changed=0");
  console.log("SEED-COVERAGE collections=" + covered + "/" + (splitStorage.COLLECTION_SPECS.length - 1) + " chunks=" + chunks + " flat=" + flat + "/" + Object.keys(splitStorage.V2_PATHS).length);
  process.exit(0);
}, (error) => { console.error(error && error.stack || error); process.exit(1); });
`;

// R5: modify the manifest through the production gameStore write path, not by raw SQL
// against the typed view (the view is read-only). The child runs as maintenance with the
// inline worker so the mutation is flushed and the lease released before the tool runs.
const MUTATE_MANIFEST_SCRIPT = `
const path = require("node:path");
const NEW = process.env.TRIM_NEW_ROOT;
const TARGET_JOBS = Number(process.env.TRIM_TARGET_JOBS_COUNT);
const sqliteStore = require(path.join(NEW, "server", "src", "gameStore", "sqliteStore"));
const startupSharedStore = require(path.join(NEW, "server", "src", "gameStore", "startupSharedStore"));
const database = require(path.join(NEW, "server", "src", "gameStore"));
const { V2_PATHS } = require(path.join(NEW, "server", "src", "space", "npc", "ambientTraffic", "livingEconomySplitStorage"));
const storePath = path.join(NEW, "_local", "gameStore", "gamestore.sqlite");
startupSharedStore.prepareSharedStore(storePath);
sqliteStore.init(storePath);
database.acquirePersistenceOwnerLease({ recover: false });
const read = database.read("npcRuntimeState", V2_PATHS.manifest);
if (!read || read.success !== true) { console.error("manifest read failed: " + JSON.stringify(read)); process.exit(1); }
const manifest = read.data;
manifest.jobsCount = TARGET_JOBS;
const write = database.write("npcRuntimeState", V2_PATHS.manifest, manifest);
if (!write || write.success !== true) { console.error("manifest write failed: " + JSON.stringify(write)); process.exit(1); }
const flush = database.flushTablesSync(["npcRuntimeState"]);
if (!flush || flush.success !== true) { console.error("manifest flush failed: " + JSON.stringify(flush)); process.exit(1); }
database.shutdown("trim-mutate").then((stopped) => {
  if (!stopped || stopped.success !== true) { console.error("shutdown failed: " + JSON.stringify(stopped)); process.exit(1); }
  console.log("MUTATED jobsCount=" + manifest.jobsCount);
  process.exit(0);
}, (error) => { console.error(error && error.stack || error); process.exit(1); });
`;

function mutateManifestJobsCount(newRoot, jobsCount) {
  const mutated = spawnSync(
    process.execPath,
    ["-e", MUTATE_MANIFEST_SCRIPT],
    { cwd: newRoot, env: childEnv({
      EVEJS_PERSISTENCE_WORKER: "0",
      EVEJS_GAMESTORE_OWNER_ROLE: "maintenance",
      EVEJS_GAMESTORE_DATA_DIR: path.join(newRoot, "_local", "gameStore", "data"),
      TRIM_NEW_ROOT: newRoot,
      TRIM_TARGET_JOBS_COUNT: String(jobsCount),
    }), timeout: 300000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
  );
  assert.equal(mutated.status, 0, `the manifest mutation child failed:\n${mutated.stdout}\n${mutated.stderr}`);
  assert.match(mutated.stdout, /MUTATED jobsCount=\d+/, "the manifest mutation child finished");
}

// R38 W33 Q2: a flat row the full write would change outside the named written-at family. The
// stockInputWatch flat row is normalized by the production loader (object entries only), so storing
// a non-record entry makes the trim's full write restate the row with different content. The tool
// must print the field diff and refuse; the mutation goes through the production gameStore write
// path, never raw SQL against the typed view.
const MUTATE_FLAT_ROW_SCRIPT = `
const path = require("node:path");
const NEW = process.env.TRIM_NEW_ROOT;
const sqliteStore = require(path.join(NEW, "server", "src", "gameStore", "sqliteStore"));
const startupSharedStore = require(path.join(NEW, "server", "src", "gameStore", "startupSharedStore"));
const database = require(path.join(NEW, "server", "src", "gameStore"));
const { V2_PATHS } = require(path.join(NEW, "server", "src", "space", "npc", "ambientTraffic", "livingEconomySplitStorage"));
const storePath = path.join(NEW, "_local", "gameStore", "gamestore.sqlite");
startupSharedStore.prepareSharedStore(storePath);
sqliteStore.init(storePath);
database.acquirePersistenceOwnerLease({ recover: false });
const write = database.write("npcRuntimeState", V2_PATHS.stockInputWatch, {
  storageSchemaVersion: 5, stockInputWatch: { "LSW-BAD": "not-a-record" },
});
if (!write || write.success !== true) { console.error("flat row write failed: " + JSON.stringify(write)); process.exit(1); }
const flush = database.flushTablesSync(["npcRuntimeState"]);
if (!flush || flush.success !== true) { console.error("flat row flush failed: " + JSON.stringify(flush)); process.exit(1); }
database.shutdown("trim-flat-mutate").then((stopped) => {
  if (!stopped || stopped.success !== true) { console.error("shutdown failed: " + JSON.stringify(stopped)); process.exit(1); }
  const Database = require(path.join(NEW, "server", "node_modules", "better-sqlite3"));
  const db = new Database(storePath, { readonly: true });
  try {
    const row = db.prepare("SELECT json FROM npcRuntimeState WHERE key = ?").get("livingEconomyStockInputWatchV2");
    if (!row || row.json.indexOf("LSW-BAD") < 0) { console.error("flat row mutation did not land"); process.exit(1); }
  } finally { db.close(); }
  console.log("MUTATED stockInputWatch");
  process.exit(0);
}, (error) => { console.error(error && error.stack || error); process.exit(1); });
`;

function mutateFlatRow(newRoot) {
  const mutated = spawnSync(
    process.execPath,
    ["-e", MUTATE_FLAT_ROW_SCRIPT],
    { cwd: newRoot, env: childEnv({
      EVEJS_PERSISTENCE_WORKER: "0",
      EVEJS_GAMESTORE_OWNER_ROLE: "maintenance",
      EVEJS_GAMESTORE_DATA_DIR: path.join(newRoot, "_local", "gameStore", "data"),
      TRIM_NEW_ROOT: newRoot,
    }), timeout: 300000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
  );
  assert.equal(mutated.status, 0, `the flat-row mutation child failed:\n${mutated.stdout}\n${mutated.stderr}`);
  assert.match(mutated.stdout, /MUTATED stockInputWatch/, "the flat-row mutation child finished");
}

function seedScratchStore(newRoot, doc, { orphanJobsCount = 300, stationTradeOrphan = false } = {}) {
  const seedDocPath = path.join(path.dirname(newRoot), "seed-telemetry.json");
  fs.writeFileSync(seedDocPath, JSON.stringify(doc));
  // The seed writes the owner-size 30 MB row. The worker lane's sync fence is 5 s and gave up at
  // owner size (gate wslot-p6rows4 06:59: 'sync flush FAILED ... timed out'), killing the seed
  // before its lease was released. The documented inline path (EVEJS_PERSISTENCE_WORKER=0) writes
  // it synchronously; this seed is inline, and the tool forces the same inline path itself
  // (process.env.EVEJS_PERSISTENCE_WORKER = "0" at its module top - R38 14:34 P6 R2).
  const seeded = spawnSync(
    process.execPath,
    ["-e", SEED_SCRIPT],
    { cwd: newRoot, env: childEnv({
      EVEJS_PERSISTENCE_WORKER: "0",
      EVEJS_GAMESTORE_OWNER_ROLE: "maintenance",
      EVEJS_GAMESTORE_DATA_DIR: path.join(newRoot, "_local", "gameStore", "data"),
      TRIM_NEW_ROOT: newRoot,
      TRIM_SEED_TELEMETRY: seedDocPath,
      TRIM_ORPHAN_JOBS_COUNT: String(orphanJobsCount),
      TRIM_STATION_TRADE_ORPHAN: stationTradeOrphan ? "1" : "0",
    }), timeout: 300000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
  );
  assert.equal(seeded.status, 0, `the seed child failed:\n${seeded.stdout}\n${seeded.stderr}`);
  assert.match(seeded.stdout, /SEEDED rows=\d+ manifest=1/, "the seed child finished and verified the store");
  // R38 W33 Q2: the fixture carries every collection and every flat row, and readState ->
  // writeState moves no row but the manifest (the property the tool's byte proof relies on).
  assert.match(seeded.stdout, /SEED-IDEMPOTENT rows=\d+ changed=0/, "the seeded store is stable under load -> save");
  // 19 collections / 16 flat rows since market lane B added tradeWarCampaigns + the tradeWarMeta flat row.
  assert.match(seeded.stdout, /SEED-COVERAGE collections=19\/19 chunks=[1-9]\d* flat=16\/16/,
    "at least one entity in every COLLECTION_SPECS collection, a chunk row and every V2_PATHS flat row");
}

function readRows(storePath) {
  const db = new Database(storePath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`SELECT key, json FROM ${TABLE}`).all();
  } finally {
    db.close();
  }
}

function docOf(rows, key) {
  const row = rows.find(candidate => candidate.key === key);
  assert.ok(row, `the ${key} row is present`);
  return JSON.parse(row.json);
}

// The telemetry DOCUMENT the production loader assembles: the flat row's declared key
// (livingEconomySplitStorage FLAT_ROWS telemetry -> TELEMETRY_KEYS), not the row itself.
function telemetryDocOf(rows) {
  const row = docOf(rows, TELEMETRY_KEY);
  assert.ok(row && typeof row === "object" && row[TELEMETRY_DOC_KEY] && typeof row[TELEMETRY_DOC_KEY] === "object",
    `the ${TELEMETRY_KEY} row carries the store's '${TELEMETRY_DOC_KEY}' document (row fields: ${Object.keys(row || {}).join(", ")})`);
  return row[TELEMETRY_DOC_KEY];
}

function sequences(snapshots) {
  return snapshots.map(snapshot => snapshot.sequence);
}

function hashRows(rows, excludedKeys) {
  const crypto = require("node:crypto");
  const hash = crypto.createHash("sha256");
  let count = 0;
  for (const row of rows) {
    if (excludedKeys.has(row.key)) continue;
    hash.update(`${row.key}\u001f${row.json}\n`);
    count += 1;
  }
  return { count, sha256: hash.digest("hex") };
}

// The prunable groups' ROW-KEY PREFIXES: "livingEconomyJobsV2\u001f" etc. (the group skeleton row
// itself, "livingEconomyJobsV2", never matches a prefix that ends on the separator).
const PRUNABLE_ROW_PREFIX = {
  jobs: `livingEconomyJobsV2${ROW_KEY_SEP}`,
  miningDeposits: `livingEconomyDepositsV2${ROW_KEY_SEP}`,
  industryJobs: `livingEconomyIndustryJobsV2${ROW_KEY_SEP}`,
};

test("R0 the tool exists with the exact S7b CLI and argument guards", () => {
  assert.ok(fs.existsSync(TOOL_PATH), "the tool file exists at tools/lu-update/trim-telemetry-snapshots.js");
  const usage = fs.readFileSync(TOOL_PATH, "utf8");
  assert.match(usage, /trim-telemetry-snapshots\.js <NEW\/_local\/gameStore\/gamestore\.sqlite> --keep <n> \[--dry-run\]/,
    "the usage names the exact installer CLI (R38 05:41)");
  const parsed = trimTool.parseArguments(["/x/gamestore.sqlite", "--keep", "24"]);
  assert.equal(parsed.keep, 24);
  assert.equal(parsed.dryRun, false);
  assert.throws(() => trimTool.parseArguments(["/x/gamestore.sqlite", "--keep", "5"]), /6\.\.10080/,
    "a keep below the schema clamp floor is refused");
  assert.throws(() => trimTool.parseArguments(["/x/gamestore.sqlite"]), /--keep is required/);
  // The loader reads entity collections by KEY PREFIX (R38 06:12): the tool must say so loudly.
  assert.match(usage, /loader-read-path: KEY PREFIX/);
  assert.match(usage, /sqliteStore\.js:2818-2828/);
});

// R38 W33 Q1 (fast, store-free): the tool derives the three production durable-row classes from the
// store's own declarations - a ROW_GROUPS group, the writer's prefixed rows, and a whole collection -
// not from a hand-built '<path>\u001f<id>' string. RED on 1d900e55f: no such exports, and the tool
// hand-built that key for every collection.
test("Q1 the tool derives every durable row layout from the store, not from a hand-built key", () => {
  assert.equal(trimTool.durableRowKeyOfPath("/livingEconomyStorageV2"), MANIFEST_KEY, "the manifest's durable row key");
  assert.equal(trimTool.durableRowKeyOfPath("/livingEconomyTelemetryV2"), TELEMETRY_KEY, "the telemetry flat row's key");
  const jobs = trimTool.collectionLayoutOf({ stateKey: "jobs", path: "/livingEconomyJobsV2" });
  assert.equal(jobs.kind, "group", "a ROW_GROUPS collection is a group");
  assert.equal(trimTool.entityRowKeyOf(jobs, "LEJ-1"), `${PRUNABLE_ROW_PREFIX.jobs}LEJ-1`, "one group row per entity");
  const station = trimTool.collectionLayoutOf({ stateKey: "stationTrades", path: "/livingEconomyStationTradesV2" });
  assert.equal(station.kind, "whole", "stationTrades is ONE whole row");
  assert.equal(trimTool.entityRowKeyOf(station, "LTR-1"), STATION_TRADES_KEY, "every entity of it lands on the same row");
  const daily = trimTool.collectionLayoutOf({ stateKey: "industryDailyTotals", path: "/livingEconomyIndustryDailyTotalsV1" });
  assert.equal(daily.kind, "prefixed", "industryDailyTotals rows are prefixed, not a group and not one row");
  assert.equal(trimTool.entityRowKeyOf(daily, "LID-1"), `${INDUSTRY_DAILY_PREFIX}LID-1`, "its row is '<prefix><totalID>'");
  const chunks = trimTool.collectionLayoutOf({ stateKey: "eventChunks", path: "/livingEconomyEventChunksV1" });
  assert.equal(chunks.kind, "prefixed", "the event ring's chunk rows are prefixed too");
  assert.equal(trimTool.entityRowKeyOf(chunks, "0000000000"), `${EVENT_CHUNK_PREFIX}0000000000`);
});

// R38 08:31 pin, extended by W33 Q2: a production-writeState-seeded store is accepted by the tool.
// The seed carries more snapshots than the folder's retention, an orphan job, a prunable trade in a
// WHOLE-row collection, at least one entity in every COLLECTION_SPECS collection (including the
// prefixed industry daily total), every flat row and the event ring's chunk rows, plus untouched
// actor/flight rows. The tool must trim 30 -> 24, delete the job orphan, prune the whole-row trade,
// pass the live-row check (whole collection as one parsed row), pass the flat-row proof, and exit 0.
// RED on 1d900e55f: the telemetry flat row was read as the document (exit 2) and the live-row check
// hand-built '<path>\u001f<id>' keys for stationTrades/industryDailyTotals (R38 09:20).
test("R0.5 a production-seeded store is accepted: every collection class, trims >keep and deletes orphans", { timeout: 300000 }, () => {
  const scratch = buildScratchNew({ tag: "accepted", retention: 24 });
  try {
    const doc = telemetryDoc(30);
    seedScratchStore(scratch.newRoot, doc, { orphanJobsCount: 1, stationTradeOrphan: true });
    const rowsBefore = readRows(scratch.storePath);
    const docBefore = telemetryDocOf(rowsBefore);
    assert.equal(docBefore.snapshots.length, 30, "the seeded telemetry DOCUMENT carries 30 snapshots");
    // R38 W33 Q2: every flat row, the ring's chunk row and both non-group layouts exist on disk.
    for (const key of FLAT_ROW_KEYS) {
      assert.ok(rowsBefore.some(row => row.key === key), `the flat row ${key} is seeded`);
    }
    // The chunk id is the writer's own 10-wide zero pad (livingEconomyEventChunks numberedChunkKey:
    // padStart(10, "0")), so LEE-00000001..16 lands on '...:0000000000'.
    assert.ok(rowsBefore.some(row => row.key === `${EVENT_CHUNK_PREFIX}0000000000`), "the event ring's chunk row is seeded");
    const stationBefore = docOf(rowsBefore, STATION_TRADES_KEY);
    assert.ok(stationBefore["LTR-LIVE"] && stationBefore["LTR-OLD"], "stationTrades is ONE whole row holding both trades");
    assert.equal(rowsBefore.find(row => row.key.startsWith(`${STATION_TRADES_KEY}${ROW_KEY_SEP}`)), undefined,
      "there is no '<path>\\u001f<id>' stationTrades row (the class the hand-built key looked for)");
    assert.ok(rowsBefore.some(row => row.key === `${INDUSTRY_DAILY_PREFIX}LID-1`), "the industry daily total is its own prefixed row");
    assert.equal(rowsBefore.find(row => row.key === "livingEconomyIndustryDailyTotalsV1"), undefined,
      "industryDailyTotals is not a whole row");
    assert.ok(rowsBefore.some(row => row.key === `livingUniverseActorsV2${ROW_KEY_SEP}ACT-COVERAGE`), "an untouched actor row is seeded");
    assert.ok(rowsBefore.some(row => row.key === `livingUniverseFlightsV2${ROW_KEY_SEP}FLT-COVERAGE`), "an untouched flight row is seeded");

    const run = runTool(scratch.newRoot, [scratch.storePath, "--keep", "24"]);
    assert.equal(run.status, 0, `trim exit 0:\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /RESULT before=30\/\d+ after=24\/\d+\n$/, "the last line is the RESULT");
    assert.match(run.stdout, /row classes: group=\d+ prefixed=industryDailyTotals,eventChunks whole=stationTrades/,
      "the store's own durable row classes are printed");
    // The shared seed's fixed orphan sets ride every fixture (120 old tombstoned deposits, 60 old
    // industry jobs) beside this row's 1 old job and 1 old TRADE (the whole-row orphan). The report
    // order is COLLECTION_SPECS order (stationTrades, jobs, ..., miningDeposits, industryJobs), not
    // the store's durable-row (loadRows) order: pinned exactly as printed.
    assert.match(run.stdout, /orphans deleted=182 by collection: stationTrades=1, jobs=1, miningDeposits=120, industryJobs=60/,
      "the job orphan and the whole-row trade orphan are reported beside the seed's backlog");
    assert.match(run.stdout, /whole-row collections rewritten: livingEconomyStationTradesV2/,
      "the whole-row collection is named as rewritten");
    assert.match(run.stdout, /flat rows changed: none/, "every flat row came back byte-identical");
    assert.match(run.stdout, /others npcRuntimeState rows=\d+ byte-identical sha256=[0-9a-f]{16}/, "the live-row check passed");

    const rowsAfter = readRows(scratch.storePath);
    const docAfter = telemetryDocOf(rowsAfter);
    assert.equal(docAfter.snapshots.length, 24, "the telemetry DOCUMENT is trimmed to 24 snapshots");
    assert.deepEqual(sequences(docAfter.snapshots), sequences(docBefore.snapshots).slice(-24), "the kept 24 are the newest");
    assert.equal(rowsAfter.find(row => row.key === `${PRUNABLE_ROW_PREFIX.jobs}LEJ-0`), undefined, "the orphan job row is gone");
    assert.ok(rowsAfter.find(row => row.key === `${PRUNABLE_ROW_PREFIX.jobs}LEJ-YOUNG`), "the young job row survives");
    const stationAfter = docOf(rowsAfter, STATION_TRADES_KEY);
    assert.equal(stationAfter["LTR-OLD"], undefined, "the pruned trade is gone from the whole row");
    assert.ok(stationAfter["LTR-LIVE"], "the live trade survives in the whole row");
    assert.ok(rowsAfter.some(row => row.key === `${INDUSTRY_DAILY_PREFIX}LID-1`), "the prefixed daily total survives");
    assert.ok(rowsAfter.some(row => row.key === `livingUniverseActorsV2${ROW_KEY_SEP}ACT-COVERAGE`), "the actor row is untouched");
    assert.ok(rowsAfter.some(row => row.key === `livingUniverseFlightsV2${ROW_KEY_SEP}FLT-COVERAGE`), "the flight row is untouched");
  } finally {
    removeScratch(scratch.parent);
  }
});

// One shared owner-size fixture: dry-run, trim and the idempotent rerun all run against it, in that order.
let fixture = null;

test("R1 --dry-run on the owner-size store: reports the trim AND the orphan backlog it would clear, writes nothing", { timeout: 300000 }, () => {
  const doc = telemetryDoc(1008);
  assert.ok(JSON.stringify(doc).length >= 30 * 1000 * 1000, "the seed doc is owner size (~31 MB)");
  fixture = buildScratchNew({ tag: "owner", retention: 24 });
  seedScratchStore(fixture.newRoot, doc);
  fixture.rowsBefore = readRows(fixture.storePath);
  fixture.docBefore = telemetryDocOf(fixture.rowsBefore);
  assert.equal(fixture.docBefore.snapshots.length, 1008, "the seeded telemetry row carries 1008 snapshots");
  fixture.manifestBefore = docOf(fixture.rowsBefore, MANIFEST_KEY);
  assert.equal(fixture.manifestBefore.jobsCount, 302, "the seed manifest counts the 300 orphans + 2 live jobs");
  assert.equal(fixture.manifestBefore.miningDepositsCount, 131, "the seed manifest counts 120+10+1 deposits");
  assert.equal(fixture.manifestBefore.industryJobsCount, 60, "the seed manifest counts 60 orphan industry jobs");

  const run = runTool(fixture.newRoot, [fixture.storePath, "--keep", "24", "--dry-run"]);
  assert.equal(run.status, 0, `dry-run exit 0:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /orphans to delete=480 by collection: jobs=300, miningDeposits=120, industryJobs=60/);
  assert.match(run.stdout, /DRY-RUN: nothing written, the database was open read-only/);
  assert.match(run.stdout, /RESULT before=1008\/\d+ after=24\/\d+ dry-run-projected\n$/, "the last line is the dry-run RESULT");
  // R38 07:03: both real paths printed and equal before the read.
  assert.match(run.stdout, /store path CLI=.* module=.* realpath-equal/, "the CLI and module store realpaths are printed");
  // Writes nothing: every row's bytes are unchanged, the big row included.
  const rowsAfter = readRows(fixture.storePath);
  assert.equal(rowsAfter.length, fixture.rowsBefore.length, "no row appeared or vanished");
  assert.deepEqual(rowsAfter.map(row => row.json).sort(), fixture.rowsBefore.map(row => row.json).sort(),
    "the dry-run changed no row's bytes at all");
});

test("R2 the trim + orphan clear: 1008 -> 24 and the 480-row backlog through one production full write, with the T3 proof lines", { timeout: 300000 }, () => {
  assert.ok(fixture, "R1 built the fixture");
  const run = runTool(fixture.newRoot, [fixture.storePath, "--keep", "24"]);
  assert.equal(run.status, 0, `trim exit 0:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /RESULT before=1008\/\d+ after=24\/\d+\n$/, "the last line is the RESULT line");
  assert.match(run.stdout, /store path CLI=.* module=.* realpath-equal/, "the CLI and module store realpaths are printed before read and write");

  // The proof lines the reviewer required (R38 05:38 T3 / 05:39 (b) / 06:12 (1)(3)) - each one present:
  assert.match(run.stdout, /loader-read-path: KEY PREFIX/);
  assert.match(run.stdout, /kept newest 24 by sequence: first=984 last=1007/);
  assert.match(run.stdout, /orphans deleted=480 by collection: jobs=300, miningDeposits=120, industryJobs=60/);
  assert.match(run.stdout, /unchanged nextSequence=1008 lastSnapshotAtMs=\d+ metricBaselineBytes=\d+$/m);
  assert.match(run.stdout, /after snapshots=24 rowBytes=\d+$/m);
  assert.match(run.stdout, /manifest changed fields: .*generation \d+ -> \d+/, "the manifest diff is printed");
  assert.doesNotMatch(run.stdout, /not a revision\/epoch\/written-at field/, "no manifest field outside the allowed set moved");
  assert.match(run.stdout, /manifest counts: .*jobsCount 302 -> 2 \(-300\).*miningDepositsCount 131 -> 11 \(-120\).*industryJobsCount 60 -> 0 \(-60\)/,
    "the manifest counts move by exactly the reported orphans");
  assert.match(run.stdout, /others npcRuntimeState rows=\d+ byte-identical sha256=[0-9a-f]{16}/);
  assert.match(run.stdout, /loader readState OK after the write \(no TORN\)/);
  assert.match(run.stdout, /WAL walBytes \d+ -> 0 \(checkpoint TRUNCATE\)/);
  assert.match(run.stdout, /wall \d+ms/);

  // And the store, read back independently of the tool's own claims:
  const rowsAfter = readRows(fixture.storePath);
  const docAfter = telemetryDocOf(rowsAfter);
  assert.equal(docAfter.snapshots.length, 24, "the row now carries 24 snapshots");
  assert.deepEqual(sequences(docAfter.snapshots), sequences(fixture.docBefore.snapshots).slice(-24),
    "the kept 24 are the NEWEST by sequence, newest last");
  assert.equal(docAfter.nextSequence, fixture.docBefore.nextSequence, "nextSequence unchanged");
  assert.equal(docAfter.lastSnapshotAtMs, fixture.docBefore.lastSnapshotAtMs, "lastSnapshotAtMs unchanged");
  assert.deepEqual(docAfter.metricBaseline, fixture.docBefore.metricBaseline, "metricBaseline unchanged");
  assert.equal(docAfter.retentionSnapshots, 24, "the doc records the retention the folder pins");
  const telemetryBytes = rowsAfter.find(row => row.key === TELEMETRY_KEY).json.length;
  assert.ok(telemetryBytes <= ROW_BYTES_LIMIT, `the trimmed row is ${telemetryBytes} bytes, <= ${ROW_BYTES_LIMIT}`);

  const byKey = new Map(rowsAfter.map(row => [row.key, row.json]));
  // The orphans are gone from the DB; the live rows survive.
  for (const i of [0, 1, 299]) assert.equal(byKey.get(`${PRUNABLE_ROW_PREFIX.jobs}LEJ-${i}`), undefined, `orphan LEJ-${i} deleted`);
  for (const i of [0, 119]) assert.equal(byKey.get(`${PRUNABLE_ROW_PREFIX.miningDeposits}LEM-${i}`), undefined, `orphan LEM-${i} deleted`);
  for (const i of [0, 59]) assert.equal(byKey.get(`${PRUNABLE_ROW_PREFIX.industryJobs}LEI-${i}`), undefined, `orphan LEI-${i} deleted`);
  assert.ok(byKey.has(`${PRUNABLE_ROW_PREFIX.jobs}LEJ-YOUNG`), "the young job survives");
  assert.ok(byKey.has(`${PRUNABLE_ROW_PREFIX.jobs}LEJ-ACTIVE`), "the active job survives");
  assert.ok(byKey.has(`${PRUNABLE_ROW_PREFIX.miningDeposits}LEZ-YOUNG`), "the young delivered deposit survives");
  assert.equal([...byKey.keys()].filter(key => key.startsWith(PRUNABLE_ROW_PREFIX.jobs)).length, 2, "jobs rows = the 2 live rows");
  assert.equal([...byKey.keys()].filter(key => key.startsWith(PRUNABLE_ROW_PREFIX.industryJobs)).length, 0, "industryJobs rows = 0");
  assert.equal([...byKey.keys()].filter(key => key.startsWith(PRUNABLE_ROW_PREFIX.miningDeposits)).length, 11, "deposits rows = 10 tombstones + 1 young");
  // The 10 old delivered deposits became tombstones (rewritten in place), not deleted.
  for (let i = 0; i < 10; i += 1) {
    const tombstone = JSON.parse(byKey.get(`${PRUNABLE_ROW_PREFIX.miningDeposits}LEZ-${i}`));
    assert.equal(tombstone.tombstone, true, `LEZ-${i} is a tombstone`);
    assert.ok(tombstone.tombstonedAtMs > 1, `LEZ-${i} carries the prune's tombstone time`);
  }

  // The manifest: only revision/epoch/written-at fields moved, and every count equals the post-write
  // store rows (the previous counts minus exactly the reported orphans).
  const manifestAfter = docOf(rowsAfter, MANIFEST_KEY);
  assert.equal(manifestAfter.status, "complete");
  assert.equal(manifestAfter.generation, fixture.manifestBefore.generation + 1, "generation advanced once");
  assert.equal(manifestAfter.jobsCount, 2);
  assert.equal(manifestAfter.miningDepositsCount, 11);
  assert.equal(manifestAfter.industryJobsCount, 0);
  for (const key of Object.keys(fixture.manifestBefore)) {
    if (key === "generation" || key === "batchToken" || key === "snapshotUpdatedAtMs" || key === "writtenAtMs" ||
        key === "completedAtMs" || key === "countsAuthoritative" || key.endsWith("Count")) continue;
    assert.deepEqual(manifestAfter[key], fixture.manifestBefore[key], `the manifest field '${key}' did not move`);
  }

  // EVERY other npcRuntimeState row byte-identical: exclude the telemetry row, the manifest (diff
  // above), the 480 reported deletions and the 10 reported tombstone rewrites.
  const deleted = new Set();
  for (let i = 0; i < 300; i += 1) deleted.add(`${PRUNABLE_ROW_PREFIX.jobs}LEJ-${i}`);
  for (let i = 0; i < 120; i += 1) deleted.add(`${PRUNABLE_ROW_PREFIX.miningDeposits}LEM-${i}`);
  for (let i = 0; i < 60; i += 1) deleted.add(`${PRUNABLE_ROW_PREFIX.industryJobs}LEI-${i}`);
  const rewritten = new Set();
  for (let i = 0; i < 10; i += 1) rewritten.add(`${PRUNABLE_ROW_PREFIX.miningDeposits}LEZ-${i}`);
  const excluded = new Set([TELEMETRY_KEY, MANIFEST_KEY, ...deleted, ...rewritten]);
  const beforeHash = hashRows(fixture.rowsBefore, excluded);
  const afterHash = hashRows(rowsAfter, excluded);
  assert.equal(afterHash.count, beforeHash.count, "no unexpected row appeared or vanished");
  assert.equal(afterHash.sha256, beforeHash.sha256, "every other row is byte-identical");
  fixture.rowsTrimmed = rowsAfter;
  fixture.manifestAfter = manifestAfter;
});

test("R3 idempotent: a second run on the trimmed store writes nothing and exits 0", { timeout: 300000 }, () => {
  assert.ok(fixture, "R1 built the fixture");
  const run = runTool(fixture.newRoot, [fixture.storePath, "--keep", "24"]);
  assert.equal(run.status, 0, `idempotent exit 0:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /idempotent: <= keep 24 and no orphans, nothing written/);
  assert.match(run.stdout, /RESULT before=24\/\d+ after=24\/\d+\n$/);
  const rowsAfter = readRows(fixture.storePath);
  assert.deepEqual(rowsAfter.map(row => row.json).sort(), fixture.rowsTrimmed.map(row => row.json).sort(),
    "the second run changed no row's bytes");
});

test("R4 refusals: every guard refuses with exit 2 before any write", { timeout: 300000 }, () => {
  assert.ok(fixture, "R1 built the fixture");

  // (a) a correctly-named folder whose parent is NOT the accepted rehearsal parent.
  const otherRoot = path.join(scratchRoot(), `trimtool-not-new-${process.pid}`, REHEARSAL_NAME);
  fs.mkdirSync(path.join(otherRoot, "_local", "gameStore"), { recursive: true });
  try {
    const notAccepted = runTool(fixture.newRoot, [path.join(otherRoot, "_local", "gameStore", "gamestore.sqlite"), "--keep", "24"]);
    assert.equal(notAccepted.status, 2, `refused:\n${notAccepted.stdout}\n${notAccepted.stderr}`);
    assert.match(notAccepted.stderr, /refused: .*not an accepted NEW install folder/);
  } finally {
    fs.rmSync(path.dirname(otherRoot), { recursive: true, force: true });
  }

  // (b) an OLD drive3 form under a non-NEW parent (never created; the guard refuses by the name alone).
  const oldForm = "/srv/drive3/old-stock/EveJS LU/_local/gameStore/gamestore.sqlite";
  const oldRun = runTool(fixture.newRoot, [oldForm, "--keep", "24"]);
  assert.equal(oldRun.status, 2, `refused:\n${oldRun.stdout}\n${oldRun.stderr}`);
  assert.match(oldRun.stderr, /refused: .*drive3 path that is not/);

  // (c) an drive3 path of the right family but a wrong name (no <yymmdd.n>).
  const nonNew = "/srv/drive3/EveJS 261126.2 with LU/_local/gameStore/gamestore.sqlite";
  const nonNewRun = runTool(fixture.newRoot, [nonNew, "--keep", "24"]);
  assert.equal(nonNewRun.status, 2, `refused:\n${nonNewRun.stdout}\n${nonNewRun.stderr}`);
  assert.match(nonNewRun.stderr, /refused: .*not the accepted owner NEW folder name/);

  // (d) the folder config disagrees with --keep: one source of truth (R38 05:39 (a)).
  const mismatchScratch = buildScratchNew({ tag: "mismatch", retention: 1008 });
  try {
    fs.copyFileSync(fixture.storePath, mismatchScratch.storePath);
    const mismatch = runTool(mismatchScratch.newRoot, [mismatchScratch.storePath, "--keep", "24"]);
    assert.equal(mismatch.status, 2, `refused:\n${mismatch.stdout}\n${mismatch.stderr}`);
    assert.match(mismatch.stderr, /refused: .*livingEconomyTelemetryRetentionSnapshots.* not --keep 24/);
  } finally {
    removeScratch(mismatchScratch.parent);
  }

  // (e) the retention env var is set: the environment overrides every file, so the config read
  // would not be what the loader resolves.
  const envRun = runTool(fixture.newRoot, [fixture.storePath, "--keep", "24"], { [RETENTION_ENV]: "24" });
  assert.equal(envRun.status, 2, `refused:\n${envRun.stdout}\n${envRun.stderr}`);
  assert.match(envRun.stderr, /refused: .*EVEJS_LIVING_ECONOMY_TELEMETRY_RETENTION_SNAPSHOTS is set/);

  // (f) a data-root env redirect: the production loader would resolve another store than the CLI path.
  const redirectRun = runTool(fixture.newRoot, [fixture.storePath, "--keep", "24"], { EVEJS_DATA_ROOT: path.join(scratchRoot(), "not-this-store") });
  assert.equal(redirectRun.status, 2, `refused:\n${redirectRun.stdout}\n${redirectRun.stderr}`);
  assert.match(redirectRun.stderr, /refused: .*production loader resolves the store at/);

  // (g) a live persistence owner lease: the server must be stopped. The tool itself
  // takes the maintenance role, so the fixture must never hold an npc-world lease here
  // (the tool's refusal path for a same-role maintenance lease is the one S7b relies on).
  // The lease row is keyed by owner_role (sqliteStore acquire UPSERTs it and a release only
  // marks it inactive), so R2/R3's finished tool runs leave a row behind: the fixture's own
  // live-lease insert must be the same UPSERT, not a plain INSERT that hits the unique key.
  const leaseDb = new Database(fixture.storePath);
  try {
    leaseDb.prepare(
      `INSERT INTO _persistence_owners (owner_role, epoch, instance_id, active, lease_expires_at, acquired_at) ` +
      `VALUES ('maintenance', 7, 'fixture-server', 1, ?, ?) ` +
      `ON CONFLICT(owner_role) DO UPDATE SET epoch = excluded.epoch, instance_id = excluded.instance_id, ` +
      `active = 1, lease_expires_at = excluded.lease_expires_at, acquired_at = excluded.acquired_at, released_at = NULL`,
    ).run(Date.now() + 60_000, new Date().toISOString());
  } finally {
    leaseDb.close();
  }
  try {
    const leaseRun = runTool(fixture.newRoot, [fixture.storePath, "--keep", "24"]);
    assert.equal(leaseRun.status, 2, `refused:\n${leaseRun.stdout}\n${leaseRun.stderr}`);
    assert.match(leaseRun.stderr, /refused: .*live persistence lease/);
  } finally {
    const cleaner = new Database(fixture.storePath);
    try { cleaner.prepare(`DELETE FROM _persistence_owners WHERE owner_role = 'maintenance' AND instance_id = 'fixture-server'`).run(); }
    finally { cleaner.close(); }
  }

  // (h) another process holds the store open: fuser refuses before any lease or write.
  const holderReady = path.join(fixture.parent, "holder-ready");
  const holder = spawn(
    process.execPath,
    ["-e", `
      const Database = require(${JSON.stringify(path.join(TREE, "server", "node_modules", "better-sqlite3"))});
      const db = new Database(${JSON.stringify(fixture.storePath)});
      db.prepare("SELECT count(*) FROM sqlite_schema").get();
      require("node:fs").writeFileSync(${JSON.stringify(holderReady)}, "ready");
      setInterval(() => {}, 60000);
    `],
    { stdio: "ignore", env: childEnv() },
  );
  try {
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(holderReady) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    assert.ok(fs.existsSync(holderReady), "the holder child opened the store");
    const heldRun = runTool(fixture.newRoot, [fixture.storePath, "--keep", "24"]);
    assert.equal(heldRun.status, 2, `refused:\n${heldRun.stdout}\n${heldRun.stderr}`);
    assert.match(heldRun.stderr, /refused: .*open in another process/);
  } finally {
    holder.kill("SIGKILL");
    try { fs.rmSync(holderReady, { force: true }); } catch (_) { /* best effort */ }
  }

  // (i) a symlink on the store path could lead the write outside the NEW folder.
  const linkedScratch = buildScratchNew({ tag: "symlink", retention: 24 });
  try {
    const linkedRoot = linkedScratch.newRoot;
    removeScratch(path.join(linkedRoot, "_local", "gameStore"));
    fs.symlinkSync(path.join(fixture.newRoot, "_local", "gameStore"), path.join(linkedRoot, "_local", "gameStore"));
    const linkedRun = runTool(linkedRoot, [path.join(linkedRoot, "_local", "gameStore", "gamestore.sqlite"), "--keep", "24"]);
    assert.equal(linkedRun.status, 2, `refused:\n${linkedRun.stdout}\n${linkedRun.stderr}`);
    assert.match(linkedRun.stderr, /refused: .*symbolic link/);
  } finally {
    removeScratch(linkedScratch.parent);
  }

  // (j) every refusal above left the store untouched.
  const rowsFinal = readRows(fixture.storePath);
  assert.deepEqual(rowsFinal.map(row => row.json).sort(), fixture.rowsTrimmed.map(row => row.json).sort(),
    "no refusal path wrote anything");
});

// W92 (W74): the runtime module the tool requires reads the store at module load and takes the
// persistence owner through ensureSqliteReady BEFORE the tool's explicit lease check; with a foreign
// maintenance lease live, that require threw a raw PERSISTENCE_OWNER_ACTIVE stack (exit 1). R4(g)
// above pins the refusal; this row pins the other half of the fix: with the store free (R4(g)
// removed its lease row), the same module load still runs the trim normally.
test("R4b with the store free the tool still runs normally after the lease refusal fix", { timeout: 300000 }, () => {
  assert.ok(fixture, "R1 built the fixture");
  const run = runTool(fixture.newRoot, [fixture.storePath, "--keep", "24"]);
  assert.equal(run.status, 0, `free store exit 0:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /RESULT before=24\/\d+ after=24\/\d+\n$/);
  assert.doesNotMatch(run.stderr, /refused:/, "a free store is never refused");
});

// R38 06:43 APPLY AFTER GATE: the fail-closed source check (tool 4d528de94). A split snapshot whose
// manifest counts disagree with the stored rows makes the production loader answer its fallback
// (defaults) instead of the real rows; a full economy write of that fallback would destroy the data.
// The tool must refuse before any write. RED without the check: the run then proceeds on the
// fallback state (no refusal line, exit 1 instead of 2), which the assertions below catch.
test("R5 (R38 06:43) a count-mismatched split snapshot is refused and no npcRuntimeState row is written", { timeout: 300000 }, () => {
  const scratch = buildScratchNew({ tag: "count-mismatch", retention: 24 });
  try {
    seedScratchStore(scratch.newRoot, telemetryDoc(48));
    // More rows are stored than the manifest's jobsCount names: validation reads that as a damaged
    // count on an otherwise complete world (not torn), so the loader falls back to defaults and
    // getPersistenceStatus().source is 'default', never 'v2'. Apply the mismatch through the
    // production gameStore write path (not raw SQL against the read-only typed view).
    const db = new Database(scratch.storePath);
    try {
      const row = db.prepare(`SELECT json FROM ${TABLE} WHERE key = ?`).get(MANIFEST_KEY);
      const rowCount = row ? null : db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).get().n;
      assert.ok(row, `the ${MANIFEST_KEY} row is present (npcRuntimeState rows=${rowCount})`);
      const manifest = JSON.parse(row.json);
      assert.equal(manifest.jobsCount, 302, "the seed manifest counts the 302 seeded jobs");
    } finally {
      db.close();
    }
    mutateManifestJobsCount(scratch.newRoot, 1);
    const rowsBefore = readRows(scratch.storePath);
    const run = runTool(scratch.newRoot, [scratch.storePath, "--keep", "24"]);
    assert.equal(run.status, 2, `refused:\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /refused: .*did not read the split snapshot \(source default, jobs count mismatch\)/,
      "the refusal names the fallback source and the loader's reason");
    assert.doesNotMatch(run.stdout, /RESULT /, "no trim result: the tool never reached a write");
    const rowsAfter = readRows(scratch.storePath);
    assert.deepEqual(rowsAfter.map(row => row.json).sort(), rowsBefore.map(row => row.json).sort(),
      "the refusal wrote no npcRuntimeState row (the economy rows are untouched)");
  } finally {
    removeScratch(scratch.parent);
  }
});

// R38 W33 Q2, the other half: the FULL write restates every flat row. One that moves outside the
// named written-at family is a state change the trim must not make, and the tool refuses. This row
// makes that bite: the production loader normalizes the stockInputWatch flat row (object entries
// only), so a stored non-record entry comes back changed by the write the trim rides.
test("Q2b a flat row the full write changes outside the written-at family is refused", { timeout: 300000 }, () => {
  const scratch = buildScratchNew({ tag: "flat-row", retention: 24 });
  try {
    seedScratchStore(scratch.newRoot, telemetryDoc(30), { orphanJobsCount: 1 });
    mutateFlatRow(scratch.newRoot);
    const run = runTool(scratch.newRoot, [scratch.storePath, "--keep", "24"]);
    assert.equal(run.status, 1, `refused (not exit 0):\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr,
      /the flat row livingEconomyStockInputWatchV2 field 'stockInputWatch' changed .*not a revision\/epoch\/written-at field/,
      "the field diff is printed and the change is refused");
    assert.doesNotMatch(run.stdout, /flat rows changed: none/, "the flat-row proof did not pass over the change");
  } finally {
    removeScratch(scratch.parent);
  }
});

// R38 via TO 00e876b0 (06:47): the tool must accept the EXACT path forms the frozen installer S7b
// passes - owner '<drive3>/EveJS <ver> with LU <yymmdd.n>' (run mode) and
// '<REHROOT>/EveJS <ver> rehearsal <sha9>' (rehearse mode, install-port-261130.sh :84) - through the real
// root computation and name check. Order 33: this row creates and reads NOTHING on drive3;
// acceptNewRoot only stats the folder. The full accepted run on a rehearsal NEW is R1-R3, which
// invokes the tool exactly as S7b does (node <NEW>/tools/... <NEW>/_local/gameStore/gamestore.sqlite
// --keep 24, cwd NEW/server).
test("R6 (R38 via TO 00e876b0) the exact installer NEW path forms compute the NEW root and pass the name check", () => {
  // The one refusal a correct form may still meet here is absence (the exact folder is not on this
  // machine); a name refusal means the form or the root is wrong.
  const assertAcceptableName = (root, kind) => {
    let verdict;
    try {
      verdict = { line: trimTool.acceptNewRoot(root) };
    } catch (error) {
      verdict = { error };
    }
    if (verdict.error) {
      assert.match(verdict.error.message, /does not exist; the trim writes only an existing accepted NEW folder/,
        `the exact ${kind} form passes the name check (only absence may refuse): ${verdict.error.message}`);
      return;
    }
    assert.match(verdict.line, new RegExp(`\\(${kind} NEW folder\\)$`));
  };

  // (a) the owner run form. Path form only: order 33 forbids creating or reading an drive3 NEW folder.
  const ownerRoot = `/srv/drive3/EveJS ${STOCK_VERSION} with LU 261130.1`;
  assert.equal(trimTool.newRootOf(`${ownerRoot}/_local/gameStore/gamestore.sqlite`), ownerRoot,
    "the owner NEW root is the folder three levels above the store, not <NEW>/_local");
  assertAcceptableName(ownerRoot, "owner");

  // (b) the rehearse form: <REHROOT>/EveJS <ver> rehearsal <sha9>. This file's fixture is one such
  // NEW and must be accepted outright; the live no-tag installer rehearsal passes the same check.
  assert.equal(trimTool.newRootOf(`${fixture.newRoot}/_local/gameStore/gamestore.sqlite`), fixture.newRoot,
    "the rehearsal NEW root is the folder three levels above the store");
  assert.match(trimTool.acceptNewRoot(fixture.newRoot), /\(rehearsal NEW folder\)$/);
  const liveRehearsal = `/srv/drive1/lu/port-${STOCK_VERSION}/rehearsal-261130.1/EveJS ${STOCK_VERSION} rehearsal 38b369432`;
  assert.equal(trimTool.newRootOf(`${liveRehearsal}/_local/gameStore/gamestore.sqlite`), liveRehearsal,
    "the exact installer rehearsal root is the NEW folder");
  assertAcceptableName(liveRehearsal, "rehearsal");
});

// TRIM (owner 5 Dec 02:42: tools must not depend on one fixed folder name). The 261130.2 rehearsal
// stopped at S7b because the names were pinned to the 261126.2 port. The EXACT 261130.2 installer forms
// (install-port-261130.sh :82 owner, :84 rehearse) pass the name check; the OLD play folder, a random
// name, a wrong-version rehearsal and paths outside the two parents stay refused by NAME (refusals are
// RefusedError = exit 2 in main(), before any write). Order 33: path forms only; a name refusal never
// stats, and an accepted form may only meet the absence refusal (one stat of a path that is not there).
// RED on 671fd9443: (a)/(b) refused by name ('261126.2' pins) and (c) the OLD folder passed the name check.
test("R8 (TRIM) generic NEW names: this stock's installer forms pass; OLD, random and outside paths refuse by name", () => {
  const { CURRENT_STOCK } = require(path.join(TREE, "tools", "xeve-port", "paths"));
  assert.equal(STOCK_VERSION, CURRENT_STOCK, "config/version.json is the version the port tools pin");
  const nameOnly = root => {
    try {
      return { line: trimTool.acceptNewRoot(root) };
    } catch (error) {
      return { error };
    }
  };
  const accepts = (root, kind) => {
    const verdict = nameOnly(root);
    if (verdict.error) {
      assert.match(verdict.error.message, /does not exist; the trim writes only an existing accepted NEW folder/,
        `${root} passes the name check (only absence may refuse): ${verdict.error.message}`);
    } else {
      assert.match(verdict.line, new RegExp(`\\(${kind} NEW folder\\)$`));
    }
  };
  const refuses = (root, pattern) => {
    const verdict = nameOnly(root);
    assert.ok(verdict.error, `${root} must be refused by name (got: ${verdict.line})`);
    assert.equal(verdict.error.constructor.name, "RefusedError", `${root}: a refusal (exit 2), not a crash`);
    assert.doesNotMatch(verdict.error.message, /does not exist/, `${root}: refused by NAME, not by absence`);
    assert.match(verdict.error.message, pattern, `${root}: ${verdict.error.message}`);
  };

  // (a) the real owner NEW folder tonight; (b) the rehearsal NEW of install sha 671fd9443.
  const ownerNew = `/srv/drive3/EveJS ${CURRENT_STOCK} with LU 261205.1`;
  assert.equal(trimTool.newRootOf(`${ownerNew}/_local/gameStore/gamestore.sqlite`), ownerNew);
  accepts(ownerNew, "owner");
  const rehearsalNew = `/srv/drive1/lu/port-${CURRENT_STOCK}/rehearsal-261205.1/EveJS ${CURRENT_STOCK} rehearsal 671fd9443`;
  assert.equal(trimTool.newRootOf(`${rehearsalNew}/_local/gameStore/gamestore.sqlite`), rehearsalNew);
  accepts(rehearsalNew, "rehearsal");

  // (c) the OLD play folder (the install's OLD, install-port-261130.sh :20) is never a target.
  refuses("/srv/drive3/EveJS 261126.2 with LU 261201.1", /not the accepted owner NEW folder name/);
  refuses("/srv/drive3/EveJS 261130.2 with LU 261205.1", /not the accepted owner NEW folder name/);
  // (d) random names: under the owner parent, and a NEW-looking name with no LU release.
  refuses("/srv/drive3/Random Folder", /not the accepted owner NEW folder name/);
  refuses(`/srv/drive3/EveJS ${CURRENT_STOCK} with LU`, /not the accepted owner NEW folder name/);
  // (e) rehearsal forms of another version (folder or parent) refuse.
  refuses(`/srv/drive1/lu/port-${CURRENT_STOCK}/rehearsal-261205.1/EveJS 261126 rehearsal 671fd9443`,
    /not the accepted rehearsal NEW folder name/);
  refuses("/srv/drive1/lu/port-261126.2/rehearsal-261205.1/EveJS 261126.2 rehearsal 671fd9443",
    /not the accepted rehearsal NEW folder name/);
  refuses("/srv/drive1/lu/port-261130.2/rehearsal-261205.1/EveJS 261130.2 rehearsal 671fd9443",
    /not the accepted rehearsal NEW folder name/);
  // (f) the right names outside the two allowed parents.
  refuses(`/srv/drive3/evejs-other/EveJS ${CURRENT_STOCK} with LU 261205.1`, /drive3 path that is not/);
  refuses(`/srv/drive1/lu/elsewhere/EveJS ${CURRENT_STOCK} rehearsal 671fd9443`, /not an accepted NEW install folder/);
  refuses(`/srv/drive1/lu/trees/EveJS ${CURRENT_STOCK} with LU 261205.1`, /not an accepted NEW install folder/);
});

// R38 07:03 + TO 30 Nov: the store the gameStore MODULE resolves (its own data-dir/../gamestore.sqlite,
// exposed as the read-only _sqliteDbPath hook) must be the CLI store by REALPATH before the read and
// again before the write - the store's open line prints the DATA dir, not the database. Any path
// under /lu/refdata* is refused first (the shared refdata is never a store). Both real paths are
// printed. RED without the check: nothing refuses the mismatch and the two call-site pins fail.
test("R7 (R38 07:03) the module's resolved store is the CLI store by realpath, before read and before write", () => {
  const dir = fs.mkdtempSync(path.join(path.resolve(scratchRoot()), "trimtool-storepath-"));
  try {
    const a = path.join(dir, "a.sqlite");
    const b = path.join(dir, "b.sqlite");
    fs.writeFileSync(a, "");
    fs.writeFileSync(b, "");
    const realA = fs.realpathSync.native(a);
    assert.equal(trimTool.assertSameStorePath(a, a), `store path CLI=${realA} module=${realA} realpath-equal`);
    assert.throws(() => trimTool.assertSameStorePath(a, b), /refusing to trim a store the module would not open/,
      "a module store that is a different file is refused");
    assert.throws(() => trimTool.assertSameStorePath(a, path.join(dir, "missing.sqlite")), /cannot be resolved/,
      "a module store that does not exist is refused");
    const sharedRefdataStore = "/srv/drive1/lu/refdata-261126.2/gameStore-data/fake.sqlite";
    assert.throws(() => trimTool.assertSameStorePath(sharedRefdataStore, sharedRefdataStore), /shared 261126\.2 refdata/,
      "a store path under the shared refdata is refused before any filesystem access");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const source = fs.readFileSync(TOOL_PATH, "utf8");
  const calls = [...source.matchAll(/assertSameStorePath\(options\.storePath, moduleStorePath\)/g)];
  assert.equal(calls.length, 2, "asserted twice: before the read and before the write");
  const readAt = source.indexOf("stateModule.readState()");
  const writeAt = source.indexOf("stateModule.writeState(state");
  const first = source.indexOf("assertSameStorePath(options.storePath, moduleStorePath)");
  const second = source.indexOf("assertSameStorePath(options.storePath, moduleStorePath)", first + 1);
  assert.ok(first > 0 && first < readAt, "the read is guarded first");
  assert.ok(second > readAt && second < writeAt, "the write is guarded too");
  assert.match(source, /store path CLI=\$\{cli\} module=\$\{module\} realpath-equal/, "both real paths are printed");
});

test("after all rows: remove the fixture scratch (exact paths this file created) and prove the shared refdata unchanged", () => {
  for (const parent of createdParents) removeScratch(parent);
  const after = snapshotTree(REFDATA_SHARED);
  const length = Math.max(after.length, REFDATA_BEFORE.length);
  let difference = null;
  for (let index = 0; index < length; index += 1) {
    if (after[index] !== REFDATA_BEFORE[index]) {
      difference = `${REFDATA_BEFORE[index] ?? "<absent>"} -> ${after[index] ?? "<absent>"}`;
      break;
    }
  }
  assert.equal(difference, null, `the shared refdata changed (file list/size/mtime; first difference: ${difference})`);
  assert.equal(after.length, REFDATA_BEFORE.length, "the shared refdata has the same entry count");
  assert.ok(true, "cleanup done and the shared refdata is unchanged");
});
