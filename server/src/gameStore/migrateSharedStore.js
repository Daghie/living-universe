#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const Database = require("better-sqlite3");
const { APPLICATION_ID, SCHEMA_VERSION, TYPED_TABLES } = require("./shared-schema/version");
const { verifyPairedMarket } = require("./shared-schema/verifyPairedMarket");
const { isRuntimeTable, listTables } = require("./tableOwnership");
const { rowGroupsForLayout, ROW_KEY_SEP } = require("./sqliteStore");
const { assertOutsideSourceStore } = require("./storeRoot");
const careerSaveRetirement = require("./careerSaveRetirement");
const { joinLegacyMining, joinLegacyStructures } = require("./legacySharedLayout");

const { installRuntimeTable, markSharedSchema } = require("./shared-schema/install");

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

function decodeForVerification(json) {
  return JSON.parse(json, (_key, value, context) => {
    if (typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context.source)) {
      return BigInt(context.source);
    }
    return value;
  });
}

// A whole number past 2^53 in a legacy row was written by JavaScript, so its text is
// the shortest one for a double, and the server reads it back as that double. A REAL
// column returns the same double with a fraction (82570097676184830 comes back as
// 82570097676184832.0), so the two count as one value. Integer text from an INTEGER
// column still reads as a BigInt on both sides and is still compared exactly.
function matchRealValues(legacy, converted) {
  if (typeof legacy === "bigint") {
    return typeof converted === "number" && Number(legacy) === converted ? converted : legacy;
  }
  if (!legacy || typeof legacy !== "object" || !converted || typeof converted !== "object") return legacy;
  if (Array.isArray(legacy)) {
    return Array.isArray(converted) ? legacy.map((value, index) => matchRealValues(value, converted[index])) : legacy;
  }
  const matched = {};
  for (const [key, value] of Object.entries(legacy)) {
    // defineProperty, so a "__proto__" key stays an own property as JSON.parse made it.
    Object.defineProperty(matched, key, {
      value: Object.hasOwn(converted, key) ? matchRealValues(value, converted[key]) : value,
      enumerable: true, writable: true, configurable: true,
    });
  }
  return matched;
}

function sameAfterConversion(legacyJson, converted) {
  const legacy = decodeForVerification(legacyJson);
  return isDeepStrictEqual(legacy, converted) || isDeepStrictEqual(matchRealValues(legacy, converted), converted);
}

// 261115.2 and older saved a drone or fighter left without a pilot (warp, dock, jump,
// logoff, ship lost) before its stop applied, and never saved it again. It loaded
// still in its last order, often GOTO a point 1e17 m ahead, and flew off after every
// restart, out of reach. The conversion removes every drone and fighter in space that
// has no pilot, and reports each one; the backup keeps the original rows.
const ABANDONABLE_CATEGORY_IDS = new Set([18, 87]); // drones, fighters

function isAbandonedInSpace(item) {
  const spaceState = item && item.spaceState;
  return Boolean(ABANDONABLE_CATEGORY_IDS.has(item.categoryID) && !item.launcherID &&
    item.flagID === 0 && spaceState && typeof spaceState === "object" &&
    spaceState.systemID === item.locationID);
}

function removeAbandonedInSpace(rows, removed) {
  return rows.filter(row => {
    const item = JSON.parse(row.json);
    if (!item || typeof item !== "object" || !isAbandonedInSpace(item)) return true;
    removed.push({ key: row.key, categoryID: item.categoryID, mode: item.spaceState.mode ?? null });
    return false;
  });
}

function verifyLegacySnapshot(db) {
  if (db.pragma("application_id", { simple: true }) !== 0 ||
      db.pragma("user_version", { simple: true }) !== 0 ||
      !hasTable(db, "_migrations")) {
    throw new Error("Expected a legacy Eve.js SQLite game store");
  }
  if (hasTable(db, "_persistence_owners") && db.prepare(
    "SELECT 1 FROM _persistence_owners WHERE active = 1 AND lease_expires_at > ? LIMIT 1",
  ).get(Date.now())) {
    throw new Error("The game store has an active writer. Shut down Eve.js before migrating");
  }
  if (hasTable(db, "_persistence_outbox") && db.prepare(
    "SELECT 1 FROM _persistence_outbox WHERE state IS NOT 'applied' LIMIT 1",
  ).get()) {
    throw new Error("The source has unapplied persistence operations. Recover them before migrating");
  }
}

const sovereigntyStaticKeys = new Set([
  "planetDefinitions", "planetDefinitionsVersion", "starConfigurations", "upgradeDefinitions",
]);

function isSovereigntyCatalogRow({ key, json }) {
  if (key === "resources") {
    const cache = JSON.parse(json);
    if (!cache || typeof cache !== "object" || Array.isArray(cache) ||
        Object.keys(cache).some(field => !sovereigntyStaticKeys.has(field))) {
      throw new Error("Unrecognized sovereignty resources cache. Inspect it before converting");
    }
    return true;
  }
  const prefix = "resources" + ROW_KEY_SEP;
  if (!key.startsWith(prefix)) return false;
  if (!sovereigntyStaticKeys.has(key.slice(prefix.length))) {
    throw new Error(`Unrecognized sovereignty resources field: ${key.slice(prefix.length)}`);
  }
  return true;
}

// Wallet journals written before the wallet cap can record amounts above what
// the shared schema stores in cents. Those lines are history and are dropped.
// The wallet authority's own balance is never changed here. The older copy of
// the balance on a character record, read only when a character has no wallet
// authority record, is lowered to the wallet limit, as the server's startup
// pass would lower it.
const { MAX_WALLET_BALANCE } = require("../services/account/walletBalanceLimit");

const MAX_CENTS = Number.MAX_SAFE_INTEGER;
const JOURNAL_MONEY_FIELDS = ["amount", "balance"];

function centsOverLimit(value) {
  return typeof value === "number" && Math.abs(Math.round(value * 100)) > MAX_CENTS;
}

function overLimit(entry) {
  return Boolean(entry) && typeof entry === "object" && JOURNAL_MONEY_FIELDS.some(field => centsOverLimit(entry[field]));
}

function walletJournalPaths(table, key, wallet) {
  if (table === "characters") return [["$.walletJournal", wallet.walletJournal]];
  if (key.startsWith("character:")) return [["$.walletJournal", wallet.walletJournal]];
  if (!key.startsWith("corporation:")) return [];
  const divisions = wallet.wallet && wallet.wallet.divisions;
  if (!divisions || typeof divisions !== "object") return [];
  return Object.entries(divisions).flatMap(([division, value]) => ["journal", "transactions"].map(ledger =>
    [`$.wallet.divisions.${JSON.stringify(division)}.${ledger}`, value && value[ledger]]));
}

function dropOverLimitWalletHistory(db, table, rows, dropped) {
  const remove = db.prepare("SELECT json_remove(?, ?)").pluck();
  const set = db.prepare("SELECT json_set(?, '$.balance', ?)").pluck();
  return rows.map(row => {
    const wallet = JSON.parse(row.json);
    if (!wallet || typeof wallet !== "object" || Array.isArray(wallet)) return row;
    const paths = [];
    for (const [ledgerPath, entries] of walletJournalPaths(table, row.key, wallet)) {
      if (!Array.isArray(entries)) continue;
      const indexes = entries.flatMap((entry, index) => overLimit(entry) ? [index] : []);
      if (indexes.length === 0) continue;
      dropped.push({ table, key: row.key, ledger: ledgerPath.slice(2), count: indexes.length });
      // Highest index first, so earlier removals do not shift later ones.
      for (const index of indexes.reverse()) paths.push(`${ledgerPath}[${index}]`);
    }
    const lowerBalance = table === "characters" && centsOverLimit(wallet.balance);
    if (paths.length === 0 && !lowerBalance) return row;
    let json = row.json;
    for (const target of paths) json = remove.get(json, target);
    if (lowerBalance) {
      json = set.get(json, MAX_WALLET_BALANCE);
      dropped.push({ table, key: row.key, ledger: "balance", count: 1, loweredTo: MAX_WALLET_BALANCE });
    }
    return { key: row.key, json };
  });
}

const legacyEmptyGroups = {
  npcWrecks: ["fitLosses", "fitSalvagePending"],
  npcRuntimeControllers: ["assignedProjections"],
};

function retireEmptyGroups(rows, table, retired) {
  for (const key of legacyEmptyGroups[table] || []) {
    const root = rows.find(row => row.key === key);
    // Empty JSON objects may contain JSON whitespace but no fields. An absent
    // wrapper does not prove that the grouped child rows are absent as well.
    const hasDescendants = rows.some(row => row.key.startsWith(key + ROW_KEY_SEP));
    const empty = !root || /^[\t\n\r ]*\{[\t\n\r ]*\}[\t\n\r ]*$/.test(root.json);
    if (!empty || hasDescendants) {
      throw new Error(`Cannot convert ${table}[${key}]: obsolete group contains saved data. Keep the legacy save and inspect it before converting.`);
    }
    if (root) {
      rows = rows.filter(row => row !== root);
      retired.push({ table, key });
    }
  }
  return rows;
}

// A legacy table's rows as they go into the shared schema: the sovereignty catalog left out, wallet history
// over the cent limit dropped, abandoned drones and fighters removed and grouped rows split into one row per
// entity. PR #696 also retires the obsolete groups that only ever held an empty object.
function legacyRows(db, table, dropped = [], removedAbandoned = [], retiredEmptyGroups = []) {
  let rows = hasTable(db, table)
    ? db.prepare(`SELECT key, json FROM "${table}" ORDER BY key`).all()
    : [];
  rows = retireEmptyGroups(rows, table, retiredEmptyGroups);
  // Sov services derive the catalog from build-matched static JSON.
  if (table === "sovereignty") rows = rows.filter(row => !isSovereigntyCatalogRow(row));
  if (table === "walletAuthorityState" || table === "characters") rows = dropOverLimitWalletHistory(db, table, rows, dropped);
  if (table === "items") rows = removeAbandonedInSpace(rows, removedAbandoned);
  // The converter writes the shared layout, so it splits groups by the shared layout's map (the one the runtime uses on the result).
  for (const group of rowGroupsForLayout(table, true) || []) {
    const wrapper = rows.find(row => row.key === group);
    if (!wrapper) continue;
    const split = new Map(rows.filter(row => row !== wrapper).map(row => [row.key, row.json]));
    if (db.prepare("SELECT json_type(?)").pluck().get(wrapper.json) !== "object") {
      throw new Error(`Expected an object in ${table}[${group}]`);
    }
    for (const entry of db.prepare("SELECT key, doc -> fullkey AS json FROM (SELECT ? AS doc) CROSS JOIN json_each(doc)").iterate(wrapper.json)) {
      if (entry.key.includes(ROW_KEY_SEP)) throw new Error(`Invalid wrapper key in ${table}[${group}]`);
      const key = `${group}${ROW_KEY_SEP}${entry.key}`;
      if (!split.has(key)) split.set(key, entry.json);
    }
    split.set(group, "{}");
    rows = Array.from(split, ([key, json]) => ({ key, json }));
  }
  return rows;
}

function convertTable(db, table, schemaFile, dropped, removedAbandoned, retiredEmptyGroups = [], careerPlan = null) {
  const selectRows = `SELECT key, json FROM "${table}" ORDER BY key`;
  // The retired AIR career goal data moves into the achievements or is left out (careerSaveRetirement.js).
  const rows = legacyRows(db, table, dropped, removedAbandoned, retiredEmptyGroups)
    .map(row => careerSaveRetirement.transformRow(table, row, careerPlan)).filter(Boolean);
  if (table === "achievements") rows.push(...careerSaveRetirement.newAchievementRows(careerPlan));
  db.exec(`DROP TABLE IF EXISTS "${table}"`);
  installRuntimeTable(db, table, schemaFile);
  const insert = db.prepare(`INSERT INTO "${table}"(key, json) VALUES (?, ?)`);
  for (const row of rows) {
    try {
      insert.run(row.key, row.json);
    } catch (error) {
      throw new Error(`Cannot convert ${table}[${row.key}]: ${error.message}`, { cause: error });
    }
  }
  const converted = new Map(db.prepare(selectRows).all().map(row => [row.key, decodeForVerification(row.json)]));
  if (converted.size !== rows.length || rows.some(row =>
    !sameAfterConversion(row.json, converted.get(row.key))
  )) {
    throw new Error(`${table} differs after conversion`);
  }
  return converted.size;
}

async function migrateSharedStore(sourcePath, outputPath, { marketSnapshot } = {}) {
  const source = assertOutsideSourceStore(sourcePath);
  const output = assertOutsideSourceStore(outputPath);
  if ([output, `${output}-wal`, `${output}-shm`, `${output}-journal`].some(file => fs.existsSync(file))) {
    throw new Error("The output database and its SQLite sidecars must be absent");
  }

  const dir = fs.mkdtempSync(path.join(path.dirname(output), ".shared-game-store-"));
  const staging = path.join(dir, "game.sqlite");
  try {
    const sourceDb = new Database(source, { readonly: true, fileMustExist: true });
    try {
      verifyLegacySnapshot(sourceDb);
      await sourceDb.backup(staging);
    } finally {
      sourceDb.close();
    }

    const stagedDb = new Database(staging, { fileMustExist: true });
    let converted;
    let marketVerification;
    let careerRetirement;
    let normalizedLegacyLayout;
    const droppedWalletHistory = [];
    const removedAbandonedInSpace = [];
    const retiredEmptyGroups = [];
    try {
      stagedDb.pragma("journal_mode = DELETE");
      stagedDb.pragma("synchronous = FULL");
      stagedDb.pragma("foreign_keys = ON");
      converted = stagedDb.transaction(() => {
        verifyLegacySnapshot(stagedDb);
        // PR #696: fold the legacy split layouts (structures, mining) before any row is read, so the
        // per-table conversion below sees the same rows the port's own join tools write.
        normalizedLegacyLayout = {
          structures: joinLegacyStructures(stagedDb, { write: true }),
          mining: joinLegacyMining(stagedDb, { write: true }),
        };
        // Read before any table is converted; the reports are kept by the conversion itself.
        const careerPlan = careerSaveRetirement.prepare(table => legacyRows(stagedDb, table));
        const results = {};
        for (const [table, schemaFile] of TYPED_TABLES) {
          results[table] = convertTable(stagedDb, table, schemaFile, droppedWalletHistory, removedAbandonedInSpace, retiredEmptyGroups, careerPlan);
        }
        careerRetirement = careerPlan.report;
        markSharedSchema(stagedDb);
        return results;
      }).immediate();
      if (stagedDb.pragma("integrity_check", { simple: true }) !== "ok" ||
          stagedDb.pragma("foreign_key_check").length > 0) {
        throw new Error("The converted database failed integrity checks");
      }
      if (marketSnapshot) marketVerification = verifyPairedMarket(stagedDb, marketSnapshot);
    } finally {
      stagedDb.close();
    }

    // Link a closed database on the same volume. Publishing fails atomically
    // if another conversion already reserved the output name.
    fs.linkSync(staging, output);
    return {
      schemaVersion: SCHEMA_VERSION, converted, output, marketVerification, droppedWalletHistory, removedAbandonedInSpace,
      careerRetirement, retiredEmptyGroups, normalizedLegacyLayout,
    };
  } finally {
    fs.rmSync(staging, { force: true });
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      fs.rmSync(staging + suffix, { force: true });
    }
    fs.rmdirSync(dir);
  }
}

async function main() {
  const [source, output, marketSnapshot, ...extra] = process.argv.slice(2);
  if (!source || !output || extra.length) {
    throw new Error("Usage: npm run db:migrate-shared -- <legacy-gamestore.sqlite> <new-gamestore.sqlite> [market-snapshot.sqlite]");
  }
  const result = await migrateSharedStore(source, output, { marketSnapshot });
  const remainingRuntimeTables = listTables().filter(table => isRuntimeTable(table) && !TYPED_TABLES.has(table)).length;
  console.log(JSON.stringify({ ...result, remainingRuntimeTables }));
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { decodeForVerification, migrateSharedStore, sameAfterConversion, convertTable };
