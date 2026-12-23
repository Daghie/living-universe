"use strict";

// Phantom bids: the scheduler (plan section 0.3). Own timer, off the 15-second economy pulse.
//
// Every NPC station has a cycle record. A cycle is 24-48 h (drawn per station and cycle); when it
// ends the station is rolled again by the seeded generator and its phantom rows are replaced in one
// daemon transaction (ReplaceSeedBuyOrders, idempotent by cycle id, so a retried roll cannot double
// up). A tick does bounded work: at most maxRollsPerTick rolls, found through a sorted due index,
// so an idle tick touches no station record at all.
//
// Safety, in the order a reader should check it:
//   * Default ON (phantomBidsEnabled). A world with the feature off sends the daemon nothing.
//   * Kill switch: turning it off while rows exist holds ALL phantom rows (one RPC); turning it on
//     releases them and re-rolls whatever expired.
//   * World ceiling: held (one RPC) until the next UTC day, then released. Rolls wait meanwhile.
//   * Startup reconciliation: one paged read of the daemon's phantom rows; missing books are
//     re-applied, stray rows are cleared, and stations whose cycle ended during an outage are held
//     at once (no stale prices) and re-rolled in bounded batches.
//   * An old daemon (unsupported RPC) switches the service off once, with the reason in status().

const { rollCycle, initialOffsetMs } = require("./generator");
const { stationClassOf } = require("./policy");
const { modeTagFor } = require("./marketSet");
const { decayedPrice } = require("./budgets");
const follow = require("./follow");
const crypto = require("crypto");

const PAGE = 10_000;
const ADJUST_BATCH = 512;

function isUnsupported(error) {
  const message = String(error && error.message || error);
  return error && error.code === -32601 ||
    /unsupported market RPC method|unknown method|method not found|unknown RPC|unsupported method/i.test(message);
}

// b25: the error a daemon call gets once the store is closing (the call is never sent).
const STORE_CLOSING = "PHANTOM_STORE_CLOSING";

function createScheduler({ policy, state, ledger, daemon: marketDaemon, universe, stations, hubStationIDs = new Set(),
  localRangeIDsFor = () => new Set(), marketSet = null, isMainStation = () => true, log = console, startGate = () => true, blockedReason = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), newSalt = () => crypto.randomBytes(16).toString("hex"), isClosing = () => false }) {
  // b25 (R4 open point 5): once the store's shutdown has begun every write is refused. No daemon call starts
  // from then on (a change the store could no longer record), and the stop is not reported as a failure.
  // A call already in flight is the kill -9 case the start-up reconciliation repairs (idempotent cycle ids).
  const closing = () => {
    try { return isClosing() === true; } catch (error) { return false; }
  };
  const daemon = {
    call(method, params) {
      if (closing()) return Promise.reject(Object.assign(new Error("the store is shutting down; no market call started"), { code: STORE_CLOSING }));
      return marketDaemon.call(method, params);
    },
  };
  // b22 R1: the fixed market set; only a concentrated policy with a set uses it (mode follows the policy).
  const activeSet = policy.concentrated && marketSet ? marketSet : null;
  // One station per solar system (owner order 26/28 Nov): a non-main station never carries phantom bids. Tag "n" sends
  // it through the normal clear path (pullChangedForward / rollStation write no rows there).
  const modeTag = (stationID) => (isMainStation(stationID)
    ? modeTagFor(activeSet, stationID, Boolean(activeSet)) : "n");
  const stationByID = new Map(stations.map((station) => [Number(station.stationID), station]));
  // Sorted by [nextRollAtMs, stationID]; idle ticks read only the first entry.
  let due = [];
  const pendingZero = new Map(); // stationID -> Set of lanes whose station budget is spent
  const pendingDecay = new Set();
  let pendingWorldHold = false;
  let reconciled = false;
  let appliedCount = 0;
  let mode = { state: policy.enabled ? "running" : "off", reason: null };
  // The bid universe could not be read: never roll, say why in the Monitor.
  if (policy.enabled && blockedReason) mode = { state: "blocked", reason: blockedReason };
  let consecutiveFailures = 0;
  let retryAtMs = 0;
  const counters = { rollsGenerated: 0, recordsVisited: 0, rolls: 0, failures: 0, adjusts: 0, zeroes: 0, cycleConflicts: 0, closingStops: 0 };
  // #488: stations already logged for a cycle id conflict in this process (one line per station).
  const conflictLogged = new Set();

  // ---- b23 C2 price-follow (follow.js). Everything below is inert while the switch is off.
  const followCfg = policy.follow || follow.readFollowConfig({});
  const followOn = () => followCfg.enabled === true && policy.enabled && followMode.state === "running";
  const followMode = { state: followCfg.enabled === true ? "running" : "off", reason: null };
  const followQueue = follow.createFollowQueue({ minDepthIsk: followCfg.minDepthIsk, log });
  // Memory index, rebuilt from the deterministic cycles: region -> type -> stations, and each station's rolled rows.
  const regionTypes = new Map();
  const stationRows = new Map(); // stationID -> Map typeID -> { price, quantity, lane }
  // Capped (region, type) keys -> when they were last read, in read order (oldest first): the slow re-check.
  const capped = new Map();
  // Keys to re-read once soon (restart, reapply), ahead of the slow re-check.
  const recheckSoon = new Set();
  const followCounters = { calls: 0, callsToday: 0, callsDayKey: null, errors: 0, refusedUpdating: 0, lastCheckAtMs: 0 };
  let lastNowMs = 0;
  followQueue.setListed((regionID, typeID) => {
    const types = regionTypes.get(regionID);
    return Boolean(types && types.has(typeID));
  });
  const regionOf = (stationID) => Number((stationByID.get(Number(stationID)) || {}).regionID) || 0;

  function unindexStation(stationID) {
    const rows = stationRows.get(stationID);
    if (!rows) return;
    const types = regionTypes.get(regionOf(stationID));
    if (types) {
      for (const typeID of rows.keys()) {
        const holders = types.get(typeID);
        if (!holders) continue;
        holders.delete(stationID);
        if (holders.size === 0) types.delete(typeID);
      }
    }
    stationRows.delete(stationID);
  }
  function indexStation(stationID, rows) {
    unindexStation(stationID);
    const regionID = regionOf(stationID);
    if (!regionID || rows.length === 0) return;
    const own = new Map();
    let types = regionTypes.get(regionID);
    if (!types) regionTypes.set(regionID, (types = new Map()));
    for (const row of rows) {
      own.set(row.typeID, { price: row.price, quantity: row.quantity, lane: row.grade === "special" ? "rare" : "normal" });
      let holders = types.get(row.typeID);
      if (!holders) types.set(row.typeID, (holders = new Set()));
      holders.add(stationID);
    }
    stationRows.set(stationID, own);
  }
  function touchCapped(regionID, typeID, atMs) {
    const key = follow.keyOf(regionID, typeID);
    capped.delete(key);
    capped.set(key, atMs);
  }

  // One region's best orders -> Map typeID -> cap (null = no cap). Throws on a daemon error (fail closed).
  async function readCaps(regionID, typeIDs, nowMs) {
    const caps = new Map();
    for (let i = 0; i < typeIDs.length; i += follow.MAX_TYPES_PER_CALL) {
      const dayKey = Math.floor(nowMs / 86_400_000);
      if (followCounters.callsDayKey !== dayKey) { followCounters.callsDayKey = dayKey; followCounters.callsToday = 0; }
      followCounters.calls += 1;
      followCounters.callsToday += 1;
      const rows = await daemon.call("GetBestMarketOrders", { region_id: regionID,
        type_ids: typeIDs.slice(i, i + follow.MAX_TYPES_PER_CALL), min_depth_isk: followCfg.minDepthIsk });
      for (const row of Array.isArray(rows) ? rows : []) {
        caps.set(Number(row.type_id), follow.capOf({ bestBid: row.best_bid, bestAsk: row.best_ask, margin: followCfg.margin }));
      }
    }
    followCounters.lastCheckAtMs = nowMs;
    return caps;
  }
  function followFailed(error, what) {
    if (closing()) { counters.closingStops += 1; return; } // b25: a stop, not a fault
    if (isUnsupported(error)) {
      followMode.state = "daemon_too_old";
      followMode.reason = "the market daemon does not support GetBestMarketOrders; phantom bids keep their own prices until it is updated";
      log.warn(`[PhantomBids] ${followMode.reason}`);
      return;
    }
    followCounters.errors += 1;
    log.warn(`[PhantomBids] price-follow ${what} failed: ${String(error && error.message || error)}`);
  }

  // The row price a station's own cycle gives a type (rolled, or decayed by its sales).
  function ownPrice(record, typeID, row) {
    const sold = record.sold && record.sold[typeID];
    return sold ? decayedPrice({ rolledPrice: row.price, soldQuantity: sold, initialQuantity: row.quantity, policy }) : row.price;
  }

  // Roll-time caps (3a) for the rows about to be sent: { typeID: cap }, 0 = withdrawn, only where the cap binds.
  function rollCapOf(rows, caps) {
    const rollCap = {};
    for (const row of rows) {
      const cap = caps.get(row.typeID);
      if (cap === null || cap === undefined) continue;
      const result = follow.followPrice({ own: row.price, rolled: row.price, cap, withdrawShare: followCfg.withdrawShare });
      if (result.withdrawn) rollCap[row.typeID] = 0;
      else if (result.price < row.price) rollCap[row.typeID] = result.price;
    }
    return rollCap;
  }
  function cappedRows(rows, rollCap) {
    if (!rollCap) return rows;
    return rows.filter((row) => rollCap[row.typeID] !== 0)
      .map((row) => (rollCap[row.typeID] > 0 ? { ...row, price: Math.min(row.price, rollCap[row.typeID]) } : row));
  }

  // Live follow (3b): new caps for some types of one region -> price-only Adjusts (withdraw = quantity 0).
  async function applyCaps(regionID, caps, nowMs) {
    const types = regionTypes.get(regionID);
    const adjustments = [];
    const changed = new Map();
    for (const [typeID, cap] of caps) {
      const holders = types && types.get(typeID);
      let stillCapped = false;
      for (const stationID of holders ? [...holders] : []) {
        const stored = changed.get(stationID) || state.getStation(stationID);
        const row = stationRows.get(stationID) && stationRows.get(stationID).get(typeID);
        if (!stored || !stored.applied || !row) continue;
        const before = follow.storedCapOf(stored, typeID);
        if (before.withdrawn) continue; // out until the next roll
        const record = changed.get(stationID) || { ...stored, liveCap: { ...(stored.liveCap || {}) } };
        const own = ownPrice(record, typeID, row);
        const oldPrice = before.cap === null ? own : Math.min(own, before.cap);
        const next = follow.followPrice({ own, rolled: row.price, cap, withdrawShare: followCfg.withdrawShare });
        const halted = (record.haltedLanes || {})[row.lane];
        if (next.withdrawn) {
          record.liveCap[typeID] = { price: 0, atMs: nowMs };
          adjustments.push({ station_id: stationID, type_id: typeID, new_quantity: 0, cycle_id: record.cycleId, reason: "follow_withdraw" });
        } else {
          if (cap !== null) {
            record.liveCap[typeID] = { price: cap, atMs: nowMs };
            stillCapped = true;
          } else if (record.rollCap && record.rollCap[typeID] !== undefined) {
            record.liveCap[typeID] = { price: null, atMs: nowMs }; // the roll's cap no longer holds
          } else {
            delete record.liveCap[typeID];
          }
          if (!halted && Math.abs(next.price - oldPrice) >= 0.005) {
            adjustments.push({ station_id: stationID, type_id: typeID, new_price: next.price, cycle_id: record.cycleId, reason: "follow" });
          }
        }
        changed.set(stationID, record);
      }
      if (stillCapped) touchCapped(regionID, typeID, nowMs);
      else capped.delete(follow.keyOf(regionID, typeID));
    }
    for (let i = 0; i < adjustments.length; i += follow.ADJUST_BATCH) {
      await daemon.call("AdjustSeedBuyOrders", { adjustments: adjustments.slice(i, i + follow.ADJUST_BATCH) });
      counters.adjusts += 1;
    }
    for (const record of changed.values()) {
      if (record.liveCap && Object.keys(record.liveCap).length === 0) delete record.liveCap;
      state.saveStation(record);
    }
    return adjustments.length;
  }

  // One follow pass per phantom tick: queue the due re-checks, then read at most CALLS_PER_TICK regions.
  async function followTick(nowMs) {
    if (!followOn()) return;
    let room = followCfg.typesPerTick;
    for (const key of [...recheckSoon]) {
      if (room <= 0) break;
      const [regionID, typeID] = key.split(":").map(Number);
      if (!followQueue.mark(regionID, typeID)) break;
      recheckSoon.delete(key);
      room -= 1;
    }
    const dueBefore = nowMs - followCfg.recheckMs;
    for (const [key, atMs] of capped) {
      if (room <= 0 || atMs > dueBefore) break;
      const [regionID, typeID] = key.split(":").map(Number);
      if (!followQueue.mark(regionID, typeID)) break;
      capped.delete(key);
      room -= 1;
    }
    let budget = followCfg.typesPerTick;
    for (let calls = 0; calls < follow.CALLS_PER_TICK && budget > 0; calls += 1) {
      const batch = followQueue.take(Math.min(follow.MAX_TYPES_PER_CALL, budget));
      if (!batch) break;
      let caps;
      try {
        caps = await readCaps(batch.regionID, batch.typeIDs, nowMs);
      } catch (error) {
        followFailed(error, "GetBestMarketOrders"); // fail closed: no cap change, the batch stays queued
        return;
      }
      for (const typeID of batch.typeIDs) if (!caps.has(typeID)) caps.set(typeID, null);
      try {
        await applyCaps(batch.regionID, caps, nowMs);
      } catch (error) {
        followFailed(error, "AdjustSeedBuyOrders");
        return;
      }
      followQueue.done(batch);
      budget -= batch.typeIDs.length;
    }
  }

  // Restart (F12): rebuild the index from the deterministic cycles; every live-capped type is re-read once.
  function rebuildFollowIndex() {
    regionTypes.clear();
    stationRows.clear();
    capped.clear();
    recheckSoon.clear();
    if (!followOn()) return;
    const seen = [];
    for (const record of state.listStations()) {
      if (!record.applied || !stationByID.has(record.stationID)) continue;
      indexStation(record.stationID, generate(record).rows);
      const regionID = regionOf(record.stationID);
      for (const [typeID, entry] of Object.entries(record.liveCap || {})) {
        recheckSoon.add(follow.keyOf(regionID, Number(typeID)));
        if (entry && entry.price > 0) seen.push([entry.atMs || 0, regionID, Number(typeID)]);
      }
      for (const [typeID, cap] of Object.entries(record.rollCap || {})) {
        if (cap > 0) seen.push([record.startedAtMs || 0, regionID, Number(typeID)]);
      }
    }
    seen.sort((a, b) => a[0] - b[0]);
    for (const [atMs, regionID, typeID] of seen) touchCapped(regionID, typeID, atMs);
  }

  function compare(a, b) {
    return a[0] - b[0] || a[1] - b[1];
  }
  function insertDue(entry) {
    let lo = 0, hi = due.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compare(due[mid], entry) < 0) lo = mid + 1; else hi = mid;
    }
    due.splice(lo, 0, entry);
  }
  function removeDue(stationID) {
    const index = due.findIndex((entry) => entry[1] === stationID);
    if (index >= 0) due.splice(index, 1);
  }
  function reschedule(record) {
    removeDue(record.stationID);
    insertDue([record.nextRollAtMs, record.stationID]);
  }

  function fail(error, what) {
    if (closing()) { counters.closingStops += 1; return; } // b25: a stop, not a fault (mode and back-off unchanged)
    counters.failures += 1;
    if (isUnsupported(error)) {
      mode = { state: "daemon_too_old", reason: `the market daemon does not support ${what} (unsupported RPC); phantom bids are off until the daemon is updated` };
      log.warn(`[PhantomBids] ${mode.reason}`);
      return;
    }
    consecutiveFailures += 1;
    mode = { state: "error", reason: `${what}: ${String(error && error.message || error)}` };
    log.warn(`[PhantomBids] ${mode.reason}`);
  }
  function ok() {
    consecutiveFailures = 0;
    if (mode.state === "error") mode = { state: policy.enabled ? "running" : "off", reason: null };
  }
  function backoff(nowMs) {
    if (consecutiveFailures >= 3) retryAtMs = nowMs + Math.min(300_000, 30_000 * (consecutiveFailures - 2));
  }

  function newRecord(station, offsetFrom) {
    return {
      stationID: Number(station.stationID),
      class: stationClassOf(station, hubStationIDs),
      mode: modeTag(station.stationID),
      cycleNo: 0, rev: 0, cycleId: null, startedAtMs: 0,
      nextRollAtMs: offsetFrom, active: false, applied: false, rowCount: 0,
      budgetIsk: 0, spentIsk: 0, rareSales: 0, haltedLanes: {}, fingerprint: null, history: [], sold: {},
    };
  }

  // Policy-version bump: a stored station whose mode tag differs from today's (legacy -> set member / non-member / rare,
  // or back) is re-rolled through the normal bounded path (maxRollsPerTick per tick), members first, then the cheap
  // clears of non-members. Unchanged stations keep their cycle. A never-applied station that becomes a non-member
  // just takes the new tag (nothing on the market to clear).
  function pullChangedForward(nowMs, salt) {
    const changed = [];
    for (const record of state.listStations()) {
      if (!stationByID.has(record.stationID)) continue;
      const tag = modeTag(record.stationID);
      if ((record.mode || "l") === tag) continue;
      const next = { ...record, mode: tag };
      if (tag === "n" && !record.applied) {
        next.active = false;
      } else if (tag === "n") {
        next.nextRollAtMs = nowMs + 1;
      } else if (tag === "l") {
        next.nextRollAtMs = nowMs + initialOffsetMs({ salt, stationID: record.stationID, policy });
      } else {
        next.nextRollAtMs = nowMs;
      }
      changed.push(next);
    }
    if (changed.length > 0) state.saveStations(changed); // one group write, not one per station (Perf S1)
    return changed.length;
  }

  async function initialize(nowMs) {
    const meta = state.getMeta();
    if (!meta.salt) {
      if (!policy.enabled) return;
      meta.salt = newSalt();
      meta.startedAtMs = nowMs;
      state.saveMeta();
    }
    const fresh = [];
    if (policy.enabled) {
      for (const station of stationByID.values()) {
        if (!state.getStation(station.stationID)) {
          const offset = initialOffsetMs({ salt: meta.salt, stationID: station.stationID, policy });
          fresh.push(newRecord(station, nowMs + offset));
        }
      }
      if (fresh.length > 0) state.saveStations(fresh);
      pullChangedForward(nowMs, meta.salt);
    }
    due = [];
    appliedCount = 0;
    for (const record of state.listStations()) {
      if (record.applied) appliedCount += 1;
      if (stationByID.has(record.stationID)) due.push([record.nextRollAtMs, record.stationID]);
    }
    due.sort(compare);
    rebuildFollowIndex();
  }

  function rowsPayload(result) {
    return result.rows.map((row) => ({ type_id: row.typeID, price: row.price, quantity: row.quantity }));
  }

  function cycleIdOf(record) {
    return `${record.stationID}:${record.cycleNo}.${record.rev}`;
  }

  // Types the market daemon refused as unknown (not in its market types): never offered again.
  function badTypes() {
    const meta = state.getMeta();
    return new Set(meta.badTypeIDs || []);
  }
  function addBadTypes(ids) {
    const meta = state.getMeta();
    const all = new Set(meta.badTypeIDs || []);
    for (const id of ids) all.add(id);
    meta.badTypeIDs = [...all].slice(-2_000);
    state.saveMeta();
    log.warn(`[PhantomBids] the market daemon does not know item type(s) ${[...ids].join(", ")}; they are left out from now on`);
  }
  // Stations held at startup because their cycle ended during an outage. The daemon keeps the hold flag
  // until it is released, and a Replace during a hold stores the new rows HELD, so each is released right
  // after its re-roll. Memory only: a station stays due until its release succeeded, so a restart in
  // between simply finds it expired again at reconcile and holds it again.
  const expiredHeld = new Set();
  const heldSet = () => expiredHeld;

  function generate(record) {
    counters.rollsGenerated += 1;
    const station = stationByID.get(record.stationID);
    const setFlags = activeSet
      ? { member: activeSet.members.has(record.stationID), rare: activeSet.rare.has(record.stationID) } : {};
    const result = rollCycle({ salt: state.getMeta().salt, station: { ...station, ...setFlags, class: record.class }, cycleNo: record.cycleNo,
      forceInactive: !isMainStation(record.stationID),
      universe, policy, localRangeIDs: localRangeIDsFor(station), priorFingerprints: record.history });
    const bad = badTypes();
    return bad.size > 0 ? { ...result, rows: result.rows.filter((row) => !bad.has(row.typeID)) } : result;
  }

  // "seed_buy:type_not_found: ... 34, 35" -> [34, 35]
  function unknownTypeIDs(error) {
    const match = /seed_buy:type_not_found:([^\n]*)/.exec(String(error && error.message || error));
    return match ? [...match[1].matchAll(/\d+/g)].map((m) => Number(m[0])) : [];
  }
  // N6 "seed_buy:value_too_high: type 16262: ..." -> 16262 (the one row the daemon refused), else 0
  function overValueTypeID(error) {
    const match = /seed_buy:value_too_high:\s*type (\d+)/.exec(String(error && error.message || error));
    return match ? Number(match[1]) : 0;
  }
  // #488: the market already holds this cycle id with other rows: the world is behind the market (a fresh
  // or restored world on a kept market). Retrying the same id is refused forever.
  function isCycleConflict(error) {
    return /seed_buy:cycle_id_conflict/.test(String(error && error.message || error));
  }
  // A station revision no earlier world can have sent: its own rolls use .0 and reapply/orphan count up
  // by one from there, so a random multiple of 1,000 from 1,000 up is new to the market. Drawn fresh on
  // every conflict, so even a restored copy of this same world (same salt, same stored base) moves on.
  function freshRevBase() {
    return crypto.randomInt(1, 1_000_000) * 1_000;
  }
  // A refusal the daemon will repeat for the same request: retrying every tick only hammers it.
  function isDefinitiveRefusal(error) {
    return /seed_buy:(invalid_request|too_many_rows|station_not_found|type_not_found|duplicate_type|value_invalid|value_too_high|price_invalid|quantity_invalid|cycle_id_conflict)/
      .test(String(error && error.message || error));
  }

  async function replace(record, rows, reason) {
    return daemon.call("ReplaceSeedBuyOrders", { station_id: record.stationID, cycle_id: cycleIdOf(record), rows, reason });
  }

  // One station's roll. Returns true when the daemon (or nothing, for a quiet inactive station) took it.
  async function rollStation(record, nowMs) {
    counters.recordsVisited += 1;
    const meta = state.getMeta();
    // #488: a station that met a cycle id conflict keeps its fresh revision (revBase) for later rolls.
    const next = { ...record, cycleNo: record.cycleNo + 1, rev: record.revBase || 0 };
    next.history = [...record.history, record.fingerprint].filter(Boolean).slice(-policy.fingerprintHistory);
    const result = generate({ ...next, history: next.history });
    next.fingerprint = result.fingerprint;
    next.mode = modeTag(record.stationID);
    next.active = result.active;
    next.budgetIsk = result.budgetIsk;
    next.spentIsk = 0;
    next.rareSales = 0;
    next.haltedLanes = {};
    next.sold = {};
    next.startedAtMs = nowMs;
    next.nextRollAtMs = nowMs + result.cycleLengthMs;
    next.cycleId = cycleIdOf(next);
    next.rowCount = result.rows.length;
    // b23 C2 (3a): the roll's caps. Read ONCE per cycle and stored before the first Replace: the Replace is
    // idempotent by cycle id and its fingerprint includes the price, so a retry must send the same rows.
    delete next.rollCap;
    delete next.liveCap;
    delete next.pendingRoll;
    let rollCap = null;
    if (followOn() && (result.active || record.applied) && result.rows.length > 0) {
      if (record.pendingRoll && record.pendingRoll.cycleNo === next.cycleNo) {
        rollCap = record.pendingRoll.rollCap || {};
      } else {
        try {
          rollCap = rollCapOf(result.rows, await readCaps(regionOf(record.stationID), [...new Set(result.rows.map((row) => row.typeID))], nowMs));
        } catch (error) {
          followFailed(error, "GetBestMarketOrders (roll)");
          if (followOn()) {
            // Fail closed: no roll at an unknown price; the station stays due and is tried again.
            backoff(nowMs);
            return false;
          }
        }
        if (rollCap) state.saveStation({ ...record, pendingRoll: { cycleNo: next.cycleNo, rollCap } });
      }
    }
    if (rollCap) next.rowCount = cappedRows(result.rows, rollCap).length;
    if (result.active || record.applied) {
      let conflicts = 0;
      let valueDrops = 0;
      for (let attempt = 0; ; attempt += 1) {
        try {
          await replace(next, rowsPayload({ rows: cappedRows(result.rows, rollCap) }), "roll");
          break;
        } catch (error) {
          const unknown = unknownTypeIDs(error);
          if (unknown.length > 0 && attempt < 2) {
            // One unknown item must not stop a whole station: drop it (for good) and send the rest.
            addBadTypes(unknown);
            const drop = new Set(unknown);
            result.rows = result.rows.filter((row) => !drop.has(row.typeID));
            next.rowCount = cappedRows(result.rows, rollCap).length;
            continue;
          }
          const overValue = overValueTypeID(error);
          const overRow = overValue ? result.rows.find((row) => row.typeID === overValue) : null;
          if (overRow && valueDrops < 50) {
            // N6 safety net: one over-value row must not stop a whole station. Drop that row for this roll only
            // (the next cycle draws other rows) and send the rest.
            valueDrops += 1;
            log.warn(`[PhantomBids] station ${record.stationID} type ${overRow.typeID}: dropped over-value row (value ${Math.round(overRow.price * overRow.quantity)}, price ${overRow.price} x quantity ${overRow.quantity}); the market refused it`);
            result.rows = result.rows.filter((row) => row !== overRow);
            next.rowCount = cappedRows(result.rows, rollCap).length;
            continue;
          }
          if (isCycleConflict(error) && conflicts < 2) {
            // #488: same rows under a new id. Rows never depend on rev, so one id still carries one row set.
            // The new base is saved BEFORE it is sent: if the market takes it and the answer is lost (or the
            // process stops), the retry replays the same id (idempotent by the market's receipt) instead of
            // drawing another one, which would apply the cycle twice and pay its budget twice.
            conflicts += 1;
            counters.cycleConflicts += 1;
            const refusedID = next.cycleId;
            next.revBase = freshRevBase();
            next.rev = next.revBase;
            next.cycleId = cycleIdOf(next);
            state.saveStation({ ...(state.getStation(record.stationID) || record), revBase: next.revBase });
            if (!conflictLogged.has(record.stationID)) {
              conflictLogged.add(record.stationID);
              log.warn(`[PhantomBids] station ${record.stationID}: cycle id conflict (the market already has ${refusedID} with other rows; world behind the market - restore world and market together); moving to revision ${next.rev}`);
            }
            continue;
          }
          if (isDefinitiveRefusal(error)) {
            // The same request would be refused again: postpone this station (1 h, doubling to 6 h) and go on.
            const failures = (record.failures || 0) + 1;
            // #488: from the stored record, so a revBase saved before a send above is kept.
            const delayed = { ...(state.getStation(record.stationID) || record), failures, nextRollAtMs: nowMs + Math.min(6 * 3_600_000, 3_600_000 * 2 ** (failures - 1)) };
            state.saveStation(delayed);
            reschedule(delayed);
            counters.failures += 1;
            log.warn(`[PhantomBids] station ${record.stationID} roll refused (${String(error && error.message || error)}); postponed`);
            return "skip";
          }
          fail(error, "ReplaceSeedBuyOrders");
          backoff(nowMs);
          return false;
        }
      }
      ok();
    }
    if (heldSet().has(record.stationID)) {
      try {
        await holdAll(false, "rolled", [record.stationID]);
      } catch (error) {
        // The Replace is idempotent by cycle id, so the next tick repeats it as a replay and tries again.
        fail(error, "HoldSeedBuyOrders");
        backoff(nowMs);
        return false;
      }
      heldSet().delete(record.stationID);
    }
    next.failures = 0;
    if (record.applied && !next.rowCount) appliedCount -= 1;
    if (!record.applied && next.rowCount) appliedCount += 1;
    next.applied = next.rowCount > 0;
    if (rollCap) {
      next.rollCap = rollCap;
      const regionID = regionOf(record.stationID);
      for (const [typeID, cap] of Object.entries(rollCap)) {
        if (cap > 0 && !capped.has(follow.keyOf(regionID, Number(typeID)))) touchCapped(regionID, Number(typeID), nowMs);
      }
    }
    if (followOn()) {
      if (next.applied) indexStation(record.stationID, result.rows);
      else unindexStation(record.stationID);
    }
    state.saveStation(next);
    reschedule(next);
    counters.rolls += 1;
    void meta;
    return true;
  }

  // A station spent one lane's budget (normal or rare): that lane's rows go to quantity 0 until the next
  // roll. The other lane keeps trading. Rebuilt from the deterministic cycle; one Adjust batch.
  async function zeroLane(record, lane, nowMs) {
    const rows = generate(record).rows.filter((row) => (row.grade === "special" ? "rare" : "normal") === lane);
    const adjustments = rows.map((row) => ({ station_id: record.stationID, type_id: row.typeID, new_quantity: 0,
      cycle_id: record.cycleId, reason: "budget_spent" })); // absolute quantity: safe to retry, so no adjustment_id (each costs ~300 bytes in the daemon)
    for (let i = 0; i < adjustments.length; i += ADJUST_BATCH) {
      try {
        await daemon.call("AdjustSeedBuyOrders", { adjustments: adjustments.slice(i, i + ADJUST_BATCH) });
      } catch (error) {
        fail(error, "AdjustSeedBuyOrders");
        backoff(nowMs);
        return false;
      }
    }
    ok();
    record.haltedLanes = { ...(record.haltedLanes || {}), [lane]: true };
    state.saveStation(record);
    counters.zeroes += 1;
    return true;
  }

  async function holdAll(hold, reason, stationIDs) {
    const request = { hold, reason };
    if (stationIDs) request.station_ids = stationIDs;
    return daemon.call("HoldSeedBuyOrders", request);
  }

  async function reapply(record, nowMs) {
    const next = { ...record, rev: record.rev + 1 };
    next.cycleId = cycleIdOf(next);
    const result = generate(record);
    // b23 C2: the roll's stored caps, never a new read, so the rows are the roll's rows byte for byte.
    const rollCap = followOn() && record.rollCap ? record.rollCap : null;
    try {
      await replace(next, rowsPayload({ rows: cappedRows(result.rows, rollCap) }), "reapply");
    } catch (error) {
      fail(error, "ReplaceSeedBuyOrders");
      backoff(nowMs);
      return false;
    }
    ok();
    if (next.liveCap) {
      // The reapply put the roll's prices back; re-read the types the live follow had moved.
      const regionID = regionOf(record.stationID);
      for (const typeID of Object.keys(next.liveCap)) recheckSoon.add(follow.keyOf(regionID, Number(typeID)));
      delete next.liveCap;
    }
    state.saveStation(next);
    return true;
  }

  let stationListSupported = true;
  async function readDaemonBooks() {
    const books = new Map();
    // Preferred: one row per station (rows, live rows, last cycle id). An older daemon build answers
    // "unsupported", then the same facts are read from the phantom rows in keyset pages.
    if (stationListSupported) {
      try {
        const stations = await daemon.call("ListPhantomSeedBuyStations", {});
        for (const entry of stations) books.set(entry.station_id, { cycleId: entry.cycle_id || null, rows: entry.rows || 0 });
        return books;
      } catch (error) {
        if (!isUnsupported(error)) throw error;
        stationListSupported = false;
      }
    }
    let after = null;
    for (;;) {
      const request = { source: "phantom", limit: PAGE };
      if (after) { request.after_station_id = after.stationID; request.after_type_id = after.typeID; }
      const rows = await daemon.call("ListSeedBuyOrders", request);
      for (const row of rows) {
        const book = books.get(row.station_id) || { cycleId: row.cycle_id || null, rows: 0 };
        book.rows += 1;
        books.set(row.station_id, book);
      }
      if (rows.length < PAGE) break;
      const last = rows[rows.length - 1];
      after = { stationID: last.station_id, typeID: last.type_id };
    }
    return books;
  }

  // Daemon hold flags vs what this process believes (Market MUST). The daemon commits a hold's flags first and
  // meta.worldHalted is saved after the call returns, so a crash in between would leave phantom bids frozen for ever
  // (the UTC-midnight release only runs for a halted meta). Read the flags at start and make both sides agree:
  //   * an intended hold of today (meta says halted today): repeat it once, which finishes an interrupted slicing;
  //   * a world flag that meta does not know: if today's ledger is at the ceiling, finish it as today's hold; otherwise release it;
  //   * station flags that are not outage holds waiting for their re-roll: release them.
  async function syncHoldState(nowMs, expiredSet, report) {
    let flags;
    try {
      flags = await daemon.call("GetSeedBuyHoldState", {});
    } catch (error) {
      if (isUnsupported(error)) return;
      throw error;
    }
    const meta = state.getMeta();
    const dayKey = Math.floor(nowMs / ledger.DAY_MS);
    const daily = ledger.ensureDay(nowMs);
    const worldFlag = Boolean(flags && flags.world_hold === true);
    const heldStations = (flags && Array.isArray(flags.held_stations)) ? flags.held_stations : [];
    const atCeiling = policy.worldDailyCapIsk - daily.worldPaid < Math.max(1, 0.0005 * policy.worldDailyCapIsk);
    if (meta.worldHalted && meta.haltedDayKey === dayKey) {
      await holdAll(true, "resume_world_hold");
      report.holdSynced = "repeated";
    } else if (!meta.worldHalted && (worldFlag || atCeiling)) {
      // 1.0.2 MK-15: at the ceiling with NO daemon flag is the restart between the exhausting sale and the next tick
      // (pendingWorldHold lived in memory only): the bids still show quantity the caps refuse, so hold them now.
      if (atCeiling) {
        await holdAll(true, worldFlag ? "finish_world_hold" : "restart_world_hold");
        meta.worldHalted = true;
        meta.haltedDayKey = dayKey;
        report.holdSynced = worldFlag ? "finished" : "restarted";
      } else {
        await holdAll(false, "stray_world_hold");
        report.holdSynced = "released";
      }
    }
    const strays = heldStations.filter((id) => !expiredSet.has(id));
    for (let i = 0; i < strays.length; i += 2_000) {
      await holdAll(false, "stray_station_hold", strays.slice(i, i + 2_000));
    }
    report.strayStationHolds = strays.length;
  }

  // Startup repairs can be hundreds of writes (a rebuilt market): pause between them like the tick does.
  let paced = 0;
  async function pace() {
    if (paced++ > 0 && policy.rollSpacingMs > 0) await sleep(policy.rollSpacingMs);
  }

  function queueSpentLanes(record) {
    const halted = record.haltedLanes || {};
    const budget = Number(record.budgetIsk) || 0;
    const lanes = [];
    if (budget > 0 && budget - (Number(record.spentIsk) || 0) < Math.max(1, 0.01 * budget) && !halted.normal) lanes.push("normal");
    if ((Number(record.rareSales) || 0) > 0 && !halted.rare) lanes.push("rare");
    if (lanes.length === 0) return;
    const set = pendingZero.get(Number(record.stationID)) || new Set();
    for (const lane of lanes) set.add(lane);
    pendingZero.set(Number(record.stationID), set);
  }

  async function reconcile(nowMs) {
    paced = 0;
    const meta = state.getMeta();
    const report = { reapplied: 0, orphansCleared: 0, rerolled: 0, released: false, skipped: null };
    if (!policy.enabled) {
      // Feature OFF: no expiry exists in the daemon, so phantom rows left behind (switched off, a crash,
      // lost JS state) would stay buyable for ever. Look once; hold whatever is there.
      report.skipped = "off";
      if (meta.killSwitchEngaged) {
        reconciled = true;
        return report;
      }
      try {
        const rows = await daemon.call("ListSeedBuyOrders", { source: "phantom", limit: 1 });
        if ((Array.isArray(rows) && rows.length > 0) || appliedCount > 0) {
          await holdAll(true, "kill_switch");
          meta.killSwitchEngaged = true;
          meta.lastReconcile = { ...report, held: true, atMs: nowMs };
          state.saveMeta();
          report.held = true;
          log.warn("[PhantomBids] feature is off but phantom bids were on the market: all held");
        }
        reconciled = true;
        ok();
      } catch (error) {
        if (isUnsupported(error)) {
          reconciled = true; // an old daemon cannot hold phantom rows, because it has none
        } else {
          fail(error, "kill-switch check");
          backoff(nowMs);
        }
      }
      return report;
    }
    if (mode.state === "daemon_too_old") {
      report.skipped = "daemon_too_old";
      return report;
    }
    try {
      const sameDayHalt = meta.worldHalted && meta.haltedDayKey === Math.floor(nowMs / ledger.DAY_MS);
      if (meta.killSwitchEngaged && !sameDayHalt) {
        await holdAll(false, "kill_switch_off");
        meta.killSwitchEngaged = false;
        report.released = true;
      }
      const books = await readDaemonBooks();
      const expired = [];
      const records = state.listStations();
      for (const record of records) {
        const book = books.get(record.stationID);
        if (record.applied && record.nextRollAtMs <= nowMs) {
          expired.push(record.stationID);
        } else if (record.applied && (!book || book.cycleId !== record.cycleId) && !sameDayHalt) {
          await pace();
          if (await reapply(record, nowMs)) report.reapplied += 1;
        } else if (!record.applied && book && book.rows > 0) {
          const next = { ...record, rev: record.rev + 1 };
          next.cycleId = cycleIdOf(next);
          await pace();
          await replace(next, [], "orphan");
          state.saveStation(next);
          report.orphansCleared += 1;
        }
        if (record.nextRollAtMs <= nowMs) report.rerolled += 1;
        // 1.0.2 MK-15: pendingZero lived in memory only. A saved station whose normal budget is spent (or whose rare
        // sale is made) but whose lane is not yet halted still shows quantity the caps refuse: queue the zeroing the
        // sale would have queued (the next tick does it; zeroLane skips a lane that is already halted).
        if (record.applied && record.nextRollAtMs > nowMs) queueSpentLanes(state.getStation(record.stationID) || record);
        books.delete(record.stationID);
      }
      for (const [stationID] of books) {
        await pace();
        await daemon.call("ReplaceSeedBuyOrders", { station_id: stationID, cycle_id: `orphan:${nowMs}`, rows: [], reason: "orphan" });
        report.orphansCleared += 1;
      }
      await syncHoldState(nowMs, new Set(expired), report);
      // A long outage must not leave yesterday's prices on sale: hold them now, re-roll in batches.
      for (let i = 0; i < expired.length; i += 2_000) {
        await holdAll(true, "expired", expired.slice(i, i + 2_000));
      }
      if (expired.length > 0) {
        for (const id of expired) heldSet().add(id);
      }
      meta.lastReconcileAtMs = nowMs;
      meta.lastReconcile = { ...report, atMs: nowMs };
      state.saveMeta();
      reconciled = true;
      ok();
    } catch (error) {
      fail(error, "startup reconciliation");
      backoff(nowMs);
    }
    return report;
  }

  async function flushDecay(nowMs) {
    const adjustments = [];
    for (const stationID of [...pendingDecay]) {
      pendingDecay.delete(stationID);
      const record = state.getStation(stationID);
      if (!record || !record.applied) continue;
      const rolled = new Map(generate(record).rows.map((row) => [row.typeID, row]));
      for (const [typeID, soldQuantity] of Object.entries(record.sold || {})) {
        const row = rolled.get(Number(typeID));
        if (!row) continue;
        // A lane whose station budget is spent is already at quantity 0; repricing it would only add noise.
        if ((record.haltedLanes || {})[row.grade === "special" ? "rare" : "normal"]) continue;
        let price = decayedPrice({ rolledPrice: row.price, soldQuantity, initialQuantity: row.quantity, policy });
        if (followOn()) {
          // b23 C2 (3c): decay never lifts a row above its live or roll cap; a withdrawn row stays out.
          const stored = follow.storedCapOf(record, Number(typeID));
          if (stored.withdrawn) continue;
          if (stored.cap !== null) price = Math.min(price, stored.cap);
        }
        adjustments.push({ station_id: stationID, type_id: Number(typeID), new_price: price,
          cycle_id: record.cycleId, reason: "decay" }); // absolute price: safe to retry, so no adjustment_id
      }
    }
    for (let i = 0; i < adjustments.length; i += ADJUST_BATCH) {
      try {
        await daemon.call("AdjustSeedBuyOrders", { adjustments: adjustments.slice(i, i + ADJUST_BATCH) });
        counters.adjusts += 1;
      } catch (error) {
        fail(error, "AdjustSeedBuyOrders");
        backoff(nowMs);
        return;
      }
    }
  }

  async function tick(nowMs) {
    const result = { rolled: 0, restored: 0, zeroed: 0, state: mode.state };
    // b25: no work starts once the store is closing.
    if (closing()) { counters.closingStops += 1; return { ...result, closing: true }; }
    const meta = state.getMeta();
    if (mode.state === "daemon_too_old" || mode.state === "blocked") return result;
    if (nowMs < retryAtMs) return result;
    if (!policy.enabled) {
      // Kill switch: look for phantom rows once and hold them (see reconcile).
      if (!reconciled) await reconcile(nowMs);
      mode = { state: "off", reason: null };
      result.state = mode.state;
      return result;
    }
    if (!startGate()) {
      mode = { state: "waiting", reason: "waiting for the starter-seed cleanup to finish" };
      result.state = "waiting";
      return result;
    }
    if (mode.state === "waiting") mode = { state: "running", reason: null };
    if (!reconciled) {
      await reconcile(nowMs);
      if (!reconciled) return { ...result, state: mode.state };
    }
    // UTC rollover releases a world hold.
    ledger.ensureDay(nowMs);
    const dayKey = Math.floor(nowMs / ledger.DAY_MS);
    try {
      if (meta.worldHalted && meta.haltedDayKey !== dayKey) {
        await holdAll(false, "utc_rollover");
        // Releasing everything also lifts the per-station outage holds: put back those still waiting for their re-roll.
        if (heldSet().size > 0) await holdAll(true, "expired", [...heldSet()].slice(0, 2_000));
        meta.worldHalted = false;
        meta.haltedDayKey = null;
        state.saveMeta();
        ok();
      }
      if (pendingWorldHold && !meta.worldHalted) {
        await holdAll(true, "world_ceiling");
        meta.worldHalted = true;
        meta.haltedDayKey = dayKey;
        state.saveMeta();
        ok();
      }
      pendingWorldHold = false;
    } catch (error) {
      fail(error, "HoldSeedBuyOrders");
      backoff(nowMs);
      return { ...result, state: mode.state };
    }
    if (mode.state === "daemon_too_old") return { ...result, state: mode.state };
    if (meta.worldHalted) return { ...result, state: mode.state };
    for (const [stationID, lanes] of [...pendingZero]) {
      pendingZero.delete(stationID);
      const record = state.getStation(stationID);
      for (const lane of lanes) {
        if (record && record.applied && !(record.haltedLanes || {})[lane]) {
          if (await zeroLane(record, lane, nowMs)) result.zeroed += 1; else return { ...result, state: mode.state };
        }
      }
    }
    if (pendingDecay.size > 0) await flushDecay(nowMs);
    if (mode.state === "daemon_too_old") return { ...result, state: mode.state };
    lastNowMs = nowMs;
    await followTick(nowMs);
    let attempts = 0;
    while (attempts < policy.maxRollsPerTick && due.length > 0 && due[0][0] <= nowMs) {
      const record = state.getStation(due[0][1]);
      if (!record) { due.shift(); continue; }
      attempts += 1; // refused stations count too: a tick never does more than one batch of work
      // Pace the daemon writes inside one tick (no burst): wait between two attempts.
      if (attempts > 1 && policy.rollSpacingMs > 0) await sleep(policy.rollSpacingMs);
      const outcome = await rollStation(record, nowMs);
      if (outcome === "skip") continue;
      if (!outcome) break;
      result.rolled += 1;
    }
    result.state = mode.state;
    return result;
  }

  function noteSale({ stationID, typeID, quantity, lane = "normal", stationExhausted = false, worldExhausted = false }) {
    const record = state.getStation(stationID);
    if (record) {
      record.sold = record.sold || {};
      record.sold[typeID] = (record.sold[typeID] || 0) + Math.max(0, Math.trunc(Number(quantity) || 0));
      state.saveStation(record);
      pendingDecay.add(Number(stationID));
      if (stationExhausted) {
        const lanes = pendingZero.get(Number(stationID)) || new Set();
        lanes.add(lane);
        pendingZero.set(Number(stationID), lanes);
      }
    }
    if (worldExhausted) pendingWorldHold = true;
  }

  // b23 C2: a committed player/faction order write (marketDaemonClient observer). Memory only.
  function noteOrderWrite(method, params, result) {
    if (!followOn()) return;
    if (method === "GetOrderEvents") {
      // b26: an expired or cancelled order is re-read at the next tick, not only after recheckHours.
      for (const gone of follow.goneOrdersOf(method, result)) followQueue.note(gone, lastNowMs, true);
      return;
    }
    const event = follow.orderEventOf(method, params, result);
    if (event) followQueue.note(event, lastNowMs);
  }

  // b23 C2 (3d): the sale-time guard. A queued, not yet applied event whose cap is under this phantom row
  // refuses the sale for now. Memory only; no daemon call on the sale path.
  function followGuard({ stationID, regionID, typeID, price }) {
    if (!followOn()) return false;
    const region = Number(regionID) || regionOf(stationID);
    const pending = followQueue.pendingOf(region, Number(typeID));
    if (!pending) return false;
    const cap = follow.capOf({ bestBid: pending.maxBid, bestAsk: pending.minAsk, margin: followCfg.margin });
    if (cap === null || !(Number(price) > cap)) return false;
    followCounters.refusedUpdating += 1;
    return true;
  }

  // For the Monitor (on request; the Monitor caches it for a minute).
  function followStatus() {
    if (followCfg.enabled !== true) return { enabled: false };
    let rowsCapped = 0, rowsWithdrawn = 0;
    for (const record of state.listStations()) {
      if (!record.applied || (!record.rollCap && !record.liveCap)) continue;
      const types = new Set([...Object.keys(record.rollCap || {}), ...Object.keys(record.liveCap || {})]);
      for (const typeID of types) {
        const stored = follow.storedCapOf(record, Number(typeID));
        if (stored.withdrawn) rowsWithdrawn += 1;
        else if (stored.cap !== null) rowsCapped += 1;
      }
    }
    return { enabled: true, state: followMode.state, reason: followMode.reason, dirty: followQueue.size(), dirtyDropped: followQueue.dropped(),
      callsToday: followCounters.callsToday, calls: followCounters.calls, rowsCapped, rowsWithdrawn,
      refusedUpdating: followCounters.refusedUpdating, lastCheckAtMs: followCounters.lastCheckAtMs, errors: followCounters.errors,
      tracked: { regions: regionTypes.size, stations: stationRows.size, capped: capped.size } };
  }

  return {
    initialize, reconcile, tick, noteSale, noteOrderWrite, followGuard, followStatus,
    status() { return { ...mode, appliedStations: appliedCount, dueStations: due.length }; },
    // True once the start-up reconciliation (or the OFF check) has been answered by the daemon.
    isSettled() { return reconciled; },
    stats() { return { ...counters }; },
    nextRolls(limit = 10) {
      return due.slice(0, limit).map(([atMs, stationID]) => ({ stationID, atMs }));
    },
    // For the Monitor: counts over the station records (the Monitor caches this for a minute).
    summary() {
      const classes = {};
      const systems = new Set();
      let activeStations = 0, rowsLive = 0, tracked = 0;
      for (const record of state.listStations()) {
        tracked += 1;
        const entry = classes[record.class] || (classes[record.class] = { stations: 0, active: 0, budgetIsk: 0, spentIsk: 0 });
        entry.stations += 1;
        if (!record.applied) continue;
        activeStations += 1;
        rowsLive += record.rowCount || 0;
        entry.active += 1;
        entry.budgetIsk += record.budgetIsk || 0;
        entry.spentIsk += record.spentIsk || 0;
        entry.rareSales = (entry.rareSales || 0) + (record.rareSales || 0);
        const station = stationByID.get(record.stationID);
        if (station) systems.add(station.solarSystemID);
      }
      return { activeStations, activeSystems: systems.size, rowsLive, stationsTracked: tracked, classes };
    },
    // For the Monitor: the fixed market set per region (in memory, no store read).
    marketSetSummary() {
      if (!activeSet) return { concentrated: false, size: 0, rareStations: 0, regions: [] };
      return { concentrated: true, size: activeSet.total, rareStations: activeSet.rareTotal,
        regions: activeSet.regions.map((row) => ({ ...row })) };
    },
    isApplied(stationID) {
      const record = state.getStation(stationID);
      return Boolean(record && record.applied);
    },
  };
}

module.exports = { createScheduler, isUnsupported, STORE_CLOSING };
