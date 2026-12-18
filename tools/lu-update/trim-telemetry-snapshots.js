#!/usr/bin/env node
"use strict";

// trim-telemetry-snapshots.js  (offline install step; R38 30 Nov 05:38 T1-T5, 05:39 (a)/(b), 05:41 S7b,
// 06:12 PLAN RULING (1)-(4))
//
// The one-time 1008 -> 24 shrink of the singleton /livingEconomyTelemetryV2 row, done OFFLINE so the
// first boot of a NEW folder never meets the ~33 MB row: at owner size the in-place typed rewrite of
// that document measures ~13-15 s (W20's Q2 row, portNpcTelemetryShrink.test.js), which no in-boot
// placement can absorb (R38 05:38: post-Recovered it is a strict FAIL, and the boot preflight is not
// helper-free either). The installer runs this at S7b - AFTER S7 (the config copy already carries the
// owner's livingEconomyTelemetryRetentionSnapshots edited to 24) and BEFORE the first start:
//
//   ( cd NEW/server && node NEW/tools/lu-update/trim-telemetry-snapshots.js \
//        NEW/_local/gameStore/gamestore.sqlite --keep 24 )
//
// ...optionally with --dry-run. The tool deliberately lives in tools/lu-update/ (outside
// tools/xeve-port) so the converter-file STOP keeps its meaning (R38 05:38 T4).
//
// PRODUCTION CODE ONLY (T1): the store is read with the economy's own loader (readState), cut with
// normalizeTelemetryState (the same function the boot load cuts with), and saved through the economy's
// own writeState -> gameStore flush -> the typed view upsert - the exact production save (Q2 path A).
// No raw SQL is issued against the typed node tables; the only direct statements are the store's own
// row reader (sqliteStore.loadRows), the lease bookkeeping and the WAL checkpoint pragma.
// NOTE the loader ALREADY cuts the in-memory array to the config retention (livingEconomyState.js:526
// normalizeState -> normalizeTelemetryState), so 'before' counts the DURABLE row's snapshots (loadRows'
// telemetry JSON), not the loaded state: a 1008-row store loads as 24 in memory and only counting the
// state would call the trim idempotent without ever writing the small row.
//
// R38 06:12 (1) ORPHAN BACKLOG: the owner store carries rows the previous sessions pruned in memory but
// never deleted (their removals never reached a delta write), and the FIRST post-boot full rewrite
// deletes them in one >150-delete FINAL. This tool clears that backlog OFFLINE through the production
// prune and a production FULL economy write:
//   - the LOADER reads entity collections by KEY PREFIX, not by a manifest list: rowGroupsFor(
//     "npcRuntimeState") declares livingEconomyJobsV2/DepositsV2/IndustryJobsV2/... (gameStore/
//     sqliteStore.js:319 and ROW_GROUPS at :126-160) and loadExistingTablePath's group branch
//     (gameStore/sqliteStore.js:2818-2828) assembles every stored row
//     `key >= '<group>\u001f' AND key < '<group> '`; a stored
//     row absent from the saved state therefore RESURRECTS at the next load. Say it loudly: an orphan
//     is not inert on disk, it comes back.
//   - so the tool loads (the orphans return into state), runs the PRODUCTION retention prune
//     (createLivingEconomyRuntime -> setRuntimeStateForTest -> setFreightAdaptersForTest getActorByID
//     reading the stored actor row -> pruneOldState with EVEJS_ECONOMY_PRUNE_BUDGET=0 so the whole
//     backlog goes in one pass), then ONE production full economy writeState: the full-rewrite compare
//     deletes every stored entity row the state no longer carries (= the orphans) and restates the
//     manifest counts at the same time. The telemetry cut rides the same write.
//
// REFUSALS (exit 2, T2): a store path that is not <NEW>/_local/gameStore/gamestore.sqlite inside an
// accepted NEW folder - '/srv/drive3/EveJS <ver> with LU <yymmdd.n>' (owner
// install) or '/srv/drive1/lu/port-<ver>/rehearsal-<yymmdd.n>[-tag]/EveJS
// <ver> rehearsal <sha9>' (rehearsal), <ver> = this tool's own config/version.json evejsVersion
// - by NAME even when the path does not exist (OLD, stock and
// non-NEW paths are never trimmed); a symlink anywhere on the store path (a link could lead the write
// out of the NEW folder); a store file open by ANY process (fuser); a set EVEJS_DATA_ROOT /
// EVEJS_GAMESTORE_DATA_DIR (the environment would point the loader at another store than the CLI
// path); a live persistence owner lease (the server must be stopped); NEW/config/xeve.json whose
// livingEconomy.livingEconomyTelemetryRetentionSnapshots is missing or != --keep (R38 05:39 (a):
// one source of truth - the production loader resolves that file for this folder); the retention
// env var set (env wins over files, so the config read would be a lie); a keep outside the schema
// clamp range (6..10080); a store that is not a complete shared-schema typed store; a snapshot array
// not ordered by sequence (the "newest 24" claim could not be proven); a CLI or module store path
// under '/srv/drive1/lu/refdata*' (the shared refdata is read-only to every port
// tree and is never a store); a CLI store whose realpath differs from the gameStore module's own
// resolved SQLite path (asserted before the read and again before the write; both real paths are
// printed).
//
// IDEMPOTENT: <= keep snapshots and no prunable orphan rows -> no write, exit 0, before == after.
// --dry-run claims the passive reader role (SQLite opens read-only, no lease) and writes nothing; it
// reports the trim AND the orphan backlog it would clear.
//
// OUTPUT (T3 + 06:12 (3)): the kept window (newest by sequence), nextSequence / lastSnapshotAtMs /
// metricBaseline unchanged, the trimmed row <= 1 MB, the orphan deletions listed by collection
// ('orphans deleted=<n>'), the MANIFEST field diff printed and asserted (only revision/epoch/written-at
// style fields move; collection counts equal the post-prune state, i.e. the previous counts minus the
// reported orphans), EVERY other npcRuntimeState row byte-identical by hash, the production loader
// validating after the write (readState throws on a torn save), the CLI and gameStore-module store
// realpaths (equal), the WAL before/after a TRUNCATE checkpoint, wall ms - and the LAST line:
//
//   RESULT before=<snapshots>/<rowBytes> after=<snapshots>/<rowBytes>
//
// The loader-prefix finding above is printed as a proof line too ('loader-read-path: KEY PREFIX ...').

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

// R38 14:34 (P6 R2): the one-time owner-size telemetry rewrite commits in ~15 s (applyMs=14924), and the
// persistence worker's sync fence waits only 5 s (gameStore/index.js SYNC_FENCE_DEADLINE_MS), so the tool's
// final flush failed with 'durable flush failed' while the batch committed later. This tool is an offline
// one-shot with no simulation loop to protect: write inline through the documented EVEJS_PERSISTENCE_WORKER=0
// path (the same one the fixture seed child uses), set before any gameStore module loads.
process.env.EVEJS_PERSISTENCE_WORKER = "0";

const DATABASE_NAME = "gamestore.sqlite";
const sqliteStore = require(path.join(REPO_ROOT, "server", "src", "gameStore", "sqliteStore"));
const rowSubsplit = require(path.join(REPO_ROOT, "server", "src", "gameStore", "rowSubsplit"));
const eventChunks = require(
  path.join(REPO_ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingEconomyEventChunks"));
const { createPrefixedDocumentRows } = require(path.join(REPO_ROOT, "server", "src", "_secondary", "prefixedDocumentRows"));
const industryHistoryRows = require(path.join(REPO_ROOT, "server", "src", "_secondary", "industryHistoryRows"));
const TABLE_NAME = "npcRuntimeState";
const RETENTION_KEY = "livingEconomyTelemetryRetentionSnapshots";
const RETENTION_ENV = "EVEJS_LIVING_ECONOMY_TELEMETRY_RETENTION_SNAPSHOTS";
const PRUNE_BUDGET_ENV = "EVEJS_ECONOMY_PRUNE_BUDGET";
const ROW_BYTES_LIMIT = 1024 * 1024;
const EXIT_REFUSED = 2;
const MANIFEST_FIELDS_THAT_MOVE = new Set([
  // Revision / epoch / written-at style fields: every economy save re-keys these by design.
  "generation", "batchToken", "snapshotUpdatedAtMs", "writtenAtMs", "completedAtMs", "countsAuthoritative",
]);

// The collections pruneOldState can delete from (the entity collections whose rows carry a
// removed*IDs mark; reprocessingRuns/miningDemands are autoDiff and are swept by the full write).
const PRUNABLE_COLLECTIONS = Object.freeze([
  "jobs", "miningDeposits", "replacementDemands", "campaignDemands",
  "industryJobs", "industryDailyTotals", "reprocessingRuns", "miningDemands", "stationTrades",
]);

class RefusedError extends Error {}
class OperationalError extends Error {}

// ── Durable row keys: the store's own answer, never a hand-built string (R38 09:20, W33) ────────
// The split writer does not reach SQLite with these paths directly: livingEconomySplitStorage.js:334-338
// wraps the gameStore first with the industry-history rows (one 'livingEconomyIndustryDailyV1:<totalID>'
// row per industry daily total) and then with the event ring's chunk rows
// ('livingEconomyEventChunkV1:<chunk>'), both through prefixedDocumentRows. What a document path
// becomes on disk is therefore the store's decision, and it has THREE classes:
//   group     - sqliteStore ROW_GROUPS names the collection: one skeleton row (the group key, {})
//               plus one '<group>\u001f<entityID>' row per entity;
//   prefixed  - the writer's prefixed-document rows give every entity a row of its own
//               ('<prefix><entityID>'), outside ROW_GROUPS;
//   whole     - everything else (livingEconomyStationTradesV2): ONE row at the collection key
//               holding the whole collection, so one entity change rewrites that whole row.
// The tool asks exactly that chain (the same factories and constants the writer uses), and then
// sqliteStore's own explodeToRows what the resulting cache document lays down. R38 09:20: the
// hand-built '<path>\u001f<id>' key is wrong for the last two classes and STOPPED the real install
// at S7b; industryDailyTotals is not a whole row either - its rows are
// 'livingEconomyIndustryDailyV1:<id>'.
const PROBE_ENTITY_ID = "__trim_durable_row_probe__";
let capturedWriterPath = null;
const probeDatabase = {
  read: () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND" }),
  write: (table, rowPath) => { capturedWriterPath = rowPath; return { success: true }; },
  remove: () => ({ success: true }),
};
const writerRowDatabase = createPrefixedDocumentRows(
  industryHistoryRows.createIndustryHistoryRows(probeDatabase, TABLE_NAME),
  TABLE_NAME,
  eventChunks.CHUNKS_PATH,
  eventChunks.CHUNK_ROW_PREFIX,
);

// The path the split writer's own row database hands to the gameStore for one document path.
function writerPathOf(documentPath) {
  capturedWriterPath = null;
  const result = writerRowDatabase.write(TABLE_NAME, documentPath, {});
  if (!result || result.success !== true || capturedWriterPath === null) {
    throw new OperationalError(`the split writer did not accept the document path ${documentPath}`);
  }
  return capturedWriterPath;
}

// The rows the gameStore makes of that cache path: getSegments splits on "/" and nests, and
// explodeToRows is the store's own document -> row map (group rows joined on ROW_KEY_SEP).
function durableRowsOfWriterPath(writerPath, leafValue) {
  const segments = String(writerPath).split("/").filter(segment => segment !== "");
  if (segments.length === 0) throw new OperationalError(`empty durable row path ${JSON.stringify(writerPath)}`);
  const document = {};
  let cursor = document;
  for (const segment of segments.slice(0, -1)) {
    const child = {};
    cursor[segment] = child;
    cursor = child;
  }
  cursor[segments[segments.length - 1]] = leafValue;
  return sqliteStore.explodeToRows(TABLE_NAME, document);
}

// One flat row (manifest, telemetry, meta, ...): the store's path lands as exactly one row.
function durableRowKeyOfPath(v2Path) {
  const keys = Object.keys(durableRowsOfWriterPath(writerPathOf(v2Path), {}));
  if (keys.length !== 1) {
    throw new OperationalError(`${v2Path} lands as ${keys.length} durable row(s) (${keys.join(", ")}); expected one`);
  }
  return keys[0];
}

const layoutCache = new Map();

// One collection's durable row class, in the store's own terms (see the block above).
function collectionLayoutOf(spec) {
  const cached = layoutCache.get(spec.stateKey);
  if (cached) return cached;
  const collectionKey = Object.keys(durableRowsOfWriterPath(writerPathOf(spec.path), {}))[0];
  if (!collectionKey) throw new OperationalError(`the store made no row key of ${spec.path}`);
  const groupByLookup = (sqliteStore.rowGroupsFor(TABLE_NAME) || []).includes(collectionKey);
  const probeRows = durableRowsOfWriterPath(
    writerPathOf(`${spec.path}/${PROBE_ENTITY_ID}`), { [PROBE_ENTITY_ID]: true });
  const probeKeys = Object.keys(probeRows);
  let layout;
  if (groupByLookup) {
    if (probeKeys.length !== 2 || probeKeys[0] !== collectionKey || JSON.stringify(probeRows[collectionKey]) !== "{}") {
      throw new OperationalError(
        `the store's row-group lookup names ${collectionKey} a ROW_GROUPS group but explodeToRows answered ` +
        `${JSON.stringify(probeKeys)}; refusing a layout this tool does not model`,
      );
    }
    // R38 W33 Q1: a rowSubsplit spec would store an entity as remainder + chunk rows this tool does
    // not name. npcRuntimeState has none today (gameStore/rowSubsplit.js SPLITS); fail closed if one appears.
    if (rowSubsplit.specFor(TABLE_NAME, collectionKey)) {
      throw new OperationalError(`rowSubsplit chunk rows under ${collectionKey} are not handled by this tool`);
    }
    layout = {
      stateKey: spec.stateKey, path: spec.path, kind: "group", collectionKey,
      rowPrefix: `${collectionKey}${sqliteStore.ROW_KEY_SEP}`,
    };
  } else {
    if (probeKeys.length !== 1) {
      throw new OperationalError(`the store made ${probeKeys.length} rows of ${spec.path}/${PROBE_ENTITY_ID}; expected one`);
    }
    const rowKey = probeKeys[0];
    if (rowKey === collectionKey) {
      if (!Object.prototype.hasOwnProperty.call(probeRows[rowKey], PROBE_ENTITY_ID)) {
        throw new OperationalError(`the whole row ${collectionKey} does not hold its collection`);
      }
      layout = { stateKey: spec.stateKey, path: spec.path, kind: "whole", collectionKey, rowPrefix: null };
    } else {
      if (!String(rowKey).endsWith(PROBE_ENTITY_ID)) {
        throw new OperationalError(`the prefixed row ${rowKey} does not end on its entity key`);
      }
      layout = {
        stateKey: spec.stateKey, path: spec.path, kind: "prefixed", collectionKey,
        rowPrefix: String(rowKey).slice(0, -PROBE_ENTITY_ID.length),
      };
    }
  }
  layoutCache.set(spec.stateKey, layout);
  return layout;
}

// The durable row key one entity of a group/prefixed collection lands as; a whole collection has
// one row for all its entities, and that row is the entity's key in the store's image.
function entityRowKeyOf(layout, entityID) {
  if (layout.kind === "whole") return layout.collectionKey;
  const keys = Object.keys(durableRowsOfWriterPath(writerPathOf(`${layout.path}/${entityID}`), {}));
  if (layout.kind === "group") {
    const entityKey = keys.find(key => key !== layout.collectionKey);
    if (!entityKey) throw new OperationalError(`the store made no entity row for ${layout.path}/${entityID}`);
    return entityKey;
  }
  if (keys.length !== 1) {
    throw new OperationalError(`the store made ${keys.length} rows of ${layout.path}/${entityID}; expected one`);
  }
  return keys[0];
}

// How many entities the DURABLE image holds of one collection (what the manifest counts): the
// entity rows of a group/prefixed collection, the keys of the whole row for a whole one.
function durableCollectionCountOf(layout, rows) {
  if (layout.kind === "whole") {
    const text = rowTextOf(rows, layout.collectionKey);
    if (text === null) return 0;
    const value = JSON.parse(text);
    return value && typeof value === "object" ? Object.keys(value).length : 0;
  }
  let count = 0;
  for (const row of rows) if (String(row.key).startsWith(layout.rowPrefix)) count += 1;
  return count;
}

// The economy's flat rows: every V2_PATHS row but the telemetry and the manifest (each has its own
// proof), plus the event ring's chunk rows.
function flatRowKeysOf(rows, v2Paths) {
  const keys = new Set();
  for (const [name, v2Path] of Object.entries(v2Paths)) {
    if (name === "manifest" || name === "telemetry") continue;
    keys.add(durableRowKeyOfPath(v2Path));
  }
  for (const row of rows) if (String(row.key).startsWith(eventChunks.CHUNK_ROW_PREFIX)) keys.add(String(row.key));
  return keys;
}

function shortenValue(text) {
  const value = String(text);
  return value.length > 120 ? `${value.slice(0, 117)}...` : value;
}

// R38 W33 Q2: the full write restates every flat row. One that moved is printed field by field and
// only the written-at / revision family the manifest rule names may move; anything else refuses.
function flatRowDiff(beforeText, afterText, rowKey) {
  if (beforeText === null || afterText === null) {
    throw new OperationalError(
      `the full write ${beforeText === null ? "created" : "removed"} the flat row ${rowKey}; the trim must not add or drop a flat row`,
    );
  }
  let before;
  let after;
  try {
    before = JSON.parse(beforeText);
  } catch (error) {
    throw new OperationalError(`the flat row ${rowKey} before the write is not JSON: ${error.message}`);
  }
  try {
    after = JSON.parse(afterText);
  } catch (error) {
    throw new OperationalError(`the flat row ${rowKey} after the write is not JSON: ${error.message}`);
  }
  const moved = [];
  const fields = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const field of fields) {
    const beforeValue = before && Object.prototype.hasOwnProperty.call(before, field) ? JSON.stringify(before[field]) : "<absent>";
    const afterValue = after && Object.prototype.hasOwnProperty.call(after, field) ? JSON.stringify(after[field]) : "<absent>";
    if (beforeValue === afterValue) continue;
    if (!MANIFEST_FIELDS_THAT_MOVE.has(field)) {
      throw new OperationalError(
        `the flat row ${rowKey} field '${field}' changed (${shortenValue(beforeValue)} -> ${shortenValue(afterValue)}) ` +
        "but it is not a revision/epoch/written-at field; the trim must not move it",
      );
    }
    moved.push(`${field} ${shortenValue(beforeValue)} -> ${shortenValue(afterValue)}`);
  }
  return moved;
}

// Owner 5 Dec 02:42: no fixed folder name. The forms are generic (installer install-port-261130.sh :82/:84)
// and the <ver> they carry must be the stock version of the tree this tool ships in (its own
// config/version.json), so the OLD play folder ('EveJS <older ver> with LU ...') stays refused by name.
const OWNER_NEW_PARENT = "/srv/drive3";
const OWNER_NEW_NAME = /^EveJS (\d{6}\.\d+) with LU \d{6}\.\d+$/;
const REHEARSAL_NEW_PARENT = /^\/srv\/drive1\/lu\/port-(\d{6}\.\d+)\/rehearsal-\d{6}(\.\d+)?(-[^/]+)?$/;
const REHEARSAL_NEW_NAME = /^EveJS (\d{6}\.\d+) rehearsal [0-9a-f]{9}$/;

function ownStockVersion() {
  const versionPath = path.join(REPO_ROOT, "config", "version.json");
  let version;
  try {
    version = JSON.parse(fs.readFileSync(versionPath, "utf8")).evejsVersion;
  } catch (error) {
    throw new RefusedError(`cannot read this tool's stock version (${versionPath}): ${error.message}`);
  }
  if (typeof version !== "string" || !/^\d{6}\.\d+$/.test(version)) {
    throw new RefusedError(`this tool's stock version in ${versionPath} is not <yymmdd.n> (got ${JSON.stringify(version)})`);
  }
  return version;
}

function usage() {
  return [
    "Usage: node tools/lu-update/trim-telemetry-snapshots.js <NEW/_local/gameStore/gamestore.sqlite> --keep <n> [--dry-run]",
    "",
    "One-time offline trim of the living economy telemetry history to the retention the NEW",
    "folder's config already pins, plus the offline clear of the economy orphan backlog (rows",
    "pruned in memory by older sessions but never deleted on disk), through one production",
    "full economy write. Run it with the servers stopped, after the install step that sets",
    "livingEconomyTelemetryRetentionSnapshots in NEW/config/xeve.json (the tool refuses if that",
    "value differs from --keep). Idempotent: a trimmed store with no orphans needs no write.",
    "",
    "Options:",
    "  --keep <n>   Snapshots to keep (the config's retention value; 6..10080).",
    "  --dry-run    Report the trim and the orphans it would clear; opens read-only, writes nothing.",
    "  --help       Show this message.",
    "",
  ].join("\n");
}

function parseArguments(argv) {
  const options = { storePath: null, keep: null, dryRun: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--dry-run") {
      options.dryRun = true;
    } else if (argument === "--keep") {
      const value = argv[++index];
      const keep = Number(value);
      if (!Number.isInteger(keep) || keep < 6 || keep > 10080) {
        throw new RefusedError(`--keep must be an integer in the schema clamp range 6..10080 (got ${JSON.stringify(value)})`);
      }
      options.keep = keep;
    } else if (argument.startsWith("--")) {
      throw new RefusedError(`Unknown argument: ${argument}`);
    } else if (options.storePath === null) {
      options.storePath = path.resolve(argument);
    } else {
      throw new RefusedError(`Unexpected extra argument: ${argument}`);
    }
  }
  if (!options.help) {
    if (options.storePath === null) throw new RefusedError("a store path is required");
    if (options.keep === null) throw new RefusedError("--keep is required");
    if (path.basename(options.storePath) !== DATABASE_NAME) {
      throw new RefusedError(`the store file must be ${DATABASE_NAME} (got ${path.basename(options.storePath)})`);
    }
  }
  return options;
}

// R38 (via TO 00e876b0, 06:47): the root is three levels above the store FILE and the store must be
// exactly <NEW>/_local/gameStore/gamestore.sqlite - both asserted here, before any name check, so a
// path outside the chain can never be trimmed. Two levels named <NEW>/_local, which no accepted form
// allows, and the installer's real S7b call was refused for it (gate wslot-p6rows3 30 Nov 06:45).
function newRootOf(storePath) {
  const store = path.resolve(storePath);
  const root = path.resolve(store, "..", "..", "..");
  if (store !== path.join(root, "_local", "gameStore", DATABASE_NAME)) {
    throw new RefusedError(`the store must live at <NEW>/_local/gameStore/${DATABASE_NAME} (got ${store})`);
  }
  return root;
}

// T2. The NAME is checked before existence on purpose: an OLD or stock path must be refused by what
// it is, not by whether this machine happens to have it.
function acceptNewRoot(root) {
  const parent = path.dirname(root);
  const name = path.basename(root);
  const ver = ownStockVersion();
  const ownerName = OWNER_NEW_NAME.exec(name);
  const rehearsalParent = REHEARSAL_NEW_PARENT.exec(parent);
  const rehearsalName = REHEARSAL_NEW_NAME.exec(name);
  const ownerForm = parent === OWNER_NEW_PARENT && Boolean(ownerName) && ownerName[1] === ver;
  const rehearsalForm = Boolean(rehearsalParent) && rehearsalParent[1] === ver && Boolean(rehearsalName) && rehearsalName[1] === ver;
  if (!ownerForm && !rehearsalForm) {
    if (parent === OWNER_NEW_PARENT) {
      throw new RefusedError(
        `${root} is not the accepted owner NEW folder name ('${OWNER_NEW_PARENT}/EveJS ${ver} with LU <yymmdd.n>'); ` +
        "OLD, stock and non-NEW paths are never trimmed",
      );
    }
    if (REHEARSAL_NEW_PARENT.test(parent)) {
      throw new RefusedError(
        `${root} is not the accepted rehearsal NEW folder name ('.../port-${ver}/rehearsal-<yymmdd.n>[-tag]/EveJS ${ver} rehearsal <sha9>')`,
      );
    }
    if (/^\/srv\/drive3(\/|$)/.test(root)) {
      throw new RefusedError(
        `${root} is an drive3 path that is not '${OWNER_NEW_PARENT}/EveJS ${ver} with LU <yymmdd.n>'; ` +
        "never trim an OLD, stock or other drive3 folder",
      );
    }
    throw new RefusedError(
      `${root} is not an accepted NEW install folder ` +
      `('${OWNER_NEW_PARENT}/EveJS ${ver} with LU <yymmdd.n>' or a rehearsal 'EveJS ${ver} rehearsal <sha9>'); ` +
      "OLD, stock and non-NEW paths are never trimmed",
    );
  }
  if (fs.existsSync(root) === false) {
    throw new RefusedError(`${root} does not exist; the trim writes only an existing accepted NEW folder`);
  }
  return `${root} (${ownerForm ? "owner" : "rehearsal"} NEW folder)`;
}

// T2 "symlinks out": every component of the store path must be what it claims, so a link cannot lead
// the write out of the NEW folder. lstat (not stat) is the whole check: it sees the link, not its target.
function refuseSymlinkedPath(storePath, root) {
  const components = [root, "_local", "gameStore", DATABASE_NAME];
  let walked = root;
  if (fs.lstatSync(root).isSymbolicLink()) {
    throw new RefusedError(`${root} is a symbolic link; the trim only writes a real NEW folder`);
  }
  for (let index = 1; index < components.length; index += 1) {
    walked = path.join(walked, components[index]);
    let stat;
    try {
      stat = fs.lstatSync(walked);
    } catch (error) {
      throw new RefusedError(`cannot read ${walked}: ${error.message}`);
    }
    if (stat.isSymbolicLink()) {
      throw new RefusedError(`${walked} is a symbolic link; a symlink on the store path could lead outside the NEW folder`);
    }
    if (index < components.length - 1 && !stat.isDirectory()) {
      throw new RefusedError(`${walked} is not a directory`);
    }
    if (index === components.length - 1 && !stat.isFile()) {
      throw new RefusedError(`${walked} is not the store file`);
    }
  }
  const resolved = path.resolve(storePath);
  if (resolved !== path.join(root, "_local", "gameStore", DATABASE_NAME)) {
    throw new RefusedError(`the store must live at <NEW>/_local/gameStore/${DATABASE_NAME} (got ${resolved})`);
  }
}

// R38 07:03 + TO 30 Nov: the store the gameStore MODULE resolves must be the CLI store by REALPATH.
// The module derives its own SQLite path from its data dir (data -> .. -> gamestore.sqlite) and its
// open path would RE-INIT sqliteStore to that path on first use, so the lexical productionRoot check
// above is not the whole answer. Any path under the shared 261126.2 refdata is refused first (that
// share is read-only to every port tree; the fixture's own store must never resolve into it).
// Called before the read (and the lease) and again before the write; both real paths are printed.
const REFDATA_SHARE = /^\/srv\/drive1\/lu\/refdata(-[^/]*)?(\/|$)/;

function refuseRefdataShare(candidate, label) {
  if (REFDATA_SHARE.test(candidate)) {
    throw new RefusedError(
      `${label} ${candidate} is under the shared 261126.2 refdata; the refdata is read-only to every ` +
      "port tree and is never a store - refusing to trim it",
    );
  }
}

function assertSameStorePath(cliStore, moduleStore) {
  const cliPath = path.resolve(cliStore);
  const modulePath = path.resolve(moduleStore);
  refuseRefdataShare(cliPath, "the CLI store");
  refuseRefdataShare(modulePath, "the gameStore module's store path");
  let cli;
  let module;
  try {
    cli = fs.realpathSync.native(cliPath);
  } catch (error) {
    throw new RefusedError(`the CLI store ${cliStore} cannot be resolved (${error.message}); refusing to trim blind`);
  }
  try {
    module = fs.realpathSync.native(modulePath);
  } catch (error) {
    throw new RefusedError(
      `the gameStore module's store path ${moduleStore} cannot be resolved (${error.message}); ` +
      "refusing to trim a store the module would not open",
    );
  }
  refuseRefdataShare(cli, "the CLI store realpath");
  refuseRefdataShare(module, "the gameStore module's store realpath");
  if (cli !== module) {
    throw new RefusedError(
      `the CLI store is ${cli} but the gameStore module resolves ${module}; ` +
      "refusing to trim a store the module would not open",
    );
  }
  return `store path CLI=${cli} module=${module} realpath-equal`;
}

// T2 "a store open by any process": fuser reports any process holding the file (or its WAL/SHM
// sidecars) open, running or idle. Exit 0 means somebody has it; the trim refuses.
function refuseStoreInUse(storePath) {
  const targets = [storePath, `${storePath}-wal`, `${storePath}-shm`].filter(target => fs.existsSync(target));
  const fuser = spawnSync("fuser", ["-s", ...targets], { stdio: "ignore" });
  if (fuser.error) {
    throw new RefusedError(`cannot check whether the store is in use (fuser unavailable: ${fuser.error.message}); refusing to write blind`);
  }
  if (fuser.status === 0) {
    throw new RefusedError(
      `${storePath} is open in another process; stop the game server and the market server and run the trim again`,
    );
  }
}

// R38 05:39 (a): --keep must equal the retention the production loader resolves for THIS folder,
// which after the installer's S7 is NEW/config/xeve.json. The env var wins over files, so a set one
// voids the comparison outright.
function readFolderRetention(root, keep) {
  if (process.env[RETENTION_ENV] !== undefined) {
    throw new RefusedError(
      `${RETENTION_ENV} is set (${process.env[RETENTION_ENV]}); the environment overrides every file, so the config read would not be the retention the loader resolves`,
    );
  }
  const configPath = path.join(root, "config", "xeve.json");
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new RefusedError(`cannot read the NEW folder's config (${configPath}): ${error.message}`);
  }
  // The file is sectioned like the shipped config (the real NEW folder's line 28 sits under
  // "livingEconomy"): the key is not a top-level entry, and reading it top-level would refuse
  // every real install the tool exists for.
  const livingSection = parsed && parsed.livingEconomy;
  const value = livingSection && typeof livingSection === "object" ? livingSection[RETENTION_KEY] : undefined;
  if (!Number.isInteger(value) || value !== keep) {
    throw new RefusedError(
      `${configPath} ${RETENTION_KEY} is ${JSON.stringify(value)}, not --keep ${keep}; ` +
      "the trim and the config the server will load must agree (one source of truth)",
    );
  }
  return value;
}

function sha256OfRows(rows, excludedKeys) {
  const hash = crypto.createHash("sha256");
  let count = 0;
  for (const row of rows) {
    if (excludedKeys.has(row.key)) continue;
    hash.update(`${row.key}\u001f${row.json}\n`);
    count += 1;
  }
  return { count, sha256: hash.digest("hex") };
}

function rowTextOf(rows, key) {
  const row = rows.find(candidate => candidate.key === key);
  return row ? row.json : null;
}

function rowsByKey(rows) {
  return new Map(rows.map(row => [row.key, row.json]));
}

function fileBytes(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (_) {
    return 0;
  }
}

function sequencesOf(snapshots) {
  return (Array.isArray(snapshots) ? snapshots : []).map(snapshot => Number(snapshot && snapshot.sequence)).map(value => (Number.isFinite(value) ? value : -1));
}

function assertMonotoneSequences(telemetry) {
  const sequences = sequencesOf(telemetry.snapshots || []);
  for (let index = 1; index < sequences.length; index += 1) {
    if (sequences[index] < sequences[index - 1]) {
      throw new RefusedError(
        `the stored snapshot array is not ordered by sequence (${sequences[index - 1]} > ${sequences[index]} at ${index}); ` +
        "the trim keeps the newest tail and cannot prove what 'newest' means on a disordered array",
      );
    }
  }
}

function metricBaselineShape(telemetry) {
  const baseline = telemetry && telemetry.metricBaseline;
  return baseline && typeof baseline === "object" ? JSON.stringify(baseline) : String(baseline);
}

function unchangedFieldsLine(before, after) {
  return `unchanged nextSequence=${after.nextSequence} lastSnapshotAtMs=${after.lastSnapshotAtMs} metricBaselineBytes=${metricBaselineShape(after).length}` +
    (before.nextSequence === after.nextSequence && before.lastSnapshotAtMs === after.lastSnapshotAtMs &&
      metricBaselineShape(before) === metricBaselineShape(after)
      ? ""
      : "  !!! MOVED (the trim must not touch these)");
}

function readCollection(state, spec) {
  if (!spec) return {};
  if (Array.isArray(spec.containerPath)) {
    // Nested container (state.factionMarkets.tradeWars.campaigns): splitStorage's containerPath.
    const container = spec.containerPath.reduce(
      (current, key) => (current && typeof current === "object" ? current[key] : undefined), state);
    return container && typeof container === "object" && container[spec.containerKey] &&
      typeof container[spec.containerKey] === "object" ? container[spec.containerKey] : {};
  }
  if (spec.container) {
    const container = state && state[spec.container];
    return container && typeof container === "object" && container[spec.containerKey] &&
      typeof container[spec.containerKey] === "object" ? container[spec.containerKey] : {};
  }
  const collection = state && state[spec.stateKey];
  return collection && typeof collection === "object" ? collection : {};
}

// Snapshot the prunable collections before the production prune runs, so the exact removed and
// rewritten (tombstoned) entities can be named after it. Byte strings keep the memory bounded.
function snapshotCollections(state, specs) {
  const snapshot = new Map();
  for (const spec of specs) {
    const collection = readCollection(state, spec);
    const records = new Map();
    for (const entityID of Object.keys(collection)) {
      records.set(entityID, JSON.stringify(collection[entityID]));
    }
    snapshot.set(spec.stateKey, records);
  }
  return snapshot;
}

// The prune's intent, named in the store's own row keys. A group/prefixed entity is a row of its
// own (deleted or rewritten); a whole collection is ONE row whose content change is excluded from
// the byte hash and whose orphan is reported by entity ID (R38 W33 Q1).
function diffCollections(state, specs, before) {
  const removed = [];
  const rewritten = [];
  const wholeRows = [];
  const byCollection = {};
  let total = 0;
  for (const spec of specs) {
    const layout = collectionLayoutOf(spec);
    const collection = readCollection(state, spec);
    const records = before.get(spec.stateKey) || new Map();
    const gone = [];
    let wholeChanged = false;
    for (const entityID of records.keys()) {
      if (!Object.prototype.hasOwnProperty.call(collection, entityID)) {
        gone.push(entityID);
        if (layout.kind === "whole") wholeChanged = true;
        else removed.push(entityRowKeyOf(layout, entityID));
      }
    }
    for (const entityID of Object.keys(collection)) {
      const text = JSON.stringify(collection[entityID]);
      if (records.has(entityID) && records.get(entityID) !== text) {
        if (layout.kind === "whole") wholeChanged = true;
        else rewritten.push(entityRowKeyOf(layout, entityID));
      }
    }
    if (layout.kind === "whole" && wholeChanged) {
      rewritten.push(layout.collectionKey);
      wholeRows.push(layout.collectionKey);
    }
    if (gone.length > 0) {
      byCollection[spec.stateKey] = gone.length;
      total += gone.length;
    }
  }
  return { removed, rewritten, wholeRows, byCollection, total };
}

// Every live entity the write must have carried (R38 W33 Q1): a group/prefixed collection is
// compared row by row under the store's own key; a whole collection is compared as ONE parsed row
// against the whole state collection. The skeleton row is the store's marker that a group exists,
// not an entity, so it is not an entity check.
function assertLiveCollections(state, rows, specs) {
  const stored = new Map(rows.map(row => [row.key, JSON.parse(row.json)]));
  const wholeRows = [];
  for (const spec of specs) {
    const layout = collectionLayoutOf(spec);
    const collection = readCollection(state, spec);
    if (layout.kind === "whole") {
      const storedRow = stored.get(layout.collectionKey);
      if (storedRow === undefined) {
        if (Object.keys(collection).length > 0) {
          throw new OperationalError(`the write dropped the live ${spec.stateKey} whole row: ${layout.collectionKey}`);
        }
        continue;
      }
      if (JSON.stringify(storedRow) !== JSON.stringify(collection)) {
        throw new OperationalError(`the write changed the live ${spec.stateKey} whole row: ${layout.collectionKey}`);
      }
      wholeRows.push(layout.collectionKey);
      continue;
    }
    for (const entityID of Object.keys(collection)) {
      const rowKey = entityRowKeyOf(layout, entityID);
      if (!stored.has(rowKey)) throw new OperationalError(`the write dropped a live ${spec.stateKey} row: ${rowKey}`);
      if (JSON.stringify(stored.get(rowKey)) !== JSON.stringify(collection[entityID])) {
        throw new OperationalError(`the write changed a live ${spec.stateKey} row: ${rowKey}`);
      }
    }
  }
  return wholeRows;
}

// The production prune, unpaced, over the loaded state. It mutates the state in place exactly as the
// running economy would (removing stale rows, replacing delivered deposits with tombstones).
async function clearOrphanBacklog(state, modules) {
  const { livingEconomyRuntime, livingUniverseState } = modules;
  const runtime = livingEconomyRuntime.createLivingEconomyRuntime();
  const universePaths = livingUniverseState && livingUniverseState.V2_PATHS;
  const actorPath = universePaths && universePaths.actors;
  // replacementDemands.waiting(demand, actor) needs the pilot: the stored actor row is the production
  // record (its cold fields are skills/fits/route, none of the handout fields). A missing row reads as
  // 'not waiting', which is what the runtime sees for an absent actor too.
  const getActorByID = actorID => {
    if (!actorPath || actorID === undefined || actorID === null) return null;
    try {
      const result = modules.database.read(TABLE_NAME, `${actorPath}/${actorID}`);
      return result && result.success === true && result.data ? result.data : null;
    } catch (_) {
      return null;
    }
  };
  runtime._testing.setRuntimeStateForTest(state);
  runtime._testing.setFreightAdaptersForTest({ getActorByID });
  // industry.pruneHistory's ensure() raises industryHistory.onlineMs to the stock ledger's online clock
  // (a written-at style field that advances between the last economy save and shutdown). Persisting that
  // bump would be an unnamed row change in the byte-identity proof; the game bumps it again on its own
  // pulse, so the tool restores it and writes only the prune's actual deletions/tombstones.
  const industryHistoryBefore = state.industryHistory === undefined
    ? undefined : JSON.parse(JSON.stringify(state.industryHistory));
  const previousBudget = process.env[PRUNE_BUDGET_ENV];
  process.env[PRUNE_BUDGET_ENV] = "0";       // 0 = unlimited: the whole backlog in this offline pass
  try {
    await runtime._testing.pruneOldState(Date.now());
  } finally {
    if (previousBudget === undefined) delete process.env[PRUNE_BUDGET_ENV];
    else process.env[PRUNE_BUDGET_ENV] = previousBudget;
    if (industryHistoryBefore === undefined) delete state.industryHistory;
    else state.industryHistory = industryHistoryBefore;
  }
  return runtime;
}

// R38 06:12 (3): the manifest is excluded from the byte-identity hash only with a printed field diff
// that moves only revision/epoch/written-at style fields; collection counts are identical except the
// orphans this write deleted (the full rewrite restates them from the post-prune state, so every count
// is checked against the DURABLE image - what the writer's own row reads count - and against the
// previous count minus the reported deletions; W33: the event ring's chunk collection is not in the
// loaded state, so counting the state there would be a false zero).
function manifestDiff(beforeText, afterText, specs, removedByCollection, durableCounts) {
  let before = null;
  let after = null;
  try { before = beforeText ? JSON.parse(beforeText) : null; } catch (error) {
    throw new OperationalError(`the manifest row before the write is not JSON: ${error.message}`);
  }
  try { after = afterText ? JSON.parse(afterText) : null; } catch (error) {
    throw new OperationalError(`the manifest row after the write is not JSON: ${error.message}`);
  }
  if (!after || after.status !== "complete") throw new OperationalError("the write did not leave a complete manifest");
  const moved = [];
  const unchanged = [];
  const countLines = [];
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const key of keys) {
    if (key.endsWith("Count")) continue;    // collection counts: checked against the post-prune state below
    const beforeTextValue = before && Object.prototype.hasOwnProperty.call(before, key) ? JSON.stringify(before[key]) : "<absent>";
    const afterTextValue = Object.prototype.hasOwnProperty.call(after, key) ? JSON.stringify(after[key]) : "<absent>";
    if (beforeTextValue === afterTextValue) {
      if (key === "storageSchemaVersion" || key === "rowSplitRevision" || key === "status") unchanged.push(`${key}=${afterTextValue}`);
      continue;
    }
    if (!MANIFEST_FIELDS_THAT_MOVE.has(key)) {
      throw new OperationalError(
        `the manifest field '${key}' changed (${beforeTextValue} -> ${afterTextValue}) but it is not a revision/epoch/written-at field; the trim must not move it`,
      );
    }
    moved.push(`${key} ${beforeTextValue} -> ${afterTextValue}`);
  }
  for (const spec of specs) {
    const expectedCount = durableCounts.get(spec.stateKey);
    const afterCount = after[spec.countField];
    if (!Number.isSafeInteger(afterCount) || afterCount !== expectedCount) {
      throw new OperationalError(
        `the manifest ${spec.countField} is ${JSON.stringify(afterCount)}, not the durable image's ${expectedCount}`,
      );
    }
    const beforeCount = before && Object.prototype.hasOwnProperty.call(before, spec.countField) ? before[spec.countField] : null;
    const removed = removedByCollection[spec.stateKey] || 0;
    if (beforeCount !== null && (!Number.isSafeInteger(beforeCount) || beforeCount - removed !== afterCount)) {
      throw new OperationalError(
        `the manifest ${spec.countField} moved ${beforeCount} -> ${afterCount}, not by the ${removed} reported orphan(s) of ${spec.stateKey}`,
      );
    }
    if (beforeCount === null || beforeCount !== afterCount) {
      countLines.push(`${spec.countField} ${beforeCount === null ? "absent" : beforeCount} -> ${afterCount}` +
        (removed > 0 ? ` (-${removed})` : ""));
    }
  }
  return { moved, unchanged, countLines };
}

async function trimTelemetrySnapshots(options) {
  const root = newRootOf(options.storePath);
  const rootLine = acceptNewRoot(root);
  refuseSymlinkedPath(options.storePath, root);
  refuseStoreInUse(options.storePath);
  readFolderRetention(root, options.keep);

  // T1: the production loader's own store resolution must name this exact folder. Anything else means
  // the tool would trim a different store than the server boots from (EVEJS_DATA_ROOT /
  // EVEJS_GAMESTORE_DATA_DIR redirect it); a same-folder redirect resolves equal and is harmless.
  let productionRoot;
  try {
    const storeRoot = require(path.join(REPO_ROOT, "server", "src", "gameStore", "storeRoot"));
    productionRoot = path.resolve(storeRoot.resolveStoreRoot());
  } catch (error) {
    throw new RefusedError(`the production loader's store root cannot be resolved (${error.message}); refusing to trim blind`);
  }
  const cliRoot = path.resolve(root, "_local", "gameStore");
  if (productionRoot !== cliRoot) {
    throw new RefusedError(
      `the production loader resolves the store at ${productionRoot}, not the CLI folder ${cliRoot}; refusing to trim a store the server would not load`,
    );
  }

  // The role must be picked before anything requires gameStore: maintenance for a write (it takes the
  // persistence owner lease and refuses while a live one exists), reader for --dry-run (SQLite opens
  // read-only and no lease is taken, so a dry run is safe while the server runs).
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = options.dryRun ? "reader" : "maintenance";

  // PR #696: init() itself now refuses a writer while a live maintenance/exclusive owner lease exists
  // (assertNoExclusiveOwnerAtStartup). Same exit-2 refusal as the requires and the acquire below.
  try {
    sqliteStore.init(options.storePath, { readOnly: options.dryRun === true });
  } catch (error) {
    if (String(error.code || "").startsWith("PERSISTENCE_OWNER")) {
      throw new RefusedError(`the store is in use by a live persistence lease (${error.message}); stop the server and run the trim again`);
    }
    throw error;
  }
  const database = require(path.join(REPO_ROOT, "server", "src", "gameStore"));
  const { V2_PATHS, COLLECTION_SPECS, TELEMETRY_KEYS } = require(
    path.join(REPO_ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingEconomySplitStorage"));
  const stateModule = require(
    path.join(REPO_ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingEconomyState"));
  const { normalizeTelemetryState } = require(
    path.join(REPO_ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingEconomyTelemetry"));
  // W92 (W74 probe): the runtime module below reads the store at module load - dogma tables through
  // fittedShipProfile -> liveFittingState - and that read takes the persistence owner through
  // ensureSqliteReady BEFORE the guarded lease check further down. With a live maintenance lease the
  // raw PERSISTENCE_OWNER* error surfaced from this require as an uncaught stack (exit 1); it must be
  // the same exit-2 refusal the explicit acquire below answers, so the tool fails closed in the words
  // the installer reads.
  let livingEconomyRuntime;
  try {
    livingEconomyRuntime = require(
      path.join(REPO_ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingEconomyRuntime"));
  } catch (error) {
    if (String(error.code || "").startsWith("PERSISTENCE_OWNER")) {
      throw new RefusedError(`the store is in use by a live persistence lease (${error.message}); stop the server and run the trim again`);
    }
    throw error;
  }
  const modules = {
    database,
    stateModule,
    livingEconomyRuntime,
    livingUniverseState: require(
      path.join(REPO_ROOT, "server", "src", "space", "npc", "ambientTraffic", "livingUniverseState")),
  };
  const openedPath = path.resolve(sqliteStore.getDatabasePath());
  if (openedPath !== path.resolve(options.storePath)) {
    throw new RefusedError(`the store opened at ${openedPath}, not the CLI path ${options.storePath}`);
  }
  // R38 07:03: the gameStore MODULE's own resolved store (the internal read-only _sqliteDbPath hook,
  // the same class as the _testing setters) must be the CLI store by realpath - checked before the
  // lease/read and again before the write, printed on success.
  if (typeof database._sqliteDbPath !== "string" || database._sqliteDbPath === "") {
    throw new RefusedError("the gameStore module exposes no resolved SQLite path (_sqliteDbPath); refusing to trim blind");
  }
  const moduleStorePath = path.resolve(database._sqliteDbPath);
  const storePathProof = assertSameStorePath(options.storePath, moduleStorePath);

  let leaseTaken = false;
  const startedAt = Date.now();
  let beforeCount = 0;
  let beforeBytes = 0;
  let afterCount = 0;
  let afterBytes = 0;
  let removed = [];
  let rewritten = [];
  const lines = [
    `TRIM-TELEMETRY ${options.storePath}`,
    `root ${rootLine}`,
    `keep ${options.keep} (${RETENTION_KEY} in ${path.join(root, "config", "xeve.json")} = ${options.keep})`,
    "loader-read-path: KEY PREFIX, not a manifest list (gameStore/sqliteStore.js:319 rowGroupsFor + ROW_GROUPS.npcRuntimeState :126-160; loadExistingTablePath :2818-2828 " +
      "reads every 'key >= <group>\\u001f AND key < <group> ' row) -> a stored row absent from the saved state RESURRECTS at load; the orphan backlog is deleted from the durable rows below",
    storePathProof,
  ];
  try {
    if (!sqliteStore.isSharedSchemaTable(TABLE_NAME)) {
      throw new RefusedError(`${options.storePath} is not a shared-schema typed store; the trim only runs on the NEW folder's converted store`);
    }
    if (!options.dryRun) {
      try {
        database.acquirePersistenceOwnerLease({ recover: false });
        leaseTaken = true;
      } catch (error) {
        if (String(error.code || "").startsWith("PERSISTENCE_OWNER")) {
          throw new RefusedError(`the store is in use by a live persistence lease (${error.message}); stop the server and run the trim again`);
        }
        throw error;
      }
    }

    // loadRows manufactures the table when missing (a mutation); the read-only dry-run uses the
    // passive reader (missing durable schema fails loudly there, which is what a converted store must pass).
    const loadAllRows = options.dryRun ? sqliteStore.loadExistingRows : sqliteStore.loadRows;
    const rowsBefore = loadAllRows(TABLE_NAME);
    const manifestBeforeKey = durableRowKeyOfPath(V2_PATHS.manifest);
    const manifestBeforeText = rowTextOf(rowsBefore, manifestBeforeKey);
    if (!manifestBeforeText) {
      throw new RefusedError(`${options.storePath} has no ${manifestBeforeKey} row; it is not a converted NEW store`);
    }
    const manifestBefore = JSON.parse(manifestBeforeText);
    if (manifestBefore.status !== "complete") {
      throw new RefusedError(`${manifestBeforeKey} is '${manifestBefore.status}', not complete; the store was left mid-write - restore the backup and re-run the install`);
    }

    // The production loader. It throws LIVING_ECONOMY_ROW_SPLIT_TORN on a torn save, which is the
    // loader-validation refusal: the trim never writes over a store it cannot read cleanly.
    const state = stateModule.readState();
    // FAIL CLOSED on a fallback: an invalid split snapshot (for example a count mismatch) makes readState
    // answer with the legacy blob or defaults, and a full write of THAT state over the real rows would
    // destroy the economy. Only a v2 split read may be written.
    const persistence = typeof stateModule.getPersistenceStatus === "function" ? stateModule.getPersistenceStatus() : null;
    if (!persistence || persistence.source !== "v2") {
      throw new RefusedError(
        `the production loader did not read the split snapshot (source ${persistence && persistence.source || "unknown"}` +
        `${persistence && persistence.lastError ? `, ${persistence.lastError}` : ""}); refusing to write over rows it could not load`,
      );
    }
    // R38 W33: every collection's durable class comes from the store (row-group lookup, the writer's
    // prefixed-document rows, explodeToRows), never from an assumption that everything is row-split.
    // Print it so the install log names the layout the trim proved against.
    const classSummary = { group: 0, prefixed: [], whole: [] };
    for (const spec of COLLECTION_SPECS) {
      const layout = collectionLayoutOf(spec);
      if (layout.kind === "group") classSummary.group += 1;
      else classSummary[layout.kind].push(layout.stateKey);
    }
    lines.push(
      `row classes: group=${classSummary.group} prefixed=${classSummary.prefixed.join(",") || "none"} ` +
      `whole=${classSummary.whole.join(",") || "none"}`,
    );
    const telemetryBeforeKey = durableRowKeyOfPath(V2_PATHS.telemetry);
    // The split storage's telemetry FLAT ROW is { storageSchemaVersion, telemetry: <doc> } (FLAT_ROWS
    // telemetry entry -> buildKeyedRow in gameStore/splitStorage.js): the loader's assembleState reads
    // raw.telemetry = stored[TELEMETRY_KEYS[0]], so that key, not the row itself, is the document the
    // first boot would load. A row that does not carry it is a layout the loader would read as
    // defaults; trimming it would write the defaults over the history.
    const telemetryDocKey = TELEMETRY_KEYS[0];
    if (!state.telemetry || typeof state.telemetry !== "object" || !Array.isArray(state.telemetry.snapshots)) {
      throw new RefusedError(`the store holds no ${telemetryBeforeKey} document to trim`);
    }
    // The DURABLE row, not the loaded state: the loader's own normalizeTelemetryState already cuts the
    // in-memory array to the config retention, so counting the state would read 24 on a 1008-row store
    // and call the trim idempotent with nothing written. The stored row is what the first boot must not
    // meet, and it is what 'before' reports.
    const beforeText = rowTextOf(rowsBefore, telemetryBeforeKey);
    if (beforeText === null) throw new OperationalError("the telemetry row is missing from the durable image");
    beforeBytes = beforeText.length;
    const storedRow = JSON.parse(beforeText);
    const storedDoc = storedRow && typeof storedRow === "object" && !Array.isArray(storedRow)
      ? storedRow[telemetryDocKey] : null;
    if (!storedDoc || typeof storedDoc !== "object" || Array.isArray(storedDoc) || !Array.isArray(storedDoc.snapshots)) {
      const fields = storedRow && typeof storedRow === "object" ? Object.keys(storedRow).join(", ") || "none" : typeof storedRow;
      throw new RefusedError(
        `the stored ${telemetryBeforeKey} row does not carry the store's '${telemetryDocKey}' document ` +
        `(row fields: ${fields}); the production loader would read defaults from it - refusing to trim`,
      );
    }
    assertMonotoneSequences(storedDoc);
    beforeCount = storedDoc.snapshots.length;

    // R38 06:12: clear the orphan backlog through the production prune, then one full economy write.
    const prunableSpecs = COLLECTION_SPECS.filter(spec => PRUNABLE_COLLECTIONS.includes(spec.stateKey));
    const snapshotBeforePrune = snapshotCollections(state, prunableSpecs);
    await clearOrphanBacklog(state, modules);
    const diff = diffCollections(state, prunableSpecs, snapshotBeforePrune);
    removed = diff.removed;
    rewritten = diff.rewritten;

    const cut = normalizeTelemetryState(state.telemetry);
    if (cut.retentionSnapshots !== options.keep) {
      throw new RefusedError(
        `normalizeTelemetryState resolved retention ${cut.retentionSnapshots}, not --keep ${options.keep}; ` +
        "the config or a clamp disagrees with the requested trim",
      );
    }
    // The loader's normalized window must be exactly the stored newest --keep (nothing else is proven).
    const storedSequences = sequencesOf(storedDoc.snapshots);
    const expectedKept = storedSequences.slice(-options.keep);
    const keptSequences = sequencesOf(cut.snapshots);
    if (cut.snapshots.length !== Math.min(beforeCount, options.keep) ||
        JSON.stringify(keptSequences) !== JSON.stringify(expectedKept)) {
      throw new OperationalError(
        `the loader's normalized window (${cut.snapshots.length} snapshots, ${keptSequences[0] ?? "none"}..) is not the stored newest ${options.keep} (${expectedKept[0] ?? "none"}..)`,
      );
    }
    lines.push(`before snapshots=${beforeCount} rowBytes=${beforeText.length} walBytes=${fileBytes(`${options.storePath}-wal`)}`);
    lines.push(`orphans to delete=${diff.total}` + (diff.total > 0 ? ` by collection: ${Object.entries(diff.byCollection).map(([name, count]) => `${name}=${count}`).join(", ")}` : " (none)") +
      (rewritten.length > 0 ? `; tombstone rewrites=${rewritten.length}` : ""));
    lines.push(`kept newest ${cut.snapshots.length} by sequence: first=${keptSequences[0] ?? "none"} last=${keptSequences[keptSequences.length - 1] ?? "none"}`);

    if (beforeCount <= options.keep && diff.total === 0 && rewritten.length === 0) {
      // Idempotent: within the keep and no orphan backlog, so no write at all.
      lines.push(unchangedFieldsLine(storedDoc, storedDoc));
      lines.push(`after snapshots=${beforeCount} rowBytes=${beforeText.length} (idempotent: <= keep ${options.keep} and no orphans, nothing written)`);
      lines.push("loader readState OK (no TORN); no npcRuntimeState write (the lease bookkeeping only), no trim checkpoint");
      lines.push(`wall ${Date.now() - startedAt}ms`);
      lines.push(`RESULT before=${beforeCount}/${beforeText.length} after=${beforeCount}/${beforeText.length}`);
      return { exitCode: 0, lines };
    }

    if (options.dryRun) {
      const projectedBytes = JSON.stringify(cut).length;
      lines.push(unchangedFieldsLine(storedDoc, cut));
      lines.push(`after snapshots=${cut.snapshots.length} rowBytes=${projectedBytes} projected; DRY-RUN: nothing written, the database was open read-only`);
      lines.push("loader readState OK (no TORN)");
      lines.push(`wall ${Date.now() - startedAt}ms`);
      lines.push(`RESULT before=${beforeCount}/${beforeText.length} after=${cut.snapshots.length}/${projectedBytes} dry-run-projected`);
      return { exitCode: 0, lines };
    }

    // The production save: the trimmed telemetry rides a FULL economy write. The full-rewrite compare
    // deletes every stored entity row the post-prune state no longer carries (the orphans) and restates
    // the manifest counts; unchanged rows are skipped by the writer's own compare, so the byte-identity
    // proof below stays meaningful. trustedNormalizedState/borrowReference: the state came out of the
    // production loader (already normalized) and was then pruned in place.
    // R38 07:03: the module/CLI store is re-proven at the WRITE boundary (nothing may have moved it).
    assertSameStorePath(options.storePath, moduleStorePath);
    state.telemetry = cut;
    const writeResult = stateModule.writeState(state, {
      fullRewrite: true, borrowReference: true, trustedNormalizedState: true,
    });
    if (!writeResult || writeResult.success !== true) {
      throw new OperationalError(`the economy write failed: ${writeResult && (writeResult.errorMsg || writeResult.code) || "unknown"}`);
    }
    const flushResult = database.flushTablesSync([TABLE_NAME]);
    if (!flushResult || flushResult.success !== true) {
      throw new OperationalError(`the durable flush failed: ${flushResult && (flushResult.errorMsg || flushResult.code) || "unknown"}`);
    }

    // Prove the durable image and the loader after the write.
    const afterState = stateModule.readState();
    const telemetryAfter = afterState.telemetry;
    if (!telemetryAfter || !Array.isArray(telemetryAfter.snapshots)) {
      throw new OperationalError("the production loader did not read the trimmed telemetry row back");
    }
    const rowsAfter = sqliteStore.loadRows(TABLE_NAME);
    const afterText = rowTextOf(rowsAfter, telemetryBeforeKey);
    if (afterText === null) throw new OperationalError("the trimmed telemetry row is missing from the durable image");
    const afterRow = JSON.parse(afterText);
    const afterDoc = afterRow && typeof afterRow === "object" && !Array.isArray(afterRow) ? afterRow[telemetryDocKey] : null;
    if (!afterDoc || typeof afterDoc !== "object" || Array.isArray(afterDoc) || !Array.isArray(afterDoc.snapshots)) {
      throw new OperationalError(
        `the trimmed ${telemetryBeforeKey} row does not carry the store's '${telemetryDocKey}' document after the write`,
      );
    }
    afterCount = afterDoc.snapshots.length;
    afterBytes = afterText.length;

    const expectedAfterCount = Math.min(beforeCount, options.keep);
    const afterSequences = sequencesOf(afterDoc.snapshots);
    if (afterCount !== expectedAfterCount || JSON.stringify(afterSequences) !== JSON.stringify(expectedKept)) {
      throw new OperationalError(
        `the trimmed row keeps ${afterCount} snapshots (sequences ${afterSequences.slice(0, 3).join("..")}..), not the newest ${options.keep} of the stored array`,
      );
    }
    if (afterText.length > ROW_BYTES_LIMIT) {
      throw new OperationalError(`the trimmed telemetry row is ${afterText.length} bytes, over the ${ROW_BYTES_LIMIT} limit`);
    }
    lines.push(unchangedFieldsLine(storedDoc, afterDoc));
    lines.push(`after snapshots=${afterDoc.snapshots.length} rowBytes=${afterText.length}`);

    // Orphans: every expected removal must be gone from the durable rows, and nothing else may be.
    const beforeKeys = new Set(rowsBefore.map(row => row.key));
    const afterKeys = new Set(rowsAfter.map(row => row.key));
    const deleted = [...beforeKeys].filter(key => !afterKeys.has(key));
    const expectedDeleted = new Set(removed);
    const unexpectedDeletions = deleted.filter(key => !expectedDeleted.has(key));
    const missingDeletions = [...expectedDeleted].filter(key => afterKeys.has(key));
    if (unexpectedDeletions.length > 0 || missingDeletions.length > 0) {
      throw new OperationalError(
        `orphan deletions disagree with the prune: unexpected [${unexpectedDeletions.slice(0, 8).join(", ")}], still present [${missingDeletions.slice(0, 8).join(", ")}]`,
      );
    }

    // Every live entity must be in the durable image under the store's own row key (a group/prefixed
    // entity as its own row, a whole collection as ONE row compared against the whole state
    // collection), and none may have changed. The class comes from the store, not from an assumption.
    const wholeRowLive = assertLiveCollections(state, rowsAfter, COLLECTION_SPECS);
    lines.push(`orphans deleted=${diff.total}` + (diff.total > 0 ? ` by collection: ${Object.entries(diff.byCollection).map(([name, count]) => `${name}=${count}`).join(", ")}` : "") +
      (diff.wholeRows.length > 0 ? `; whole-row collections rewritten: ${diff.wholeRows.join(", ")}` : ""));
    lines.push(`whole-row collections compared as ONE parsed row: ${wholeRowLive.join(", ") || "none"}`);

    // The manifest: printed field diff + counts = the DURABLE image the writer's own row reads count
    // (previous counts minus the reported orphans). Only revision/epoch/written-at fields may move.
    const durableCounts = new Map(COLLECTION_SPECS.map(spec => [
      spec.stateKey, durableCollectionCountOf(collectionLayoutOf(spec), rowsAfter),
    ]));
    const manifestAfterText = rowTextOf(rowsAfter, manifestBeforeKey);
    const manifest = manifestDiff(manifestBeforeText, manifestAfterText, COLLECTION_SPECS, diff.byCollection, durableCounts);
    lines.push(`manifest changed fields: ${manifest.moved.length > 0 ? manifest.moved.join("; ") : "none"}` +
      (manifest.unchanged.length > 0 ? ` (unchanged: ${manifest.unchanged.join(", ")})` : ""));
    lines.push(`manifest counts: ${manifest.countLines.length > 0 ? manifest.countLines.join("; ") : "all equal to the durable image"}`);

    // R38 W33 Q2: the full write restates every V2_PATHS flat row (and the event chunk rows); on a
    // store the same build wrote they come back byte-identical. One that moved is printed field by
    // field and only the written-at / revision family the manifest rule names may move.
    const flatExcluded = new Set();
    const flatChanged = [];
    for (const key of new Set([...flatRowKeysOf(rowsBefore, V2_PATHS), ...flatRowKeysOf(rowsAfter, V2_PATHS)])) {
      const beforeFlat = rowTextOf(rowsBefore, key);
      const afterFlat = rowTextOf(rowsAfter, key);
      if (beforeFlat === afterFlat) continue;
      const movedFields = flatRowDiff(beforeFlat, afterFlat, key);
      flatExcluded.add(key);
      flatChanged.push(key);
      lines.push(`flat row ${key} changed: ${movedFields.length > 0 ? movedFields.join("; ") : "the same bytes were rewritten (no field moved)"}`);
    }
    lines.push(`flat rows changed: ${flatChanged.length === 0 ? "none" : `${flatChanged.length} (${flatChanged.join(", ")})`}`);

    // Everything else: byte-identical by hash, excluding only the telemetry row, the manifest (diff
    // above), the reported orphans/tombstone rewrites, the whole-collection rows whose content the
    // prune changed (their content is proven against the post-prune state above) and the flat rows
    // whose diff above was printed.
    const excluded = new Set([telemetryBeforeKey, manifestBeforeKey, ...deleted, ...rewritten, ...flatExcluded]);
    const othersBefore = sha256OfRows(rowsBefore, excluded);
    const othersAfter = sha256OfRows(rowsAfter, excluded);
    if (othersBefore.sha256 !== othersAfter.sha256 || othersBefore.count !== othersAfter.count) {
      const beforeByKey = rowsByKey(rowsBefore);
      const changedKeys = rowsAfter
        .filter(row => !excluded.has(row.key) && beforeByKey.get(row.key) !== row.json)
        .map(row => row.key);
      throw new OperationalError(
        `other npcRuntimeState rows changed: ${othersBefore.count} -> ${othersAfter.count} rows, sha256 ${othersBefore.sha256.slice(0, 16)} -> ${othersAfter.sha256.slice(0, 16)}` +
        (changedKeys.length > 0 ? `; rows changed that the trim never named: ${changedKeys.slice(0, 8).join(", ")}` : ""),
      );
    }
    lines.push(`others npcRuntimeState rows=${othersAfter.count} byte-identical sha256=${othersAfter.sha256.slice(0, 16)}` +
      ` (excluded: ${telemetryBeforeKey} trimmed, ${manifestBeforeKey} diff above, orphans deleted=${diff.total}, rewritten rows=${rewritten.length}` +
      `${flatChanged.length > 0 ? `, flat rows diffed=${flatChanged.length}` : ""})`);
    lines.push("loader readState OK after the write (no TORN)");
  } finally {
    if (leaseTaken) {
      try {
        await database.shutdown("trim-telemetry-snapshots");
      } catch (shutdownError) {
        process.stderr.write(`GameStore shutdown failed: ${shutdownError.message}\n`);
      }
    }
  }

  // WAL checkpoint AFTER the store is shut down, on the tool's own connection: the trim's frames are
  // the last ones, so the NEW folder boots with an empty WAL. A pragma, not node-table SQL.
  const walBytesBefore = fileBytes(`${options.storePath}-wal`);
  const Database = require(path.join(REPO_ROOT, "server", "node_modules", "better-sqlite3"));
  const connection = new Database(options.storePath, { fileMustExist: true });
  try {
    connection.pragma("busy_timeout = 5000");
    connection.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    connection.close();
  }
  lines.push(`WAL walBytes ${walBytesBefore} -> ${fileBytes(`${options.storePath}-wal`)} (checkpoint TRUNCATE)`);
  lines.push(`wall ${Date.now() - startedAt}ms`);
  lines.push(`RESULT before=${beforeCount}/${beforeBytes} after=${afterCount}/${afterBytes}`);
  return { exitCode: 0, lines };
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  if (options.help) {
    process.stdout.write(usage());
    return 0;
  }
  const result = await trimTelemetrySnapshots(options);
  process.stdout.write(`${result.lines.filter(line => line !== null && line !== "").join("\n")}\n`);
  return result.exitCode;
}

module.exports = {
  acceptNewRoot,
  assertMonotoneSequences,
  assertSameStorePath,
  newRootOf,
  parseArguments,
  readFolderRetention,
  refuseStoreInUse,
  refuseSymlinkedPath,
  trimTelemetrySnapshots,
  // Store-free pins of the durable-row-class derivation (R38 W33 Q1): the same functions the trim
  // runs, callable without a store, so a row can pin the three production layouts the tool must
  // model (a ROW_GROUPS group, the prefixed industry-daily/chunk rows, and a whole collection).
  durableRowKeyOfPath,
  collectionLayoutOf,
  entityRowKeyOf,
};

if (require.main === module) {
  main().then((exitCode) => {
    process.exitCode = exitCode;
  }, (error) => {
    if (error instanceof RefusedError) {
      process.stderr.write(`refused: ${error.message}\n`);
      process.exitCode = EXIT_REFUSED;
      return;
    }
    process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
}
