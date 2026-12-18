"use strict";

const { isPending: isPersistencePending, pendingError, refusedError } = require("../../../_secondary/persistencePending");
const { getSyncWaitMs } = require("../../../_secondary/persistenceSyncBudget");

// Who owns the ships.
//
// Clogs settled this on 2026-08-29: a corporation owns its hulls, a pilot is
// issued one and returns it or loses it, and a pilot owns nothing personally.
// Before this file, nothing owned anything -- a loss incremented
// `actor.replacementCount` and a ship appeared out of nowhere
// (`livingUniverseRuntime.js:1782`). Replacement is a stock check now, and the
// check is allowed to answer no.
//
// The unit here is a CORPORATION'S STOCK, not a pilot's inventory, which is what
// keeps the row count small: one row per (corporation, hull) rather than
// Dhaginator's row per hull, module, rig, charge, drone and cargo stack. A
// world of 400 pilots is a few hundred rows rather than tens of thousands.
//
// Three numbers live on a stock row and they answer different questions:
//   onHand  -- hulls sitting in the corporation's stock, available to be drawn
//   issued  -- hulls currently out with a pilot, still corporation property
//   lost    -- hulls destroyed, gone for good; the count exists so a shortfall
//              can be read off the ledger rather than inferred from a metric
//
// Every movement writes a RECEIPT naming the authority that moved the hull and
// why. The decision item records receipt discipline as not in question under any
// of the three ownership options, so it is here rather than deferred: a stock
// number nobody can explain is how an economy quietly stops adding up. Receipts
// are a bounded ring, because a busy world writes one per loss.
//
// One gameStore table, per CLAUDE.md -- not a second SQLite file, and not a
// private map beside the runtime that a restart forgets.

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const {
  createTableRepository,
} = require(path.join(__dirname, "../../../gameStore/tableRepository"));

const CORPORATION_STOCK_TABLE = "livingCorporationStock";

// The schema the rows on disk are written against. It is stamped on the meta
// row so a later shape change can be told from a world that never had one.
const STOCK_SCHEMA_VERSION = 1;

const DEFAULT_MAX_RECEIPT_ROWS = 20_000;

// Where a hull came from or went, on the receipt. Free text would be unqueryable
// within a week.
const RECEIPT_KIND = Object.freeze({
  GENESIS: "genesis",
  PRODUCTION: "production",
  DRAW: "draw",
  RETURN: "return",
  LOSS: "loss",
  DEFICIT: "deficit",
});

// Why a draw was refused. These are the whole point of the file: a caller that
// cannot tell "this corporation has never held this hull" from "it is out of
// them" cannot decide whether to wait or to fly something else.
const REFUSAL = Object.freeze({
  NOT_HELD: "STOCK_NOT_HELD",
  EMPTY: "STOCK_EMPTY",
  TIER_TOO_LOW: "PILOT_SKILL_TIER_TOO_LOW",
});

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function getDefaultLogger() {
  return require(path.join(__dirname, "../../../utils/logger"));
}

function getTaxonomy() {
  return require(path.join(__dirname, "../governance/roleTaxonomy"));
}

// gameStore paths are slash-separated, so a segment that could carry a slash
// would address a different row than the one it names. Corporation IDs and ship
// type IDs are integers, so this is a guard against a caller handing in
// something else rather than a real expectation.
function isSafeSegment(value) {
  return /^[A-Za-z0-9_:.-]+$/.test(String(value || ""));
}

function stockKey(corporationID, shipTypeID) {
  return `${toInt(corporationID, 0)}/${toInt(shipTypeID, 0)}`;
}

function createCorporationStockLedger(options = {}) {
  const repo = options.repo || createTableRepository("in-space", { strict: true });
  const maxReceiptRows = Math.max(100, toInt(options.maxReceiptRows, DEFAULT_MAX_RECEIPT_ROWS));
  const now = typeof options.now === "function" ? options.now : simNow;
  let log = options.logger || null;

  function getLog() {
    if (!log) log = getDefaultLogger();
    return log;
  }

  let ensured = false;
  function ensureTable() {
    if (ensured) return;
    repo.ensureTable(CORPORATION_STOCK_TABLE);
    ensured = true;
  }

  function readPath(pathArg, fallback = null) {
    const result = repo.read(CORPORATION_STOCK_TABLE, pathArg);
    return result && result.success && result.data !== undefined && result.data !== null
      ? result.data
      : fallback;
  }

  function writePath(pathArg, value) {
    ensureTable();
    const result = repo.write(CORPORATION_STOCK_TABLE, pathArg, cloneValue(value));
    return Boolean(result && result.success === true);
  }

  function removePath(pathArg) {
    ensureTable();
    const result = repo.remove(CORPORATION_STOCK_TABLE, pathArg);
    return Boolean(result && result.success === true);
  }

  // b22 A2: journal handoff first (durable once the journal row is committed);
  // only a busy worker pays the synchronous fence, as before.
  function flushStock(options) {
    // b24 D1.3 site 3: name the custody transactions' fence in the slow-wait WARN. Label
    // only: they roll back on a throw, so a shorter wait would add rollbacks of batches
    // that still commit later. Resumable callers already pass their own bounded options.
    // b31 save-fence P3a: an unlabelled fence takes the custody operation around
    // it (stock.custody:<module>.<op>, see labelCustodyOps), then stock.custody.
    const fenceOptions = options && options.caller ? options
      : { ...(options || {}), caller: custodyLabel || "stock.custody" };
    // go1q 76: a fence that names its rows (the write scope a custody transaction
    // recorded) takes the row-scoped synchronous fence. The queued handoff path
    // cannot scope, so only the scoped fence is sent here; every unscoped fence
    // keeps handoff-first exactly as before. Durable-on-return is unchanged: the
    // scoped batch is submitted and waited for on the same direct lane.
    // go1q 85 (DIAG c34 stock fence Q4): only a scope that is SMALLER than the
    // table's dirty set buys anything - a boot bulk fence that names every dirty
    // key (genesis / pending returns) makes the store take the whole-table flush
    // anyway (gameStore flushSqliteTable's scope check), so it now keeps base's
    // queued handoff: durable with no wait while the worker is free, and the 5 s
    // sync deadline only when the worker is busy. A repo without the count (or a
    // null = no row-scoped lane) falls back to the same queued handoff.
    const scopeSize = fenceOptions && fenceOptions.onlyKeys instanceof Set
      ? fenceOptions.onlyKeys.size : 0;
    const dirtyCount = scopeSize > 0 && typeof repo.getDirtyRowCount === "function"
      ? repo.getDirtyRowCount(CORPORATION_STOCK_TABLE) : null;
    const narrows = Number.isFinite(dirtyCount) && scopeSize < dirtyCount;
    const result = typeof repo.flushTableSync === "function"
      ? (narrows
        ? repo.flushTableSync(CORPORATION_STOCK_TABLE, fenceOptions)
        : require(path.join(__dirname, "../../../gameStore/durableHandoff")).handoffOrSync(repo, CORPORATION_STOCK_TABLE, fenceOptions))
      : null;
    if (!result || result.success !== true) {
      if (isPersistencePending(result)) throw pendingError(result, "DEPLOYMENT_STOCK_FENCE_PENDING");
      throw new Error(result && result.errorMsg || "DEPLOYMENT_STOCK_FENCE_FAILED");
    }
  }

  // b31 save-fence P3a: name the custody operation that pays a fence, so a slow
  // stock.custody wait in the log says who waited (owner b30.2 10k log: 5001 ms,
  // then 5000 ms x5 in one tick, all plain "stock.custody"). Label only: the
  // outermost public operation wins (a deployment op that runs faction custody
  // is the deployment op), and options a caller passes keep their own caller.
  let custodyLabel = null;
  function withCustodyLabel(label, run) {
    if (custodyLabel) return run();
    custodyLabel = label;
    try { return run(); } finally { custodyLabel = null; }
  }
  function labelCustodyOps(prefix, api, aliases = {}) {
    for (const key of Object.keys(api)) {
      const descriptor = Object.getOwnPropertyDescriptor(api, key);
      if (!descriptor || typeof descriptor.value !== "function" || !descriptor.writable) continue;
      const fn = descriptor.value;
      const label = `stock.custody:${aliases[key] || `${prefix}.${key}`}`;
      api[key] = function labelledCustodyOp(...args) {
        return withCustodyLabel(label, () => fn.apply(this, args));
      };
    }
    return api;
  }

  const factionAccess = require(path.join(__dirname, "./livingFactionAccess")).createFactionAccess({
    getWorld: () => options.worldData || require(path.join(__dirname, "../../worldData")),
    readPlan: () => require(path.join(__dirname, "./livingTerritories")).forRepository(repo),
  });
  // Both custody paths fence through here. Inside deferFences the per-operation
  // fence is postponed to one flush at the end: every operation still commits or
  // rolls back on its own in the cache, only its trip to disk is shared. That is
  // for a synchronous bulk replay whose inputs survive a crash and whose tokens
  // replay idempotently -- boot's pending hull returns, which were 1,926 whole
  // table flushes on one tick. Nothing else can read the rows mid-loop.
  let fenceDeferDepth = 0;
  let fenceDeferred = false;
  let fenceContext;
  function withFenceContext(run, options) {
    const previous = fenceContext;
    fenceContext = options;
    try { return run(); } finally { fenceContext = previous; }
  }
  function fenceStock(options = fenceContext) {
    if (fenceDeferDepth > 0) { fenceDeferred = true; return { success: true, deferred: true }; }
    // FINAL-76 F2: a row-scoped fence names its rows and would otherwise drop the context stageFences
    // set for the whole run (bounded syncWaitMs, caller stock.freight) in its fallback branch: merge it
    // under the caller's own options (a caller that names itself keeps its own). Default queue path unaffected.
    if (options && !options.caller && fenceContext) options = { ...fenceContext, ...options };
    // Resource/deployment transactions rely on a failed fence throwing. Bulk
    // replay may defer the fence, but must retain that failure contract.
    if (typeof repo.flushTableSync === "function") flushStock(options);
  }
  function deferFences(run) {
    fenceDeferDepth += 1;
    try { return run(); } finally {
      fenceDeferDepth -= 1;
      if (fenceDeferDepth === 0 && fenceDeferred) { fenceStock(); fenceDeferred = false; }
    }
  }
  // #272: deferFences for one resumable step whose caller waits off the tick
  // thread. The operation commits in the cache as usual; its fence becomes a
  // queued journal handoff instead of a synchronous reconcile. `staged` is
  // { success: true } when already durable, or { pending, table, epoch } until
  // the journal epoch moves past it (isStockStagedDurable). A throw, or a repo
  // without the queue/epoch API, keeps the synchronous fence exactly as before.
  function stageFences(run) {
    if (fenceDeferDepth > 0 || typeof repo.getTableJournalEpoch !== "function" ||
        typeof repo.flushTableAsync !== "function" || repo.isDurableFenceQueueEnabled?.() !== true) {
      const value = withFenceContext(run, {
        syncWaitMs: getSyncWaitMs(), caller: "stock.freight" });
      return { value, staged: { success: true } };
    }
    fenceDeferDepth = 1;
    fenceDeferred = false;
    let value;
    try { value = run(); } catch (error) {
      fenceDeferDepth = 0;
      if (fenceDeferred) {
        fenceDeferred = false;
        if (!isPersistencePending(error)) fenceStock();
      }
      throw error;
    }
    fenceDeferDepth = 0;
    const owed = fenceDeferred;
    fenceDeferred = false;
    if (!owed) return { value, staged: { success: true } };
    // b24 epoch-ack window: store the mark, compare the epoch (isStockStagedDurable).
    const epoch = typeof repo.getTableJournalMark === "function"
      ? repo.getTableJournalMark(CORPORATION_STOCK_TABLE) : repo.getTableJournalEpoch(CORPORATION_STOCK_TABLE);
    const result = repo.flushTableAsync(CORPORATION_STOCK_TABLE, { queue: true });
    if (!result || result.success !== true) throw new Error(result && result.errorMsg || "DEPLOYMENT_STOCK_FENCE_FAILED");
    if (result.blocked !== true && result.pendingDirty !== true) return { value, staged: { success: true } };
    return { value, staged: { success: false, pending: true, table: CORPORATION_STOCK_TABLE, epoch } };
  }
  function isStockStagedDurable(staged) {
    if (!staged || staged.pending !== true) return Boolean(staged && staged.success === true);
    return repo.getTableJournalEpoch(CORPORATION_STOCK_TABLE) > staged.epoch;
  }
  // b31 save-fence P3b core, layer 2 (R18 B1-B5): the ONE owed mark of this table and the two entry points that use it.
  // Nothing opts in yet: P3c moves class D ops behind boundedStage, readers that feed other tables behind stockOwedGate.
  // stockCustodyBudget MUST be a dedicated createCheckpointBudget({ persist: () => true }) with its own beginTick/endTick (R19 L1-1),
  // never the LU runtime's budget; absent = every stacking op is refused while a mark is owed.
  // Rollback: option stockCustodyBounded=false (config livingUniverseStockCustodyBounded / EVEJS_STOCK_CUSTODY_BOUNDED=0).
  let owedBudget = options.stockCustodyBudget || null;
  const owedMark = require(path.join(__dirname, "../../../_secondary/stockOwedMark")).createStockOwedMark({
    getEpoch: () => (typeof repo.getTableJournalEpoch === "function" ? repo.getTableJournalEpoch(CORPORATION_STOCK_TABLE) : 0),
    nowMs: now,
    maxAgeMs: Number(options.stockOwedMaxMs) > 0 ? Number(options.stockOwedMaxMs) : undefined,
    enabled: options.stockCustodyBounded !== false && process.env.EVEJS_STOCK_CUSTODY_BOUNDED !== "0",
    budget: { checkpoint: (...args) => (owedBudget ? owedBudget.checkpoint(...args) : false) },
    log: { warn: line => getLog().warn(line) },
  });
  // The dedicated budget arrives from the runtime that owns the tick (setStockCustodyBudget); until then nothing stacks.
  function setStockCustodyBudget(budget) { owedBudget = budget || null; }
  // P3c-B (R19): the counters the 10k bounded OFF/ON pair reads. One aggregated INFO line per 60 s of sim time, emitted lazily by
  // the next event (no timer): sync fences must go DOWN with bounded ON while spawns/min do not.
  const custodyCounters = { staged: 0, refused: 0, readerRefused: 0, ageSync: 0, settleFences: 0, departureWaits: 0 };
  let custodyLoggedAtMs = 0, custodyLoggedTotal = 0;
  function noteCustody(name) {
    custodyCounters[name] = (custodyCounters[name] || 0) + 1;
    const at = now(), total = Object.values(custodyCounters).reduce((sum, value) => sum + value, 0);
    if (custodyLoggedAtMs === 0) custodyLoggedAtMs = at;
    if (at - custodyLoggedAtMs >= 60_000 && total !== custodyLoggedTotal) {
      custodyLoggedAtMs = at; custodyLoggedTotal = total;
      getLog().info(`[StockCustody] staged=${custodyCounters.staged} refused=${custodyCounters.refused} readerRefused=${custodyCounters.readerRefused} ` +
        `ageSync=${custodyCounters.ageSync} settleFences=${custodyCounters.settleFences} departureWaits=${custodyCounters.departureWaits} (totals since boot)`);
    }
  }
  // A class D custody op: its fence is staged (queued handoff) and leaves the owed mark. Refused at start while a mark is
  // owed and this caller type has no admission (D-1: nothing staged, the caller keeps its intent and replays the token).
  function boundedStage(callerType, run) {
    if (!owedMark.isEnabled()) return run();
    const gate = owedMark.check(callerType, now());
    if (gate.outcome === "refuse") { noteCustody("refused"); throw gate.error; }
    if (gate.outcome === "sync") { noteCustody("ageSync"); return run(); } // class S: the op fences itself synchronously, as before
    const { value, staged } = stageFences(run);
    owedMark.stage(staged, now());
    noteCustody("staged");
    return value;
  }
  // A reader that feeds another table (B2 'W'): waits (retryable refusal) while the mark is owed; a mark stuck past the
  // age cap is dropped and the reader pays one synchronous fence, so a failed batch is never read as saved.
  function stockOwedGate(callerType) {
    const gate = owedMark.check(callerType, now(), { stack: false }); // a reader never takes the token (R19 L2-1)
    if (gate.outcome === "refuse") { noteCustody("readerRefused"); throw gate.error; }
    if (gate.outcome === "sync") { noteCustody("ageSync"); fenceStock(); }
    return gate;
  }
  // A reader of the deciding kind that must not fail on pending (R19 F8, the unmigrated boolean callers): while the mark is
  // owed it pays ONE synchronous fence (class S), which passes the mark's epoch; the caller then reads as it always did.
  // A fence that stays pending throws (pending-typed) and the caller falls back to the cache read of today.
  function stockOwedSettle(callerType) {
    if (!owedMark.owed()) return { outcome: "ok" };
    const gate = owedMark.check(callerType, now(), { stack: false });
    if (gate.outcome === "ok") return gate;
    fenceStock(); // refuse (owed) or sync (stuck, mark dropped): either way this caller pays the fence now
    noteCustody("settleFences");
    owedMark.check(callerType, now(), { stack: false }); // clears a mark the fence just passed
    return { outcome: "settled" };
  }
  // H-1 (R32 14:55/15:05): the departure readers never pay a full game-thread fence. While the mark is owed this refuses
  // (throws the retryable pending error, 'wait' = retry next pass). At the owed-mark age cap (15 s, the mark itself is dropped
  // there) it pays ONE bounded settle (syncWaitMs, label 'stock.custody:departure-escape'); a settle that stays pending leaves an
  // epoch token, and every later call keeps answering 'wait' until the journal epoch passes the token - NEVER a cache decision
  // (acting on non-durable custody is what R19 F8 forbids). A mark that never acks is a persistence failure, made visible by a
  // rate-limited WARN, not something to decide around. Rollback: EVEJS_STOCK_DEPARTURE_WAIT=0 -> stockOwedGate (full fence).
  const departureEscape = { epoch: null, warnedAtMs: -Infinity, count: 0 };
  function departureWaitEnabled() { return process.env.EVEJS_STOCK_DEPARTURE_WAIT !== "0"; }
  function warnDepartureStuck(text) {
    const at = now();
    if (at - departureEscape.warnedAtMs < 60_000) return;
    departureEscape.warnedAtMs = at;
    getLog().warn(`[StockCustody] departure readers waiting on an un-acked stock write: ${text} (escapes=${custodyCounters.ageSync})`);
  }
  function stockDepartureGate(callerType) {
    if (!departureWaitEnabled()) return stockOwedGate(callerType);
    const currentEpoch = () => (typeof repo.getTableJournalEpoch === "function" ? repo.getTableJournalEpoch(CORPORATION_STOCK_TABLE) : 0);
    if (departureEscape.epoch !== null) {
      if (currentEpoch() > departureEscape.epoch) departureEscape.epoch = null;
      else { warnDepartureStuck(`escape settle still pending (epoch ${departureEscape.epoch})`); throw refusedError(); }
    }
    const before = owedMark.owed();
    const gate = owedMark.check(callerType, now(), { stack: false });
    if (gate.outcome === "refuse") { noteCustody("readerRefused"); throw gate.error; }
    if (gate.outcome === "sync") {
      noteCustody("ageSync");
      try { fenceStock({ syncWaitMs: getSyncWaitMs(), caller: "stock.custody:departure-escape" }); }
      catch (error) {
        if (!isPersistencePending(error)) throw error;
        departureEscape.epoch = before ? before.epoch : currentEpoch();
        warnDepartureStuck(`mark stuck ${gate.ageMs} ms, bounded settle pending`);
        throw refusedError();
      }
    }
    return gate;
  }
  // Shutdown (B5): hand the owed state back and fence synchronously before the store's final flush.
  function dropOwedMark() {
    if (owedMark.drop()) fenceStock();
  }
  const factionResources = labelCustodyOps("faction", require(path.join(__dirname, "./livingFactionResources")).createFactionResources({
    read: readPath, write: writePath, remove: removePath, now,
    flush: fenceStock,
    // go1q 76: the row-key scope a custody transaction records, so its fence
    // carries only the rows it wrote (gameStore beginWriteScope).
    beginScope: () => (typeof repo.beginWriteScope === "function" ? repo.beginWriteScope(CORPORATION_STOCK_TABLE) : null),
    readCleanupMarketAdjustments: options.readCleanupMarketAdjustments,
    authorize: options.authorizeFactionBase || factionAccess.authorize,
    authorizeTransport: options.authorizeFactionBase || factionAccess.authorizeTransport,
    migrationStation: options.factionMigrationStation || (factionID => factionAccess.stations("industry")
      .filter(base => base.factionID === factionID && base.kind === "headquarters")
      .sort((a, b) => a.stationID - b.stationID)[0]?.stationID),
  }), { haulPlanetary: "planetary.haul", listPlanetaryHoldings: "planetary.listHoldings" });
  labelCustodyOps("planetary", factionResources.planetary);
  // F2c' (port 261126.2, G1-B8: the one post-boot head-of-line fence, 1,179 ms behind a 3.3 MB npc batch): the usage clock advance
  // is class D - its value is monotone and in-memory-paced, so a lost staged advance + replay adds nothing twice (row C2). It stages
  // its fence behind the shipped P3c mechanism (caller type stock.faction, owed mark, rollback EVEJS_STOCK_CUSTODY_BOUNDED=0).
  // Refused at start while a mark is owed (retryable, nothing staged): its caller skips and retries on the next pulse.
  // writeExoticSource stays class S (sync): its serial/progress rows commit with the lot credit.
  const advanceUsageClockSync = factionResources.advanceUsageClock;
  factionResources.advanceUsageClock = function advanceUsageClockBounded(...args) {
    return boundedStage("stock.faction", () => advanceUsageClockSync.apply(this, args));
  };
  // W44/R39 Item 2 (design 1 Dec): the custody compaction is class D too. Its fold, the custody-row
  // deletes and the rollup meta are ONE direct batch, so a lost staged batch reverts all three and the
  // next pass folds the same rows once (no double fold, no lost row). The same shipped mechanism bounds
  // it, including the compaction's own LEADING fence (`if (needsFence && !pending) fence()`): inside
  // stageFences that fence is deferred into the queued handoff instead of waiting on the game thread.
  // In the c2f3cf17f run its sync fence blocked the tick 2,225 ms at 01:16:48Z. Caller type stock.faction
  // (the shipped type, no new policy entry); rollback = EVEJS_STOCK_CUSTODY_BOUNDED=0.
  const compactCustodySync = factionResources.compactCustody;
  factionResources.compactCustody = function compactCustodyBounded(...args) {
    return boundedStage("stock.faction", () => compactCustodySync.apply(this, args));
  };
  const factionDeployment = require(path.join(__dirname, "./livingFactionDeployment"))
    .createFactionDeployment(factionResources, factionAccess);
  const deployments = labelCustodyOps("deployment", require(path.join(__dirname, "./livingDeploymentStock"))
    .createDeploymentStock({
      faction: factionDeployment,
      read: readPath,
      write: writePath,
      flush: options => fenceStock(options), // returns { deferred: true } inside a deferred/staged scope (R22: 'returned' != 'landed')
      now,
    }));

  // ── Receipts ────────────────────────────────────────────────────────

  // Insert order, in memory, so the ring can be pruned without reading every
  // receipt back on each write. Seeded from disk on first use, exactly as the
  // mining cycle journal does it.
  const receiptRing = [];
  let receiptRingSeeded = false;

  function seedReceiptRing() {
    if (receiptRingSeeded) return;
    receiptRingSeeded = true;
    const rows = readPath("/receiptsByID", {}) || {};
    receiptRing.push(
      ...Object.keys(rows).sort((left, right) => (
        toInt(rows[left] && rows[left].serial, 0) - toInt(rows[right] && rows[right].serial, 0)
      )),
    );
  }

  function nextReceiptSerial() {
    const serial = Math.max(1, toInt(readPath("/meta/nextReceiptSerial", 1), 1));
    writePath("/meta/nextReceiptSerial", serial + 1);
    return serial;
  }

  /**
   * One row per hull movement, naming the authority that moved it and why.
   * `authority` is who acted -- "living-universe-genesis", "living-economy",
   * an operator command -- and `reason` is the human sentence behind it.
   */
  function writeReceipt(details = {}) {
    seedReceiptRing();
    const serial = nextReceiptSerial();
    const receiptID = `LCS-${String(serial).padStart(8, "0")}`;
    const receipt = {
      receiptID,
      serial,
      kind: String(details.kind || RECEIPT_KIND.PRODUCTION),
      authority: String(details.authority || "unknown"),
      reason: String(details.reason || ""),
      corporationID: toInt(details.corporationID, 0),
      shipTypeID: toInt(details.shipTypeID, 0),
      hullName: String(details.hullName || ""),
      quantity: toInt(details.quantity, 0),
      actorID: String(details.actorID || ""),
      ...(String(details.operationID || "").trim()
        ? { operationID: String(details.operationID).trim() }
        : {}),
      onHandAfter: toInt(details.onHandAfter, 0),
      issuedAfter: toInt(details.issuedAfter, 0),
      atMs: toInt(details.atMs, now()),
    };
    if (!writePath(`/receiptsByID/${receiptID}`, receipt)) {
      return null;
    }
    receiptRing.push(receiptID);
    while (receiptRing.length > maxReceiptRows) {
      removePath(`/receiptsByID/${receiptRing.shift()}`);
    }
    return receipt;
  }

  function listReceipts(limit = 100) {
    const rows = readPath("/receiptsByID", {}) || {};
    const local = Object.values(readPath("/deploymentsByCorporationID", {}) || {})
      .flatMap(row => (row.receipts || []).map(receipt => ({
        ...receipt,
        kind: ({ lost: "loss", issued: "draw", returned: "return" })[receipt.kind] || receipt.kind,
      })));
    const shared = factionResources.listReceipts().map(receipt => ({ ...receipt,
      kind: ({ lost: "loss", issued: "draw", returned: "return" })[receipt.kind] || receipt.kind }));
    return [...Object.values(rows), ...local, ...shared]
      .filter(Boolean)
      .sort((left, right) => toInt(right.atMs, 0) - toInt(left.atMs, 0) || toInt(right.serial, 0) - toInt(left.serial, 0))
      .slice(0, Math.max(1, toInt(limit, 100)));
  }

  function getReceiptByOperationID(operationID) {
    const wanted = String(operationID || "").trim();
    if (!wanted) return null;
    const rows = readPath("/receiptsByID", {}) || {};
    return cloneValue(Object.values(rows).find((receipt) => (
      receipt && receipt.operationID === wanted
    )) || null);
  }

  // ── Stock rows ──────────────────────────────────────────────────────

  // Returns a COPY. The store hands back a live reference to the row it holds,
  // so a caller that kept one as a "before" snapshot would watch it change under
  // them, and a caller that adjusted a field without saving would move the
  // ledger without a receipt. Both are silent. The mutating paths below clone,
  // mutate and write back, which is the only way a row should ever move.
  function getStock(corporationID, shipTypeID) {
    const employer = require(path.join(__dirname, "./factionProductionOwners")).getEmployer(corporationID);
    if (employer) return { ...buildStockRow(corporationID, shipTypeID),
      ...(factionResources.getHull(corporationID, shipTypeID) || {}), factionID: employer.factionID,
      shared: true, onHand: factionResources.available(employer.factionID, shipTypeID) };
    const key = stockKey(corporationID, shipTypeID);
    if (!isSafeSegment(String(toInt(corporationID, 0))) ||
        !isSafeSegment(String(toInt(shipTypeID, 0)))) {
      return null;
    }
    const legacy = cloneValue(readPath(`/stockByCorporationID/${key}`, null));
    const local = readPath(`/deploymentsByCorporationID/${toInt(corporationID, 0)}`, null);
    if (!local) return legacy;
    const counts = local.hulls[shipTypeID] || {};
    return {
      ...buildStockRow(corporationID, shipTypeID), ...legacy,
      onHand: Object.values(local.bases).reduce((sum, base) => sum + toInt(base[shipTypeID], 0), 0),
      issued: toInt(counts.issued, 0),
      lost: toInt(legacy && legacy.lost, 0) + toInt(counts.lost, 0),
      returned: toInt(counts.returned, 0),
      skillTier: counts.skillTier || legacy && legacy.skillTier || "",
    };
  }

  function buildStockRow(corporationID, shipTypeID, details = {}) {
    return {
      corporationID: toInt(corporationID, 0),
      shipTypeID: toInt(shipTypeID, 0),
      hullName: String(details.hullName || ""),
      // The tier a pilot must have earned to be issued this hull. Empty means
      // any pilot may draw it, which is what every doctrine authored before the
      // skillTier axis existed says about itself.
      skillTier: getTaxonomy().normalizeSkillTier(details.skillTier),
      onHand: 0,
      issued: 0,
      lost: 0,
      createdAtMs: toInt(details.nowMs, now()),
      updatedAtMs: toInt(details.nowMs, now()),
    };
  }

  function saveStock(row) {
    const key = stockKey(row.corporationID, row.shipTypeID);
    return writePath(`/stockByCorporationID/${key}`, row);
  }

  function listStock(corporationID = 0) {
    const rows = readPath("/stockByCorporationID", {}) || {};
    const wanted = toInt(corporationID, 0);
    const flat = [];
    for (const byType of Object.values(rows)) {
      // The path is two segments deep, so a corporation's types arrive as a
      // nested object rather than as rows at the top level.
      for (const row of Object.values(byType || {})) {
        if (!row || !row.shipTypeID) continue;
        if (wanted && toInt(row.corporationID, 0) !== wanted) continue;
        flat.push(row);
      }
    }
    const localRows = readPath("/deploymentsByCorporationID", {}) || {};
    for (const local of Object.values(localRows)) {
      if (wanted && Number(local.corporationID) !== wanted) continue;
      for (const shipTypeID of Object.keys(local.hulls || {})) {
        if (!flat.some(row => row.corporationID === local.corporationID && Number(row.shipTypeID) === Number(shipTypeID))) {
          flat.push(buildStockRow(local.corporationID, shipTypeID));
        }
      }
    }
    for (const row of factionResources.listHulls()) {
      if (wanted && row.corporationID !== wanted) continue;
      if (!flat.some(r => r.corporationID === row.corporationID && r.shipTypeID === row.shipTypeID)) flat.push(row);
    }
    return flat.map(row => getStock(row.corporationID, row.shipTypeID)).sort((left, right) => (
      toInt(left.corporationID, 0) - toInt(right.corporationID, 0) ||
      toInt(left.shipTypeID, 0) - toInt(right.shipTypeID, 0)
    ));
  }

  // ── Credit ──────────────────────────────────────────────────────────

  /**
   * Hulls arrive in a corporation's stock. Two authorities do this today:
   * genesis, which stocks a world that has never had a ledger, and the living
   * economy, when a replacement demand it raised is finally fulfilled.
   *
   * `expectAtLeast` makes genesis idempotent without a second read at the call
   * site: it tops the row up TO that number rather than adding to it, so a
   * second genesis pass over an already-stocked world grants nothing.
   */
  function credit(details = {}) {
    if (factionDeployment.handles(details.corporationID) || readPath(`/deploymentsByCorporationID/${toInt(details.corporationID, 0)}`, null)) {
      return { success: false, errorMsg: "LOCAL_FIT_STOCK_REQUIRED" };
    }
    const corporationID = toInt(details.corporationID, 0);
    const shipTypeID = toInt(details.shipTypeID, 0);
    if (corporationID <= 0 || shipTypeID <= 0) {
      return { success: false, errorMsg: "STOCK_IDENTITY_INVALID" };
    }
    const receiptKind = details.kind || RECEIPT_KIND.PRODUCTION;
    const replay = getReceiptByOperationID(details.operationID);
    if (replay) {
      return replay.kind === receiptKind && replay.corporationID === corporationID &&
        replay.shipTypeID === shipTypeID
        ? { success: true, replayed: true, data: {
            granted: Math.max(0, toInt(replay.quantity, 0)),
            row: getStock(corporationID, shipTypeID),
            receipt: replay,
          } }
        : { success: false, errorMsg: "STOCK_OPERATION_CONFLICT" };
    }
    const nowMs = toInt(details.nowMs, now());
    const row = getStock(corporationID, shipTypeID) ||
      buildStockRow(corporationID, shipTypeID, { ...details, nowMs });
    if (details.hullName && !row.hullName) row.hullName = String(details.hullName);
    if (details.skillTier !== undefined && !row.skillTier) {
      row.skillTier = getTaxonomy().normalizeSkillTier(details.skillTier);
    }

    let granted = 0;
    if (details.expectAtLeast !== undefined) {
      const floor = Math.max(0, toInt(details.expectAtLeast, 0));
      granted = Math.max(0, floor - toInt(row.onHand, 0));
    } else {
      granted = Math.max(0, toInt(details.quantity, 0));
    }
    if (granted <= 0) {
      // Nothing moved, so nothing is receipted. A no-op that wrote a receipt
      // would make every restart look like a production run.
      if (!String(details.operationID || "").trim()) {
        return { success: true, data: { granted: 0, row: cloneValue(row) } };
      }
      const receipt = writeReceipt({
        kind: receiptKind,
        authority: details.authority,
        reason: details.reason,
        corporationID,
        shipTypeID,
        hullName: row.hullName,
        quantity: 0,
        onHandAfter: row.onHand,
        issuedAfter: row.issued,
        atMs: nowMs,
        operationID: details.operationID,
      });
      return { success: Boolean(receipt), data: { granted: 0, row: cloneValue(row), receipt },
        errorMsg: receipt ? null : "STOCK_WRITE_FAILED" };
    }

    row.onHand = toInt(row.onHand, 0) + granted;
    row.updatedAtMs = nowMs;
    if (!saveStock(row)) {
      return { success: false, errorMsg: "STOCK_WRITE_FAILED" };
    }
    const receipt = writeReceipt({
      kind: receiptKind,
      authority: details.authority,
      reason: details.reason,
      corporationID,
      shipTypeID,
      hullName: row.hullName,
      quantity: granted,
      onHandAfter: row.onHand,
      issuedAfter: row.issued,
      atMs: nowMs,
      operationID: details.operationID,
    });
    return { success: true, data: { granted, row: cloneValue(row), receipt } };
  }

  // ── Draw ────────────────────────────────────────────────────────────

  /**
   * A pilot asks its corporation for a hull, AND THE ANSWER CAN BE NO. That
   * sentence is the whole feature; everything else here is bookkeeping.
   *
   * Two ways to be refused. The corporation has none -- it never held this hull,
   * or it is out of them -- or the pilot has not earned it. The tier comparison
   * uses `roleTaxonomy.skillTierRank`, which returns -1 for an undeclared tier,
   * so a hull that declares no tier is drawable by anybody and a pilot with no
   * tier can draw any hull that asks for none. That is deliberate: it is what
   * every doctrine authored before the skillTier axis existed means.
   */
  function draw(details = {}) {
    if (factionDeployment.handles(details.corporationID) || readPath(`/deploymentsByCorporationID/${toInt(details.corporationID, 0)}`, null)) {
      return { success: false, errorMsg: "LOCAL_FIT_STOCK_REQUIRED" };
    }
    const corporationID = toInt(details.corporationID, 0);
    const shipTypeID = toInt(details.shipTypeID, 0);
    if (corporationID <= 0 || shipTypeID <= 0) {
      return { success: false, errorMsg: "STOCK_IDENTITY_INVALID" };
    }
    const replay = getReceiptByOperationID(details.operationID);
    if (replay) {
      return replay.kind === RECEIPT_KIND.DRAW && replay.corporationID === corporationID &&
        replay.shipTypeID === shipTypeID && replay.actorID === String(details.actorID || "")
        ? { success: true, replayed: true, data: { row: getStock(corporationID, shipTypeID), receipt: replay } }
        : { success: false, errorMsg: "STOCK_OPERATION_CONFLICT" };
    }
    const nowMs = toInt(details.nowMs, now());
    const row = getStock(corporationID, shipTypeID);
    if (!row) {
      return { success: false, errorMsg: REFUSAL.NOT_HELD };
    }
    const taxonomy = getTaxonomy();
    const required = taxonomy.skillTierRank(row.skillTier);
    const held = taxonomy.skillTierRank(details.pilotSkillTier);
    if (required >= 0 && held < required) {
      return {
        success: false,
        errorMsg: REFUSAL.TIER_TOO_LOW,
        data: { requiredSkillTier: row.skillTier, pilotSkillTier: taxonomy.normalizeSkillTier(details.pilotSkillTier) },
      };
    }
    if (toInt(row.onHand, 0) <= 0) {
      return { success: false, errorMsg: REFUSAL.EMPTY, data: { row: cloneValue(row) } };
    }

    row.onHand = toInt(row.onHand, 0) - 1;
    row.issued = toInt(row.issued, 0) + 1;
    row.updatedAtMs = nowMs;
    if (!saveStock(row)) {
      return { success: false, errorMsg: "STOCK_WRITE_FAILED" };
    }
    const receipt = writeReceipt({
      kind: RECEIPT_KIND.DRAW,
      authority: details.authority || "living-universe",
      reason: details.reason || "hull issued to pilot",
      corporationID,
      shipTypeID,
      hullName: row.hullName,
      quantity: 1,
      actorID: details.actorID,
      onHandAfter: row.onHand,
      issuedAfter: row.issued,
      atMs: nowMs,
      operationID: details.operationID,
    });
    return { success: true, data: { row: cloneValue(row), receipt } };
  }

  /** A pilot hands a hull back intact. It returns to stock, drawable again. */
  function returnHull(details = {}) {
    if (factionDeployment.handles(details.corporationID) || readPath(`/deploymentsByCorporationID/${toInt(details.corporationID, 0)}`, null)) {
      return { success: false, errorMsg: "LOCAL_FIT_STOCK_REQUIRED" };
    }
    const corporationID = toInt(details.corporationID, 0);
    const shipTypeID = toInt(details.shipTypeID, 0);
    const replay = getReceiptByOperationID(details.operationID);
    if (replay) {
      return replay.kind === RECEIPT_KIND.RETURN && replay.corporationID === corporationID &&
        replay.shipTypeID === shipTypeID && replay.actorID === String(details.actorID || "")
        ? { success: true, replayed: true, data: { row: getStock(corporationID, shipTypeID), receipt: replay } }
        : { success: false, errorMsg: "STOCK_OPERATION_CONFLICT" };
    }
    const row = getStock(corporationID, shipTypeID);
    if (!row) {
      return { success: false, errorMsg: REFUSAL.NOT_HELD };
    }
    const nowMs = toInt(details.nowMs, now());
    // Floors at zero rather than going negative. An unmatched return is a bug
    // worth seeing in the receipts, not a reason to corrupt the count.
    row.issued = Math.max(0, toInt(row.issued, 0) - 1);
    row.onHand = toInt(row.onHand, 0) + 1;
    row.updatedAtMs = nowMs;
    if (!saveStock(row)) {
      return { success: false, errorMsg: "STOCK_WRITE_FAILED" };
    }
    const receipt = writeReceipt({
      kind: RECEIPT_KIND.RETURN,
      authority: details.authority || "living-universe",
      reason: details.reason || "hull returned by pilot",
      corporationID,
      shipTypeID,
      hullName: row.hullName,
      quantity: 1,
      actorID: details.actorID,
      onHandAfter: row.onHand,
      issuedAfter: row.issued,
      atMs: nowMs,
      operationID: details.operationID,
    });
    return { success: true, data: { row: cloneValue(row), receipt } };
  }

  /**
   * A hull is destroyed. It leaves `issued` and does NOT come back to `onHand`
   * -- that is the difference between a loss and a return, and it is what makes
   * a corporation able to run out. The replacement demand the economy raises
   * against the same loss is what eventually credits one back.
   */
  function debitLoss(details = {}) {
    if (factionDeployment.handles(details.corporationID) || readPath(`/deploymentsByCorporationID/${toInt(details.corporationID, 0)}`, null)) {
      return { success: false, errorMsg: "LOCAL_FIT_STOCK_REQUIRED" };
    }
    const corporationID = toInt(details.corporationID, 0);
    const shipTypeID = toInt(details.shipTypeID, 0);
    const nowMs = toInt(details.nowMs, now());
    const row = getStock(corporationID, shipTypeID);
    if (!row) {
      return { success: false, errorMsg: REFUSAL.NOT_HELD };
    }
    row.issued = Math.max(0, toInt(row.issued, 0) - 1);
    row.lost = toInt(row.lost, 0) + 1;
    row.updatedAtMs = nowMs;
    if (!saveStock(row)) {
      return { success: false, errorMsg: "STOCK_WRITE_FAILED" };
    }
    const receipt = writeReceipt({
      kind: RECEIPT_KIND.LOSS,
      authority: details.authority || "living-universe",
      reason: details.reason || "hull destroyed",
      corporationID,
      shipTypeID,
      hullName: row.hullName,
      quantity: -1,
      actorID: details.actorID,
      onHandAfter: row.onHand,
      issuedAfter: row.issued,
      atMs: nowMs,
    });
    return { success: true, data: { row: cloneValue(row), receipt } };
  }

  /**
   * A hull the corporation could not supply was flown anyway.
   *
   * This is the floor under a refusal, and it exists because the alternative is
   * a route that stops running. A pilot refused its own hull drops to its
   * fallback fit first; only a pilot with no fallback declared reaches here, and
   * when it does the shortfall is receipted rather than silently allowed, so
   * "how often did the ledger's no get overridden" is a query.
   *
   * Grounding such a pilot until stock arrives is the truer economy and is
   * filed separately -- it needs the departure path to be able to refuse, which
   * is a change to the flight machine rather than to the ledger.
   */
  function recordDeficit(details = {}) {
    if (factionDeployment.handles(details.corporationID) || readPath(`/deploymentsByCorporationID/${toInt(details.corporationID, 0)}`, null)) {
      return { success: false, errorMsg: "LOCAL_FIT_STOCK_REQUIRED" };
    }
    const corporationID = toInt(details.corporationID, 0);
    const shipTypeID = toInt(details.shipTypeID, 0);
    const nowMs = toInt(details.nowMs, now());
    const row = getStock(corporationID, shipTypeID) ||
      buildStockRow(corporationID, shipTypeID, { ...details, nowMs });
    row.issued = toInt(row.issued, 0) + 1;
    row.deficits = toInt(row.deficits, 0) + 1;
    row.updatedAtMs = nowMs;
    if (!saveStock(row)) {
      return { success: false, errorMsg: "STOCK_WRITE_FAILED" };
    }
    const receipt = writeReceipt({
      kind: RECEIPT_KIND.DEFICIT,
      authority: details.authority || "living-universe",
      reason: details.reason || "hull issued against empty stock",
      corporationID,
      shipTypeID,
      hullName: row.hullName,
      quantity: 1,
      actorID: details.actorID,
      onHandAfter: row.onHand,
      issuedAfter: row.issued,
      atMs: nowMs,
    });
    return { success: true, data: { row: cloneValue(row), receipt } };
  }

  // ── Reporting ───────────────────────────────────────────────────────

  function getSummary() {
    const rows = listStock();
    const summary = {
      schemaVersion: toInt(readPath("/meta/schemaVersion", 0), 0),
      corporations: new Set(),
      stockRows: rows.length,
      onHand: 0,
      issued: 0,
      lost: 0,
      deficits: 0,
      emptyRows: 0,
    };
    const countedPools = new Set();
    for (const row of rows) {
      summary.corporations.add(toInt(row.corporationID, 0));
      const poolKey = row.shared ? `${row.factionID}:${row.shipTypeID}` : `${row.corporationID}:${row.shipTypeID}`;
      if (!countedPools.has(poolKey)) summary.onHand += toInt(row.onHand, 0);
      countedPools.add(poolKey);
      summary.issued += toInt(row.issued, 0);
      summary.lost += toInt(row.lost, 0);
      summary.deficits += toInt(row.deficits, 0);
      if (toInt(row.onHand, 0) <= 0) summary.emptyRows += 1;
    }
    return { ...summary, corporations: summary.corporations.size };
  }

  function markGenesisComplete(nowMs = now()) {
    // Startup rechecks stock custody even on a saved world. The marker records
    // the original genesis, so a recheck must keep its recorded timestamp.
    if (!writePath("/meta/schemaVersion", STOCK_SCHEMA_VERSION) ||
        (readPath("/meta/genesisAtMs") === null && !writePath("/meta/genesisAtMs", toInt(nowMs, now())))) {
      throw new Error("DEPLOYMENT_GENESIS_MARKER_WRITE_FAILED");
    }
    // Grant and first-issue transactions are fenced before this marker is
    // written. Fence the marker as well: if a process ends in the gap, the old
    // grant tokens replay safely but a later retirement replacement has no old
    // token and would otherwise be mistaken for another genesis beneficiary.
    if (typeof repo.flushTableSync === "function") {
      const flushed = repo.flushTableSync(CORPORATION_STOCK_TABLE);
      if (!flushed || flushed.success !== true) {
        throw new Error(flushed && flushed.errorMsg || "DEPLOYMENT_GENESIS_FENCE_FAILED");
      }
    }
    return true;
  }

  function isGenesisComplete() {
    return toInt(readPath("/meta/schemaVersion", 0), 0) >= STOCK_SCHEMA_VERSION;
  }

  // The faction Industry projection needs balances and their custody evidence
  // from one synchronous generation. gameStore is single-authority in this
  // process, so no writer can interleave with these reads; the table mutation
  // revision makes that lifetime explicit to downstream caches and also sees
  // maintenance writes that bypass this ledger.
  function getIndustryRevision() {
    const tablePresent = typeof repo.tableExists !== "function" ||
      repo.tableExists(CORPORATION_STOCK_TABLE);
    if (!tablePresent) {
      return {
        state: "unavailable",
        reason: "livingCorporationStock table is not present",
        revision: 0,
      };
    }
    return {
      state: "available",
      reason: null,
      revision: typeof repo.getTableMutationRevision === "function"
        ? toInt(repo.getTableMutationRevision(CORPORATION_STOCK_TABLE), 0)
        : 0,
    };
  }

  function getIndustrySnapshot() {
    const source = getIndustryRevision();
    if (source.state !== "available") {
      return {
        ...source,
        balances: [],
        aggregateBalances: [],
        custody: [],
        hulls: [],
        receipts: [],
        baseLosses: [],
        marketIntakes: [],
        deployments: [],
      };
    }
    const revisionBefore = source.revision;
    const snapshot = factionResources.snapshot();
    const deploymentRows = Object.values(cloneValue(
      readPath("/deploymentsByCorporationID", {}) || {},
    ));
    const revisionAfter = typeof repo.getTableMutationRevision === "function"
      ? toInt(repo.getTableMutationRevision(CORPORATION_STOCK_TABLE), revisionBefore)
      : revisionBefore;
    if (revisionAfter !== revisionBefore) {
      return {
        state: "error",
        reason: "livingCorporationStock changed during its synchronous snapshot",
        revision: revisionAfter,
        balances: [],
        aggregateBalances: [],
        custody: [],
        hulls: [],
        receipts: [],
        baseLosses: [],
        marketIntakes: [],
        deployments: [],
      };
    }
    return {
      state: "available",
      reason: null,
      revision: revisionAfter,
      ...snapshot,
      // #242's completed grant operations remain corporation-owned evidence.
      // They are reported beside faction stock, never folded into its balance.
      deployments: deploymentRows,
    };
  }

  // LU JOB M5a (21 Nov 2026): getIndustrySnapshot in parts, for the Monitor's time-sliced industry index rebuild (the one-piece copy
  // held the game thread most of 260-288 ms at 10k). Between pauses the table moves (a busy world writes stock every few ticks), so
  // a moved revision is expected here, not the error it is in the synchronous copy: each row is copied whole, the copy is as of
  // somewhere between revisionAtStart and revision, like every other live source the sliced index reads. The index is keyed by the
  // revision its build started from, so the next read after a move rebuilds it.
  function* getIndustrySnapshotSteps() {
    const source = getIndustryRevision();
    if (source.state !== "available") {
      return getIndustrySnapshot();
    }
    const revisionBefore = source.revision;
    const snapshot = typeof factionResources.snapshotSteps === "function"
      ? yield* factionResources.snapshotSteps()
      : factionResources.snapshot();
    // R14 SHOULD 1: the deployment rows too, one corporation's row at a time, pausing every 200 (re-read after a pause; a row gone
    // during one is skipped). Drained it equals the one-piece copy.
    const deploymentIDs = Object.keys(readPath("/deploymentsByCorporationID", {}) || {});
    const deploymentRows = [];
    let live = readPath("/deploymentsByCorporationID", {}) || {};
    for (let index = 0; index < deploymentIDs.length; index += 1) {
      if (index > 0 && index % 200 === 0) {
        yield "projectionDeps:stock:deployments";
        live = readPath("/deploymentsByCorporationID", {}) || {};
      }
      const row = live[deploymentIDs[index]];
      if (row !== undefined) deploymentRows.push(cloneValue(row));
    }
    const revisionAfter = typeof repo.getTableMutationRevision === "function"
      ? toInt(repo.getTableMutationRevision(CORPORATION_STOCK_TABLE), revisionBefore)
      : revisionBefore;
    return {
      state: "available",
      reason: null,
      revision: revisionAfter,
      ...(revisionAfter !== revisionBefore ? { revisionAtStart: revisionBefore } : {}),
      ...snapshot,
      deployments: deploymentRows,
    };
  }

  // Removing a parent path does not reliably take the rows beneath it -- the
  // stock rows are two segments deep and the receipts one -- so every leaf is
  // named. A clear that left rows behind would come back as a corporation that
  // mysteriously still owns hulls.
  function clear() {
    removePath("/factionStartingAmmoByID");
    removePath("/factionStartingSalvageByID");
    removePath("/factionStartingDeepCoreByID");
    removePath("/factionStartingDeepCoreBpoByID");
    removePath("/factionMaterialCleanupByID");
    removePath("/factionUsageByID");
    removePath("/factionUsageClock");
    removePath("/factionUsageBootstrap");
    removePath("/factionCustodyRollupMeta");
    for (const group of ["factionBalancesByID", "factionCustodyByID", "factionCustodyRollupByID","factionMiningDropoffsByID", "factionMarketIntakesByID", "factionHullCustodyByID", "factionIntakeSerial", "factionReceiptsByID", "factionReceiptSerial", "factionBaseLossesByID", "factionPlanetaryLanesByID", "factionPlanetaryReceiptsByID", "factionPlanetaryReceiptSerial"]) {
      removePath(`/${group}`);
    }
    removePath("/deploymentsByCorporationID");
    removePath("/deploymentGenesis");
    for (const row of listStock()) {
      removePath(`/stockByCorporationID/${stockKey(row.corporationID, row.shipTypeID)}`);
    }
    for (const receipt of listReceipts(Number.MAX_SAFE_INTEGER)) {
      removePath(`/receiptsByID/${receipt.receiptID}`);
    }
    removePath("/stockByCorporationID");
    removePath("/receiptsByID");
    removePath("/meta/nextReceiptSerial");
    removePath("/meta/schemaVersion");
    removePath("/meta/genesisAtMs");
    removePath("/meta");
    receiptRing.length = 0;
    receiptRingSeeded = false;
    return true;
  }

  return {
    deployments,
    factionResources,
    factionAccess,
    CORPORATION_STOCK_TABLE,
    RECEIPT_KIND,
    REFUSAL,
    clear,
    credit,
    debitLoss,
    deferFences,
    fenceStock,
    stageFences,
    isStockStagedDurable,
    boundedStage,
    stockOwedGate,
    stockDepartureGate,
    stockOwedSettle,
    dropOwedMark,
    noteCustody,
    custodyCounters: () => ({ ...custodyCounters }),
    setStockCustodyBudget,
    stockOwedMark: () => owedMark.owed(),
    draw,
    getLog,
    getIndustryRevision,
    getIndustrySnapshot,
    getIndustrySnapshotSteps,
    getStock,
    getSummary,
    isGenesisComplete,
    listReceipts,
    listStock,
    markGenesisComplete,
    recordDeficit,
    returnHull,
  };
}

// The one corporation stock ledger, and the one place its options are resolved.
//
// This function existed and nothing called it, so `livingUniverseRuntime.js:4029`
// and `livingEconomyRuntime.js:1430` each built their own instance over the same
// table — and with different receipt caps, because only one of them read
// `livingUniverseCorporationStockReceiptMaxRows` and the other took the 20,000
// default. Two instances is worse than untidy: each keeps its own in-memory
// `receiptRing` and trims the shared `receiptsByID` against it, so two rings that
// disagree about what they hold can trim rows the other still counts.
//
// The cap is resolved here rather than by each caller, for the reason the clamp
// migration wrote down on 2026-08-29: a setting whose default is written out at
// each read site is a setting whose value depends on which reader asked first.
// That is the same bug the encounter cap was.
// Not `toInt`: `Number(null)` and `Number("")` are both 0, which is finite, so
// toInt would hand back 0 for an unset key rather than the default — and
// `createCorporationStockLedger` floors that at 100, giving a silently tiny
// receipt ring instead of an error. Only a positive finite number is a cap.
function resolveDefaultLedgerOptions(config) {
  const declared = Number(
    config && config.livingUniverseCorporationStockReceiptMaxRows,
  );
  const owedMaxMs = Number(config && config.livingUniverseStockOwedMaxMs);
  return {
    maxReceiptRows: Number.isFinite(declared) && declared > 0
      ? Math.trunc(declared)
      : DEFAULT_MAX_RECEIPT_ROWS,
    // b31 P3b core: both settings resolved here, with the receipt cap (one place, one value).
    // Only a SET value appears (the ledger defaults the rest), so an unset config still resolves to { maxReceiptRows }.
    ...(Number.isFinite(owedMaxMs) && owedMaxMs > 0 ? { stockOwedMaxMs: Math.trunc(owedMaxMs) } : {}),
    ...(config && config.livingUniverseStockCustodyBounded === false ? { stockCustodyBounded: false } : {}),
  };
}

let defaultLedger = null;

/**
 * The process-wide ledger, built on first use from `config`.
 *
 * Both runtimes call this. `config` is only read on the call that constructs it —
 * a later caller passing a different config gets the existing ledger, which is
 * correct: there is one table, so there is one ledger, and the alternative is
 * two instances disagreeing about it.
 */
function getDefaultCorporationStockLedger(config = null) {
  if (!defaultLedger) {
    defaultLedger = createCorporationStockLedger(resolveDefaultLedgerOptions(config));
  }
  return defaultLedger;
}

// Tests build their own ledger against a scratch store; this is what lets a
// second one in the same process start from nothing.
function resetDefaultCorporationStockLedgerForTest() {
  defaultLedger = null;
}
// A test that needs a ledger it controls (a fake repo with a busy worker) in the runtime that asks for the default one.
function setDefaultCorporationStockLedgerForTest(ledger) {
  defaultLedger = ledger;
}

module.exports = {
  CORPORATION_STOCK_TABLE,
  DEFAULT_MAX_RECEIPT_ROWS,
  RECEIPT_KIND,
  REFUSAL,
  STOCK_SCHEMA_VERSION,
  createCorporationStockLedger,
  getDefaultCorporationStockLedger,
  _testing: {
    isSafeSegment,
    resetDefaultCorporationStockLedgerForTest,
    setDefaultCorporationStockLedgerForTest,
    resolveDefaultLedgerOptions,
    stockKey,
  },
};
