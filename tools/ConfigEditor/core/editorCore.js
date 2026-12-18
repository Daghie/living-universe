"use strict";

const fs = require("fs");
const path = require("path");

// EvEJS Config Editor core: every read and write the editor performs, as plain
// functions over JSON. The desktop app server calls these in-process (native
// installs) or through core/worker.js inside the container (Docker installs);
// core/cli.js exposes the same commands on the command line.
//
// Server modules log through console.*, which would corrupt the JSON these
// commands emit on stdout. Callers that speak JSON over stdio call
// silenceConsole() before loading this module.

const crypto = require("crypto");

// In the container the editor's own files are mounted from the host, while the
// server it drives lives at /app; EVEJS_EDITOR_REPO_ROOT names that repo root.
const rootDir = process.env.EVEJS_EDITOR_REPO_ROOT
  ? path.resolve(process.env.EVEJS_EDITOR_REPO_ROOT)
  : path.resolve(__dirname, "../../..");
const serverModule = (...segments) => require(path.join(rootDir, "server", "src", ...segments));

const { assertOutsideSourceStore, resolveDataDir } = serverModule("gameStore", "storeRoot");
const { isInventoryItemKey } = serverModule("gameStore", "inventoryRowKey");
const { APPLICATION_ID } = serverModule("gameStore", "shared-schema", "version");
const config = serverModule("config");
config.initializeConfigFiles();

// better-sqlite3 is loaded on first use, not at startup: a host that runs the
// server only under Docker has no server/node_modules, and it still needs the
// config commands and the gamestore commands that run inside the container.
let Database = null;
function openDatabase(filePath, options) {
  if (!Database) {
    Database = require(path.join(
      rootDir,
      "server",
      "node_modules",
      "better-sqlite3",
    ));
  }
  return new Database(assertOutsideSourceStore(filePath), options);
}
const {
  assertMaintenanceFenceInTransaction,
} = require("./gameStoreMaintenanceFence");
const allianceImageStore = serverModule("services", "corporation", "allianceImageStore");
const portraitImageStore = serverModule("services", "character", "portraitImageStore");
const accountRoleProfiles = serverModule("services", "account", "accountRoleProfiles");
const { MAX_WALLET_BALANCE } = serverModule("services", "account", "walletBalanceLimit");
// The server's own resolution (EVEJS_GAMESTORE_DATA_DIR, else EVEJS_DATA_ROOT,
// else <repo>/_local), so the maintenance fence and the CLI always agree.
const dataRoot = resolveDataDir();
const databasePath = resolveDatabasePath();

// GM status is per-account, encoded in the role bitmask. Prefer the explicit
// isGM flag when present; otherwise infer it from any elevated role bit.
function deriveAccountIsGM(account) {
  if (!account) {
    return false;
  }
  if (typeof account.isGM === "boolean") {
    return account.isGM;
  }
  try {
    const role = BigInt(String(account.role ?? "0"));
    return (role & accountRoleProfiles.MAX_ACCOUNT_ROLE) !== 0n;
  } catch (error) {
    return false;
  }
}

function resolveDatabasePath() {
  if (process.env.EVEJS_GAMESTORE_SQLITE_PATH) {
    return path.resolve(process.env.EVEJS_GAMESTORE_SQLITE_PATH);
  }
  return path.resolve(dataRoot, "..", "gamestore.sqlite");
}

// ---- Server settings -------------------------------------------------------
//
// Entries come straight from the server's config schema (server/src/config):
// every definition has a domain file (configFile), a [section, key] configPath
// and a valueType, and the state snapshot carries defaults, persisted values,
// sources and environment overrides keyed by setting key.

const GROUP_ORDER = ["Server", "Gameplay", "World", "Mining", "NPC", "Economy"];

const LABEL_WORDS = {
  Npc: "NPC", Npcs: "NPCs", Xmpp: "XMPP", Url: "URL", Urls: "URLs", Id: "ID", Ids: "IDs", Isk: "ISK",
  Plex: "PLEX", Sp: "SP", Gm: "GM", Qa: "QA", Tidi: "TiDi", Pos: "POS", Ui: "UI", Api: "API",
  Concord: "CONCORD", Skinr: "SKINR", Hypernet: "HyperNet", Ip: "IP", Tcp: "TCP", Cdn: "CDN",
};

// "socketIdleTimeoutMs" -> "Socket idle timeout (ms)"
function humanizeKey(key) {
  const words = String(key || "")
    .replace(/hyperNet/g, "hypernet")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  let unit = "";
  if (words.length > 1 && words[words.length - 1] === "Ms") {
    words.pop();
    unit = " (ms)";
  }
  return words
    .map((word, index) => LABEL_WORDS[word] || (index === 0 ? word : word.toLowerCase()))
    .join(" ")
    .replace(/new eden store/i, "New Eden Store")
    .replace(/\bhigh sec\b/g, "high-sec")
    .replace(/\bm3\b/g, "(m³)") + unit;
}

const SETTINGS_GUIDE = require("./settingsGuide");

// The unit a numeric setting is measured in, from its name.
function unitForKey(key) {
  if (/Ms$/.test(key)) return "ms";
  if (/Seconds$/.test(key)) return "seconds";
  if (/Minutes$/.test(key)) return "minutes";
  if (/Hours$/.test(key)) return "hours";
  if (/Megabytes$/.test(key)) return "MB";
  if (/M3$/.test(key)) return "m3";
  if (/Meters$/.test(key)) return "metres";
  if (/Chance$|Ratio$|Efficiency$/.test(key)) return "fraction";
  return null;
}

function groupForConfigFile(configFile) {
  return configFile === "npc" ? "NPC" : configFile.charAt(0).toUpperCase() + configFile.slice(1);
}

function controlForEntry(entry) {
  if (Array.isArray(entry.allowedValues) && entry.allowedValues.length > 0) return "select";
  if (entry.valueType === "boolean" || entry.valueType === "number" || entry.valueType === "json") {
    return entry.valueType;
  }
  return "text";
}

function groupRank(group) {
  const index = GROUP_ORDER.indexOf(group);
  return index === -1 ? GROUP_ORDER.length : index;
}

function buildConfigEntries(snapshot) {
  const { persistedConfig, defaults, sources, envConfig } = snapshot;
  return config
    .getConfigDefinitions()
    .map((entry, order) => ({
      key: entry.key,
      label: (SETTINGS_GUIDE[entry.key] && SETTINGS_GUIDE[entry.key].label) || humanizeKey(entry.key),
      group: groupForConfigFile(entry.configFile),
      subGroup: humanizeKey(entry.configPath[0]),
      order,
      control: controlForEntry(entry),
      options: (entry.allowedValues || []).map((value) => ({
        value,
        label: value === "" ? "Automatic / default" : typeof value === "string" ? humanizeKey(value) : String(value),
      })),
      valueType: entry.valueType,
      configFile: `${entry.configFile}.json`,
      configPath: entry.configPath,
      defaultValue: defaults[entry.key],
      fileValue: persistedConfig[entry.key],
      source: sources[entry.key] || "default",
      envVar: entry.envVar || null,
      minValue: typeof entry.minValue === "number" ? entry.minValue : null,
      maxValue: typeof entry.maxValue === "number" ? entry.maxValue : null,
      integer: entry.integer === true,
      allowBlank: entry.allowBlank === true,
      validValues: entry.validValues,
      // The plain-English guide leads; the schema's own notes stay available
      // as technical detail.
      description: SETTINGS_GUIDE[entry.key] ? [SETTINGS_GUIDE[entry.key].text] : entry.description,
      technical: entry.description,
      advanced: Boolean(SETTINGS_GUIDE[entry.key] && SETTINGS_GUIDE[entry.key].advanced),
      unit: unitForKey(entry.key),
    }))
    .sort((left, right) =>
      groupRank(left.group) - groupRank(right.group) || left.order - right.order);
}

function buildConfigExportPayload(snapshot = config.getConfigStateSnapshot()) {
  const entries = buildConfigEntries(snapshot);
  const environmentOverrides = Object.keys(snapshot.envConfig || {});
  const groups = [...new Set(entries.map((entry) => entry.group))];
  return {
    generatedAt: new Date().toISOString(),
    version: snapshot.version || null,
    groupOrder: groups,
    paths: {
      configDir: snapshot.paths.configDir,
      files: snapshot.paths.files,
      fileList: Object.values(snapshot.paths.files),
      versionConfigPath: snapshot.paths.versionConfigPath,
    },
    environmentOverrides,
    notes:
      environmentOverrides.length > 0
        ? [
            "Some settings are currently overridden by EVEJS_* environment variables.",
            "Saving updates the matching file in config/, but runtime will keep using the environment value until that override is removed.",
          ]
        : [],
    entries,
  };
}

function saveConfig(payload) {
  const values = isPlainObject(payload) && payload.values ? payload.values : payload;
  return buildConfigExportPayload(config.saveConfig(values));
}

// ---- Player database --------------------------------------------------------

const PLAYER_TABLE_NAMES = [
  "accounts",
  "characters",
  "skills",
  "items",
  "identityState",
];

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(
        `Required database file was not found: ${filePath}. Run tools\\DatabaseCreator\\CreateDatabase.bat if local database data has not been generated.`,
      );
    }
    throw error;
  }
}

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function openPlayerDatabase(readonly = true) {
  if (!fs.existsSync(databasePath)) {
    throw new Error(
      `The authoritative player database was not found: ${databasePath}`,
    );
  }
  const db = openDatabase(databasePath, { readonly, fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  if (!readonly) db.pragma("foreign_keys = ON");
  return db;
}

function requireSuccessfulGameStoreShutdown(result, reason) {
  if (result && result.success === true) {
    return result;
  }
  const error = new Error(
    `Config Editor ${reason} could not release GameStore maintenance ownership: ` +
      `${result && (result.errorMsg || result.code) || "unknown shutdown failure"}`,
  );
  error.code = result && (result.code || result.errorMsg) ||
    "CONFIG_EDITOR_GAMESTORE_SHUTDOWN_FAILED";
  throw error;
}

/**
 * Run one authoritative player-database mutation while holding the same
 * cluster-wide maintenance lease used by the supported offline GameStore tools.
 *
 * ConfigEditor historically opened gamestore.sqlite directly. That bypassed
 * both the world owner's in-memory cache and the durable owner fence, so a live
 * server could silently overwrite an editor change on its next flush. Keep the
 * existing direct transaction (it gives database-save one atomic multi-table
 * commit), but only after GameStore has proven every production owner offline.
 */
async function withExclusiveGameStoreMaintenance(reason, operation) {
  if (typeof operation !== "function") {
    throw new TypeError("Config Editor maintenance operation must be a function.");
  }

  // Set the role immediately before the lazy import. Read-only ConfigEditor
  // commands continue to use better-sqlite3 readonly and never load GameStore.
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "maintenance";
  const gameStore = require(path.join(rootDir, "server", "src", "gameStore"));
  const fencedDatabasePath = path.resolve(gameStore._sqliteDbPath);
  if (fencedDatabasePath !== path.resolve(databasePath)) {
    const error = new Error(
      `Config Editor cannot fence ${databasePath}: GameStore resolves ` +
        `${fencedDatabasePath}. Set EVEJS_GAMESTORE_DATA_DIR so both paths name ` +
        "the same store before using a database write command.",
    );
    error.code = "CONFIG_EDITOR_GAMESTORE_PATH_MISMATCH";
    throw error;
  }

  let failure = null;
  let value;
  try {
    // Recovery is owner-scoped and callback-acknowledged. It must complete
    // before a direct transaction takes its backup or observes application rows.
    const ownerFence = gameStore.acquirePersistenceOwnerLease({ recover: true });
    value = await operation(gameStore, ownerFence);
  } catch (error) {
    failure = error;
  } finally {
    try {
      requireSuccessfulGameStoreShutdown(
        await gameStore.shutdown(`config-editor:${reason}`),
        reason,
      );
    } catch (shutdownError) {
      if (failure) {
        const combined = new Error(
          `${failure.message}; maintenance shutdown also failed: ${shutdownError.message}`,
          { cause: failure },
        );
        combined.code = failure.code || shutdownError.code;
        combined.shutdownError = shutdownError;
        failure = combined;
      } else {
        failure = shutdownError;
      }
    }
  }
  if (failure) throw failure;
  return value;
}

function readSqliteTable(db, table) {
  if (!PLAYER_TABLE_NAMES.includes(table)) {
    throw new Error(`Unsupported player table: ${table}`);
  }

  let rows;
  try {
    rows = db.prepare(`SELECT key, json FROM "${table}" ORDER BY key`).all();
  } catch (error) {
    throw new Error(`Could not read SQLite table ${table}: ${error.message}`);
  }

  const records = {};
  for (const row of rows) {
    // The physical items table also holds receipt ledgers and their flattened
    // child rows. Receipts may have ownerID/typeID, but only numeric item keys
    // belong in player inventory. Exclude metadata from both export and the
    // owned-item replacement set used during save so receipts survive intact.
    if (table === "items" && !isInventoryItemKey(row.key)) {
      continue;
    }
    try {
      records[String(row.key)] = JSON.parse(row.json);
    } catch (error) {
      throw new Error(
        `Could not parse SQLite row ${table}.${row.key}: ${error.message}`,
      );
    }
  }
  return records;
}

function isMissingTableError(error) {
  return /no such table/i.test(String(error && error.message));
}

// A character's live wallet is the "character:<id>" record in
// walletAuthorityState. The wallet process copies the balance fields from the
// character row only when that record does not exist yet; after that the
// character row's balance, plexBalance and aurBalance are old copies the
// server no longer reads.
const WALLET_TABLE = "walletAuthorityState";
const WALLET_KEY_PREFIX = "character:";
const WALLET_FIELDS = ["balance", "aurBalance", "plexBalance", "balanceChange"];
const MAX_WALLET_JOURNAL_ENTRIES = 100; // walletState.js MAX_JOURNAL_ENTRIES
const MAX_PLEX_TRANSACTION_ENTRIES = 2000; // plexVaultLogState.js
const WALLET_CASH_ACCOUNT_KEY = 1000;
const WALLET_ADMIN_ADJUSTMENT_ENTRY_TYPE = 3; // GM cash transfer
const WALLET_ISK_CURRENCY = 1;
const PLEX_LOG_CATEGORY_CCP = 1021282;
const FILETIME_EPOCH_OFFSET = 116444736000000000n;
const CONFIG_EDITOR_WALLET_REASON = "Config Editor wallet change";

function readCharacterWallets(db) {
  let rows;
  try {
    rows = db.prepare(
      `SELECT key, json FROM "${WALLET_TABLE}" WHERE substr(key, 1, ${WALLET_KEY_PREFIX.length}) = ?`,
    ).all(WALLET_KEY_PREFIX);
  } catch (error) {
    if (isMissingTableError(error)) return {};
    throw new Error(`Could not read SQLite table ${WALLET_TABLE}: ${error.message}`);
  }
  const wallets = {};
  for (const row of rows) {
    const characterId = String(row.key).slice(WALLET_KEY_PREFIX.length);
    try {
      wallets[characterId] = JSON.parse(row.json);
    } catch (error) {
      throw new Error(
        `Could not parse SQLite row ${WALLET_TABLE}.${row.key}: ${error.message}`,
      );
    }
  }
  return wallets;
}

// Player corporations live in SQLite, one row per corporation keyed
// "records<US><corporationID>" (sqliteStore.js ROW_KEY_SEP). The static
// corporations/data.json holds only the NPC corporations.
const CORPORATION_ROW_PREFIX = "records\u001f";

function readCorporationNames(db) {
  let rows;
  try {
    rows = db.prepare(
      `SELECT key, json FROM "corporations" WHERE substr(key, 1, ${CORPORATION_ROW_PREFIX.length}) = ?`,
    ).all(CORPORATION_ROW_PREFIX);
  } catch (error) {
    if (isMissingTableError(error)) return {};
    throw new Error(`Could not read SQLite table corporations: ${error.message}`);
  }
  const names = {};
  for (const row of rows) {
    try {
      const record = JSON.parse(row.json);
      const name = record && (record.corporationName || record.name);
      if (name) names[String(row.key).slice(CORPORATION_ROW_PREFIX.length)] = String(name);
    } catch (_error) {
      // A name is only a label here; an unreadable row shows its ID instead.
    }
  }
  return names;
}

function readPlayerTablesFromDatabase(db) {
  return {
    accounts: readSqliteTable(db, "accounts"),
    characters: readSqliteTable(db, "characters"),
    skills: readSqliteTable(db, "skills"),
    items: readSqliteTable(db, "items"),
    identityState: readSqliteTable(db, "identityState"),
    wallets: readCharacterWallets(db),
  };
}

// The character as the server sees it: wallet fields come from the live
// wallet record when there is one.
function withLiveWallet(character, wallet) {
  if (!isPlainObject(character) || !isPlainObject(wallet)) {
    return character;
  }
  const merged = { ...character };
  for (const field of WALLET_FIELDS) {
    if (wallet[field] !== undefined) merged[field] = wallet[field];
  }
  return merged;
}

function fileTimeNowString() {
  return (BigInt(Date.now()) * 10000n + FILETIME_EPOCH_OFFSET).toString();
}

function nextWalletTransactionID() {
  // Same form as plexVaultLogState.getTransactionID.
  return Date.now() * 1000 + Math.floor(Math.random() * 1000);
}

function roundMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}

// Apply the editor's balance fields to a live wallet record the same way the
// server's admin wallet commands do: an ISK change gets a journal entry and a
// PLEX change gets a PLEX vault log entry. Returns null when nothing changed.
function buildEditedWallet(characterId, wallet, character) {
  const next = cloneValue(wallet);
  let changed = false;

  if (character.balance !== undefined) {
    const balance = roundMoney(character.balance);
    const previous = roundMoney(wallet.balance ?? 0);
    if (balance !== previous) {
      const delta = roundMoney(balance - previous);
      next.balance = balance;
      next.balanceChange = delta;
      next.walletJournal = [
        {
          transactionID: nextWalletTransactionID(),
          transactionDate: fileTimeNowString(),
          referenceID: 0,
          entryTypeID: WALLET_ADMIN_ADJUSTMENT_ENTRY_TYPE,
          ownerID1: Number(characterId),
          ownerID2: 0,
          accountKey: WALLET_CASH_ACCOUNT_KEY,
          amount: delta,
          balance,
          description: CONFIG_EDITOR_WALLET_REASON,
          currency: WALLET_ISK_CURRENCY,
          sortValue: 1,
        },
        ...(Array.isArray(wallet.walletJournal) ? wallet.walletJournal : []),
      ].slice(0, MAX_WALLET_JOURNAL_ENTRIES);
      changed = true;
    }
  }

  if (character.plexBalance !== undefined) {
    const plexBalance = Math.trunc(Number(character.plexBalance));
    const previous = Math.trunc(Number(wallet.plexBalance ?? 0));
    if (plexBalance !== previous) {
      next.plexBalance = plexBalance;
      next.plexVaultTransactions = [
        {
          transactionID: nextWalletTransactionID(),
          transactionDate: fileTimeNowString(),
          amount: plexBalance - previous,
          balance: plexBalance,
          categoryMessageID: PLEX_LOG_CATEGORY_CCP,
          summaryMessageID: PLEX_LOG_CATEGORY_CCP,
          summaryText: CONFIG_EDITOR_WALLET_REASON,
          reason: CONFIG_EDITOR_WALLET_REASON,
        },
        ...(Array.isArray(wallet.plexVaultTransactions) ? wallet.plexVaultTransactions : []),
      ].slice(0, MAX_PLEX_TRANSACTION_ENTRIES);
      changed = true;
    }
  }

  if (character.aurBalance !== undefined) {
    const aurBalance = roundMoney(character.aurBalance);
    if (aurBalance !== roundMoney(wallet.aurBalance ?? 0)) {
      next.aurBalance = aurBalance;
      changed = true;
    }
  }

  return changed ? next : null;
}

// Static catalogs are parsed at most once per process and only when a command
// asks for them: database-export never needs the 24 MB itemTypes table.
const catalogCache = new Map();
function loadCatalog(name) {
  if (!catalogCache.has(name)) {
    catalogCache.set(name, readJsonFile(path.join(dataRoot, name, "data.json")));
  }
  return catalogCache.get(name);
}

function nameMap(records, idKey, nameKey) {
  const names = {};
  for (const record of records) {
    if (record && record[idKey] != null) {
      names[String(record[idKey])] = record[nameKey] || String(record[idKey]);
    }
  }
  return names;
}

function loadReferenceMaps() {
  return {
    corporationNames: nameMap(Object.values(loadCatalog("corporations").records || {}), "corporationID", "corporationName"),
    stationNames: nameMap(loadCatalog("stations").stations || [], "stationID", "stationName"),
    solarSystemNames: nameMap(loadCatalog("solarSystems").solarSystems || [], "solarSystemID", "solarSystemName"),
    shipTypeNames: nameMap(loadCatalog("shipTypes").ships || [], "typeID", "name"),
  };
}

// Opening gamestore.sqlite costs ~250 ms of schema parsing (it holds ~10k
// schema objects), so a long-lived caller keeps one read-only connection.
// Writes always run in a separate process (see core/cli.js), so the cached
// connection never coexists with a maintenance lease in the same process.
let cachedReadDatabase = null;
let keepReadConnection = false;
function withReadDatabase(fn) {
  if (keepReadConnection) {
    if (!cachedReadDatabase || !cachedReadDatabase.open) {
      cachedReadDatabase = openPlayerDatabase(true);
    }
    return fn(cachedReadDatabase);
  }
  const db = openPlayerDatabase(true);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function setKeepReadConnection(enabled) {
  keepReadConnection = Boolean(enabled);
  if (!keepReadConnection) closeReadConnection();
}

function closeReadConnection() {
  if (cachedReadDatabase && cachedReadDatabase.open) cachedReadDatabase.close();
  cachedReadDatabase = null;
}

function loadPlayerTables() {
  return withReadDatabase((db) => db.transaction(() => ({
    ...readPlayerTablesFromDatabase(db),
    corporationNames: readCorporationNames(db),
  }))());
}

// Static NPC names plus the player corporations read with the tables.
function loadPlayerReferenceMaps(tables) {
  const references = loadReferenceMaps();
  return {
    ...references,
    corporationNames: { ...references.corporationNames, ...(tables.corporationNames || {}) },
  };
}

const loadItemTypes = () => loadCatalog("itemTypes").types || [];
const loadShipTypes = () => loadCatalog("shipTypes").ships || [];
const loadSkillTypes = () => loadCatalog("skillTypes").skills || [];

// Skill rank is dogma attribute 275; skillTypes does not carry it.
function loadSkillRanksByTypeID() {
  const ranksByTypeID = {};
  for (const [typeID, dogmaType] of Object.entries(loadCatalog("typeDogma").typesByTypeID || {})) {
    const skillRank = Number(dogmaType?.attributes?.["275"]);
    if (Number.isFinite(skillRank) && skillRank > 0) {
      ranksByTypeID[typeID] = skillRank;
    }
  }
  return ranksByTypeID;
}

function buildAccountMaps(accounts) {
  const accountEntries = Object.entries(accounts || {});
  const accountKeyById = new Map();
  const accountById = new Map();

  for (const [accountKey, account] of accountEntries) {
    const normalizedId = String(account?.id ?? "");
    if (normalizedId !== "") {
      accountKeyById.set(normalizedId, accountKey);
      accountById.set(normalizedId, account);
    }
  }

  return {
    accountEntries,
    accountKeyById,
    accountById,
  };
}

function formatLocationLabel(characterId, item, itemsById, references) {
  const locationId = item?.locationID;
  const normalizedLocationId = String(locationId ?? "");
  if (normalizedLocationId === "") {
    return "Unknown location";
  }

  if (normalizedLocationId === String(characterId)) {
    return "Character inventory";
  }

  const parentItem = itemsById.get(normalizedLocationId);
  if (parentItem) {
    return parentItem.itemName || parentItem.shipName || `Inside item ${normalizedLocationId}`;
  }

  if (references.stationNames[normalizedLocationId]) {
    return references.stationNames[normalizedLocationId];
  }
  if (references.solarSystemNames[normalizedLocationId]) {
    return references.solarSystemNames[normalizedLocationId];
  }

  return normalizedLocationId;
}

function buildPlayerSummary(
  characterId,
  character,
  accountKey,
  account,
  characterSkills,
  characterItems,
  references,
) {
  const corporationName =
    references.corporationNames[String(character?.corporationID ?? "")] ||
    (character?.corporationID ? String(character.corporationID) : "Unknown");
  const stationName =
    references.stationNames[String(character?.stationID ?? "")] ||
    (character?.stationID ? String(character.stationID) : "Unknown");
  const solarSystemName =
    references.solarSystemNames[String(character?.solarSystemID ?? "")] ||
    (character?.solarSystemID ? String(character.solarSystemID) : "Unknown");
  const shipName =
    character?.shipName ||
    references.shipTypeNames[String(character?.shipTypeID ?? "")] ||
    "Unknown ship";
  const itemCount = characterItems.length;
  const shipCount = characterItems.filter(
    (item) => Number(item?.categoryID) === 6,
  ).length;
  const skillCount = Object.keys(characterSkills || {}).length;
  const warningMessages = [];

  if (String(characterId) === "140000001") {
    warningMessages.push("Placeholder character. Deleting or corrupting it can break the server.");
  }
  if (character?.characterName === "DO NOT DELETE") {
    warningMessages.push("This character is intentionally marked DO NOT DELETE.");
  }

  const searchText = [
    character?.characterName,
    accountKey,
    shipName,
    stationName,
    solarSystemName,
    corporationName,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return {
    characterId: String(characterId),
    characterName: character?.characterName || `Character ${characterId}`,
    accountId: character?.accountId ?? null,
    accountName: accountKey || "Unknown account",
    banned: Boolean(account?.banned),
    isGM: deriveAccountIsGM(account),
    corporationName,
    stationName,
    solarSystemName,
    shipName,
    shipTypeID: character?.shipTypeID ?? null,
    balance: character?.balance ?? 0,
    plexBalance: character?.plexBalance ?? 0,
    aurBalance: character?.aurBalance ?? 0,
    skillPoints: character?.skillPoints ?? 0,
    securityStatus: character?.securityStatus ?? 0,
    itemCount,
    shipCount,
    skillCount,
    warningMessages,
    searchText,
  };
}

function buildSkillList(skillMap) {
  return Object.entries(skillMap || {})
    .map(([skillKey, skill]) => ({
      skillKey: String(skillKey),
      typeID: skill?.typeID ?? Number(skillKey),
      itemName: skill?.itemName || `Skill ${skillKey}`,
      groupName: skill?.groupName || "",
      groupID: skill?.groupID ?? null,
      skillRank: skill?.skillRank ?? 1,
      skillLevel: skill?.skillLevel ?? 0,
      trainedSkillLevel: skill?.trainedSkillLevel ?? 0,
      effectiveSkillLevel: skill?.effectiveSkillLevel ?? 0,
      skillPoints: skill?.skillPoints ?? 0,
      inTraining: Boolean(skill?.inTraining),
      raw: cloneValue(skill),
    }))
    .sort((left, right) => {
      const nameComparison = left.itemName.localeCompare(right.itemName);
      if (nameComparison !== 0) {
        return nameComparison;
      }
      return left.skillKey.localeCompare(right.skillKey);
    });
}

function buildItemList(characterId, items, references) {
  const itemsById = new Map(items.map((item) => [String(item.itemID), item]));
  return items
    .map((item) => ({
      itemKey: String(item.itemID),
      typeID: item?.typeID ?? null,
      itemName: item?.itemName || item?.shipName || `Item ${item?.itemID}`,
      typeName:
        item?.itemName ||
        references.shipTypeNames[String(item?.typeID ?? "")] ||
        `Type ${item?.typeID ?? "unknown"}`,
      quantity: item?.quantity ?? null,
      stacksize: item?.stacksize ?? null,
      categoryID: item?.categoryID ?? null,
      groupID: item?.groupID ?? null,
      locationLabel: formatLocationLabel(characterId, item, itemsById, references),
      raw: cloneValue(item),
    }))
    .sort((left, right) => {
      const nameComparison = left.itemName.localeCompare(right.itemName);
      if (nameComparison !== 0) {
        return nameComparison;
      }
      return left.itemKey.localeCompare(right.itemKey);
    });
}

function buildSkillCatalog(skillsTable, skillTypes = [], skillRanksByTypeID = {}) {
  const catalog = new Map();
  const ownedSkillKeys = new Set();

  for (const skillType of skillTypes || []) {
    const rawTypeID = skillType?.typeID;
    if (rawTypeID == null || String(rawTypeID) === "") {
      continue;
    }

    const normalizedSkillKey = String(rawTypeID);
    catalog.set(normalizedSkillKey, {
      skillKey: normalizedSkillKey,
      typeID: rawTypeID,
      itemName: skillType?.name || `Skill ${normalizedSkillKey}`,
      groupName: skillType?.groupName || "",
      groupID: skillType?.groupID ?? null,
      skillRank:
        skillType?.skillRank ?? skillRanksByTypeID[normalizedSkillKey] ?? 1,
      published: skillType?.published ?? true,
    });
  }

  for (const skillMap of Object.values(skillsTable || {})) {
    for (const [skillKey, skill] of Object.entries(skillMap || {})) {
      const normalizedSkillKey = String(skillKey);
      const catalogEntry = catalog.get(normalizedSkillKey);
      ownedSkillKeys.add(normalizedSkillKey);
      catalog.set(normalizedSkillKey, {
        skillKey: normalizedSkillKey,
        typeID: skill?.typeID ?? catalogEntry?.typeID ?? Number(normalizedSkillKey),
        itemName:
          skill?.itemName || catalogEntry?.itemName || `Skill ${normalizedSkillKey}`,
        groupName: skill?.groupName || catalogEntry?.groupName || "",
        groupID: skill?.groupID ?? catalogEntry?.groupID ?? null,
        skillRank: skill?.skillRank ?? catalogEntry?.skillRank ?? 1,
        published: skill?.published ?? catalogEntry?.published ?? true,
      });
    }
  }

  return [...catalog.values()]
    .filter((entry) => entry.published !== false || ownedSkillKeys.has(entry.skillKey))
    .sort((left, right) => {
      const groupComparison = (left.groupName || "").localeCompare(
        right.groupName || "",
      );
      if (groupComparison !== 0) {
        return groupComparison;
      }
      const nameComparison = left.itemName.localeCompare(right.itemName);
      if (nameComparison !== 0) {
        return nameComparison;
      }
      return left.skillKey.localeCompare(right.skillKey);
    });
}

function buildShipCatalog(shipTypes) {
  return shipTypes
    .filter((ship) => Boolean(ship?.published))
    .map((ship) => ({
      typeID: ship.typeID,
      name: ship.name || `Ship ${ship.typeID}`,
      groupID: ship.groupID ?? null,
      groupName: ship.groupName || "",
      categoryID: ship.categoryID ?? 6,
      mass: ship.mass ?? 0,
      volume: ship.volume ?? 0,
      capacity: ship.capacity ?? 0,
      radius: ship.radius ?? 0,
      raceID: ship.raceID ?? null,
      basePrice: ship.basePrice ?? null,
      published: Boolean(ship?.published),
    }))
    .sort((left, right) => {
      const groupComparison = (left.groupName || "").localeCompare(right.groupName || "");
      if (groupComparison !== 0) {
        return groupComparison;
      }
      return left.name.localeCompare(right.name);
    });
}

function buildItemTypeSearchResults(itemTypes, queryText, limit = 80) {
  const normalizedQuery = String(queryText || "").trim().toLowerCase();
  const publishedTypes = itemTypes.filter(
    (type) => Boolean(type?.published) && Number(type?.categoryID ?? 0) !== 6,
  );

  const scored = publishedTypes
    .map((type) => {
      const name = type?.name || `Type ${type?.typeID}`;
      const groupName = type?.groupName || "";
      const haystack = `${name} ${groupName}`.toLowerCase();
      if (normalizedQuery && !haystack.includes(normalizedQuery)) {
        return null;
      }
      const exactName = normalizedQuery && name.toLowerCase() === normalizedQuery ? 0 : 1;
      const startsWith = normalizedQuery && name.toLowerCase().startsWith(normalizedQuery) ? 0 : 1;
      return {
        score: `${exactName}${startsWith}${name}`,
        typeID: type.typeID,
        name,
        groupID: type.groupID ?? null,
        groupName,
        categoryID: type.categoryID ?? null,
        volume: type.volume ?? 0,
        capacity: type.capacity ?? 0,
        radius: type.radius ?? 0,
        mass: type.mass ?? 0,
        portionSize: type.portionSize ?? 1,
        basePrice: type.basePrice ?? null,
      };
    })
    .filter(Boolean)
    .sort((left, right) => left.score.localeCompare(right.score))
    .slice(0, limit);

  return scored.map(({ score, ...entry }) => entry);
}

function buildNextItemIdSeed(itemsTable, identityState = {}) {
  let maxItemId = 990000000;
  for (const item of Object.values(itemsTable || {})) {
    const itemId = Number(item?.itemID ?? 0);
    if (Number.isFinite(itemId) && itemId > maxItemId) {
      maxItemId = itemId;
    }
  }
  const allocatedNextItemId = Number(identityState?.nextItemID ?? 0);
  return Math.max(
    maxItemId + 1,
    Number.isFinite(allocatedNextItemId) ? allocatedNextItemId : 0,
  );
}

function buildPlayerList(tables, references) {
  const { accounts, characters, skills, items } = tables;
  const { accountKeyById, accountById } = buildAccountMaps(accounts);
  const itemsByOwnerId = new Map();

  for (const item of Object.values(items || {})) {
    const ownerId = String(item?.ownerID ?? "");
    if (ownerId === "") {
      continue;
    }
    if (!itemsByOwnerId.has(ownerId)) {
      itemsByOwnerId.set(ownerId, []);
    }
    itemsByOwnerId.get(ownerId).push(item);
  }

  return Object.entries(characters || {})
    // Deleting a character leaves a tombstone row (isDeleted, accountId null)
    // in the characters table. It belongs to no account and cannot be edited.
    .filter(([, character]) => character?.isDeleted !== true)
    .map(([characterId, storedCharacter]) => {
      const character = withLiveWallet(storedCharacter, tables.wallets?.[characterId]);
      const accountId = String(character?.accountId ?? "");
      const accountKey = accountKeyById.get(accountId) || "";
      const account = accountById.get(accountId) || null;
      const characterSkills = isPlainObject(skills?.[characterId])
        ? skills[characterId]
        : {};
      const characterItems = itemsByOwnerId.get(String(characterId)) || [];
      return buildPlayerSummary(
        characterId,
        character,
        accountKey,
        account,
        characterSkills,
        characterItems,
        references,
      );
    })
    .sort((left, right) => {
      const nameComparison = left.characterName.localeCompare(right.characterName);
      if (nameComparison !== 0) {
        return nameComparison;
      }
      return left.characterId.localeCompare(right.characterId);
    });
}

function buildPlayerDetail(characterId, tables, references) {
  const normalizedCharacterId = String(characterId);
  const wallet = tables.wallets?.[normalizedCharacterId];
  const character = withLiveWallet(tables.characters?.[normalizedCharacterId], wallet);
  if (!isPlainObject(character)) {
    throw new Error(`Character ${normalizedCharacterId} was not found.`);
  }

  const { accountKeyById, accountById } = buildAccountMaps(tables.accounts);
  const accountId = String(character?.accountId ?? "");
  const accountKey = accountKeyById.get(accountId) || "";
  const account = accountById.get(accountId);
  if (!accountKey || !isPlainObject(account)) {
    throw new Error(`Account ${accountId || "unknown"} for character ${normalizedCharacterId} was not found.`);
  }

  const skills = isPlainObject(tables.skills?.[normalizedCharacterId])
    ? tables.skills[normalizedCharacterId]
    : {};
  const items = Object.values(tables.items || {}).filter(
    (item) => String(item?.ownerID ?? "") === normalizedCharacterId,
  );
  const summary = buildPlayerSummary(
    normalizedCharacterId,
    character,
    accountKey,
    account,
    skills,
    items,
    references,
  );

  return {
    summary,
    originalAccountKey: accountKey,
    accountName: accountKey,
    account: cloneValue(account),
    characterId: normalizedCharacterId,
    character: cloneValue(character),
    skills: cloneValue(skills),
    items: Object.fromEntries(
      items
        .map((item) => [String(item.itemID), cloneValue(item)])
        .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey)),
    ),
    skillsList: buildSkillList(skills),
    itemsList: buildItemList(normalizedCharacterId, items, references),
    metrics: {
      itemCount: summary.itemCount,
      shipCount: summary.shipCount,
      skillCount: summary.skillCount,
      walletJournalCount: Array.isArray((wallet || character)?.walletJournal)
        ? (wallet || character).walletJournal.length
        : 0,
      bookmarkCount: Array.isArray(character?.bookmarks)
        ? character.bookmarks.length
        : 0,
    },
    references: {
      corporationName: summary.corporationName,
      stationName: summary.stationName,
      solarSystemName: summary.solarSystemName,
      shipName: summary.shipName,
    },
    warningMessages: [...summary.warningMessages],
  };
}

function databaseExists() {
  return fs.existsSync(databasePath);
}

// Pilot roster: one summary per live character, every account, and the seed
// the editor uses to mint new item IDs.
function listPilots() {
  const tables = loadPlayerTables();
  const references = loadPlayerReferenceMaps(tables);
  const { accountKeyById } = buildAccountMaps(tables.accounts);
  const liveCharacters = Object.values(tables.characters)
    .filter((character) => character?.isDeleted !== true);
  return {
    generatedAt: new Date().toISOString(),
    paths: { databasePath, staticDataRoot: dataRoot },
    pilots: buildPlayerList(tables, references).map((pilot) => ({
      ...pilot,
      hasAccount: accountKeyById.has(String(pilot.accountId ?? "")),
    })),
    accounts: Object.entries(tables.accounts).map(([name, account]) => ({
      name,
      id: account?.id ?? null,
      banned: Boolean(account?.banned),
      isGM: deriveAccountIsGM(account),
      characterCount: liveCharacters
        .filter((character) => String(character?.accountId ?? "") === String(account?.id ?? "")).length,
    })),
    nextItemIdSeed: buildNextItemIdSeed(tables.items, tables.identityState),
  };
}

function getPilot(characterId) {
  const tables = loadPlayerTables();
  return {
    ...buildPlayerDetail(characterId, tables, loadPlayerReferenceMaps(tables)),
    nextItemIdSeed: buildNextItemIdSeed(tables.items, tables.identityState),
  };
}

// The catalogs the pilot editor offers: every published skill (with its rank)
// and every published ship hull.
function getPilotCatalog() {
  const tables = loadPlayerTables();
  return {
    skills: buildSkillCatalog(tables.skills, loadSkillTypes(), loadSkillRanksByTypeID()),
    ships: buildShipCatalog(loadShipTypes()),
  };
}

// For every type: its inventory icon (iconID resolved through the itemIcons
// table) and its graphicID, which names its renders in the client's resource
// index (<iconFolder>/<graphicID>_512.jpg).
// Categories whose client art is a hull render rather than an inventory icon:
// ships, drones, fighters, starbases, deployables, structures and orbitals.
const RENDERED_CATEGORIES = new Set([6, 18, 22, 23, 40, 46, 65, 87]);

function getTypeIcons() {
  const iconsByID = loadCatalog("itemIcons").iconsByID || {};
  const icons = {};
  const graphics = {};
  for (const type of loadItemTypes()) {
    if (!type) continue;
    const iconFile = type.iconID != null ? iconsByID[String(type.iconID)] : null;
    if (iconFile) icons[type.typeID] = iconFile;
    if (type.graphicID != null && RENDERED_CATEGORIES.has(Number(type.categoryID))) {
      graphics[type.typeID] = type.graphicID;
    }
  }
  return { icons, graphics };
}

function getCharacterPortrait(characterId, size = 256) {
  const filePath = portraitImageStore.findCharacterPortraitPath(Number(characterId), Number(size) || 256);
  if (!filePath || !fs.existsSync(filePath)) return { characterId: Number(characterId), found: false };
  return {
    characterId: Number(characterId),
    found: true,
    contentType: filePath.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg",
    base64: fs.readFileSync(filePath).toString("base64"),
  };
}

function searchDatabaseTypes(kind, queryText) {
  const normalizedQuery = String(queryText || "").trim().toLowerCase();
  switch (kind) {
    case "ship":
      return buildShipCatalog(loadShipTypes())
        .filter((entry) => !normalizedQuery ||
          `${entry.name} ${entry.groupName}`.toLowerCase().includes(normalizedQuery))
        .slice(0, 80);
    case "item":
      return buildItemTypeSearchResults(loadItemTypes(), queryText, 80);
    default:
      throw new Error(`Unknown database type search kind "${kind}". Use "ship" or "item".`);
  }
}

function requirePlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
}

function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function validateDatabaseSave(payload, tables) {
  const characterId = requireNonEmptyString(payload.characterId, "characterId");
  const originalAccountKey = requireNonEmptyString(
    payload.originalAccountKey,
    "originalAccountKey",
  );
  const accountName = requireNonEmptyString(payload.accountName, "accountName");

  if (!Object.prototype.hasOwnProperty.call(tables.characters, characterId)) {
    throw new Error(`Character ${characterId} was not found in SQLite.`);
  }
  if (!Object.prototype.hasOwnProperty.call(tables.accounts, originalAccountKey)) {
    throw new Error(`Account ${originalAccountKey} was not found in SQLite.`);
  }
  if (
    originalAccountKey !== accountName &&
    Object.prototype.hasOwnProperty.call(tables.accounts, accountName)
  ) {
    throw new Error(`An account named ${accountName} already exists in SQLite.`);
  }

  const accountId = String(payload.account?.id ?? "");
  const characterAccountId = String(payload.character?.accountId ?? "");
  if (!accountId || accountId !== characterAccountId) {
    throw new Error("account.id must match character.accountId.");
  }
  for (const [key, account] of Object.entries(tables.accounts)) {
    if (key !== originalAccountKey && String(account?.id ?? "") === accountId) {
      throw new Error(`Account id ${accountId} is already used by ${key}.`);
    }
  }

  // The server lowers a balance above the wallet limit at startup. Refusing it
  // here tells the operator now, instead of silently undoing the edit later.
  const characterBalance = payload.character?.balance;
  if (
    characterBalance !== undefined &&
    !(
      typeof characterBalance === "number" &&
      Number.isFinite(characterBalance) &&
      characterBalance >= 0 &&
      characterBalance <= MAX_WALLET_BALANCE
    )
  ) {
    throw new Error(
      `character.balance must be a number of 0 or more and no higher than ${MAX_WALLET_BALANCE.toLocaleString("en-US")} ISK.`,
    );
  }
  const plexBalance = payload.character?.plexBalance;
  if (plexBalance !== undefined && !(Number.isSafeInteger(plexBalance) && plexBalance >= 0)) {
    throw new Error("character.plexBalance must be a whole number of 0 or more.");
  }
  const aurBalance = payload.character?.aurBalance;
  if (
    aurBalance !== undefined &&
    !(typeof aurBalance === "number" && Number.isFinite(aurBalance) && aurBalance >= 0)
  ) {
    throw new Error("character.aurBalance must be a number of 0 or more.");
  }

  let skillPointTotal = 0;
  for (const [skillKey, skill] of Object.entries(payload.skills)) {
    requirePlainObject(skill, `skills.${skillKey}`);
    if (String(skill?.typeID ?? "") !== String(skillKey)) {
      throw new Error(`Skill ${skillKey} must have matching typeID.`);
    }
    if (
      skill?.ownerID != null &&
      String(skill.ownerID) !== characterId
    ) {
      throw new Error(`Skill ${skillKey} belongs to another character.`);
    }
    if (
      skill?.locationID != null &&
      String(skill.locationID) !== characterId
    ) {
      throw new Error(`Skill ${skillKey} has an invalid character location.`);
    }
    const skillPoints = Number(skill?.skillPoints ?? 0);
    if (!Number.isFinite(skillPoints) || skillPoints < 0) {
      throw new Error(`Skill ${skillKey} has invalid skillPoints.`);
    }
    skillPointTotal += skillPoints;
  }

  const characterSkillPoints = Number(payload.character?.skillPoints);
  if (
    !Number.isFinite(characterSkillPoints) ||
    Math.round(characterSkillPoints) !== Math.round(skillPointTotal)
  ) {
    throw new Error(
      `character.skillPoints must equal the skill total (${Math.round(skillPointTotal)}).`,
    );
  }

  const ownedItemKeys = [];
  for (const [itemKey, item] of Object.entries(tables.items)) {
    if (String(item?.ownerID ?? "") === characterId) {
      ownedItemKeys.push(String(itemKey));
    }
  }

  for (const [itemKey, item] of Object.entries(payload.items)) {
    requirePlainObject(item, `items.${itemKey}`);
    if (!isInventoryItemKey(itemKey)) {
      throw new Error(`Item key ${JSON.stringify(itemKey)} must be a positive safe integer; metadata rows are not editable inventory.`);
    }
    if (String(item?.itemID ?? "") !== String(itemKey)) {
      throw new Error(`Item ${itemKey} must have matching itemID.`);
    }
    if (String(item?.ownerID ?? "") !== characterId) {
      throw new Error(`Item ${itemKey} belongs to another character.`);
    }
    const existingItem = tables.items[String(itemKey)];
    if (
      existingItem &&
      String(existingItem?.ownerID ?? "") !== characterId
    ) {
      throw new Error(`Item id ${itemKey} is already owned by another character.`);
    }
  }

  const nextItems = { ...tables.items };
  for (const itemKey of ownedItemKeys) {
    delete nextItems[itemKey];
  }
  for (const [itemKey, item] of Object.entries(payload.items)) {
    nextItems[String(itemKey)] = item;
  }

  return {
    characterId,
    originalAccountKey,
    accountName,
    ownedItemKeys,
    nextItemID: buildNextItemIdSeed(nextItems, tables.identityState),
  };
}

function nextDatabaseBackupPath() {
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, "");
  let candidate = `${databasePath}.${timestamp}.bak`;
  let suffix = 2;
  while (fs.existsSync(candidate)) {
    candidate = `${databasePath}.${timestamp}-${suffix}.bak`;
    suffix += 1;
  }
  return candidate;
}

async function createDatabaseBackup(db) {
  const backupPath = nextDatabaseBackupPath();
  await db.backup(backupPath);

  const backupDb = openDatabase(backupPath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const quickCheck = backupDb.pragma("quick_check", { simple: true });
    if (quickCheck !== "ok") {
      throw new Error(`SQLite backup integrity check failed: ${quickCheck}`);
    }
  } finally {
    backupDb.close();
  }
  return backupPath;
}

function writeDatabasePlayer(db, payload, ownerFence) {
  const shared = db.pragma("application_id", { simple: true }) === APPLICATION_ID;
  // The shared views handle replacement in their INSTEAD OF INSERT triggers.
  const prepareUpsert = (table) => db.prepare(
    `INSERT INTO "${table}"(key, json) VALUES (?, ?)` +
      (shared ? "" : " ON CONFLICT(key) DO UPDATE SET json = excluded.json"),
  );
  const deleteAccount = db.prepare('DELETE FROM "accounts" WHERE key = ?');
  const upsertAccount = prepareUpsert("accounts");
  const upsertCharacter = prepareUpsert("characters");
  const upsertSkillMap = prepareUpsert("skills");
  const deleteItem = db.prepare('DELETE FROM "items" WHERE key = ?');
  const upsertItem = prepareUpsert("items");
  const upsertIdentity = prepareUpsert("identityState");
  const upsertWallet = () => prepareUpsert(WALLET_TABLE);

  const transaction = db.transaction(() => {
    // BEGIN IMMEDIATE has already taken SQLite's writer lock. This durable
    // recheck is deliberately the first statement, before any application-row
    // read or mutation, so lease replacement cannot race the commit.
    assertMaintenanceFenceInTransaction(db, ownerFence);
    const tables = readPlayerTablesFromDatabase(db);
    const context = validateDatabaseSave(payload, tables);
    // Keep the persisted role/chatRole consistent with the isGM flag the GUI
    // sends, so a GM toggle takes effect immediately and the login path (which
    // re-runs the same normalization) does not fight it.
    const accountJson = JSON.stringify(
      accountRoleProfiles.buildPersistedAccountRoleRecord(payload.account),
    );

    if (context.originalAccountKey !== context.accountName) {
      // The renamed account keeps its ID, which is unique in the typed table.
      deleteAccount.run(context.originalAccountKey);
    }
    upsertAccount.run(context.accountName, accountJson);
    // The character row keeps a copy of the balance fields; it is written too
    // so the two agree, but the wallet record below is the one the server uses.
    upsertCharacter.run(context.characterId, JSON.stringify(payload.character));
    const wallet = tables.wallets[context.characterId];
    const editedWallet = isPlainObject(wallet)
      ? buildEditedWallet(context.characterId, wallet, payload.character)
      : null;
    if (editedWallet) {
      upsertWallet().run(
        `${WALLET_KEY_PREFIX}${context.characterId}`,
        JSON.stringify(editedWallet),
      );
    }

    upsertSkillMap.run(context.characterId, JSON.stringify(payload.skills));
    for (const itemKey of context.ownedItemKeys) {
      deleteItem.run(itemKey);
    }
    for (const [itemKey, item] of Object.entries(payload.items)) {
      upsertItem.run(String(itemKey), JSON.stringify(item));
    }
    upsertIdentity.run("nextItemID", JSON.stringify(context.nextItemID));
  });

  transaction.immediate();
}

async function saveDatabasePlayer(payload) {
  requirePlainObject(payload, "Database save payload");

  requirePlainObject(payload.account, "account");
  requirePlainObject(payload.character, "character");
  requirePlainObject(payload.skills, "skills");
  requirePlainObject(payload.items, "items");

  return withExclusiveGameStoreMaintenance("database-save", async (gameStore) => {
    const db = openPlayerDatabase(false);
    let backupPath;
    try {
      const tables = db.transaction(() => readPlayerTablesFromDatabase(db))();
      validateDatabaseSave(payload, tables);
      backupPath = await createDatabaseBackup(db);
      // The backup may take long enough for several heartbeat intervals. Renew
      // synchronously immediately before the direct, bounded transaction.
      const ownerFence = gameStore.renewPersistenceOwnerLease();
      writeDatabasePlayer(db, payload, ownerFence);
    } finally {
      db.close();
    }

    return { ok: true, backupPath, pilot: getPilot(payload.characterId) };
  });
}

// --- Market daemon integration -------------------------------------------
// Market orders are owned by the external market daemon (marketDaemonHost:Port),
// not the local gamestore. These commands proxy to it over its newline-JSON RPC
// by reusing the server's own client, so the framing/protocol always matches.

async function withMarketClient(fn) {
  const { MarketDaemonClient } = require(
    path.join(rootDir, "server/src/services/market/marketDaemonClient"),
  );
  const client = new MarketDaemonClient();
  try {
    return await fn(client);
  } finally {
    if (client._socket) client._socket.destroy();
  }
}

// Names for market rows. Station records already carry their region and
// system names, so the solar system catalog only fills the gaps.
function buildMarketLocationLookups() {
  const types = new Map();
  for (const type of loadItemTypes()) {
    if (type && type.typeID != null) types.set(Number(type.typeID), String(type.name || ""));
  }
  const stations = new Map();
  const regions = new Map();
  const systems = new Map();
  for (const station of loadCatalog("stations").stations || []) {
    if (!station) continue;
    stations.set(Number(station.stationID), String(station.stationName || ""));
    if (station.regionName) regions.set(Number(station.regionID), String(station.regionName));
    if (station.solarSystemName) systems.set(Number(station.solarSystemID), String(station.solarSystemName));
  }
  for (const system of loadCatalog("solarSystems").solarSystems || []) {
    if (system && !systems.has(Number(system.solarSystemID))) {
      systems.set(Number(system.solarSystemID), String(system.solarSystemName || ""));
    }
  }
  return { types, stations, regions, systems };
}

function normalizeMarketOrder(order, lookups) {
  const row = order && order.row ? order.row : order || {};
  const typeId = Number(row.type_id ?? row.typeID ?? order.type_id ?? 0);
  const stationId = Number(row.station_id ?? row.stationID ?? 0);
  const regionId = Number(row.region_id ?? row.regionID ?? 0);
  const solarSystemId = Number(row.solar_system_id ?? row.solarSystemID ?? 0);
  const bid = Boolean(row.bid ?? order.bid ?? false);
  return {
    orderId: String(row.order_id ?? order.order_id ?? order.orderId ?? ""),
    ownerId: Number(order.owner_id ?? order.ownerId ?? row.owner_id ?? 0),
    isCorp: Boolean(order.is_corp ?? order.isCorp ?? false),
    state: String(order.state ?? "open"),
    typeId,
    typeName: lookups.types.get(typeId) || `Type ${typeId}`,
    bid,
    side: bid ? "buy" : "sell",
    price: Number(row.price ?? 0),
    volEntered: Number(row.vol_entered ?? row.volEntered ?? 0),
    volRemaining: Number(row.vol_remaining ?? row.volRemaining ?? 0),
    minVolume: Number(row.min_volume ?? row.minVolume ?? 1),
    durationDays: Number(row.duration_days ?? row.duration ?? 0),
    rangeValue: Number(row.range_value ?? row.range ?? 0),
    stationId,
    stationName: lookups.stations.get(stationId) || "",
    regionId,
    regionName: lookups.regions.get(regionId) || "",
    solarSystemId,
    solarSystemName: lookups.systems.get(solarSystemId) || "",
    source: String(row.source ?? order.source ?? ""),
    issuedAt: row.issued_at ?? order.issued_at ?? null,
  };
}

async function getMarketStatus() {
  return withMarketClient(async (client) => {
    const base = { host: client.host, port: client.port };
    try {
      await client.ensureConnected({ suppressConnectFailureLog: true });
      return { ...base, reachable: true };
    } catch (error) {
      return { ...base, reachable: false, error: String((error && error.message) || error) };
    }
  });
}

async function getMarketOrders(ownerId, isCorp) {
  const owner = Number(ownerId) || 0;
  if (!owner) {
    throw new Error("A character id is required to list market orders.");
  }
  const lookups = buildMarketLocationLookups();
  return withMarketClient(async (client) => {
    const result = await client.call("GetCharOrders", {
      owner_id: owner,
      is_corp: Boolean(isCorp),
    });
    const orders = Array.isArray(result) ? result : [];
    return {
      ownerId: owner,
      isCorp: Boolean(isCorp),
      orders: orders.map((order) => normalizeMarketOrder(order, lookups)),
    };
  });
}

async function getMarketBook(regionId, typeId) {
  const region = Number(regionId) || 0;
  const type = Number(typeId) || 0;
  if (!region || !type) {
    throw new Error("Both a region id and a type id are required to load the market book.");
  }
  const lookups = buildMarketLocationLookups();
  return withMarketClient(async (client) => {
    const book = await client.call("GetOrders", {
      region_id: region,
      type_id: type,
    });
    const sells = Array.isArray(book && book.sells) ? book.sells : [];
    const buys = Array.isArray(book && book.buys) ? book.buys : [];
    return {
      regionId: region,
      regionName: lookups.regions.get(region) || "",
      typeId: type,
      typeName: lookups.types.get(type) || `Type ${type}`,
      sells: sells.map((order) => normalizeMarketOrder(order, lookups)),
      buys: buys.map((order) => normalizeMarketOrder(order, lookups)),
    };
  });
}

function buildPlaceOrderRequest(payload) {
  requirePlainObject(payload, "Market order payload");
  const order = {
    owner_id: Number(payload.ownerId) || 0,
    is_corp: Boolean(payload.isCorp),
    station_id: Number(payload.stationId) || 0,
    type_id: Number(payload.typeId) || 0,
    price: Number(payload.price) || 0,
    quantity: Number(payload.quantity) || 0,
    min_volume: Number(payload.minVolume) || 1,
    duration_days: Number(payload.durationDays) || 0,
    range_value: Number(payload.rangeValue) || 0,
    bid: Boolean(payload.bid),
    source: String(payload.source || "player"),
  };
  if (!order.owner_id) throw new Error("Order owner (character) is required.");
  if (!order.type_id) throw new Error("Order item type is required.");
  if (!order.station_id) throw new Error("Order station is required.");
  if (!(order.price > 0)) throw new Error("Order price must be greater than zero.");
  if (!(order.quantity > 0)) throw new Error("Order quantity must be greater than zero.");
  return order;
}

async function placeMarketOrder(payload) {
  const order = buildPlaceOrderRequest(payload);
  return withMarketClient(async (client) => {
    const placed = await client.call("PlaceOrder", order);
    return {
      ok: true,
      orderId: String((placed && placed.order_id) || ""),
      placed,
    };
  });
}

async function cancelMarketOrder(orderId) {
  const id = String(orderId || "").trim();
  if (!id) {
    throw new Error("An order id is required to cancel a market order.");
  }
  return withMarketClient(async (client) => {
    const result = await client.call("CancelOrder", { order_id: id });
    return { ok: true, orderId: id, result };
  });
}

// Seed orders (source "seed", owner 0) are NOT player orders - ModifyOrder /
// CancelOrder cannot find them. They are seed *stock* keyed by (station,type)
// and are edited with AdjustSeedStock: delta_quantity changes quantity by a
// delta, and new_price SETS the price (a "price" field is ignored).
// The seeded quantity a station has for a type right now, read from the
// region's order book. 0 when the station has no seeded stock of it.
async function readSeedQuantity(client, stationId, typeId) {
  const station = (loadCatalog("stations").stations || [])
    .find((entry) => Number(entry && entry.stationID) === stationId);
  const regionId = Number(station && station.regionID) || 0;
  if (!regionId) throw new Error(`Station ${stationId} was not found in the static data.`);
  const book = await client.call("GetOrders", { region_id: regionId, type_id: typeId });
  const lookups = { types: new Map(), stations: new Map(), regions: new Map(), systems: new Map() };
  const seed = (Array.isArray(book && book.sells) ? book.sells : [])
    .map((order) => normalizeMarketOrder(order, lookups))
    .find((order) => order.source === "seed" && order.stationId === stationId);
  return seed ? seed.volRemaining : 0;
}

async function adjustSeedStock(payload) {
  requirePlainObject(payload, "Seed adjust payload");
  const request = {
    station_id: Number(payload.stationId) || 0,
    type_id: Number(payload.typeId) || 0,
    delta_quantity: Number(payload.deltaQuantity) || 0,
    reason: String(payload.reason || "config_editor"),
  };
  if (!request.station_id) throw new Error("Seed station id is required.");
  if (!request.type_id) throw new Error("Seed item type is required.");
  const newPrice = Number(payload.newPrice);
  if (Number.isFinite(newPrice) && newPrice > 0) {
    request.new_price = newPrice;
  }
  const hasTarget = payload.targetQuantity !== undefined && payload.targetQuantity !== null;
  const targetQuantity = Number(payload.targetQuantity);
  if (hasTarget && !(Number.isSafeInteger(targetQuantity) && targetQuantity >= 0)) {
    throw new Error("The seeded quantity must be a whole number of 0 or more.");
  }
  return withMarketClient(async (client) => {
    if (hasTarget) {
      // The market only takes a change. Work it out from the stock as it is
      // now, not as the editor last listed it: players may have bought since,
      // and a repeated request must not take the stock away twice.
      const current = await readSeedQuantity(client, request.station_id, request.type_id);
      request.delta_quantity = targetQuantity - current;
      if (request.delta_quantity === 0 && request.new_price === undefined) {
        return { ok: true, seed: null, unchanged: true };
      }
    }
    const seed = await client.call("AdjustSeedStock", request);
    return { ok: true, seed };
  });
}

// Modify = cancel the existing order then place a fresh one with the new terms
// (the daemon exposes no in-place edit). The payload carries both the order to
// cancel and the replacement order fields.
async function modifyMarketOrder(payload) {
  requirePlainObject(payload, "Market modify payload");
  const cancelId = String(payload.orderId ?? "").trim();
  if (!cancelId) {
    throw new Error("The order id to modify is required.");
  }
  const replacement = buildPlaceOrderRequest(payload);
  return withMarketClient(async (client) => {
    await client.call("CancelOrder", { order_id: cancelId });
    const placed = await client.call("PlaceOrder", replacement);
    return {
      ok: true,
      cancelledOrderId: cancelId,
      orderId: String((placed && placed.order_id) || ""),
      placed,
    };
  });
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function listKnownAlliances() {
  if (!fs.existsSync(databasePath)) {
    return [];
  }
  return withReadDatabase((db) => {
    let rows;
    try {
      rows = db.prepare("SELECT key, json FROM alliances").all();
    } catch (error) {
      return [];
    }
    const byId = new Map();
    for (const row of rows) {
      let parsed;
      try {
        parsed = JSON.parse(row.json);
      } catch (error) {
        continue;
      }
      const allianceID = Number(parsed && parsed.allianceID);
      if (!Number.isFinite(allianceID) || allianceID <= 0) {
        continue;
      }
      if (!byId.has(allianceID)) {
        byId.set(allianceID, {
          allianceID,
          allianceName: String((parsed && parsed.allianceName) || ""),
          shortName: String((parsed && parsed.shortName) || ""),
        });
      }
    }
    return [...byId.values()];
  });
}

// Scans every logo root, so logos still sitting in the pre-migration location
// are reported as present rather than looking like a missing upload.
function scanAllianceLogoSizes(allianceID) {
  const present = new Set();
  for (const { size, filePath } of allianceImageStore.listAllianceLogoPaths(allianceID)) {
    if (fs.existsSync(filePath)) {
      present.add(size);
    }
  }
  return [...present].sort((left, right) => left - right);
}

function scanAllianceLogoDirIds() {
  const ids = new Set();
  for (const dir of allianceImageStore.listAllianceLogoRoots()) {
    if (!fs.existsSync(dir)) {
      continue;
    }
    for (const entry of fs.readdirSync(dir)) {
      const match = /^(\d+)_\d+\.png$/i.exec(entry);
      if (match) {
        ids.add(Number(match[1]));
      }
    }
  }
  return [...ids];
}

function buildAllianceLogoPayload() {
  const alliances = listKnownAlliances().map((alliance) => {
    const sizes = scanAllianceLogoSizes(alliance.allianceID);
    return { ...alliance, sizes, hasLogo: sizes.length > 0 };
  });
  const known = new Set(alliances.map((alliance) => alliance.allianceID));
  // Surface any logos on disk whose alliance is not in the game database, so
  // the GUI can still list and manage (or clean up) them.
  for (const allianceID of scanAllianceLogoDirIds()) {
    if (known.has(allianceID)) {
      continue;
    }
    const sizes = scanAllianceLogoSizes(allianceID);
    alliances.push({
      allianceID,
      allianceName: "",
      shortName: "",
      sizes,
      hasLogo: sizes.length > 0,
    });
  }
  alliances.sort((left, right) => {
    const leftName = left.allianceName || String(left.allianceID);
    const rightName = right.allianceName || String(right.allianceID);
    return leftName.localeCompare(rightName);
  });
  return {
    paths: { allianceLogoRoot: allianceImageStore.getAllianceLogoRoot() },
    imageSizes: [...allianceImageStore.ALLIANCE_IMAGE_SIZES],
    defaultLogoPath: allianceImageStore.DEFAULT_ALLIANCE_LOGO_PATH,
    alliances,
  };
}

function requireAllianceId(payloadOrValue, action) {
  const raw = isPlainObject(payloadOrValue) ? payloadOrValue.allianceID : payloadOrValue;
  const allianceID = Number(raw);
  if (!Number.isSafeInteger(allianceID) || allianceID <= 0) {
    throw new Error(`A valid alliance ID is required to ${action}.`);
  }
  return allianceID;
}

// Returns the largest stored logo (or the default logo) as base64, so the GUI
// can preview it without a host path - under Docker the runtime logo root is
// inside the evejs-data volume.
function previewAllianceLogo(allianceIdText) {
  const allianceID = requireAllianceId(allianceIdText, "preview a logo");
  const stored = allianceImageStore.listAllianceLogoPaths(allianceID)
    .filter(({ filePath }) => fs.existsSync(filePath))
    .sort((left, right) => right.size - left.size)[0];
  const filePath = stored ? stored.filePath : allianceImageStore.DEFAULT_ALLIANCE_LOGO_PATH;
  if (!fs.existsSync(filePath)) {
    return { allianceID, isDefault: !stored, size: null, pngBase64: null };
  }
  return {
    allianceID,
    isDefault: !stored,
    size: stored ? stored.size : null,
    pngBase64: fs.readFileSync(filePath).toString("base64"),
  };
}

// The PNG travels as base64 in the payload rather than as a file path, so the
// import works the same when it runs inside the container. A host-side
// `sourcePath` is read and converted before delegation (see main()).
function readAllianceLogoImportPayload(payload) {
  if (isPlainObject(payload) && payload.sourcePath && !payload.pngBase64) {
    const sourcePath = String(payload.sourcePath).trim();
    if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
      throw new Error(`Source image not found: ${sourcePath}`);
    }
    const { sourcePath: _ignored, ...rest } = payload;
    return { ...rest, pngBase64: fs.readFileSync(sourcePath).toString("base64") };
  }
  return payload;
}

function importAllianceLogo(rawPayload) {
  const payload = readAllianceLogoImportPayload(rawPayload);
  const allianceID = requireAllianceId(payload, "import a logo");
  const buffer = Buffer.from(String(payload.pngBase64 || ""), "base64");
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error(
      "The source image must be a PNG file (alliance logos are served to the client as PNG).",
    );
  }
  const requestedSizes = Array.isArray(payload.sizes)
    ? payload.sizes.map(Number).filter((size) => Number.isFinite(size) && size > 0)
    : [];
  const sizes = requestedSizes.length > 0
    ? requestedSizes
    : [...allianceImageStore.ALLIANCE_IMAGE_SIZES];
  const stored = allianceImageStore.storeAllianceLogo(allianceID, buffer, { sizes });
  if (!stored.success) {
    throw new Error(stored.errorMsg || "Alliance logo publication failed.");
  }
  return { ok: true, ...stored.data };
}

function deleteAllianceLogo(payload) {
  const allianceID = requireAllianceId(payload, "remove a logo");
  const removed = [];
  for (const { size, filePath } of allianceImageStore.listAllianceLogoPaths(allianceID)) {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      removed.push(size);
    }
  }
  return { ok: true, allianceID, removed };
}

async function createAccount(payload) {
  requirePlainObject(payload, "Account create payload");
  const username = String(payload.username ?? "").trim();
  if (!username) {
    throw new Error("An account username is required.");
  }
  // GM/admin is the default for new accounts; only an explicit false opts out.
  const isGM = payload.isGM !== false;
  const password = String(payload.password ?? "");

  return withExclusiveGameStoreMaintenance("account-create", async (gameStore) => {
    const db = openPlayerDatabase(false);
    try {
      const existing = db.prepare('SELECT 1 FROM "accounts" WHERE key = ?').get(username);
      if (existing) {
        throw new Error(`An account named "${username}" already exists.`);
      }
      let maxId = 0;
      for (const row of db.prepare('SELECT json FROM "accounts"').all()) {
        try {
          const id = Number(JSON.parse(row.json).id);
          if (Number.isFinite(id) && id > maxId) {
            maxId = id;
          }
        } catch (error) {
          // ignore malformed account rows when computing the next id
        }
      }
      const nextId = maxId + 1;
      // The EVE client hashes the password before sending it, so we cannot
      // reproduce the exact login hash here; store a stable placeholder. Login
      // succeeds via devSkipPasswordValidation on this dev server.
      const passwordhash = crypto
        .createHash("sha1")
        .update(password, "utf8")
        .digest("hex");
      const account = accountRoleProfiles.buildPersistedAccountRoleRecord({
        passwordhash,
        id: nextId,
        isGM,
        banned: false,
      });
      // Keep the direct transaction short and immediately preceded by a durable
      // lease assertion. Normal owners cannot advance while maintenance is live.
      const ownerFence = gameStore.renewPersistenceOwnerLease();
      db.transaction(() => {
        // This runs after BEGIN IMMEDIATE has acquired SQLite's writer lock.
        // A revoked, replaced, non-exclusive, or expired lease fails before
        // the first application-row mutation.
        assertMaintenanceFenceInTransaction(db, ownerFence);
        db.prepare('INSERT INTO "accounts"(key, json) VALUES (?, ?)').run(
          username,
          JSON.stringify(account),
        );
      }).immediate();
      return {
        ok: true,
        username,
        accountId: nextId,
        isGM: account.isGM === true,
        note:
          "Password validation is skipped on this server (devSkipPasswordValidation), " +
          "so this account logs in with any password. It has no character yet — " +
          "create one from the game client.",
      };
    } finally {
      db.close();
    }
  });
}

// Regions that have at least one station, for the market book picker.
function listMarketRegions() {
  const regions = new Map();
  for (const station of loadCatalog("stations").stations || []) {
    if (station && station.regionID && !regions.has(station.regionID)) {
      regions.set(station.regionID, String(station.regionName || station.regionID));
    }
  }
  return [...regions].map(([regionID, regionName]) => ({ regionID, regionName }))
    .sort((left, right) => left.regionName.localeCompare(right.regionName));
}

// ---- Command table ----------------------------------------------------------
//
// Every command takes (args, payload): positional string arguments and an
// optional JSON payload. WRITE_COMMANDS take GameStore's maintenance lease, so
// long-lived callers run them in a fresh process (core/cli.js): a lease holder
// must shut GameStore down and exit, which a shared process cannot do.

const COMMANDS = {
  "settings-export": () => buildConfigExportPayload(),
  "settings-save": (args, payload) => saveConfig(payload),
  "database-status": () => ({ databasePath, dataRoot, exists: databaseExists() }),
  pilots: () => listPilots(),
  pilot: ([characterId]) => getPilot(characterId),
  "pilot-catalog": () => getPilotCatalog(),
  "pilot-save": (args, payload) => saveDatabasePlayer(payload),
  "pilot-portrait": ([characterId, size]) => getCharacterPortrait(characterId, size),
  "type-search": ([kind, query]) => searchDatabaseTypes(kind || "item", query || ""),
  "type-icons": () => getTypeIcons(),
  "account-create": (args, payload) => createAccount(payload),
  "market-status": () => getMarketStatus(),
  "market-orders": ([ownerId, scope]) => getMarketOrders(ownerId, scope === "corp"),
  "market-book": ([regionId, typeId]) => getMarketBook(regionId, typeId),
  "market-regions": () => listMarketRegions(),
  "market-place": (args, payload) => placeMarketOrder(payload),
  "market-cancel": ([orderId]) => cancelMarketOrder(orderId),
  "market-modify": (args, payload) => modifyMarketOrder(payload),
  "market-adjust-seed": (args, payload) => adjustSeedStock(payload),
  alliances: () => buildAllianceLogoPayload(),
  "alliance-logo": ([allianceId]) => previewAllianceLogo(allianceId),
  "alliance-logo-import": (args, payload) => importAllianceLogo(payload),
  "alliance-logo-delete": (args, payload) => deleteAllianceLogo(payload),
};

const WRITE_COMMANDS = new Set(["pilot-save", "account-create"]);

async function runCommand(command, args = [], payload = {}) {
  const handler = COMMANDS[command];
  if (!handler) {
    throw new Error(`Unknown command "${command}". Use one of: ${Object.keys(COMMANDS).join(", ")}.`);
  }
  return handler(Array.isArray(args) ? args.map(String) : [], payload ?? {});
}

module.exports = {
  COMMANDS,
  WRITE_COMMANDS,
  closeReadConnection,
  readAllianceLogoImportPayload,
  rootDir,
  runCommand,
  setKeepReadConnection,
};
