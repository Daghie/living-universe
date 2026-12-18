"use strict";

// Personal wallets for player corporation members. Synthetic pilots cannot hold
// stock wallets, so each member has one ledger row: a balance and its recent
// journal. Every entry carries a caller-chosen idempotency key (one per member
// and settlement window, by convention), and posting a key the journal already
// holds returns the original entry instead of moving ISK twice.
//
// The journal keeps the last MAX_JOURNAL_ENTRIES entries, so a key is
// remembered for that many later postings. Callers retry within a window, not
// hundreds of windows later.
//
// Member debt (corp economy step 3a, 2026-11-21; docs/plans/corp-economy.md
// E6-E12): members buy their ship kits from the corp at cost, from the wallet
// first, the rest on loan. The debt sits on the same row, so the balance, the
// debt and the ISK owed to the corp wallet change in one row write:
//
//   debt: { corporationID, owed, writtenOff,
//           bought: [last MAX_BOUGHT { key, kind, what, price, paid, loan, writtenOff, unpriced, atMs, ship? }],
//           keys: [last MAX_KEYS purchase keys],
//           supplies: [{ dayMs, price, paid }: what supplies cost per day and what of it
//                      the wallet paid, the last SUPPLY_DAYS days],
//           supplyKeys: [last MAX_SUPPLY_KEYS supply purchase keys],
//           supplyKeyTimes: [each one's draw time], supplyKeysForgotMs: the latest
//             time of a key cut from the list (a buy for a draw no later is settled uncharged),
//           pending: [{ key, amount, kind: "buy" | "repay", corporationID, atMs }],
//           collecting: { batchKey, keys, amount, corporationID, attempt? } | null,
//           parked: [batches whose credit failed, kept under their own key] }
//
// pending is what the corp wallet has still to receive: what a purchase took
// from the wallet, and what a repayment took from a corp payment. The corp
// side (lib/lu/playerCorpPurchases collect) pins it as one batch before it
// moves (pinBatch), credits the corp wallet under the batch key, and clears it
// (settleBatch); a crash replays the same batch key. A batch whose credit
// failed is parked (parkBatch) under its key, so another corp's entries are
// still collected; it is pinned again, under the same key, before anything new.
// pending is never cut: past MAX_PENDING entries the oldest two entries of one
// corp, anywhere in the list, fold into one (their amounts summed), with a
// warning; with no two of one corp the list grows, so an owed amount is never
// lost.
//
//   post({ ..., repay: true, corporationID }): a corp payment. All of it
//     (REPAY_SHARE) up to what is owed goes to the debt: only the incoming
//     amount, never the balance already held. Without repay, post is as before.
//   buy({ characterID, corporationID, key, price, spendable, what, kind }):
//     paid = min(price, spendable, balance), the rest a loan up to DEBT_CAP;
//     what is over the cap is written off. A key is charged once.
//     refuseOverCap (review, N9): what would go over the cap is not written
//     off; the buy is refused (PLAYER_CORP_DEBT_CAP) and nothing changes.
//     E11 allows the write-off only for a member with no ship.
//     Supplies (kind "supplies", step 3c: the reloads a member burns) are
//     bought often, so they stay out of the kit lists: their keys go to
//     supplyKeys, their cost to the daily supplies buckets (debtOf reports
//     supplies7d), and they are not journaled, so they never push a kit key or
//     a repayment out of the lists that remember those.
//
// A debt is the corp's that lent it: a purchase for another corp starts a
// fresh debt, and that corp's payments repay nothing of the old one (E12).

const MAX_JOURNAL_ENTRIES = 500;
const MAX_KEY_LENGTH = 200;
const DEBT_CAP = 1_000_000_000;
const REPAY_SHARE = 1;
const MAX_BOUGHT = 20;
const MAX_KEYS = 200;
const MAX_PENDING = 500;
const MAX_SUPPLY_KEYS = 200;
const SUPPLY_DAYS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round(Number(value) * 100) / 100;
}

const nonNegative = (value) => Math.max(0, roundIsk(Number(value) || 0));
const listOf = (value) => (Array.isArray(value) ? value : []);

// The debt part of a wallet row, with every field in place.
function debtOfRow(row) {
  const debt = row && row.debt && typeof row.debt === "object" ? row.debt : {};
  return {
    corporationID: toPositiveInt(debt.corporationID, 0),
    owed: nonNegative(debt.owed),
    writtenOff: nonNegative(debt.writtenOff),
    bought: listOf(debt.bought),
    keys: listOf(debt.keys),
    supplies: listOf(debt.supplies),
    supplyKeys: listOf(debt.supplyKeys),
    // The time of each remembered supply key (its draw's), and the latest of
    // the keys forgotten: a buy for a draw no later than that may have been
    // charged under a key no longer remembered (money review, 2026-12-07).
    supplyKeyTimes: listOf(debt.supplyKeyTimes),
    supplyKeysForgotMs: nonNegative(debt.supplyKeysForgotMs),
    pending: listOf(debt.pending),
    collecting: debt.collecting && typeof debt.collecting === "object" ? debt.collecting : null,
    parked: listOf(debt.parked),
  };
}

// The supply key list with key added at keyMs, cut to MAX_SUPPLY_KEYS; a key
// cut raises supplyKeysForgotMs to its time (a key from before times were
// kept counts as cut now).
function rememberSupplyKey(debt, key, keyMs, nowMs) {
  const keys = [...debt.supplyKeys, key];
  const offset = debt.supplyKeys.length - debt.supplyKeyTimes.length;
  const times = [...debt.supplyKeys.map((_, at) => (at >= offset ? nonNegative(debt.supplyKeyTimes[at - offset]) : 0)), keyMs];
  const cut = Math.max(0, keys.length - MAX_SUPPLY_KEYS);
  let forgot = debt.supplyKeysForgotMs;
  for (let at = 0; at < cut; at += 1) forgot = Math.max(forgot, times[at] || nowMs);
  return { supplyKeys: keys.slice(cut), supplyKeyTimes: times.slice(cut), supplyKeysForgotMs: forgot };
}

function createMemberWallets(deps = {}) {
  const { store } = deps;
  if (!store) throw new TypeError("createMemberWallets requires store");
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // Runs fn on the next tick (the collector after a write that owes the corp).
  const defer = typeof deps.defer === "function" ? deps.defer : (fn) => {
    const handle = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpWallet", fn), 0);
    if (handle && typeof handle.unref === "function") handle.unref();
  };
  let collector = null;

  function rowOf(id) {
    return id ? store.getWallet(id) : null;
  }

  function getWallet(characterID) {
    const id = toPositiveInt(characterID, 0);
    const row = rowOf(id);
    return {
      characterID: id,
      balance: roundIsk(row && row.balance || 0),
      journal: Array.isArray(row && row.journal) ? row.journal : [],
      ...(row && row.debt ? { debt: debtOfRow(row) } : {}),
    };
  }

  function getBalance(characterID) {
    return getWallet(characterID).balance;
  }

  // getBalance without copying the row (its journal), where the store can
  // read in place (store.viewWallet): the member wallet cap's pay gate.
  function peekBalance(characterID) {
    const id = toPositiveInt(characterID, 0);
    const row = id && typeof store.viewWallet === "function" ? store.viewWallet(id) : rowOf(id);
    return roundIsk(row && row.balance || 0);
  }

  // The one row write: balance, journal and debt together. The row's other
  // fields (the join bonus receipt, pending op shares) are kept as stored
  // unless extras names them (undefined: drop the field).
  function write(wallet, balance, journal, debt, extras = null) {
    const { characterID: _id, balance: _balance, journal: _journal, debt: _debt, ...kept } = rowOf(wallet.characterID) || {};
    const fields = { ...kept, ...(extras || {}) };
    for (const name of Object.keys(fields)) if (fields[name] === undefined) delete fields[name];
    const saved = store.saveWallet({
      ...fields,
      characterID: wallet.characterID, balance, journal,
      ...(debt ? { debt } : wallet.debt ? { debt: wallet.debt } : {}),
    });
    if (!saved || saved.success !== true) return saved || { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" };
    return { success: true };
  }

  // The corp is owed ISK from this member: the collector runs next tick.
  function owesCorp(characterID) {
    if (!collector) return;
    defer(() => {
      try {
        const ran = collector(characterID);
        if (ran && typeof ran.catch === "function") ran.catch(() => undefined);
      } catch (_) {
        // The collector logs its own failures; the boot sweep retries.
      }
    });
  }

  function pendingEntry(key, amount, kind, corporationID) {
    return { key, amount, kind, corporationID, atMs: now() };
  }

  const pendingCorp = (entry, debt) => toPositiveInt(entry && entry.corporationID, 0) || debt.corporationID;

  // pending with entry added. Never drops an owed amount: past MAX_PENDING
  // the oldest entry with another of its corp takes in the next one of that
  // corp (folded counts them); with no two of one corp the list is kept.
  function withPending(debt, entry, characterID) {
    const next = [...debt.pending, entry];
    if (next.length <= MAX_PENDING) return next;
    const corpOf = (other) => pendingCorp(other, debt);
    const counts = new Map();
    for (const other of next) counts.set(corpOf(other), (counts.get(corpOf(other)) || 0) + 1);
    const first = next.findIndex((other) => counts.get(corpOf(other)) > 1);
    const index = first >= 0 ? next.findIndex((other, at) => at > first && corpOf(other) === corpOf(next[first])) : -1;
    if (log) {
      log.warn(`[wallets] member ${characterID}: ${next.length} payments to the corp not yet collected` +
        (index > 0 ? "; the oldest two of one corp folded into one" : "; no two of one corp to fold, all kept"));
    }
    if (index <= 0) return next;
    const folded = {
      ...next[first],
      amount: roundIsk((Number(next[first].amount) || 0) + (Number(next[index].amount) || 0)),
      folded: (toPositiveInt(next[first].folded, 1)) + (toPositiveInt(next[index].folded, 1)),
    };
    return [...next.slice(0, first), folded, ...next.slice(first + 1, index), ...next.slice(index + 1)];
  }

  // Credits (amount > 0) or debits (amount < 0) one member's wallet. A debit
  // never takes the balance below zero. repay (with corporationID): a corp
  // payment, which repays that corp's debt first.
  function post(request = {}) {
    const characterID = toPositiveInt(request.characterID, 0);
    const key = String(request.key || "").trim();
    const amount = roundIsk(request.amount);
    if (!characterID) return { success: false, errorMsg: "PLAYER_CORP_WALLET_MEMBER_REQUIRED" };
    if (!key || key.length > MAX_KEY_LENGTH) {
      return { success: false, errorMsg: "PLAYER_CORP_WALLET_KEY_REQUIRED" };
    }
    if (!Number.isFinite(amount) || amount === 0) {
      return { success: false, errorMsg: "PLAYER_CORP_WALLET_AMOUNT_INVALID" };
    }
    const wallet = getWallet(characterID);
    const row = store.getWallet(characterID);
    const pending = row?.pendingOpShares || {};
    const joinBonusReceipt = row?.joinBonusReceipt;
    const retainingBonus = request.retainJoinBonus === true;
    if (retainingBonus && joinBonusReceipt && joinBonusReceipt.key !== key) {
      return { success: false, errorMsg: "PLAYER_CORP_JOIN_BONUS_RECEIPT_CONFLICT" };
    }
    const existing = (joinBonusReceipt?.key === key ? joinBonusReceipt : null) ||
      (Object.hasOwn(pending, key) ? pending[key] : null) ||
      wallet.journal.find((entry) => entry && entry.key === key);
    if (existing) {
      if (retainingBonus && existing.amount !== amount) {
        return { success: false, errorMsg: "PLAYER_CORP_JOIN_BONUS_RECEIPT_CONFLICT" };
      }
      if (retainingBonus && !joinBonusReceipt) {
        const saved = store.saveWallet({ ...row, joinBonusReceipt: existing });
        if (saved?.success !== true) return saved || { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" };
      }
      return { success: true, data: { duplicate: true, entry: existing, balance: wallet.balance, repaid: Number(existing.repaid) || 0 } };
    }
    if (retainingBonus && request.legacyJoinBonus === true && wallet.journal.length >= MAX_JOURNAL_ENTRIES) {
      return { success: false, errorMsg: "PLAYER_CORP_JOIN_BONUS_RECEIPT_UNKNOWN" };
    }
    const repay = request.repay === true && amount > 0;
    const debt = repay ? debtOfRow(wallet) : null;
    const corporationID = toPositiveInt(request.corporationID, 0);
    const repaid = debt && corporationID && debt.corporationID === corporationID
      ? Math.min(debt.owed, roundIsk(amount * REPAY_SHARE)) : 0;
    const balance = roundIsk(wallet.balance + amount - repaid);
    if (balance < 0) {
      return {
        success: false,
        errorMsg: "PLAYER_CORP_WALLET_INSUFFICIENT",
        data: { balance: wallet.balance, amount },
      };
    }
    const nextDebt = repaid > 0 ? {
      ...debt,
      owed: roundIsk(debt.owed - repaid),
      pending: withPending(debt, pendingEntry(`${key}:repay`, repaid, "repay", corporationID), characterID),
    } : null;
    const entry = {
      key,
      amount,
      balanceAfter: balance,
      reason: String(request.reason || "").slice(0, 100),
      atMs: now(),
      ...(repay ? { repaid, debtAfter: nextDebt ? nextDebt.owed : (debt.corporationID === corporationID ? debt.owed : 0) } : {}),
      // The corp the repayment went to (repaid7d counts the debt's own corp's only).
      ...(repaid > 0 ? { repaidTo: corporationID } : {}),
    };
    const journal = [...wallet.journal, entry].slice(-MAX_JOURNAL_ENTRIES);
    const pendingOpShares = request.retainOpShare === true ? { ...pending, [key]: entry } : pending;
    // A recruited character is issued once and keeps its identity on departure.
    // Keep its one signing receipt even when ordinary journal entries roll off.
    const retainedBonus = retainingBonus ? entry : joinBonusReceipt;
    const saved = write(wallet, balance, journal, nextDebt, {
      joinBonusReceipt: retainedBonus || undefined,
      pendingOpShares: Object.keys(pendingOpShares).length ? pendingOpShares : undefined,
    });
    if (!saved.success) return saved;
    if (nextDebt) owesCorp(characterID);
    return { success: true, data: { duplicate: false, entry, balance, ...(repay ? { repaid } : {}) } };
  }

  // A member buys from its corp (a ship kit): request { characterID,
  // corporationID, key, price, spendable, what, kind, unpriced? }. spendable:
  // how much of the balance the purchase may use (0: all on loan).
  function buy(request = {}) {
    const characterID = toPositiveInt(request.characterID, 0);
    const corporationID = toPositiveInt(request.corporationID, 0);
    const key = String(request.key || "").trim();
    const price = nonNegative(request.price);
    if (!characterID) return { success: false, errorMsg: "PLAYER_CORP_WALLET_MEMBER_REQUIRED" };
    if (!corporationID) return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    if (!key || key.length > MAX_KEY_LENGTH) return { success: false, errorMsg: "PLAYER_CORP_WALLET_KEY_REQUIRED" };
    const wallet = getWallet(characterID);
    const held = debtOfRow(wallet);
    const supplies = request.kind === "supplies";
    if (supplies ? held.supplyKeys.includes(key) : held.keys.includes(key) || wallet.journal.some((entry) => entry && entry.key === key)) {
      const entry = held.bought.find((line) => line && line.key === key) || null;
      return { success: true, data: { duplicate: true, entry, balance: wallet.balance, owed: held.owed } };
    }
    // A supply buy retried after its key left the list (jobs/ammoUse retries
    // a refused charge for 30 days, the list keeps MAX_SUPPLY_KEYS): a draw no
    // later than the latest forgotten key's may have been charged already, so
    // it is settled uncharged rather than charged twice.
    const sinceMs = supplies ? nonNegative(request.sinceMs) : 0;
    if (supplies && sinceMs > 0 && sinceMs <= held.supplyKeysForgotMs) {
      return { success: true, data: { duplicate: true, forgotten: true, entry: null, balance: wallet.balance, owed: held.owed } };
    }
    // E12: another corp's debt is not this corp's.
    const debt = held.corporationID === corporationID ? held
      : { ...held, corporationID, owed: 0, writtenOff: 0, bought: [], supplies: [] };
    const paid = roundIsk(Math.max(0, Math.min(price, nonNegative(request.spendable), wallet.balance)));
    const loanAsked = roundIsk(price - paid);
    const loan = roundIsk(Math.min(loanAsked, Math.max(0, DEBT_CAP - debt.owed)));
    const writtenOff = roundIsk(loanAsked - loan);
    if (writtenOff > 0 && request.refuseOverCap === true) {
      return { success: false, errorMsg: "PLAYER_CORP_DEBT_CAP", data: { over: writtenOff, owed: debt.owed, paid } };
    }
    const balance = roundIsk(wallet.balance - paid);
    const atMs = now();
    const line = {
      key, kind: String(request.kind || ""), what: String(request.what || "").slice(0, 100),
      price, paid, loan, writtenOff, ...(toPositiveInt(request.unpriced, 0) ? { unpriced: toPositiveInt(request.unpriced, 0) } : {}), atMs,
      // The ship the kit came with ({ itemID, stationID, typeID }).
      ...(request.ship && toPositiveInt(request.ship.itemID, 0) ? { ship: {
        itemID: toPositiveInt(request.ship.itemID, 0), stationID: toPositiveInt(request.ship.stationID, 0), typeID: toPositiveInt(request.ship.typeID, 0),
      } } : {}),
    };
    const dayMs = Math.floor(atMs / DAY_MS) * DAY_MS;
    const buckets = debt.supplies.filter((bucket) => bucket && Number(bucket.dayMs) > dayMs - SUPPLY_DAYS * DAY_MS);
    const today = buckets.find((bucket) => bucket.dayMs === dayMs);
    const nextDebt = {
      ...debt,
      owed: roundIsk(debt.owed + loan),
      writtenOff: roundIsk(debt.writtenOff + writtenOff),
      ...(supplies ? {
        supplies: today
          ? buckets.map((bucket) => (bucket === today
            ? { dayMs, price: roundIsk(today.price + price), paid: roundIsk((Number(today.paid) || 0) + paid) } : bucket))
          : [...buckets, { dayMs, price, paid }],
        ...rememberSupplyKey(debt, key, sinceMs || atMs, atMs),
      } : {
        bought: [...debt.bought, line].slice(-MAX_BOUGHT),
        keys: [...debt.keys, key].slice(-MAX_KEYS),
      }),
      pending: paid > 0 ? withPending(debt, pendingEntry(`${key}:buy`, paid, "buy", corporationID), characterID) : debt.pending,
    };
    const journal = paid > 0 && !supplies
      ? [...wallet.journal, { key, amount: -paid, balanceAfter: balance, reason: `Bought ${line.what}`.slice(0, 100), atMs }].slice(-MAX_JOURNAL_ENTRIES)
      : wallet.journal;
    const saved = write(wallet, balance, journal, nextDebt);
    if (!saved.success) return saved;
    // Supplies are bought every window: their pending entries wait for the next
    // collect a wage, buyback or kit starts, or for the periodic sweep
    // (2026-11-21), so a window is not a corp wallet journal line of its own.
    if (paid > 0 && !supplies) owesCorp(characterID);
    return { success: true, data: { duplicate: false, entry: line, balance, owed: nextDebt.owed } };
  }

  // The member's debt as stored ({ corporationID: 0, owed: 0, ... } with none),
  // with what payments of the debt's corp repaid over the last 7 days, what
  // supplies cost over them (supplies7d) and what the member paid the debt's
  // corp over them: kits and supplies from the wallet, and repayments (paid7d).
  function debtOf(characterID) {
    const wallet = getWallet(characterID);
    const debt = debtOfRow(wallet);
    const sinceMs = now() - 7 * DAY_MS;
    const repaid7d = wallet.journal.reduce((sum, entry) => sum +
      (entry && Number(entry.atMs) >= sinceMs && debt.corporationID && toPositiveInt(entry.repaidTo, 0) === debt.corporationID
        ? Number(entry.repaid) || 0 : 0), 0);
    const recent = (bucket) => bucket && Number(bucket.dayMs) >= sinceMs;
    const supplies7d = debt.corporationID
      ? debt.supplies.reduce((sum, bucket) => sum + (recent(bucket) ? Number(bucket.price) || 0 : 0), 0) : 0;
    const suppliesPaid7d = debt.corporationID
      ? debt.supplies.reduce((sum, bucket) => sum + (recent(bucket) ? Number(bucket.paid) || 0 : 0), 0) : 0;
    const kitsPaid7d = debt.bought.reduce((sum, line) => sum + (line && Number(line.atMs) >= sinceMs ? Number(line.paid) || 0 : 0), 0);
    return {
      ...debt, repaid7d: roundIsk(repaid7d), supplies7d: roundIsk(supplies7d),
      paid7d: roundIsk(repaid7d + suppliesPaid7d + kitsPaid7d),
    };
  }

  // Pins what the corp is owed as one batch before anything moves: the batch
  // already pinned, else the first parked batch (under its own key), else
  // every pending entry of the first pending entry's corp. skip: corps not to
  // pin now (their credit failed this run; their parked batch and entries
  // wait). { success, data: { batch } }, batch null when nothing is owed; a
  // failed write is a failure (nothing pinned, nothing may move).
  function pinBatch(characterID, skip = []) {
    const skipped = new Set(listOf(skip).map((id) => toPositiveInt(id, 0)));
    const wallet = getWallet(characterID);
    const debt = debtOfRow(wallet);
    if (debt.collecting) return { success: true, data: { batch: debt.collecting } };
    const parkedAt = debt.parked.findIndex((batch) => batch && !skipped.has(toPositiveInt(batch.corporationID, 0)));
    if (parkedAt >= 0) {
      const collecting = debt.parked[parkedAt];
      const saved = write(wallet, wallet.balance, wallet.journal,
        { ...debt, parked: debt.parked.filter((_, at) => at !== parkedAt), collecting });
      return saved.success ? { success: true, data: { batch: collecting } } : saved;
    }
    const head = debt.pending.find((entry) => !skipped.has(pendingCorp(entry, debt)));
    if (!head) return { success: true, data: { batch: null } };
    const corporationID = pendingCorp(head, debt);
    const batch = debt.pending.filter((entry) => pendingCorp(entry, debt) === corporationID);
    const collecting = {
      batchKey: `memberpay:${wallet.characterID}:${batch[0].key}:${batch.length}`,
      keys: batch.map((entry) => entry.key),
      amount: roundIsk(batch.reduce((sum, entry) => sum + (Number(entry.amount) || 0), 0)),
      corporationID,
    };
    const kept = debt.pending.filter((entry) => !batch.includes(entry));
    const saved = write(wallet, wallet.balance, wallet.journal, { ...debt, pending: kept, collecting });
    return saved.success ? { success: true, data: { batch: collecting } } : saved;
  }

  // Clears the pinned batch once the corp wallet has it (or it was dropped).
  function settleBatch(characterID, batchKey) {
    const wallet = getWallet(characterID);
    const debt = debtOfRow(wallet);
    if (!debt.collecting || debt.collecting.batchKey !== batchKey) return { success: true, data: { settled: false } };
    const saved = write(wallet, wallet.balance, wallet.journal, { ...debt, collecting: null });
    return saved.success ? { success: true, data: { settled: true } } : saved;
  }

  // Parks the pinned batch whose credit failed, under its own key: the next
  // pin moves on to another corp's entries, and a later collect pins it again.
  // refused: the corp wallet refused the credit, so its attempt goes up (LU's
  // wallet authority replays a command ID's first answer, refusals too).
  function parkBatch(characterID, batchKey, options = {}) {
    const wallet = getWallet(characterID);
    const debt = debtOfRow(wallet);
    if (!debt.collecting || debt.collecting.batchKey !== batchKey) return { success: true, data: { parked: false } };
    const batch = options && options.refused === true
      ? { ...debt.collecting, attempt: toPositiveInt(debt.collecting.attempt, 0) + 1 } : debt.collecting;
    const saved = write(wallet, wallet.balance, wallet.journal, { ...debt, parked: [...debt.parked, batch], collecting: null });
    return saved.success ? { success: true, data: { parked: true } } : saved;
  }

  // fn(characterID): called on the next tick after a write that owes the corp.
  function setCollector(fn) {
    collector = typeof fn === "function" ? fn : null;
  }

  // The Ops owner calls this only after its paid marker is durable.
  function retireOpShare(characterID, key) {
    const row = store.getWallet(characterID);
    if (!Object.hasOwn(row?.pendingOpShares || {}, key)) return { success: true };
    const { pendingOpShares, ...wallet } = row;
    const pending = { ...pendingOpShares };
    delete pending[key];
    return store.saveWallet({ ...wallet, ...(Object.keys(pending).length ? { pendingOpShares: pending } : {}) });
  }

  return Object.freeze({ buy, debtOf, getBalance, getWallet, parkBatch, peekBalance, pinBatch, post, retireOpShare, setCollector, settleBatch });
}

module.exports = {
  DEBT_CAP,
  MAX_BOUGHT,
  MAX_JOURNAL_ENTRIES,
  MAX_PENDING,
  REPAY_SHARE,
  createMemberWallets,
};
