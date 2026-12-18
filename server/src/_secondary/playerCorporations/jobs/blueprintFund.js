"use strict";

// The blueprint fund (2026-11-12): ISK set aside in a corp wallet
// division for the blueprints the plans miss. The corp never buys them; the
// CEO does, and is mailed when the fund covers the next one.
//
// Each work pass (tick):
//   target  the priced total of the planner's blueprints to buy (components
//           first, see planningRuntime blueprintsToBuy)
//   below   moves min(10% of (master - reserve), target - fund) from the master
//           wallet into the fund, at most once an hour per corp. The reserve is
//           the CEO's wallet floor when it is above 0, else 50 million ISK, so
//           the fund never empties the master wallet that wages and job fees
//           use (interim fix for LU #602, until the cash budget replaces it).
//           The time of the last fill is kept in /blueprintFund/<corpID>/fill
//           { atMs }, so a restart does not refill early.
//   above   moves fund - target back to the master wallet (a blueprint was
//           bought, or the list shrank), but never more than the fund itself
//           put in: /blueprintFund/<corpID>/held { division, amount }. ISK a
//           player keeps in the division is never moved.
// One move per pass. Before the move /blueprintFund/<corpID>/pending keeps
// { amount, toFund, fundBefore, heldBefore }; a restart that finds it reads the
// fund's balance: moved by the amount means done (held is then set from
// heldBefore), else it was not made.
//
// The division is the CEO's (1 to 7, default 2; /blueprintFund/<corpID>/
// settings { division }). Division 1 is the master wallet itself (#622, owner order 22 Nov item 14): nothing is
// set aside, no transfer and no pending, held or fill row is made at 1 (a move from the master to the master
// would read as made). A switch from a division d to 1 leaves held on d; the next tick gives what the fund put
// in back to the master from d (settling a cut-off move against d, never against the master), then the held
// amount is 0. The corp never buys blueprints (the CEO does), so no purchase debits the master through the
// fund. An older build reads a stored 1 as invalid, so as the default division 2: it only starts filling that.
//
// "Enough" mail: once per blueprint, when the fund holds its price and it is
// the first in the list (/blueprintFund/<corpID>/mailed { keys }).
//
// createBlueprintFund(deps) -> {
//   tick(corpID) -> Promise<{ moved, toFund } | null>
//   describe(corpID, list?) -> { division, balance, target, next } | null
//   divisionOf(corpID), setDivision({ corporationID, characterID, division })
// }

const MASTER_KEY = 1000;
const DEFAULT_DIVISION = 2;
const MASTER_DIVISION = 1;
const MIN_DIVISION = 1;
const MAX_DIVISION = 7;
const DEFAULT_RESERVE = 50000000;
const FILL_SHARE = 0.1;
const FILL_INTERVAL_MS = 60 * 60 * 1000;
// An unsure move (answered an error, may have committed) is judged from the balance only after this long.
const UNSURE_GRACE_MS = 120000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const accountKeyOf = (division) => MASTER_KEY + division - 1;
const isk = (value) => Math.round(Number(value) || 0).toLocaleString("en-US");

function createBlueprintFund(deps = {}) {
  const { getCorporationRecord, corpWallet, floorOf, blueprintsToBuy } = deps;
  for (const [name, value] of Object.entries({ getCorporationRecord, floorOf, blueprintsToBuy })) {
    if (typeof value !== "function") throw new TypeError(`createBlueprintFund requires ${name}`);
  }
  if (!corpWallet || typeof corpWallet.getBalance !== "function" || typeof corpWallet.transfer !== "function") {
    throw new TypeError("createBlueprintFund requires corpWallet.getBalance and corpWallet.transfer");
  }
  const sendMail = typeof deps.sendMail === "function" ? deps.sendMail : null;
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const numberDep = (value, fallback) => (value !== null && value !== undefined && Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : fallback);
  const defaultReserve = numberDep(deps.defaultReserve, DEFAULT_RESERVE);
  const fillShare = numberDep(deps.fillShare, FILL_SHARE);
  const fillIntervalMs = numberDep(deps.fillIntervalMs, FILL_INTERVAL_MS);
  const memory = new Map();
  // The corpus whose pending move this PROCESS wrote (corpID -> atMs). A
  // pending row whose atMs is not in here was left by an earlier process (a
  // restart cut the move off), which the settle line says; one this process
  // wrote is an unsure answer from this run, not "before the restart".
  const ownPending = new Map();

  // The outcome of a wallet answer that is not a definite refusal: the batch may have committed.
  function unsure(result, thrown) {
    if (thrown || !result) return true;
    return result.uncertain === true || result.pending === true || result.busy === true || result.timedOut === true ||
      result.ambiguous === true || result.errorMsg === "FLUSH_ERROR";
  }

  function warn(message) {
    if (log) log.warn(`[blueprintFund] ${message}`);
  }

  // One info line per corp and process when the fund is the master wallet itself: nothing is set aside or moved (#622).
  const masterNoted = new Set();
  function noteMaster(corpID) {
    if (masterNoted.has(corpID)) return;
    masterNoted.add(corpID);
    if (log && typeof log.info === "function") log.info(`[blueprintFund] corp=${corpID} fund is the master wallet (division 1): nothing is set aside or moved`);
  }

  // Clears the saved move; a row this process wrote is no longer its own to judge.
  function clearPending(corpID) {
    ownPending.delete(corpID);
    return write(`/blueprintFund/${corpID}/pending`, null);
  }

  function read(path) {
    if (!repo) return memory.has(path) ? memory.get(path) : null;
    try {
      const result = repo.read(table, path);
      return result && result.success && result.data && typeof result.data === "object" && Object.keys(result.data).length ? result.data : null;
    } catch (error) {
      warn(`${path} unreadable: ${error.message}`);
      return null;
    }
  }

  function write(path, value) {
    if (!repo) {
      if (value) memory.set(path, value);
      else memory.delete(path);
      return true;
    }
    try {
      const result = value ? repo.write(table, path, value) : repo.remove(table, path);
      return !(result && result.success === false);
    } catch (error) {
      warn(`${path} not saved: ${error.message}`);
      return false;
    }
  }

  function corporationOf(corpID) {
    try {
      return corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      return null;
    }
  }

  function divisionOf(corporationID) {
    const stored = read(`/blueprintFund/${toPositiveInt(corporationID, 0)}/settings`);
    const division = toPositiveInt(stored && stored.division, 0);
    return division >= MIN_DIVISION && division <= MAX_DIVISION ? division : DEFAULT_DIVISION;
  }

  function setDivision(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    const corporation = corporationOf(corpID);
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    const division = Number(request.division);
    if (!Number.isInteger(division) || division < MIN_DIVISION || division > MAX_DIVISION) return { success: false, errorMsg: "PLAYER_CORP_FUND_DIVISION_INVALID" };
    if (read(`/blueprintFund/${corpID}/pending`)) return { success: false, errorMsg: "PLAYER_CORP_FUND_BUSY" };
    if (!write(`/blueprintFund/${corpID}/settings`, { division, updatedAtMs: now() })) return { success: false, errorMsg: "PLAYER_CORP_FUND_NOT_SAVED" };
    return { success: true, data: { division } };
  }

  function balanceOf(corpID, key) {
    return Number(corpWallet.getBalance(corpID, key)) || 0;
  }

  function listOf(corpID) {
    try {
      return blueprintsToBuy(corpID) || null;
    } catch (error) {
      warn(`blueprints unreadable corp=${corpID}: ${error.message}`);
      return null;
    }
  }

  // list: the blueprints to buy just worked out (default: the planner's cached list).
  function describe(corporationID, list = undefined) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return null;
    const division = divisionOf(corpID);
    if (list === undefined) list = listOf(corpID);
    const items = (list && list.items) || [];
    return {
      division,
      balance: Math.round(balanceOf(corpID, accountKeyOf(division))),
      target: Math.round(Number(list && list.total) || 0),
      next: items[0] ? { name: items[0].name, price: items[0].price } : null,
    };
  }

  // What the fund itself put in the division (only that may go back).
  function heldOf(corpID, division) {
    const held = read(`/blueprintFund/${corpID}/held`);
    return held && toPositiveInt(held.division, 0) === division ? Math.max(0, Number(held.amount) || 0) : 0;
  }

  function writeHeld(corpID, division, amount) {
    return write(`/blueprintFund/${corpID}/held`, { division, amount: Math.max(0, Math.floor(Number(amount) || 0)), atMs: now() });
  }

  function heldAfter(pending) {
    const before = Math.max(0, Number(pending.heldBefore) || 0);
    return pending.toFund ? before + Number(pending.amount) : before - Number(pending.amount);
  }

  // A move a restart cut off: done when the fund moved by the amount.
  function settlePending(corpID, fundKey, division) {
    const pending = read(`/blueprintFund/${corpID}/pending`);
    if (!pending) return true;
    // Against the master wallet a move reads as made whenever the master's balance changed for any reason.
    if (fundKey === MASTER_KEY) return clearPending(corpID);
    const moved = balanceOf(corpID, fundKey) - (Number(pending.fundBefore) || 0);
    const expected = pending.toFund ? Number(pending.amount) : -Number(pending.amount);
    const made = Math.abs(moved - expected) < 1;
    // An unsure move (the wallet authority answered an error or nothing, but may still have committed the batch) is not
    // judged "not made" until its grace has passed: the commit can land after the next pass starts. Pending stays, the pass waits.
    if (!made && pending.unsure === true && now() - (Number(pending.atMs) || 0) < UNSURE_GRACE_MS) return false;
    // A row this process wrote is an unsure answer from this run; only a row an
    // earlier process left was cut off "before the restart" (N3, R31).
    const restarted = pending.atMs === undefined || ownPending.get(corpID) !== pending.atMs;
    warn(`corp=${corpID} fund move of ${pending.amount} ISK ${made ? "was made" : "was not made"}${restarted ? " before the restart" : ""}`);
    if (made && !writeHeld(corpID, division, heldAfter(pending))) return false;
    // The fill time saved before the move stays either way: a crash costs at most one hour of pacing, and a
    // fill that went through while the balance changed under it (a CEO bought from the division) is never repeated at once.
    return clearPending(corpID);
  }

  async function move(corpID, fundKey, division, amount, toFund, heldBefore) {
    // Never master -> master: that is the fund at division 1, which sets nothing aside.
    if (fundKey === MASTER_KEY) return null;
    const fundBefore = balanceOf(corpID, fundKey);
    // A fill saves its time first, so the hourly pacing never depends on what happens after the transfer.
    const fillBefore = toFund ? read(`/blueprintFund/${corpID}/fill`) : null;
    const pending = { amount, toFund, fundBefore, heldBefore, atMs: now() };
    if (!write(`/blueprintFund/${corpID}/pending`, pending)) return null;
    ownPending.set(corpID, pending.atMs);
    if (toFund && !write(`/blueprintFund/${corpID}/fill`, { atMs: now() })) {
      clearPending(corpID);
      return null;
    }
    let result, thrown = false;
    try {
      result = await corpWallet.transfer(corpID, toFund ? MASTER_KEY : fundKey, toFund ? fundKey : MASTER_KEY, amount,
        toFund ? "Blueprint fund: set aside for blueprints the plans miss" : "Blueprint fund: back to the master wallet");
    } catch (error) {
      result = { success: false, errorMsg: error.message };
      thrown = true;
    }
    if (!result || result.success === false) {
      // Only a definite refusal moved nothing. A throw, no answer or an uncertain/pending/busy/timed-out answer (the wallet
      // process commits and then times out) may have moved the ISK: pending and the fill time stay, and settlePending decides
      // from the balance on a later pass - never "not made" and an early re-fill (R31 money blocker, G1-B10 log 840-846).
      if (unsure(result, thrown)) {
        write(`/blueprintFund/${corpID}/pending`, { ...pending, unsure: true });
        warn(`corp=${corpID} fund move of ${amount} ISK unsure: ${(result && result.errorMsg) || "no answer"}`);
        return null;
      }
      if (toFund) write(`/blueprintFund/${corpID}/fill`, fillBefore);
      clearPending(corpID);
      warn(`corp=${corpID} fund move of ${amount} ISK failed: ${(result && result.errorMsg) || "no answer"}`);
      return null;
    }
    // Held unsaved: the pending move stays, and the next pass settles it.
    if (writeHeld(corpID, division, heldAfter({ amount, toFund, heldBefore }))) clearPending(corpID);
    return { moved: amount, toFund };
  }

  function mailEnough(corpID, list, balance, division) {
    const first = list && list.items && list.items[0];
    if (!sendMail || !first || !(first.price > 0) || balance < first.price) return;
    const mailed = read(`/blueprintFund/${corpID}/mailed`);
    const keys = new Set((mailed && mailed.keys) || []);
    // Blueprints no longer in the list may be mailed again if they come back.
    const listed = new Set(list.items.map((item) => String(item.blueprintTypeID)));
    const before = keys.size;
    for (const key of [...keys]) if (!listed.has(key)) keys.delete(key);
    const key = String(first.blueprintTypeID);
    if (keys.has(key)) {
      if (keys.size !== before) write(`/blueprintFund/${corpID}/mailed`, { keys: [...keys].sort() });
      return;
    }
    const corporation = corporationOf(corpID);
    const ceoID = toPositiveInt(corporation && corporation.ceoID, 0);
    if (!ceoID) return;
    let sent;
    try {
      sent = sendMail({
        corporationID: corpID,
        ceoID,
        title: `The blueprint fund covers ${first.name}`,
        body: [
          `The blueprint fund (wallet division ${division}) holds ${isk(balance)} ISK: enough for ${first.name} (about ${isk(first.price)} ISK).`,
          `Projects waiting on it: ${(first.goals || []).join(", ") || "none named"}.`,
          "",
          "The corp does not buy blueprints. Buy it and put it in the corp's Blueprints division; the fund then gives back what it no longer needs.",
          "",
          "See LU Command, Corp window, Production, Blockers.",
        ].join("<br>"),
      });
    } catch (error) {
      sent = { success: false, errorMsg: error.message };
    }
    if (sent && sent.success === false) {
      warn(`CEO not told the fund covers ${first.name} corp=${corpID}: ${sent.errorMsg}`);
      return;
    }
    keys.add(key);
    write(`/blueprintFund/${corpID}/mailed`, { keys: [...keys].sort() });
  }

  // Division 1: nothing is set aside. Only a switch from a division leaves work: the fund's own ISK goes back.
  async function tickMaster(corpID) {
    const stored = read(`/blueprintFund/${corpID}/held`);
    const heldDivision = toPositiveInt(stored && stored.division, 0);
    if (heldDivision < 2 || heldDivision > MAX_DIVISION) {
      // A move cut off with nothing held is never ours to settle against the master wallet.
      if (read(`/blueprintFund/${corpID}/pending`)) clearPending(corpID);
      return null;
    }
    const heldKey = accountKeyOf(heldDivision);
    if (!settlePending(corpID, heldKey, heldDivision)) return null;
    const held = heldOf(corpID, heldDivision);
    const amount = Math.floor(Math.min(balanceOf(corpID, heldKey), held));
    if (amount >= 1) return move(corpID, heldKey, heldDivision, amount, false, held);
    // The fund's ISK was spent from the division: nothing to give back.
    if (held > 0) writeHeld(corpID, heldDivision, 0);
    return null;
  }

  async function tick(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return null;
    const division = divisionOf(corpID);
    if (division === MASTER_DIVISION) {
      noteMaster(corpID);
      return tickMaster(corpID);
    }
    const fundKey = accountKeyOf(division);
    if (!settlePending(corpID, fundKey, division)) return null;
    const list = listOf(corpID);
    if (!list) return null;
    const target = Math.round(Number(list.total) || 0);
    const balance = balanceOf(corpID, fundKey);
    // Fund ISK spent from the division (a blueprint bought) is no longer held.
    let held = heldOf(corpID, division);
    if (held > balance) {
      held = Math.max(0, Math.floor(balance));
      if (!writeHeld(corpID, division, held)) return null;
    }
    let result = null;
    if (balance > target) {
      // With blueprints not priced yet the target is too low: nothing goes back.
      const amount = Math.floor(Math.min(balance - target, held));
      if (amount >= 1 && !(Number(list.unpriced) > 0)) result = await move(corpID, fundKey, division, amount, false, held);
    } else if (balance < target) {
      const floor = Number(floorOf(corpID)) || 0;
      const reserve = floor > 0 ? floor : defaultReserve;
      const spare = balanceOf(corpID, MASTER_KEY) - reserve;
      const fill = read(`/blueprintFund/${corpID}/fill`);
      const filledAt = Number(fill && fill.atMs) || 0;
      // A clock that went back (elapsed < 0) must not stall the fund.
      const elapsed = now() - filledAt;
      const waiting = filledAt > 0 && elapsed >= 0 && elapsed < fillIntervalMs;
      const amount = Math.floor(Math.min(spare * fillShare, target - balance));
      if (amount >= 1 && !waiting) result = await move(corpID, fundKey, division, amount, true, held);
    }
    mailEnough(corpID, list, balanceOf(corpID, fundKey), division);
    return result;
  }

  return Object.freeze({ describe, divisionOf, setDivision, tick });
}

module.exports = { DEFAULT_DIVISION, DEFAULT_RESERVE, FILL_INTERVAL_MS, FILL_SHARE, MAX_DIVISION, MIN_DIVISION, createBlueprintFund };
