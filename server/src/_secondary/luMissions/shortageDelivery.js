"use strict";

// b26 P3: shortage-delivery missions. A real Distribution agent at an empire faction station that is
// short of a good (pending replacement-demand requirements, see economyPort.listShortages) offers
// "bring N of X to this station". The reward is reserved from that faction's treasury the moment the
// offer exists and paid from it at hand-in; the delivered goods go into the faction's station stock.
// Design: internal-docs/reviewers/missions/DESIGN-b26-missions-P2-P3-20261117.md; review must-fixes
// VERDICT-b26-missions-P2-P3-design-20261117.md (MF1 exact record amounts, MF2 missionSequence rows
// and history reconcile, MF3 own board source, MF6 per-character cap).
//
// Rows live on the faction account (economyPort), keyed `${characterID}:${agentID}:${missionSequence}`.
// Every handler is O(rows) at most (rows <= factions x maxOpenPerFaction); nothing runs per tick.

const { SHORTAGE_DELIVERY_SHELL, authoredBonus, fillTradeShell } = require("./shells");
const { CATEGORY_SHELLS, isSupplyContentID, shellForType } = require("./supplyCategories");

const KIND = "shortageDelivery";
// Per agent level: the most cargo (m3) and reward (ISK) one mission asks for.
const LEVEL_CAPS = Object.freeze({
  1: { volumeM3: 500, valueISK: 1000000 },
  2: { volumeM3: 1500, valueISK: 3000000 },
  3: { volumeM3: 5000, valueISK: 10000000 },
  4: { volumeM3: 15000, valueISK: 30000000 },
  5: { volumeM3: 30000, valueISK: 60000000 },
});
const MIN_REWARD_ISK = 10000;
const RESERVED_SHARE_OF_CASH = 0.10;
const BOARD_STREAK = 3; // sweeps a key must be short in a row before it is offered
const MAX_PENDING = 256;
const HISTORY_CAP = 128; // stock characterState.history length (agentMissionRuntime)
// MW-1: a row whose stock record is gone and whose history entry is gone (rolled off the 128 rows) is released after this
// long without any evidence. Far beyond any mission's life; before it, the row is still held ("never without evidence").
const ORPHAN_GRACE_MS = 7 * 24 * 3600 * 1000;
const RELEASE_EVENTS = new Set(["declined", "offer_declined", "quit", "offer_expired", "offer_removed"]);

const toCents = (isk) => Math.round(Number(isk || 0) * 100);
const fileTimeToMs = (fileTime) => {
  try {
    const value = BigInt(String(fileTime || "0"));
    return value > 0n ? Number((value - 116444736000000000n) / 10000n) : 0;
  } catch (_error) {
    return 0;
  }
};

function createShortageDelivery({ board, economy, missionRuntime, readHistory, itemVolume, settings, agentOf = () => null,
  testShortage = () => null, typeOf = () => null, log = null }) {
  const counters = { offers: 0, reserved: 0, refused: 0, settled: 0, released: 0, withdrawn: 0, unresolved: 0,
    paidCents: 0, refundedCents: 0, stockFaults: 0, stockOwed: 0, escrowMismatch: 0, sweepRows: 0, shortages: 0, lateReserved: 0,
    unbacked: 0, orphaned: 0 };
  let unbackedWarned = false;
  const pending = new Map(); // `${characterID}:${agentID}` -> { row, quantity } between offer and 'offered'
  const streaks = new Map(); // board key -> consecutive short sweeps
  let lastShortKeys = null; // keys short in the latest sweep (null before the first)
  let reservedRebuilt = false;

  const rowKey = (characterID, agentID, missionSequence) => `${characterID}:${agentID}:${missionSequence}`;
  const logInfo = (line) => log && log.info(line);
  const logWarn = (line) => log && log.warn(line);

  function rowsFor(predicate) {
    return economy().listRows().filter(predicate);
  }

  function rebuildReserved() {
    board.resetReserved(economy().listRows().map((row) => ({ key: row.boardKey, units: row.quantity })));
    reservedRebuilt = true;
  }

  function claims(agentRecord) {
    if (!agentRecord || agentRecord.isInSpace === true) return false;
    // Distribution agents only (owner Q1 default: real agents at the short station); research
    // agents pay no ISK and are never claimed (review advisory C).
    if (agentRecord.missionKind !== "courier" || !LEVEL_CAPS[agentRecord.level]) return false;
    return board.hasStation(agentRecord.stationID);
  }

  function offer(agentRecord, characterID, nowMs) {
    if (!reservedRebuilt) rebuildReserved();
    const config = settings();
    const open = economy().listRows();
    if (open.filter((row) => row.characterID === characterID).length >= config.maxOpenPerCharacter) return null;
    const candidates = board.rowsFor(agentRecord.stationID, agentRecord.factionID, nowMs);
    if (!candidates.length) return null;
    const caps = LEVEL_CAPS[agentRecord.level];
    const factor = 1 + config.premiumPercent / 100;
    let best = null;
    for (const row of candidates) {
      const volume = Math.max(0.0001, Number(itemVolume(row.typeID) || 0));
      const unitReward = row.priceISK * factor;
      const quantity = Math.min(row.free, Math.floor(caps.volumeM3 / volume), Math.floor(caps.valueISK / unitReward));
      if (!(quantity > 0)) continue;
      const reward = Math.round(quantity * unitReward);
      if (reward < MIN_REWARD_ISK) continue;
      if (!best || reward > best.reward) best = { row, quantity, reward };
    }
    if (!best) return null;
    const factionRows = open.filter((row) => row.factionID === best.row.factionID);
    if (factionRows.length >= config.maxOpenPerFaction) return null;
    const bonus = authoredBonus(best.reward * config.bonusPercent / 100); // >= 1 ISK (design 12 C)
    // A cheap pre-check; the exact amount the record pays is reserved on 'offered' (MF1).
    const spendable = economy().spendableCents(best.row.corporationID, best.row.factionID);
    const reservedCents = factionRows.reduce((sum, row) => sum + row.reservedCents, 0);
    const askCents = toCents(best.reward + bonus);
    if (spendable < askCents || reservedCents + askCents > (spendable + reservedCents) * RESERVED_SHARE_OF_CASH) {
      counters.refused += 1;
      // Why, for the Monitor (b26 live kit had a silent refusal): no log line per agent visit.
      counters.lastRefusal = { factionID: best.row.factionID, stationID: best.row.stationID, typeID: best.row.typeID,
        reason: spendable < askCents ? "FACTION_CASH_UNAVAILABLE" : "RESERVED_SHARE_CAP",
        spendableISK: spendable / 100, askISK: askCents / 100, reservedISK: reservedCents / 100 };
      return null;
    }
    if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    pending.set(`${characterID}:${agentRecord.agentID}`, { row: best.row, quantity: best.quantity });
    counters.offers += 1;
    return fillTradeShell(shellForType(typeOf(best.row.typeID), SHORTAGE_DELIVERY_SHELL), {
      typeID: best.row.typeID, quantity: best.quantity, iskReward: best.reward, bonusIsk: bonus,
    });
  }

  function findRowFor(characterID, agentID) {
    return rowsFor((row) => row.characterID === characterID && row.agentID === agentID)[0] || null;
  }

  function buildRow(characterID, agentID, record, where, nowMs) {
    return {
      key: rowKey(characterID, agentID, record.missionSequence), kind: KIND, characterID, agentID,
      missionSequence: record.missionSequence,
      factionID: where.factionID, corporationID: where.corporationID, stationID: where.stationID,
      typeID: Number(record.cargo.typeID), quantity: Number(record.cargo.quantity), boardKey: where.key,
      // MF1: exactly what the stock record will pay (negotiation and the global multiplier included).
      rewardCents: toCents(record.rewards && record.rewards.isk),
      bonusCents: toCents(record.rewards && record.rewards.bonusIsk),
      bonusMinutes: Number(record.rewards && record.rewards.bonusTimeIntervalMinutes) || 0,
      offeredAtMs: nowMs,
    };
  }

  function onOffered(characterID, agentID, nowMs) {
    const intent = pending.get(`${characterID}:${agentID}`);
    pending.delete(`${characterID}:${agentID}`);
    const record = missionRuntime.getMissionRecord(characterID, agentID);
    if (!record || !isSupplyContentID(record.contentID) || !record.cargo) return;
    // MW-9: the intent can be gone (the oldest of MAX_PENDING is dropped, or a restart). The offer is then reserved
    // from the record itself; either way an offer the faction cannot back is withdrawn, never left to be minted.
    const row = buildRow(characterID, agentID, record, intent ? intent.row : whereFromAgent(agentID, record), nowMs);
    const key = row.key;
    const result = row.factionID && row.stationID ? economy().reserve(row) : { success: false, errorMsg: "LU_MISSION_AGENT_UNKNOWN" };
    if (!result.success) {
      counters.refused += 1;
      logInfo(`[LuMissions] offer withdrawn char=${characterID} agent=${agentID} reason=${result.errorMsg}`);
      missionRuntime.removeOfferFromJournal(characterID, agentID);
      return;
    }
    if (result.replayed) return;
    board.addReserved(row.boardKey, row.quantity);
    counters.reserved += 1;
    logInfo(`[LuMissions] offered key=${key} faction=${row.factionID} station=${row.stationID} type=${row.typeID} ` +
      `quantity=${row.quantity} reward=${row.rewardCents / 100} bonus=${row.bonusCents / 100}`);
  }

  function settleRow(row, closedAtMs, at) {
    // MW-6: one decision, the pilot's own (frozen in the pending turn-in). The clock test below is only the fallback
    // for a row reconciled after the turn-in record is gone (a crash between the turn-in and the LU checkpoint).
    const pilot = missionRuntime.getPendingMissionBonusDecision?.(row.characterID, row.agentID, row.missionSequence);
    const inTime = !(row.bonusMinutes > 0) ||
      (row.acceptedAtMs > 0 && closedAtMs <= Number(row.acceptedAtMs) + row.bonusMinutes * 60000);
    const paidCents = row.rewardCents + ((typeof pilot === "boolean" ? pilot : inTime) ? row.bonusCents : 0);
    const result = economy().settle(row.key, { paidCents, at });
    if (result.replayed) return;
    board.addReserved(row.boardKey, -row.quantity);
    counters.settled += 1;
    counters.paidCents += result.paidCents;
    counters.refundedCents += result.refundedCents;
    if (result.stockPending) counters.stockOwed += 1;
    if (result.stockError) {
      counters.stockFaults += 1;
      logWarn(`[LuMissions] delivery stock credit failed key=${row.key}: ${result.stockError}`);
    }
    logInfo(`[LuMissions] settled key=${row.key} faction=${row.factionID} station=${row.stationID} type=${row.typeID} ` +
      `quantity=${row.quantity} paid=${result.paidCents / 100} refunded=${result.refundedCents / 100}`);
  }

  function releaseRow(row, outcome, at) {
    const result = economy().release(row.key, { outcome, at });
    if (result.replayed) return;
    board.addReserved(row.boardKey, -row.quantity);
    counters.released += 1;
    logInfo(`[LuMissions] released key=${row.key} faction=${row.factionID} outcome=${outcome} refunded=${row.reservedCents / 100}`);
  }

  function historyEntry(row) {
    const history = readHistory(row.characterID) || [];
    return { entry: history.find((item) => item && Number(item.agentID) === row.agentID &&
      Number(item.missionSequence) === Number(row.missionSequence)) || null, full: history.length >= HISTORY_CAP };
  }

  function onEvent({ characterID, agentID, event, nowMs }) {
    if (event === "offered") {
      onOffered(characterID, agentID, nowMs);
      return;
    }
    let row = findRowFor(characterID, agentID);
    if (!row && event === "accepted") row = reserveLate(characterID, agentID, nowMs);
    if (!row) return;
    if (event === "accepted") {
      const record = missionRuntime.getMissionRecord(characterID, agentID);
      const acceptedAtMs = fileTimeToMs(record && record.acceptedAtFileTime) || nowMs;
      economy().update(row.key, { status: "accepted", acceptedAtMs });
      return;
    }
    if (event === "completed") {
      const { entry } = historyEntry(row);
      settleRow(row, fileTimeToMs(entry && entry.completedAtFileTime) || nowMs, nowMs);
      return;
    }
    if (RELEASE_EVENTS.has(event)) releaseRow(row, event, nowMs);
  }

  // Where a reservation belongs when only the stock record is left: the agent's faction and station.
  function whereFromAgent(agentID, record) {
    const agentRecord = agentOf(agentID);
    const factionID = Number(agentRecord && agentRecord.factionID) || 0;
    const stationID = Number(agentRecord && agentRecord.stationID) || 0;
    const boardKey = board.keyOf(factionID, stationID, record.cargo.typeID);
    const boardRow = board.rowFor(boardKey);
    return { key: boardKey, factionID, stationID,
      corporationID: boardRow ? boardRow.corporationID : Number(agentRecord && agentRecord.corporationID) || 0 };
  }

  // An LU offer whose row was lost (a crash between the stock offer's own flush and
  // the LU checkpoint) or whose 'offered' event was missed would be minted by stock and paid by nobody.
  // On 'accepted' the reward is reserved late from the record; if the faction cannot pay, it is counted.
  function reserveLate(characterID, agentID, nowMs) {
    const record = missionRuntime.getMissionRecord(characterID, agentID);
    if (!record || !isSupplyContentID(record.contentID) || !record.cargo) return null;
    const where = whereFromAgent(agentID, record);
    const { factionID, stationID } = where;
    const row = buildRow(characterID, agentID, record, where, nowMs);
    const result = factionID && stationID ? economy().reserve(row) : { success: false, errorMsg: "LU_MISSION_AGENT_UNKNOWN" };
    if (!result.success) {
      counters.unbacked += 1;
      if (!unbackedWarned) {
        unbackedWarned = true;
        logWarn(`[LuMissions] accepted LU mission has no faction reservation key=${row.key} reason=${result.errorMsg}`);
      }
      return null;
    }
    if (!result.replayed) {
      board.addReserved(row.boardKey, row.quantity);
      counters.lateReserved += 1;
      logInfo(`[LuMissions] reserved late key=${row.key} faction=${factionID} reward=${row.rewardCents / 100}`);
    }
    return findRowFor(characterID, agentID);
  }

  // MF2: a row whose stock record is gone is settled or released only on evidence from history.
  function reconcile(row, nowMs) {
    const record = missionRuntime.getMissionRecord(row.characterID, row.agentID);
    if (record && Number(record.missionSequence) === Number(row.missionSequence)) return "live";
    const { entry, full } = historyEntry(row);
    const status = entry && String(entry.runtimeStatus || "");
    if (status === "completed") {
      settleRow(row, fileTimeToMs(entry.completedAtFileTime) || nowMs, nowMs);
      return "settled";
    }
    if (status === "quit" || status === "expired" || status === "declined") {
      releaseRow(row, `reconcile-${status}`, nowMs);
      return "released";
    }
    if (!entry && row.status === "offered" && !full) {
      releaseRow(row, "reconcile-offer-gone", nowMs);
      return "released";
    }
    const lastSeenMs = Number(row.acceptedAtMs || row.offeredAtMs || 0);
    if (!entry && lastSeenMs > 0 && nowMs - lastSeenMs > ORPHAN_GRACE_MS) {
      counters.orphaned += 1;
      logWarn(`[LuMissions] released orphaned supply row key=${row.key} status=${row.status}: no stock record and no history ` +
        `entry for ${Math.floor((nowMs - lastSeenMs) / 86400000)} days; reservation refunded to the faction`);
      releaseRow(row, "reconcile-orphaned", nowMs);
      return "released";
    }
    counters.unresolved += 1;
    return "unresolved";
  }

  function refreshBoard(nowMs) {
    const shortages = economy().listShortages();
    const seen = new Set();
    // TEST ONLY (EVEJS_TEST_LU_MISSION_SHORTAGE, see server.js): one made-up shortage at a named agent's
    // station, on the board at once, so a fresh test world can show a live offer. Null when unset.
    const lever = testShortage(nowMs);
    if (lever) {
      seen.add(lever.key);
      streaks.set(lever.key, BOARD_STREAK);
      board.note(lever, lever.needed, lever.priceISK, nowMs);
      counters.testShortage = 1;
    }
    for (const shortage of shortages) {
      seen.add(shortage.key);
      const streak = (streaks.get(shortage.key) || 0) + 1;
      streaks.set(shortage.key, streak);
      if (streak >= BOARD_STREAK) board.note(shortage, shortage.needed, shortage.priceISK, nowMs);
    }
    for (const key of [...streaks.keys()]) {
      if (seen.has(key)) continue;
      streaks.delete(key);
      const [factionID, stationID, typeID] = key.split(":").map(Number);
      board.note({ factionID, stationID, typeID }, 0, 0, nowMs);
    }
    counters.shortages = shortages.length;
    lastShortKeys = seen;
  }

  async function sweep(nowMs) {
    const config = settings();
    refreshBoard(nowMs);
    rebuildReserved();
    const owedStock = economy().retryOwedStock?.(nowMs);
    for (const failed of owedStock?.failed || []) {
      counters.stockFaults += 1;
      logWarn(`[LuMissions] delivery stock credit given up key=${failed.key}: ${failed.error}`);
    }
    const rows = economy().listRows();
    counters.sweepRows = rows.length;
    const holdMs = config.holdMinutes * 60000;
    for (const row of rows) {
      if (reconcile(row, nowMs) !== "live") continue;
      // MF6: an offer is held only for holdMinutes and only while the board still needs it.
      const stillNeeded = !lastShortKeys || lastShortKeys.has(row.boardKey);
      if (row.status === "offered" && (nowMs - row.offeredAtMs > holdMs || !stillNeeded)) {
        counters.withdrawn += 1;
        missionRuntime.removeOfferFromJournal(row.characterID, row.agentID);
      }
    }
    const check = economy().escrowCheck();
    if (check.mismatch && !counters.escrowMismatch) {
      logWarn(`[LuMissions] escrow below LU reservations faction=${check.factionID} reserved=${check.reservedISK} escrow=${check.escrowISK}`);
    }
    if (check.mismatch) counters.escrowMismatch += 1;
    logInfo(`[LuMissions] sweep rows=${rows.length} shortages=${counters.shortages} board=${board.stats().boardRows} ` +
      `unresolved=${counters.unresolved} settled=${counters.settled} released=${counters.released}`);
  }

  function stats() {
    const rows = economy().listRows();
    return {
      ...counters, ...board.stats(), openRows: rows.length,
      escrowISK: rows.reduce((sum, row) => sum + row.reservedCents, 0) / 100,
      paidISK: counters.paidCents / 100,
    };
  }

  return { kind: KIND, shells: [SHORTAGE_DELIVERY_SHELL, ...CATEGORY_SHELLS], claims, offer, onEvent, sweep, stats, _testing: { reconcile, refreshBoard } };
}

module.exports = { KIND, LEVEL_CAPS, MIN_REWARD_ISK, BOARD_STREAK, createShortageDelivery };
