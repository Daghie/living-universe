"use strict";

// The wage a corp pays a member per finished corp job (step 2 build plan,
// phase 5): set by the CEO on the Settings page, 0 (the default) pays none.
// A job is finished when the member delivers it (building, research or
// copying). The wage is taxed as other member income is: the member gets it
// less the corp's tax rate, so the corp wallet pays the net only. Both sides
// are keyed by the job, so a restart never pays twice.
//
// Stored per corp in the planning table at /wages/<corpID>.
//
// W1 wages fix (port 261126.2, owner 22:17): a wage whose corp debit or member credit comes back AMBIGUOUS (the wallet helper's save timed out: the debit may have
// landed) used to be dropped - the corp paid and the member never got the wage. Now every wage that is not yet known paid is an OWED record at
// /wagesOwed/<corpID> (one map per corp, keyed by the job key), written BEFORE the debit with the net FROZEN, and retried by retryOwed() until it is known paid:
// always the SAME commandID (`${key}:wage`) for the corp debit and the SAME key for the member credit, so each ledger takes effect once; the frozen net keeps debit
// and credit paired whatever the wage or tax setting does in between. A definite refusal of the debit (nothing was debited) drops the record, as before.
//
// R39 FINAL (retained retry, owner MUST): when the owed-map READ fails, saveOwed() refuses the map write (R36 b: rewriting it from a failed read would drop the
// other owed records) and pay() used to skip the wage for ever (PLAYER_CORP_WAGE_NOT_SAVED + WARN). The record is now kept under its OWN root,
// /wagesRetained/<corpID>/<encoded key> - a write that needs no read and is not below the owed row whose read failed (a store that cannot read that row may
// rebuild it with only the new key, the R39 finding). retryOwed() folds the retained record into /wagesOwed/<corpID> on the first pass whose map read answers
// (then drops the retained row) and settles it with the same frozen net and ids. That pass still sends no debit when the read failed (fail closed): the pay()
// answer stays PLAYER_CORP_WAGE_NOT_SAVED.
//
// The member wallet cap (playerCorpWalletCap, 2026-12-07): a new wage (no owed record for its job) asks the pay gate
// (deps.payGate) once its amount is known and before the owed record is written, so before any debit; wages off (0) never
// ask. A member at or over its cap, or no longer in the corp, gets no wage: nothing is owed, nothing is debited, and the
// answer is { success: true, data: { net: 0, tax: 0, held } }. The hold is saved under the job key at
// /wagesHeld/<corpID>/<encoded key> (one small write, no read; its own root, so the owed map is never touched), and a
// second pay() of the same job answers it again without asking, whatever the balance is by then. A job the member journal
// shows credited (paid before; a caller that died before the answer asks again) is never held. A wage that is paid has
// its owed record, fenced before the debit (W-a), which a retry settles as before. LU's wage is a flat amount per job,
// so a held wage simply stays with the corp. Held marks older than HELD_KEEP_MS are dropped by the next hold of the corp.

const MAX_WAGE = 100_000_000;
const CORP_WALLET_KEY = 1000;
const PLAYER_DONATION_ENTRY_TYPE = 10;
const MAX_OWED = 200;       // owed wages per corp: at the cap new wages are refused before any debit and new work pauses; owed records are never deleted
const MEMBER_JOURNAL_CAP = 500;   // playerCorpWallet.js MAX_JOURNAL_ENTRIES: the member journal keeps the newest 500 entries
const WAGE_RETRY_MAX_AGE_MS = 12 * 60 * 60 * 1000;   // an undebited-or-unknown wage older than this is dead-lettered (the wallet receipt windows evict)
const HELD_KEEP_MS = 2 * 24 * 60 * 60 * 1000;   // a held wage's mark: long past any retry of its job
const HELD_KEPT = 500;                          // at most this many marks per corp (the newest)

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function createWages(deps = {}) {
  const { getCorporationRecord, corpWallet, wallets } = deps;
  // Which corp wallet the wage is paid from (jobs/walletLayout); without it, the master wallet as before.
  const walletKey = (corpID) => (deps.walletLayout ? deps.walletLayout.keyFor(corpID, "wages") : CORP_WALLET_KEY);
  if (typeof getCorporationRecord !== "function") throw new TypeError("createWages requires getCorporationRecord");
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();
  // Optional: playerCorpWalletCap's pay gate { check(characterID, corpID) }. Without it every wage pays.
  const payGate = deps.payGate && typeof deps.payGate.check === "function" ? deps.payGate : null;

  function wageOf(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (cache.has(corpID)) return cache.get(corpID);
    let wage = 0;
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/wages/${corpID}`);
        if (result && result.success && result.data) wage = Math.max(0, Math.min(MAX_WAGE, Math.trunc(Number(result.data.perJob) || 0)));
      } catch (error) {
        if (log) log.warn(`[jobs] wage unreadable corp=${corpID}: ${error.message}`);
      }
    }
    cache.set(corpID, wage);
    return wage;
  }

  // CEO only. request: { corporationID, characterID, perJob }.
  function setWage(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    const perJob = Number(request.perJob);
    if (!Number.isInteger(perJob) || perJob < 0 || perJob > MAX_WAGE) return { success: false, errorMsg: "PLAYER_CORP_WAGE_INVALID" };
    if (repo) {
      try {
        const written = repo.write(table, `/wages/${corpID}`, { perJob, updatedAtMs: now() });
        if (written && written.success === false) return { success: false, errorMsg: "PLAYER_CORP_WAGE_NOT_SAVED" };
      } catch (_) {
        return { success: false, errorMsg: "PLAYER_CORP_WAGE_NOT_SAVED" };
      }
    }
    cache.set(corpID, perJob);
    return { success: true, data: { perJob } };
  }

  // ---- owed wages (W1; R34 W-a..W-e) ------------------------------------------------------------------------------------------
  // Durable FIRST (W-a): the owed record is written and fenced on the planning table (bounded #430 fence, deps.flushTable) BEFORE the debit is sent; a fence that is pending
  // = no debit this pass. Removed only after the member credit is known durable (W-b: the member table is fenced the same way; until then the record stays (nothing says 'credited' before the fence),
  // and re-posting is idempotent by key anyway). Never deleted at the cap (W-c): at MAX_OWED a NEW wage is refused WITHOUT any debit (backlogged() lets the worker stop
  // claiming new work for the corp). Only a whitelist of DEFINITE refusals is final (W-d); every other answer is owed. The receipt windows EVICT (W-e): the command receipts keep
  // the newest 1,024 per corp (walletAuthorityReceiptState.js MAX_RECEIPTS, slice at :177/:194) and the keyed adjustment receipts the newest 2,048 / 2 days
  // (corpWalletReceiptTrim.js), so a wage owed longer than WAGE_RETRY_MAX_AGE_MS is DEAD-LETTERED (kept durable, loud WARN, counter, never retried again, never deleted),
  // and every debit also carries idempotencyKey `${key}:wage` (the keyed second guard) so a replay inside the larger window cannot charge twice.
  const syncWaitFor = typeof deps.syncWaitMs === "function" ? deps.syncWaitMs : () => undefined;
  const flushTable = typeof deps.flushTable === "function" ? deps.flushTable : null;
  const memberTable = deps.memberTable || "playerCorpMembers";
  const maxAgeMs = Number.isFinite(deps.retryMaxAgeMs) ? deps.retryMaxAgeMs : WAGE_RETRY_MAX_AGE_MS;
  const memberJournalCap = Number.isFinite(deps.memberJournalCap) ? deps.memberJournalCap : MEMBER_JOURNAL_CAP;
  // true = the table is durable now (or there is no fence to ask); false = pending / failed: not yet.
  function tableDurable(tableName, caller) {
    if (!flushTable) return true;
    const wait = syncWaitFor();
    // R35 T1: FAIL CLOSED without a finite bounded wait. An options-less flushTableSync is the FULL fence (multi-second class), which the tick must never take; the shared
    // sync-wait bucket (index.js sharedSyncWaitBudget, <= 250 ms/s, a pending table times out at once) is what bounds this fence's cost.
    if (!Number.isFinite(wait)) return false;
    let flushed;
    try {
      flushed = flushTable(tableName, { syncWaitMs: wait, caller });
    } catch (_) {
      return false;
    }
    return Boolean(flushed && flushed.success === true);
  }
  const DEFINITE_REFUSAL = /^(INSUFFICIENT_FUNDS|WALLET_LIMIT|INVALID_[A-Z_]+|[A-Z_]+_INVALID|[A-Z_]+_REQUIRED|[A-Z_]+_NOT_FOUND)$/;
  const owedMemory = new Map();       // corpID -> { [encoded key]: record } when there is no repo
  const retainedMemory = new Map();   // corpID -> { [encoded key]: record } kept across a failed owed-map read (R39 FINAL)
  const owedPath = (corpID) => `/wagesOwed/${corpID}`;
  // R39 FINAL: retained wages live at their OWN root. A write below /wagesOwed/<corp> while that row cannot be read may
  // rebuild the row with only the new key - every sibling owed wage would be lost, the very loss R36 (b) blocks.
  const retainedPath = (corpID) => `/wagesRetained/${corpID}`;
  const encodeKey = (key) => encodeURIComponent(String(key));
  // R36 (b): a FAILED read is not an empty map. saveOwed() must never write a map built from one - it would replace /wagesOwed/<corp>
  // with this one record and every other owed wage of the corp would be lost. ok = the read ANSWERED (a map, or ENTRY_NOT_FOUND: no entry yet).
  function readOwedState(corpID) {
    if (!repo) return { ok: true, map: { ...(owedMemory.get(corpID) || {}) } };
    try {
      const result = repo.read(table, owedPath(corpID));
      if (result && result.success && result.data && typeof result.data === "object") return { ok: true, map: { ...result.data } };
      if (result && !result.success && result.errorMsg === "ENTRY_NOT_FOUND") return { ok: true, map: {} };
      if (result && result.success) return { ok: true, map: {} };   // a successful read with no entry
      if (log) log.warn(`[jobs] owed wages unreadable corp=${corpID}: ${(result && result.errorMsg) || "no answer"}`);
      return { ok: false, map: {} };
    } catch (error) {
      if (log) log.warn(`[jobs] owed wages unreadable corp=${corpID}: ${error.message}`);
      return { ok: false, map: {} };
    }
  }
  const readOwed = (corpID) => readOwedState(corpID).map;
  function writeOwed(corpID, map) {
    if (!repo) { owedMemory.set(corpID, { ...map }); return true; }
    try {
      const written = repo.write(table, owedPath(corpID), map);
      return !(written && written.success === false);
    } catch (_) {
      return false;
    }
  }
  // The retained root's counterpart of readOwedState: its own row, so a failure here says nothing about the owed map (and vice versa).
  function readRetainedState(corpID) {
    if (!repo) return { ok: true, map: { ...(retainedMemory.get(corpID) || {}) } };
    try {
      const result = repo.read(table, retainedPath(corpID));
      if (result && result.success && result.data && typeof result.data === "object") return { ok: true, map: { ...result.data } };
      if (result && !result.success && result.errorMsg === "ENTRY_NOT_FOUND") return { ok: true, map: {} };
      if (result && result.success) return { ok: true, map: {} };
      if (log) log.warn(`[jobs] retained wages unreadable corp=${corpID}: ${(result && result.errorMsg) || "no answer"}`);
      return { ok: false, map: {} };
    } catch (error) {
      if (log) log.warn(`[jobs] retained wages unreadable corp=${corpID}: ${error.message}`);
      return { ok: false, map: {} };
    }
  }
  function writeRetained(corpID, map) {
    if (!repo) { retainedMemory.set(corpID, { ...map }); return true; }
    try {
      const written = repo.write(table, retainedPath(corpID), map);
      return !(written && written.success === false);
    } catch (_) {
      return false;
    }
  }
  // R39 FINAL: keep the record under the retained root with ONE write that needs no read; nothing of the owed map is read,
  // rewritten or touched, so a store that cannot read that row cannot rebuild it down to this key (R36 b / the R39 finding).
  function retainOwed(record) {
    const corpID = record.corporationID;
    const encoded = encodeKey(record.key);
    if (!repo) {
      const map = retainedMemory.get(corpID) || {};
      map[encoded] = record;
      retainedMemory.set(corpID, map);
      return true;
    }
    try {
      const written = repo.write(table, `${retainedPath(corpID)}/${encoded}`, record);
      return !(written && written.success === false);
    } catch (_) {
      return false;
    }
  }
  function removeRetained(corpID, encodedKey) {
    if (!repo) {
      const map = retainedMemory.get(corpID);
      if (map) delete map[encodedKey];
      return true;
    }
    try {
      if (typeof repo.remove === "function") {
        const removed = repo.remove(table, `${retainedPath(corpID)}/${encodedKey}`);
        return !(removed && removed.success === false);
      }
      // A repo without remove(): rewrite the retained map without the key.
      const state = readRetainedState(corpID);
      if (!state.ok) return false;
      if (!Object.prototype.hasOwnProperty.call(state.map, encodedKey)) return true;
      delete state.map[encodedKey];
      return writeRetained(corpID, state.map);
    } catch (_) {
      return false;
    }
  }
  // R39 FINAL: fold the retained records into the owed map on the first pass whose owed-map read answers, then drop the
  // retained rows. The write is a FULL map from a successful read (R36 b is not bypassed). -> the owed state after the
  // fold; ok=false = the owed map is still unreadable, so nothing was folded and nothing was rewritten.
  function foldRetained(corpID) {
    const state = readOwedState(corpID);
    if (!state.ok) return state;
    const retained = readRetainedState(corpID);
    if (!retained.ok) return state;
    const keys = Object.keys(retained.map);
    if (keys.length === 0) return state;
    let changed = false;
    for (const encoded of keys) {
      if (!Object.prototype.hasOwnProperty.call(state.map, encoded)) { state.map[encoded] = retained.map[encoded]; changed = true; }
    }
    // A retained copy of a key already in the map (a fold whose delete did not finish) is a duplicate: safe to drop.
    if (changed && !writeOwed(corpID, state.map)) return state;
    for (const encoded of keys) removeRetained(corpID, encoded);
    return state;
  }
  // -> true (saved) | "retained" (the map read failed and the record was kept under /wagesRetained; only asked for by pay()) | false (not saved).
  function saveOwed(record, options = {}) {
    const state = readOwedState(record.corporationID);
    if (!state.ok) {
      if (options.retain === true && retainOwed(record)) {
        if (log) log.warn(`[jobs] owed wage ${record.key} of corp ${record.corporationID} kept under /wagesRetained: the owed map is unreadable, so it is neither read nor rewritten (R36 b); retryOwed() folds it into the map and pays it once the map reads again`);
        return "retained";
      }
      if (log) log.warn(`[jobs] owed wage ${record.key} of corp ${record.corporationID} NOT saved: the owed map is unreadable and a write would drop the other owed wages`);
      return false;
    }
    const map = state.map;
    map[encodeKey(record.key)] = record;
    return writeOwed(record.corporationID, map);
  }
  function dropOwed(corpID, key) {
    const map = readOwed(corpID);
    if (!Object.prototype.hasOwnProperty.call(map, encodeKey(key))) return;
    delete map[encodeKey(key)];
    writeOwed(corpID, map);
  }
  const retryable = (message) => ({ success: false, retry: true, errorMsg: "PLAYER_CORP_WAGE_PENDING", ...(message ? { message } : {}) });
  // R34 w4: never give up silently - counters, and a WARN (at most one a minute per corp) once a wage has been tried 5 times without being known paid.
  const counters = { owed: 0, retries: 0, paidAfterRetry: 0, deadLettered: 0, backlogRefused: 0 };
  const warnedAt = new Map();
  function stillOwed(record, message) {
    record.attempts = (Number(record.attempts) || 0) + 1;
    if (record.attempts === 1) counters.owed += 1;
    counters.retries += 1;
    saveOwed(record);
    if (record.attempts >= 5 && log && now() - (warnedAt.get(record.corporationID) || -Infinity) >= 60000) {
      warnedAt.set(record.corporationID, now());
      log.warn(`[jobs] wage ${record.key} of corp ${record.corporationID} is still owed after ${record.attempts} attempts (${message || "ambiguous wallet answer"}); retried with the same ids each pass`);
    }
  }
  // W-e: past the retry window the receipts that would answer a replay may be gone: stop, keep the record, say so loudly.
  function deadLetter(record, why = `owed for more than ${Math.round(maxAgeMs / 60000)} min`) {
    record.dead = true;
    record.deadAtMs = now();
    counters.deadLettered += 1;
    saveOwed(record);
    if (log) log.warn(`[jobs] DEAD LETTER: wage ${record.key} of corp ${record.corporationID} (${record.net} ISK to ${record.characterID}): ${why}; ` +
      `the wallet receipts that would answer a replay may be gone, so it is NOT retried again (the record stays in /wagesOwed for the owner to settle by hand)`);
  }

  // One owed wage to its end. { success:true, data:{ net, tax } } | { success:false, retry:true } (still owed) | { success:false, errorMsg } (final refusal, nothing debited).
  async function settleOwed(record) {
    const { corporationID: corpID, characterID: member, key, net, tax, what } = record;
    if (record.dead) return retryable("dead letter");
    // R36 (c): keep the highest wall-clock time this record has ever seen. A clock that has gone BACKWARDS since then makes the journal's
    // timestamps useless as proof of order (N1 below) and must never stretch the horizon: both use the max seen, never a smaller now().
    const observedMs = now();
    const priorSeenMs = Math.max(Number(record.maxSeenMs) || 0, Number(record.atMs) || 0);
    const clockWentBack = observedMs < priorSeenMs;
    const horizonMs = Math.max(observedMs, priorSeenMs);
    if (observedMs > priorSeenMs) record.maxSeenMs = observedMs;
    // R35 N2: the receipt lookup may only ADD 'landed' evidence; the 12 h horizon stays UNCONDITIONAL. corpWallet.receiptOf reads walletAuthorityReceiptState.findOwnerReceipt, which in a
    // non-owner process (world) reads the DURABLE table (walletAuthorityOwnerState.js:36 OWNS_TABLE, :93-97 readOwnedPath -> readPersisted; the helper flushes each receipt before its command returns,
    // walletAuthorityReceiptState.js executeIdempotently): a receipt found = the debit landed -> no re-send, the credit follows. An absent receipt proves nothing (a flush may still be
    // queued, or the receipt evicted): the re-send is then safe only inside the horizon, where the helper's live receipt + the keyed second guard answer a replay.
    if (!record.debited && (Number(record.attempts) || 0) > 0 && typeof corpWallet.receiptOf === "function") {
      let landed = null;
      try { landed = corpWallet.receiptOf(corpID, `${key}:wage`); } catch (_) { landed = null; }
      if (landed && landed.result && landed.result.success === true) {
        record.debited = true;
        saveOwed(record);
      }
    }
    // Past the horizon a debit that may have been SENT (an intent that never became durable has sent nothing and may wait for ever) and is still not known to have landed is dead-lettered.
    if (record.intentDurable && !record.debited && horizonMs - (Number(record.atMs) || 0) > maxAgeMs) { deadLetter(record); return retryable("dead letter"); }
    if (!record.debited) {
      // W-a: the intent is durable before any debit is sent (once per record).
      if (!record.intentDurable) {
        if (!tableDurable(table, "playerCorp.wage")) return retryable("owed record not durable yet");
        record.intentDurable = true;
        // R36 (b): the flag goes with the record; if the read under it failed, nothing is saved and NOTHING is debited (fail closed).
        if (!saveOwed(record)) { record.intentDurable = false; return retryable("owed record not saved"); }
      }
      // R36 (a): the intent flag is written AFTER the fence, so a crash copy can say false while the debit it guarded was sent. Repeat the
      // horizon test now the intent is durable: a restart past the horizon dead-letters instead of re-sending (receipts that answer a replay may be gone).
      if (horizonMs - (Number(record.atMs) || 0) > maxAgeMs) { deadLetter(record); return retryable("dead letter"); }
      let debited;
      try {
        // B2 (R35): the division is FROZEN with the amounts - the keyed receipts are per division, so a layout change between attempts must not send the retry to another one.
        debited = await corpWallet.adjust(corpID, record.accountKey, -net, {
          description: `Wage: ${what} (${Number(record.gross || 0).toLocaleString("en-US")} ISK less ${Math.round((Number(record.taxRate) || 0) * 1000) / 10}% corp tax)`,
          entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
          ownerID1: corpID,
          ownerID2: member,
          referenceID: member,
          idempotencyKey: `${key}:wage`,
        }, { commandID: `${key}:wage`, source: "player-corp-job-wage" });
      } catch (error) {
        // The debit may have landed (the wallet helper's save timed out): owed, same commandID next time. The fixed 'unsure' text
        // is what the boot pin 'wallet/scheduler non-ok outcome handled' looks for; the amount prints whole (display only).
        if (log) log.warn(`[jobs] fund move of ${Math.round(net)} ISK unsure: ${error.message} (wage, retried under ${key}:wage)`);
        stillOwed(record, error.message);
        return retryable(error.message);
      }
      if (!debited || !debited.success) {
        const code = debited && debited.errorMsg;
        if (!(debited && debited.ambiguous !== true && debited.pending !== true && DEFINITE_REFUSAL.test(String(code || "")))) {
          if (log) log.warn(`[jobs] fund move of ${Math.round(net)} ISK unsure: ${code || "no answer"} (wage, retried under ${key}:wage)`);
          stillOwed(record, code);                      // W-d: anything that is not a whitelisted refusal is retried under the same id
          return retryable(code);
        }
        dropOwed(corpID, key);                           // a definite refusal: nothing was debited
        return { success: false, errorMsg: code };
      }
      record.debited = true;
      saveOwed(record);
    }
    let repaid = 0;
    {
      // R34 W-e, member side: the member journal keeps the newest MEMBER_JOURNAL_CAP entries (playerCorpWallet.js MAX_JOURNAL_ENTRIES slice) and EVICTS the oldest, so a RETRY of the
      // credit may only post again when the key is still visible or the journal has never had to evict (below the cap): key found = already credited; key absent at the cap = it may
      // have been credited and evicted -> dead letter, never a blind second credit.
      let shown = false;
      if ((Number(record.attempts) || 0) > 0 && typeof wallets.getWallet === "function") {
        let journal = [];
        try { journal = wallets.getWallet(member).journal || []; } catch (_) { journal = []; }
        const credited = journal.find((entry) => entry && entry.key === `${key}:wage`);
        if (credited) { shown = true; repaid = roundIsk(Number(credited.repaid) || 0); }   // in memory; durability is still the fence below
        else if (journal.length >= memberJournalCap) {
          // R36 (c): at the cap, N1's proof that the journal still reaches back before this wage needs a MONOTONE clock. If the wall clock went
          // backwards since this record last saw it, an entry posted AFTER the wage can carry an older timestamp, so that proof is void: no blind post.
          if (clockWentBack) {
            deadLetter(record, "the wall clock went backwards since this wage was recorded, so the member journal's timestamps no longer prove it reaches back before this wage, and it does not show the credit: it may have been credited and evicted");
            return retryable("dead letter");
          }
          // R35 N1: the journal is at its cap AND its oldest entry is not older than this wage = it has rolled past the wage: a credit that was posted may have been evicted. (An established
          // member's journal sits at the cap for ever: while its oldest entry still predates the wage, an absent key means 'never posted' and the post goes ahead.)
          if (!(journal[0] && Number(journal[0].atMs) < Number(record.atMs))) {
            deadLetter(record, `the member journal is at its ${memberJournalCap}-entry cap, no longer reaches back before this wage, and does not show the credit: it may have been credited and evicted`);
            return retryable("dead letter");
          }
        }
      }
      if (!shown) {
        // Corp economy step 3a (E9): the wage repays the member's debt to this corp first. The credit is still journaled under
        // the same key, so the retry check above finds it; a retry answers with the first credit's repaid.
        const paid = wallets.post({ characterID: member, key: `${key}:wage`, amount: net, reason: `Wage: ${what}`, repay: true, corporationID: corpID });
        if (!paid || !paid.success) {
          // The corp already paid: the member credit is owed (same key, idempotent in the member journal).
          stillOwed(record, paid && paid.errorMsg);
          return { ...retryable(paid && paid.errorMsg), cause: paid && paid.errorMsg };
        }
        repaid = roundIsk(Number(paid.data && paid.data.repaid) || 0);
      }
    }
    // W-b (B1, R35): the record goes only when the member credit is known DURABLE, and nothing says 'credited' before that: a planning batch that lands without the members batch
    // (a crash) must find the wage still owed and post again (idempotent by key), never skip the post.
    if (!tableDurable(memberTable, "playerCorp.wage")) { stillOwed(record, "member credit not durable yet"); return retryable("member credit not durable yet"); }
    dropOwed(corpID, key);
    if (Number(record.attempts) > 0) counters.paidAfterRetry += 1;
    return { success: true, data: { net, tax, ...(repaid > 0 ? { repaid } : {}) } };
  }

  // Pays the wage for one finished job. key: unique per job. Resolves
  // { success, data: { net, tax, held? } } (held: kept at the member's wallet cap, net 0), a refusal (the corp
  // cannot pay), or { success:false, retry:true } (owed: retryOwed() finishes it with the same ids).
  async function pay({ corporationID, characterID, key, what, sale = false }) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(characterID, 0);
    const encoded = encodeKey(key);
    // R39 FINAL: the first pass whose owed-map read answers folds the retained wages in, so this job is then found like any owed one.
    const owedState = foldRetained(corpID);
    const owed = owedState.map;
    const owedHere = owed[encoded];
    if (owedHere && corpWallet && wallets) return settleOwed(owedHere);   // a retry of the same job keeps its frozen amounts
    // The wallet cap: a job held before is held again, without asking (see the top).
    const heldBefore = payGate ? heldOf(corpID, encoded) : null;
    if (heldBefore) return { success: true, data: { net: 0, tax: 0, held: heldBefore.why || "cap" } };
    // R39 FINAL: while the owed map is unreadable, a job already kept under /wagesRetained keeps its frozen record: no second
    // record, no rewrite and no debit (fail closed) - the retry settles it once the map reads again.
    let retainedState = null;
    if (!owedState.ok) {
      retainedState = readRetainedState(corpID);
      if (retainedState.ok && retainedState.map[encoded]) return { success: false, errorMsg: "PLAYER_CORP_WAGE_NOT_SAVED" };
    }
    const gross = wageOf(corpID);
    if (!gross || !corpWallet || !wallets) return { success: true, data: { net: 0, tax: 0 } };
    const corporation = getCorporationRecord(corpID) || {};
    const taxRate = Math.max(0, Math.min(1, Number(corporation.taxRate) || 0));
    const tax = roundIsk(gross * taxRate);
    const net = roundIsk(gross - tax);
    if (!(net > 0)) return { success: true, data: { net: 0, tax } };
    // The wallet cap (see the top): asked once, before the owed record and so before any debit.
    const decision = payGate ? payGate.check(member, corpID) : null;
    // A job paid before (its owed record dropped once credited; a caller that died before it saw the answer pays again)
    // is not held: it settles as before, the keyed debit and credit answering as duplicates.
    if (decision && decision.pay === false && !creditedBefore(member, key)) {
      const mark = { why: decision.why, cap: decision.cap, balance: decision.balance, net, atMs: now() };
      // Not saved: nothing moved, and a retry asks again (it pays only if the member is under its cap by then).
      if (!saveHeld(corpID, encoded, mark) && log) log.warn(`[jobs] held wage ${key} of corp ${corpID} not marked; a retry asks the wallet cap again`);
      return { success: true, data: { net: 0, tax: 0, held: decision.why } };
    }
    // W-c: never delete owed records; at the cap a new wage is refused before any debit. R39 FINAL: the retained root counts toward
    // the cap as well. When the owed map itself is unreadable its count is unknown, so only the retained records can be counted; when
    // both roots are unreadable the cap cannot be counted at all and the wage is still kept (fail-safe for the wage - see the handoff).
    const liveKeys = (map) => Object.keys(map).filter(k => !(map[k] && map[k].dead));   // A2.1: dead-lettered wages stay on file but are not owed work
    const knownOwed = owedState.ok ? liveKeys(owed).length : (retainedState && retainedState.ok ? liveKeys(retainedState.map).length : -1);
    if (knownOwed >= MAX_OWED) {
      counters.backlogRefused += 1;
      if (log && now() - (warnedAt.get(`backlog:${corpID}`) || -Infinity) >= 60000) {
        warnedAt.set(`backlog:${corpID}`, now());
        log.warn(`[jobs] corp ${corpID} has ${MAX_OWED} owed wages: new wages are refused (no debit) and new work is paused until they are settled`);
      }
      return { success: false, errorMsg: "PLAYER_CORP_WAGE_BACKLOG" };
    }
    const atMs = now();
    const record = { key: String(key), corporationID: corpID, characterID: member, accountKey: walletKey(corpID), net, tax, gross, taxRate, what: String(what || ""), sale: sale === true,
      atMs, debited: false, intentDurable: false, attempts: 0, maxSeenMs: atMs };   // R36 (c): the max wall-clock time this record has seen
    // R39 FINAL: with retain, a failed owed-map read keeps the record under /wagesRetained (one read-free write; the map is not rewritten,
    // R36 b, and the unreadable row is not touched) and answers "retained" - the wage is kept, but no debit is sent from a pass whose map
    // read failed (fail closed) and retryOwed() folds it in and settles it later.
    const saved = saveOwed(record, { retain: true });
    if (saved !== true) return { success: false, errorMsg: "PLAYER_CORP_WAGE_NOT_SAVED" };
    return settleOwed(record);
  }

  // ---- held wages (the member wallet cap) ------------------------------------------------------------------------------------
  // The member journal shows this job's wage credit (asked only for a wage the gate would hold). Unreadable: not shown.
  function creditedBefore(member, key) {
    if (!wallets || typeof wallets.getWallet !== "function") return false;
    try {
      const journal = wallets.getWallet(member).journal || [];
      return journal.some((entry) => entry && entry.key === `${key}:wage`);
    } catch (_) {
      return false;
    }
  }
  const heldMemory = new Map();   // corpID -> { [encoded key]: mark } when there is no repo
  const heldPath = (corpID) => `/wagesHeld/${corpID}`;
  function readHeld(corpID) {
    if (!repo) return { ...(heldMemory.get(corpID) || {}) };
    try {
      const result = repo.read(table, heldPath(corpID));
      return result && result.success && result.data && typeof result.data === "object" ? { ...result.data } : {};
    } catch (_) {
      return {};
    }
  }
  // The job's hold, or null. A failed read is no hold: the gate is asked again. A mark lost to a failed read
  // (saveHeld rewrites the row from what it read) costs no ISK: that job only asks the gate again.
  const heldOf = (corpID, encoded) => readHeld(corpID)[encoded] || null;
  function saveHeld(corpID, encoded, mark) {
    const nowMs = now();
    const kept = Object.entries(readHeld(corpID))
      .filter(([, entry]) => entry && nowMs - (Number(entry.atMs) || 0) < HELD_KEEP_MS)
      .sort((a, b) => (Number(a[1].atMs) || 0) - (Number(b[1].atMs) || 0))
      .slice(-(HELD_KEPT - 1));
    const map = { ...Object.fromEntries(kept), [encoded]: mark };
    if (!repo) { heldMemory.set(corpID, map); return true; }
    try {
      const written = repo.write(table, heldPath(corpID), map);
      return !(written && written.success === false);
    } catch (_) {
      return false;
    }
  }

  // Finishes up to `limit` owed wages of a corp, oldest first. -> [{ key, net, sale }] for the ones that are now paid.
  async function retryOwed(corporationID, limit = 4) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !corpWallet || !wallets) return [];
    // R39 FINAL: the first readable pass folds the retained wages into the owed map; they are retried with the rest, oldest first.
    const records = Object.values(foldRetained(corpID).map).filter(record => !record.dead).sort((a, b) => (a.atMs || 0) - (b.atMs || 0)).slice(0, Math.max(1, limit));
    const done = [];
    for (const record of records) {
      let result;
      try {
        result = await settleOwed(record);
      } catch (error) {
        if (log) log.warn(`[jobs] owed wage ${record.key} not finished: ${error.message}`);
        continue;
      }
      if (result.success) done.push({ key: record.key, net: record.net, sale: record.sale === true });
    }
    return done;
  }

  // R39 FINAL: retained wages are wages the corp still has to pay, so they count as owed too; while the owed map is unreadable
  // they are the only ones that can be counted.
  const owedCount = (corporationID, liveOnly = false) => {
    const corpID = toPositiveInt(corporationID, 0);
    const owed = readOwed(corpID);
    const retained = readRetainedState(corpID);
    const counts = (map, k) => !liveOnly || !(map[k] && map[k].dead);   // A2.1: dead-lettered wages are kept on file but are not owed work, so the cap counts live ones only
    const keys = new Set(Object.keys(owed).filter(k => counts(owed, k)));
    if (retained.ok) for (const encoded of Object.keys(retained.map)) if (counts(retained.map, encoded)) keys.add(encoded);
    return keys.size;
  };
  const backlogged = (corporationID) => owedCount(corporationID, true) >= MAX_OWED;

  // What the corp wallet pays for one job's wage: the wage less the corp's
  // tax (as pay() debits it), or 0 when the corp could not pay one at all.
  // Sale jobs count it in their cost (corp selling v2, V-8).
  function netOf(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const gross = wageOf(corpID);
    if (!gross || !corpWallet || !wallets) return 0;
    let corporation = null;
    try {
      corporation = getCorporationRecord(corpID);
    } catch (_) {
      corporation = null;
    }
    const taxRate = Math.max(0, Math.min(1, Number(corporation && corporation.taxRate) || 0));
    return Math.max(0, roundIsk(gross - roundIsk(gross * taxRate)));
  }

  return Object.freeze({ netOf, pay, retryOwed, owedCount, backlogged, counters: () => ({ ...counters }), setWage, wageOf });
}

module.exports = { MAX_WAGE, createWages };
