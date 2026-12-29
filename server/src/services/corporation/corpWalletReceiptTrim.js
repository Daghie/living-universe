"use strict";

// Trims a corporation wallet division's adjustment receipts
// (wallet.divisions[key].adjustmentReceipts), which stock EveJS never removes.
//
// Stock writes one receipt per keyed corporation wallet adjustment
// (options.idempotencyKey, corpWalletState.applyAdjustCorporationWalletDivisionBalance)
// and keeps it forever, and every keyed corporation command clones and
// serializes the whole corporation row several times, so each corporation
// wallet write costs more the longer the corporation has existed. One player
// corp's wallet row reached about 10 MB, three quarters of it receipts. The map
// is read by key only (a replay of the same key answers from its receipt),
// nothing scans it, and the wallet worker strips it from the projection it
// publishes.
//
// RETENTION. Keep the newest KEEP_NEWEST receipts; above that, also keep any
// receipt dated within RECENT_WINDOW_MS of the newest receipt in the same map,
// up to CEILING. "Newest" is always a receipt's own journal date, never the
// clock, so downtime does not age receipts. Age order is insertion order:
// corpWalletState appends each new receipt.
//
// BATCHES. A trim on a write removes nothing until at least BATCH receipts can
// go, and then removes them all. The short save path for one payment
// (gameStore/shared-schema/walletChargeSql.js) needs every old receipt to be
// there, so a write that removes one takes the full save of the whole wallet.
// Past CEILING a write trims down to a batch below it, so the next BATCH
// writes have room and the map never holds more than CEILING after a write. The
// boot pass is one full save whatever it removes, so it removes any number.
//
// NEVER REMOVED, AND NOT COUNTED towards the limits: a key with a protected
// prefix (PROTECTED_PREFIXES: the families stock keeps forever on the character
// side, whose settlements may retry long after they started), an integer-like
// key (object key order would put it first, out of age order), and a value not
// shaped { fingerprint, result }. The receipt just written is never removed,
// nor anything after it.
//
// ACCEPTED RISK (decided 2026-11-22): a replay of a key older than what is kept
// finds no receipt and applies the adjustment again. Stock chose "never evict a
// still-replayable key"; this chooses a bounded row. A durable retry of a keyed
// corp adjustment has to land within 2,048 receipts or 2 days of its first try,
// or use a protected prefix.
//
// SWITCH: walletReceiptTrimEnabled (config/xeve.json, default on; a change
// applies when the server restarts). Off leaves the receipts exactly as stock
// would. Nothing here throws to its caller: a failure
// removes nothing, which is the stock result, and never stops a payment.
//
// `authorityReceipts` (capped by stock), the character receipt lists and
// `wallet.operationsByID` are not touched.

const path = require("path");

const KEEP_NEWEST = 2048;
const BATCH = 256;
const TRIM_ABOVE = KEEP_NEWEST + BATCH;
const RECENT_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
const CEILING = 8192;
// The boot pass's own budget, and the uptime past which it does not start. The
// parent gives the wallet process 45 s from its fork to report READY, and a
// timeout fails the boot; a pass started before 15 s and stopped at 1 s is far
// inside what is left.
const BOOT_BUDGET_MS = 1000;
const SKIP_AFTER_UPTIME_S = 15;
const CORPORATION_PREFIX = "corporation:";
const LOG_INTERVAL_MS = 60 * 1000;
const PROTECTED_PREFIXES = Object.freeze([
  "contract:",
  "incursion:",
  "freelance:",
  "flashpoint-v1:",
  "campaign:",
  "discovery:",
  "nodegraph:",
  // These owners can retry a committed adjustment after a long interruption.
  "pco:",
  "assigned-repair:",
  "pcr-accept:",
  // Stock 261223.2 retries a pending medal award (corpService.js settleMedalAward) with the same key.
  "medal-award:",
]);
const FILETIME_UNIX_EPOCH = 116444736000000000n;
const FILETIME_TICKS_PER_MS = 10000n;
const INTEGER_LIKE = /^\d+$/;

function isPlainMap(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isProtectedKey(key) {
  if (INTEGER_LIKE.test(key)) return true;
  return PROTECTED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

// A receipt the trim may remove: an ordinary key holding { fingerprint, result }.
function isTrimmable(key, value) {
  return !isProtectedKey(key) &&
    isPlainMap(value) &&
    typeof value.fingerprint === "string" &&
    Object.prototype.hasOwnProperty.call(value, "result");
}

// A receipt's date in Unix ms, from its journal entry's filetime, or null (a
// zero-delta adjustment has no journal entry). A null date is never "recent".
function timeOf(entry) {
  try {
    const raw = entry && entry.result && entry.result.data && entry.result.data.journalEntry
      ? entry.result.data.journalEntry.transactionDate
      : null;
    if (raw === null || raw === undefined || raw === "") return null;
    const filetime = typeof raw === "bigint" ? raw : BigInt(String(raw));
    if (filetime <= FILETIME_UNIX_EPOCH) return null;
    const ms = Number((filetime - FILETIME_UNIX_EPOCH) / FILETIME_TICKS_PER_MS);
    return Number.isFinite(ms) ? ms : null;
  } catch (_) {
    return null;
  }
}

function newestTimeOf(receipts, keys) {
  let newest = null;
  for (const key of keys) {
    const ms = timeOf(receipts[key]);
    if (ms !== null && (newest === null || ms > newest)) newest = ms;
  }
  return newest;
}

// Which keys to remove, oldest first. Pure: reads the map, changes nothing.
// options.newestMs is the date the recent window is measured from (null: the
// newest date in the map); options.keepKey is never removed, nor anything after it;
// options.batch is the least number worth a write (default BATCH; 1 at boot).
function planTrim(receipts, options = {}) {
  const none = (total, trimmable) => ({ remove: [], total, trimmable, kept: trimmable });
  if (!isPlainMap(receipts)) return none(0, 0);
  const keys = Object.keys(receipts);
  if (keys.length <= TRIM_ABOVE) return none(keys.length, null);
  const trimmable = keys.filter((key) => isTrimmable(key, receipts[key]));
  if (trimmable.length <= TRIM_ABOVE) return none(keys.length, trimmable.length);
  let newestMs = Number.isFinite(options.newestMs) ? options.newestMs : null;
  if (newestMs === null) newestMs = newestTimeOf(receipts, trimmable);
  const floorMs = newestMs === null ? null : newestMs - RECENT_WINDOW_MS;
  const batch = options.batch || BATCH;
  const pastCeiling = trimmable.length > CEILING;
  const recentLimit = pastCeiling && batch > 1 ? CEILING - batch : CEILING;
  let count = trimmable.length;
  const remove = [];
  for (const key of trimmable) {
    if (count <= KEEP_NEWEST || key === options.keepKey) break;
    const ms = timeOf(receipts[key]);
    const recent = floorMs !== null && ms !== null && ms >= floorMs;
    // The first recent receipt ends the trim, unless the map is past the ceiling.
    if (recent && count <= recentLimit) break;
    remove.push(key);
    count -= 1;
  }
  if (remove.length < batch && !pastCeiling) return none(keys.length, trimmable.length);
  return { remove, total: keys.length, trimmable: trimmable.length, kept: count };
}

function removeKeys(receipts, keys) {
  for (const key of keys) delete receipts[key];
  return keys.length;
}

function divisionsOf(record) {
  const divisions = record && isPlainMap(record.wallet) ? record.wallet.divisions : null;
  return isPlainMap(divisions) ? Object.values(divisions).filter(isPlainMap) : [];
}

function wouldTrim(record) {
  return divisionsOf(record).some((division) => planTrim(division.adjustmentReceipts, { batch: 1 }).remove.length > 0);
}

// The setting. Each process resolves its config once, at start, and the writes
// and the boot pass run in the wallet worker, which has a config of its own:
// a change to walletReceiptTrimEnabled applies when the server restarts. The
// module is looked up once; reading the property per call costs nothing. An
// absent or non-boolean value is the schema's default (on); a config that
// cannot be read trims nothing.
let configModule = null;
function readEnabled() {
  try {
    if (configModule === null) configModule = require(path.join(__dirname, "../../config"));
    return configModule.walletReceiptTrimEnabled !== false;
  } catch (_) {
    return false;
  }
}

function defaultLog() {
  return require(path.join(__dirname, "../../utils/logger"));
}

// options: isEnabled() -> boolean, log { info, warn }, now() -> ms. All optional;
// the module's own instance reads the setting and logs through utils/logger.
function create(options = {}) {
  const isEnabled = typeof options.isEnabled === "function" ? options.isEnabled : readEnabled;
  const getLog = options.log ? () => options.log : defaultLog;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const stats = { writeTrims: 0, writeRemoved: 0, bootRuns: 0, bootRemoved: 0, lastBoot: null };
  let lastLogAt = -Infinity;
  let pendingTrims = 0;
  let pendingRemoved = 0;

  function enabled() {
    try {
      return isEnabled() === true;
    } catch (_) {
      return false;
    }
  }

  // After the receipt for context.newestKey was added to `receipts` in place,
  // inside the same updateCorporationRuntime write as the payment. Returns
  // { removed, total, kept }, or null when nothing was removed. It neither
  // counts nor logs: the write may still fail, so the caller reports a trim
  // through noteCommittedTrim once the write succeeded. Never throws.
  function trimOnWrite(receipts, context = {}) {
    try {
      if (!isPlainMap(receipts) || !enabled()) return null;
      const newestKey = typeof context.newestKey === "string" ? context.newestKey : undefined;
      const plan = planTrim(receipts, {
        keepKey: newestKey,
        newestMs: newestKey === undefined ? null : timeOf(receipts[newestKey]),
      });
      if (plan.remove.length === 0) return null;
      removeKeys(receipts, plan.remove);
      return { removed: plan.remove.length, total: plan.total, kept: plan.kept };
    } catch (_) {
      return null;
    }
  }

  // Counts and logs (at most once a minute, with a running total) a trim whose
  // write committed. context: { corporationID, divisionKey }. Never throws.
  function noteCommittedTrim(trim, context = {}) {
    try {
      if (!trim || !(trim.removed > 0)) return;
      stats.writeTrims += 1;
      stats.writeRemoved += trim.removed;
      pendingTrims += 1;
      pendingRemoved += trim.removed;
      const at = now();
      if (at - lastLogAt < LOG_INTERVAL_MS) return;
      lastLogAt = at;
      const where = `corporation ${Number(context.corporationID) || 0} division ${String(context.divisionKey || "?")}`;
      const since = pendingTrims > 1 ? `; ${pendingRemoved} removed in ${pendingTrims} trims since the last line` : "";
      getLog().info(`[CorpWalletReceiptTrim] trimmed ${trim.removed} of ${trim.total} adjustment receipt(s) in ${where}, kept ${trim.kept} trimmable${since}`);
      pendingTrims = 0;
      pendingRemoved = 0;
    } catch (_) {
      // Reporting never affects the payment.
    }
  }

  // The boot variant: the window is measured from the newest date in the map, and
  // any number of receipts goes, because the pass is one full save anyway.
  function trimAtBoot(receipts) {
    if (!isPlainMap(receipts) || !enabled()) return 0;
    return removeKeys(receipts, planTrim(receipts, { batch: 1 }).remove);
  }

  // The corporation rows the pass looks at. With passOptions.readTable (the raw,
  // uncloned table; read only, never changed here) only the "corporation:" keys
  // are visited and nothing is cloned; without it, the owner's listing (which
  // clones every row) is the fallback.
  function candidateRows(ownerState, passOptions) {
    if (typeof passOptions.readTable === "function") {
      const table = passOptions.readTable();
      if (!isPlainMap(table)) return [];
      return Object.keys(table).filter((key) => key.startsWith(CORPORATION_PREFIX)).map((key) => table[key]);
    }
    return ownerState.listOwnedRecords() || [];
  }

  // The wallet worker's boot pass, before it reports READY. Trimming on write
  // only reaches a division when it next takes a keyed adjustment, so a
  // corporation whose receipts piled up before this, or that seldom pays, would
  // keep its whole map. This trims every owned corporation row with a division
  // over the limit, through the owner's own update (which clones only that row),
  // then flushes once. Skipped when switched off or when the process is already
  // SKIP_AFTER_UPTIME_S old; stops starting rows at the budget. Never throws; a
  // failure leaves that row as it was.
  function trimOwnedCorporations(ownerState, passOptions = {}) {
    const summary = { ran: false, rows: 0, written: 0, removed: 0, failed: 0, stopped: false, flushed: null, ms: 0 };
    const started = now();
    try {
      if (!enabled()) return { ...summary, skipped: "disabled" };
      if (!ownerState || typeof ownerState.listOwnedRecords !== "function" ||
          typeof ownerState.updateCorporationRuntime !== "function") {
        return { ...summary, skipped: "owner state unavailable" };
      }
      const uptimeS = Number.isFinite(passOptions.uptimeS) ? passOptions.uptimeS : process.uptime();
      if (uptimeS > SKIP_AFTER_UPTIME_S) {
        getLog().warn(`[CorpWalletReceiptTrim] boot pass skipped, the wallet process is already ${Math.round(uptimeS)} s old (limit ${SKIP_AFTER_UPTIME_S} s); nothing trimmed`);
        return { ...summary, skipped: "start budget" };
      }
      summary.ran = true;
      const budgetMs = Number.isFinite(passOptions.budgetMs) ? passOptions.budgetMs : BOOT_BUDGET_MS;
      let records = [];
      try {
        records = candidateRows(ownerState, passOptions);
      } catch (error) {
        getLog().warn(`[CorpWalletReceiptTrim] boot pass could not list wallet rows (${error && error.message}); nothing trimmed`);
        records = [];
      }
      for (const record of records) {
        if (now() - started >= budgetMs) {
          summary.stopped = true;
          break;
        }
        try {
          if (!record || typeof record !== "object" || Math.trunc(Number(record.characterID) || 0) > 0) continue;
          const corporationID = Math.trunc(Number(record.corporationID) || 0);
          if (corporationID <= 0 || !wouldTrim(record)) continue;
          summary.rows += 1;
          let removed = 0;
          const write = ownerState.updateCorporationRuntime(corporationID, (runtime) => {
            removed = 0;
            for (const division of divisionsOf(runtime)) removed += trimAtBoot(division.adjustmentReceipts);
            return runtime;
          });
          if (write && write.success === true) {
            summary.written += 1;
            summary.removed += removed;
          } else {
            summary.failed += 1;
            getLog().warn(`[CorpWalletReceiptTrim] boot trim of corporation ${corporationID} not written (${write && write.errorMsg || "no result"})`);
          }
        } catch (error) {
          summary.failed += 1;
          getLog().warn(`[CorpWalletReceiptTrim] boot trim of a corporation row failed (${error && error.message}); it stays as it was`);
        }
      }
      if (summary.written > 0 && typeof ownerState.flushSync === "function") {
        try {
          const flush = ownerState.flushSync();
          summary.flushed = Boolean(flush && flush.success === true);
          if (!summary.flushed) {
            getLog().warn(`[CorpWalletReceiptTrim] boot trim flush failed (${flush && flush.errorMsg || "no result"}); the next wallet commit persists it`);
          }
        } catch (error) {
          summary.flushed = false;
          getLog().warn(`[CorpWalletReceiptTrim] boot trim flush failed (${error && error.message}); the next wallet commit persists it`);
        }
      }
      summary.ms = now() - started;
      if (summary.rows > 0 || summary.stopped) {
        getLog().info(`[CorpWalletReceiptTrim] boot pass removed ${summary.removed} adjustment receipt(s) from ${summary.written} corporation row(s)` +
          `${summary.failed ? `, ${summary.failed} failed` : ""}${summary.stopped ? `, stopped at the ${budgetMs} ms budget` : ""} (${summary.ms} ms)`);
      }
      stats.bootRuns += 1;
      stats.bootRemoved += summary.removed;
      stats.lastBoot = { ...summary };
    } catch (error) {
      try {
        getLog().warn(`[CorpWalletReceiptTrim] boot pass failed (${error && error.message}); receipts stay as they were`);
      } catch (_) {
        // Never throw from the worker's onStart.
      }
    }
    return summary;
  }

  return Object.freeze({
    trimOnWrite,
    noteCommittedTrim,
    trimAtBoot,
    trimOwnedCorporations,
    stats: () => ({ ...stats }),
  });
}

const shared = create();

module.exports = {
  BATCH,
  BOOT_BUDGET_MS,
  CEILING,
  KEEP_NEWEST,
  PROTECTED_PREFIXES,
  RECENT_WINDOW_MS,
  SKIP_AFTER_UPTIME_S,
  TRIM_ABOVE,
  create,
  isTrimmable,
  planTrim,
  readEnabled,
  timeOf,
  trimOnWrite: shared.trimOnWrite,
  noteCommittedTrim: shared.noteCommittedTrim,
  trimOwnedCorporations: shared.trimOwnedCorporations,
  stats: shared.stats,
};
