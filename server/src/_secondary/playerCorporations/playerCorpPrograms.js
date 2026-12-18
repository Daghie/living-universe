"use strict";

// A player corporation's member programs: ore buyback and ship replacement
// (SRP). One row per corporation holds both policies, the SRP claims and the
// record the corp's reputation reads.
//
// Ore buyback: the corp names a percentage of the ore's regional value and a
// mode. In optional mode a member sells to the corp only when that beats the
// market sale after corp tax; in required mode all idle ore goes to the corp.
// Bought ore lands in the home office's hangar as real items, and the payment
// goes from a corp division to the member's wallet. Buyback sales are not
// taxed. The simulation runs a buyback window's steps (playerCorpSimulation);
// this module prices the offer and makes each step's corp-side write, keyed by
// the window.
//
// SRP: a lost hull is a claim at a percentage of its value or a fixed amount
// per hull class. A claim at or under the auto-approve limit pays at once;
// others wait for the CEO. A payout goes from a corp division to the member's
// wallet in steps saved on the row before each await, so a restart resumes it
// without paying twice through the wallet process. Each try of the debit has
// its own command ID, pcp-srp:<corp>:<serial>, then :<attempt> after a refusal
// for want of ISK: the wallet authority replays a command ID's result, a
// refusal too (walletAuthorityReceiptState.executeIdempotently), so a claim
// refused once under one ID would be refused for ever. A restart in a try
// repeats its ID; the member credit stays keyed once per claim; the journal
// line is pinned on the claim at the first try. Idle losses are covered when
// the policy says so; op losses arrive with operations.
//
// The member wallet cap (playerCorpWalletCap, 2026-12-07): an approved claim
// never tried asks the pay gate (deps.payGate) once, before it goes to paying;
// the answer is saved on the claim (walletCap) in the same write, and that
// write is fenced (deps.durable, the members table's handoff) before the first
// debit, so a restart never finds the claim untried, asks again and closes a
// claim the corp already paid. A member at or over its cap (or no longer in
// the corp) gets nothing: the claim closes unpaid as "kept" (its note reads
// "kept: wallet at cap"), counted neither paid nor denied. Its replacement is
// unchanged: the member flies its backup, or orders the cheapest rung and buys
// it, on a loan for what it lacks. A claim tried before pays as before.

const { keptNote } = require("./playerCorpWalletCap");

const WALLET_DIVISION_FIRST = 1000;
const WALLET_DIVISION_LAST = 1006;
const PLAYER_DONATION_ENTRY_TYPE = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
// The record reputation reads covers a week.
const RECORD_WINDOW_MS = 7 * DAY_MS;
// A claim left waiting this long counts against the SRP record.
const CLAIM_OVERDUE_MS = DAY_MS;
const MAX_BUYBACK_EVENTS = 200;
const MAX_DECIDED_CLAIMS = 60;
const MAX_PENDING_CLAIMS = 100;
// A claim no longer waiting: paid, denied, or kept unpaid at the member's wallet cap.
const CLOSED_STATUSES = new Set(["paid", "denied", "kept"]);
const isClosed = (claim) => CLOSED_STATUSES.has(claim && claim.status);
const RETRY_MS = 60 * 1000;
const FUNDS_RETRY_MS = 5 * 60 * 1000;
const MAX_BUYBACK_PERCENT = 100;
const MAX_SRP_PERCENT = 100;
const MAX_AUTO_APPROVE_LIMIT = 10_000_000_000;
const MAX_FIXED_AMOUNT = 1_000_000_000;
const BUYBACK_MODES = Object.freeze(["optional", "required"]);
const SRP_BASES = Object.freeze(["percent", "fixed"]);
const SRP_CAUSES = Object.freeze(["idle", "op"]);
// Hull classes a fixed SRP amount is set for: playerCorpFieldWork's classes,
// plus "other" for hulls outside them (barges, industrials).
const SRP_HULL_CLASSES = Object.freeze(["frigate", "destroyer", "cruiser", "battlecruiser", "battleship", "covert_ops", "other"]);
const SRP_CLASS_LABELS = Object.freeze({
  frigate: "Frigate",
  destroyer: "Destroyer",
  cruiser: "Cruiser",
  battlecruiser: "Battlecruiser",
  battleship: "Battleship",
  covert_ops: "Covert ops",
  other: "Other hulls",
});

// the buyback has no switch and no optional mode any more.
const ALWAYS_BUYBACK = Object.freeze({ enabled: true, mode: "required" });
const DEFAULT_BUYBACK = Object.freeze({
  ...ALWAYS_BUYBACK,
  percent: 90,
  division: WALLET_DIVISION_FIRST,
  hangarDivision: 1,
});
const DEFAULT_SRP = Object.freeze({
  enabled: false,
  coverIdle: true,
  basis: "percent",
  percent: 100,
  fixed: Object.freeze({}),
  autoApproveLimit: 10_000_000,
  division: WALLET_DIVISION_FIRST,
});

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// A wallet command ID for one try of a payment: base for the first (attempt
// 0), base:<attempt> after. The wallet authority replays a command ID's
// result, a refusal too, so a payment tried again after the corp lacked the
// ISK needs a new ID (SRP payouts, the join bonus in playerCorpRecruitment,
// the reprocessing tax in jobs/reprocessTax).
function attemptCommandID(base, attempt) {
  const count = toPositiveInt(attempt, 0);
  return count ? `${base}:${count}` : String(base);
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function refusal(errorMsg, data) {
  return { success: false, errorMsg, ...(data ? { data } : {}) };
}

function formatIskShort(value) {
  const amount = Number(value) || 0;
  if (Math.abs(amount) >= 1e9) return `${(amount / 1e9).toFixed(1)}B`;
  if (Math.abs(amount) >= 1e6) return `${(amount / 1e6).toFixed(1)}M`;
  if (Math.abs(amount) >= 1e3) return `${Math.round(amount / 1e3)}k`;
  return String(Math.round(amount));
}

function percentText(fraction) {
  return `${Math.round((Number(fraction) || 0) * 1000) / 10}%`;
}

// Division 1-7 or account key 1000-1006 to an account key, or 0.
function accountKeyOf(value) {
  const numeric = Math.trunc(Number(value) || 0);
  const key = numeric >= 1 && numeric <= 7 ? WALLET_DIVISION_FIRST + numeric - 1 : numeric;
  return key >= WALLET_DIVISION_FIRST && key <= WALLET_DIVISION_LAST ? key : 0;
}

function emptyPrograms(corporationID) {
  return {
    corporationID,
    buyback: { ...DEFAULT_BUYBACK },
    srp: { ...DEFAULT_SRP, fixed: {} },
    claims: [],
    nextClaimSerial: 1,
    buybackEvents: [],
    totals: { buybackWindows: 0, buybackQuantity: 0, buybackValue: 0, buybackPaid: 0, srpPaid: 0, srpClaims: 0 },
  };
}

function createPrograms(deps = {}) {
  const { store, corpWallet, getCorporationRecord, home, wallets } = deps;
  for (const [name, value] of Object.entries({ store, corpWallet, getCorporationRecord, home, wallets })) {
    if (!value) throw new TypeError(`createPrograms requires ${name}`);
  }
  // A hull type's value (the catalog price members pay), or 0.
  const hullValue = typeof deps.hullValue === "function" ? deps.hullValue : () => 0;
  // playerCorpFieldWork's class of a hull type, or null.
  const hullClassOf = typeof deps.hullClassOf === "function" ? deps.hullClassOf : () => null;
  const systemName = typeof deps.systemName === "function" ? deps.systemName : (id) => String(id);
  const moneyFlowEnabled = typeof deps.moneyFlowEnabled === "function" ? deps.moneyFlowEnabled : () => true;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const setTimer = deps.setTimer || ((fn, ms) => {
    const handle = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpPrograms", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearTimer = deps.clearTimer || ((handle) => clearTimeout(handle));
  const log = deps.log || null;
  // Optional: playerCorpWalletCap's pay gate, and () -> { success, durable | pending } (store.handoffWallets:
  // the programs rows share the members table). Without the gate every claim pays (see the top).
  const payGate = deps.payGate && typeof deps.payGate.check === "function" ? deps.payGate : null;
  const durable = typeof deps.durable === "function" ? deps.durable : null;
  // Payouts running, by corporation; one at a time per corp.
  const payouts = new Map();
  const retryTimers = new Map();
  const policies = new Map();
  let stopped = false;

  // ---- the row ----

  function load(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    const empty = emptyPrograms(id);
    const row = id ? store.getPrograms(id) : null;
    if (!row) return empty;
    return {
      ...empty,
      ...row,
      // the buyback is always on and takes all idle ore
      // (2026-11-09), whatever an older row saved.
      buyback: { ...empty.buyback, ...(row.buyback || {}), ...ALWAYS_BUYBACK },
      srp: { ...empty.srp, ...(row.srp || {}), fixed: { ...((row.srp && row.srp.fixed) || {}) } },
      claims: Array.isArray(row.claims) ? row.claims : [],
      buybackEvents: Array.isArray(row.buybackEvents) ? row.buybackEvents : [],
      totals: { ...empty.totals, ...(row.totals || {}) },
    };
  }

  function save(row) {
    const saved = store.savePrograms({ ...row, updatedAtMs: now() });
    if (saved && saved.success === true) {
      policies.set(toPositiveInt(row.corporationID, 0), { buyback: cloneValue(row.buyback), srp: cloneValue(row.srp) });
      return { success: true };
    }
    policies.delete(toPositiveInt(row.corporationID, 0));
    return saved || refusal("PLAYER_CORP_PROGRAMS_WRITE_FAILED");
  }

  // The two policies alone, without the claims and events: what every member
  // window and every member's purchase plan reads. Owned by this instance, one
  // small entry per corporation that has a programs row, replaced on each save
  // here (the only writer of the row) and dropped on a failed one.
  function policyOf(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    const cached = policies.get(id);
    if (cached) return cached;
    const row = load(id);
    const entry = { buyback: row.buyback, srp: row.srp };
    if (id) policies.set(id, entry);
    return entry;
  }

  function playerCorporation(corporationID) {
    const corporation = toPositiveInt(corporationID, 0) ? getCorporationRecord(toPositiveInt(corporationID, 0)) : null;
    return corporation && !corporation.isNPC ? corporation : null;
  }

  function requireCEO(request) {
    const corporation = playerCorporation(request.corporationID);
    if (!corporation) return { error: refusal("PLAYER_CORP_REQUIRED") };
    if (toPositiveInt(corporation.ceoID, 0) !== toPositiveInt(request.requestedByCharacterID, 0)) {
      return { error: refusal("PLAYER_CORP_PROGRAMS_CEO_REQUIRED") };
    }
    return { corporation };
  }

  function taxRateOf(corporation) {
    return clamp(Number(corporation && corporation.taxRate) || 0, 0, 1);
  }

  // ---- buyback policy ----

  function setBuyback(request = {}) {
    const checked = requireCEO(request);
    if (checked.error) return checked.error;
    const row = load(checked.corporation.corporationID);
    const next = { ...row.buyback };
    // enabled and mode are fixed (ALWAYS_BUYBACK); requests for
    // them are ignored.
    if (request.percent !== undefined && request.percent !== null) {
      const percent = Math.round(Number(request.percent) * 10) / 10;
      if (!Number.isFinite(percent) || percent < 1 || percent > MAX_BUYBACK_PERCENT) {
        return refusal("PLAYER_CORP_BUYBACK_PERCENT_INVALID", { max: MAX_BUYBACK_PERCENT });
      }
      next.percent = percent;
    }
    if (request.division !== undefined && request.division !== null) {
      const division = accountKeyOf(request.division);
      if (!division) return refusal("PLAYER_CORP_PROGRAMS_DIVISION_INVALID");
      next.division = division;
    }
    if (request.hangarDivision !== undefined && request.hangarDivision !== null) {
      const hangarDivision = Math.trunc(Number(request.hangarDivision) || 0);
      if (hangarDivision < 1 || hangarDivision > 7) return refusal("PLAYER_CORP_PROGRAMS_DIVISION_INVALID");
      next.hangarDivision = hangarDivision;
    }
    row.buyback = next;
    const saved = save(row);
    return saved.success ? { success: true, data: { buyback: cloneValue(next), breakEvenPercent: breakEvenPercent(checked.corporation) } } : saved;
  }

  // The lowest percentage at which an optional buyback gets any ore: a member
  // sells only when the corp pays more than the market sale after tax.
  function breakEvenPercent(corporation) {
    return Math.round((1 - taxRateOf(corporation)) * 1000) / 10;
  }

  // What the corp offers for one window's ore. value: the ore's regional
  // value; taxRate: the window's corp tax. Resolves { take: true, ... } when
  // the member sells to the corp, or { take: false, reason }.
  function buybackOffer(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const value = roundIsk(request.value);
    if (!corporationID || !(value > 0)) return { take: false, reason: "NO_ORE" };
    const policy = policyOf(corporationID).buyback;
    // always (idle ore has no other buyer on the real market)
    // takes the ore whatever the policy's switch and mode say.
    const always = request.always === true;
    if (!policy.enabled && !always) return { take: false, reason: "OFF" };
    // The corp office closest to the miner's base (the HQ office without a
    // base system or without operation centers).
    const target = home.officeFor(corporationID, { nearSystemID: request.baseSystemID });
    if (!target) return { take: false, reason: "NO_OFFICE", percent: policy.percent };
    const taxRate = clamp(Number(request.taxRate) || 0, 0, 1);
    const payment = roundIsk(value * policy.percent / 100);
    const marketNet = roundIsk(value - roundIsk(value * taxRate));
    if (!always && policy.mode === "optional" && !(payment > marketNet)) {
      return { take: false, reason: "MARKET_PAYS_MORE", percent: policy.percent, payment, marketNet };
    }
    return {
      take: true,
      percent: policy.percent,
      mode: policy.mode,
      division: policy.division,
      hangarDivision: policy.hangarDivision,
      officeID: target.officeID,
      value,
      payment,
      marketNet,
    };
  }

  async function adjustCorp(corporationID, division, delta, description, commandID, counterpartyID, source) {
    let result;
    try {
      result = await corpWallet.adjust(corporationID, division, delta, {
        description,
        entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
        ownerID1: corporationID,
        ownerID2: toPositiveInt(counterpartyID, 0) || corporationID,
        referenceID: toPositiveInt(counterpartyID, 0) || corporationID,
      }, { commandID, source });
    } catch (error) {
      // A throw from the wallet authority (a FLUSH_ERROR save timeout, say) may still have committed the move: the caller retries under
      // the same command ID, which the authority answers from its receipt. Log the fixed 'unsure' wording the boot pin
      // 'wallet/scheduler non-ok outcome handled' looks for after a non-ok wallet outcome (the tax post uses the same wording); the
      // text prints the amount whole (the pin's fixed-text regex takes an integer), the posted amount is unchanged.
      if (log) log.warn(`[PlayerCorpPrograms] fund move of ${Math.round(Math.abs(delta))} ISK unsure: ${error.message} (retried under ${commandID})`);
      return { success: false, retry: true, errorMsg: "PLAYER_CORP_PROGRAMS_WALLET_FAILED", message: error.message };
    }
    if (result && result.success) return { success: true };
    const errorMsg = result && result.errorMsg || "PLAYER_CORP_PROGRAMS_WALLET_FAILED";
    if (errorMsg === "INSUFFICIENT_FUNDS") return { success: false, retry: false, errorMsg: "PLAYER_CORP_PROGRAMS_FUNDS" };
    if (errorMsg === "CORPORATION_NOT_FOUND") return { success: false, retry: false, errorMsg };
    // A non-definite error answer may have committed the move: same fixed wording, the retry reuses the command ID; amount printed whole.
    if (log) log.warn(`[PlayerCorpPrograms] fund move of ${Math.round(Math.abs(delta))} ISK unsure: ${errorMsg} (retried under ${commandID})`);
    return { success: false, retry: true, errorMsg };
  }

  // The corp pays the member's buyback price from its buyback division, once
  // per window key. A division that cannot cover it is final: the window sells
  // to the market instead.
  function payBuyback(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const where = request.systemID ? ` in ${systemName(request.systemID)}` : "";
    return adjustCorp(
      corporationID,
      accountKeyOf(request.division) || WALLET_DIVISION_FIRST,
      -roundIsk(request.payment),
      `Ore buyback: ${request.name || request.characterID}, ${Number(request.quantity || 0).toLocaleString("en-US")} units${where} ` +
        `at ${request.percent}% of ${roundIsk(request.value).toLocaleString("en-US")} ISK`,
      `${request.key}:buyback`,
      request.characterID,
      "player-corp-ore-buyback",
    );
  }

  function refundBuyback(request = {}) {
    return adjustCorp(
      toPositiveInt(request.corporationID, 0),
      accountKeyOf(request.division) || WALLET_DIVISION_FIRST,
      roundIsk(request.payment),
      `Ore buyback refund: ${request.name || request.characterID}, the ore did not reach the corp hangar`,
      `${request.key}:buyback-refund`,
      request.characterID,
      "player-corp-ore-buyback",
    );
  }

  // The bought ore into the home office's hangar division, as real items,
  // once per window key. Resolves success, { retry: true } for a write whose
  // outcome is unknown, or a final refusal (no office to take it).
  function stockBuyback(request = {}) {
    const deposited = home.dropToHangar({
      corporationID: request.corporationID,
      division: request.hangarDivision,
      items: request.ore,
      // The office pinned in the offer; an old pending row without one goes
      // to the HQ office.
      officeID: request.officeID,
      key: `${request.key}:buyback`,
      // X1-d (R33): the one dropToHangar caller on the bounded items fence; pending = ambiguous = { retry: true } below, never the refund.
      boundedFence: true,
    });
    if (deposited.success) return { success: true, data: deposited.data };
    return { success: false, retry: deposited.ambiguous === true, errorMsg: deposited.errorMsg };
  }

  // Once the window has saved its stocked stage the grant's receipt is spent.
  function releaseBuybackReceipt(key, corporationID) {
    home.releaseReceipt(`${key}:buyback`, corporationID);
  }

  // Adds a settled buyback window to the record, once per key.
  function recordBuyback(event = {}) {
    const corporationID = toPositiveInt(event.corporationID, 0);
    const key = String(event.key || "");
    if (!corporationID || !key) return refusal("PLAYER_CORP_PROGRAMS_EVENT_INVALID");
    const row = load(corporationID);
    if (row.buybackEvents.some((entry) => entry.key === key)) return { success: true, data: { duplicate: true } };
    const entry = {
      key,
      characterID: toPositiveInt(event.characterID, 0),
      name: event.name ? String(event.name) : null,
      quantity: toPositiveInt(event.quantity, 0),
      value: roundIsk(event.value),
      paid: roundIsk(event.paid),
      percent: Number(event.percent) || 0,
      marketNet: roundIsk(event.marketNet),
      atMs: Number(event.atMs) || now(),
    };
    row.buybackEvents = [...row.buybackEvents, entry].slice(-MAX_BUYBACK_EVENTS);
    row.totals = {
      ...row.totals,
      buybackWindows: row.totals.buybackWindows + 1,
      buybackQuantity: row.totals.buybackQuantity + entry.quantity,
      buybackValue: roundIsk(row.totals.buybackValue + entry.value),
      buybackPaid: roundIsk(row.totals.buybackPaid + entry.paid),
    };
    const saved = save(row);
    // The corp BOUGHT this ore from its member (watcher gap G1): one INFO line, once per event key.
    if (saved.success && log && typeof log.info === "function") {
      try {
        log.info(`[sales] corp=${corporationID} bought ${entry.quantity} units of ore from ${entry.name || entry.characterID} (${entry.characterID}) ` +
          `for ${entry.paid.toLocaleString("en-US")} ISK from the master wallet (${entry.percent}% of the market net ${entry.marketNet.toLocaleString("en-US")} ISK) reason=ore buyback program`);
      } catch (error) {
        if (typeof log.warn === "function") log.warn(`corp=${corporationID} buyback line not logged: ${error.message}`);
      }
    }
    return saved.success ? { success: true, data: { duplicate: false } } : saved;
  }

  // ---- SRP policy ----

  function setSrp(request = {}) {
    const checked = requireCEO(request);
    if (checked.error) return checked.error;
    const row = load(checked.corporation.corporationID);
    const next = { ...row.srp, fixed: { ...row.srp.fixed } };
    if (request.enabled !== undefined && request.enabled !== null) next.enabled = request.enabled === true;
    if (request.coverIdle !== undefined && request.coverIdle !== null) next.coverIdle = request.coverIdle === true;
    if (request.basis !== undefined && request.basis !== null) {
      const basis = String(request.basis).trim().toLowerCase();
      if (!SRP_BASES.includes(basis)) return refusal("PLAYER_CORP_SRP_BASIS_INVALID");
      next.basis = basis;
    }
    if (request.percent !== undefined && request.percent !== null) {
      const percent = Math.round(Number(request.percent) * 10) / 10;
      if (!Number.isFinite(percent) || percent < 1 || percent > MAX_SRP_PERCENT) {
        return refusal("PLAYER_CORP_SRP_PERCENT_INVALID", { max: MAX_SRP_PERCENT });
      }
      next.percent = percent;
    }
    if (request.hullClass !== undefined && request.hullClass !== null) {
      const hullClass = String(request.hullClass).trim().toLowerCase();
      const amount = roundIsk(request.amount);
      if (!SRP_HULL_CLASSES.includes(hullClass)) return refusal("PLAYER_CORP_SRP_CLASS_INVALID");
      if (!Number.isFinite(Number(request.amount)) || amount < 0 || amount > MAX_FIXED_AMOUNT) {
        return refusal("PLAYER_CORP_SRP_AMOUNT_INVALID", { max: MAX_FIXED_AMOUNT });
      }
      if (amount > 0) next.fixed[hullClass] = amount;
      else delete next.fixed[hullClass];
    }
    if (request.autoApproveLimit !== undefined && request.autoApproveLimit !== null) {
      const limit = roundIsk(request.autoApproveLimit);
      if (!Number.isFinite(Number(request.autoApproveLimit)) || limit < 0 || limit > MAX_AUTO_APPROVE_LIMIT) {
        return refusal("PLAYER_CORP_SRP_LIMIT_INVALID", { max: MAX_AUTO_APPROVE_LIMIT });
      }
      next.autoApproveLimit = limit;
    }
    if (request.division !== undefined && request.division !== null) {
      const division = accountKeyOf(request.division);
      if (!division) return refusal("PLAYER_CORP_PROGRAMS_DIVISION_INVALID");
      next.division = division;
    }
    row.srp = next;
    const saved = save(row);
    return saved.success ? { success: true, data: { srp: cloneValue(next) } } : saved;
  }

  function srpClassOf(typeID) {
    const hullClass = hullClassOf(toPositiveInt(typeID, 0));
    return SRP_HULL_CLASSES.includes(hullClass) ? hullClass : "other";
  }

  // What the policy pays for a hull: { value, amount, hullClass }. A fixed
  // amount never pays more than the hull is worth, when its worth is known.
  function srpAmount(policy, typeID, fallbackValue = 0) {
    const value = roundIsk(hullValue(toPositiveInt(typeID, 0)) || fallbackValue || 0);
    const hullClass = srpClassOf(typeID);
    let amount = 0;
    if (policy.basis === "fixed") {
      const fixed = roundIsk(policy.fixed && policy.fixed[hullClass]);
      amount = value > 0 ? Math.min(fixed, value) : fixed;
    } else {
      amount = roundIsk(value * policy.percent / 100);
    }
    return { value, amount: roundIsk(Math.max(0, amount)), hullClass };
  }

  function covers(policy, cause) {
    if (!policy.enabled) return false;
    return cause === "idle" ? policy.coverIdle === true : true;
  }

  // The share of a hull's value SRP would pay back on an idle loss, for the
  // member's cash buffer. Op losses join this when operations exist.
  function coverFraction(corporationID, typeID) {
    const policy = policyOf(corporationID).srp;
    if (!covers(policy, "idle")) return 0;
    const { value, amount } = srpAmount(policy, typeID);
    return value > 0 ? clamp(amount / value, 0, 1) : 0;
  }

  function claimName(claim) {
    return claim.name || String(claim.characterID);
  }

  // A claim's corp journal line. Pinned on the claim (description) at the
  // first try: the wallet authority fingerprints a command's payload, line
  // included, so a replay must send the same words even if a system name no
  // longer resolves.
  function srpDescription(claim) {
    const where = claim.solarSystemID ? ` in ${systemName(claim.solarSystemID)}` : "";
    const how = claim.basis === "fixed" ? `fixed ${SRP_CLASS_LABELS[claim.hullClass] || claim.hullClass} amount` : `${claim.percent}% of ${roundIsk(claim.value).toLocaleString("en-US")} ISK`;
    return `SRP: ${claimName(claim)}, ${claim.hullName || claim.typeID} lost${where} (${how})`;
  }

  function pruneClaims(claims) {
    const pending = claims.filter((claim) => !isClosed(claim));
    const decided = claims.filter(isClosed);
    const keptDecided = decided.slice(-MAX_DECIDED_CLAIMS);
    const keep = new Set([...pending, ...keptDecided]);
    return claims.filter((claim) => keep.has(claim));
  }

  // A member lost a hull. Files a claim when the policy covers the cause:
  // approved at once at or under the auto-approve limit, otherwise pending.
  // Keyed by the loss, so a replayed loss files nothing twice.
  function fileClaim(request = {}) {
    const member = request.member || {};
    const hull = request.hull || {};
    const corporationID = toPositiveInt(member.corporationID, 0);
    const characterID = toPositiveInt(member.characterID, 0);
    const cause = SRP_CAUSES.includes(request.cause) ? request.cause : "idle";
    if (!playerCorporation(corporationID) || !characterID) return refusal("PLAYER_CORP_REQUIRED");
    const lastLoss = member.lastLoss || {};
    const lossKey = String(request.key || lastLoss.key || `loss:${characterID}:${toPositiveInt(member.lossCount, 0)}`);
    const row = load(corporationID);
    const existing = row.claims.find((claim) => claim.lossKey === lossKey);
    if (existing) return { success: true, data: { claim: cloneValue(existing), duplicate: true } };
    const policy = row.srp;
    if (!covers(policy, cause)) return { success: true, data: { claim: null, reason: policy.enabled ? "IDLE_NOT_COVERED" : "OFF" } };
    const typeID = toPositiveInt(hull.typeID, 0);
    const { value, amount, hullClass } = srpAmount(policy, typeID, hull.pricePaid);
    if (!(amount > 0)) return { success: true, data: { claim: null, reason: "NOTHING_TO_PAY" } };
    if (row.claims.filter((claim) => claim.status === "pending").length >= MAX_PENDING_CLAIMS) {
      if (log) log.warn(`[PlayerCorpPrograms] corp ${corporationID} has ${MAX_PENDING_CLAIMS} claims waiting; ${lossKey} not filed`);
      return { success: true, data: { claim: null, reason: "TOO_MANY_PENDING" } };
    }
    const serial = toPositiveInt(row.nextClaimSerial, 1);
    const nowMs = now();
    const auto = amount <= roundIsk(policy.autoApproveLimit);
    const claim = {
      claimID: `${corporationID}-${serial}`,
      serial,
      lossKey,
      cause,
      characterID,
      name: member.pilot && member.pilot.characterName ? String(member.pilot.characterName) : null,
      typeID,
      hullName: hull.name ? String(hull.name) : null,
      hullClass,
      hullSource: hull.source || null,
      solarSystemID: toPositiveInt(lastLoss.solarSystemID, 0) || null,
      value,
      amount,
      basis: policy.basis,
      percent: policy.basis === "percent" ? policy.percent : null,
      division: policy.division,
      commandID: `pcp-srp:${corporationID}:${serial}`,
      // The debit's try: its wallet command ID is attemptCommandID(commandID, attempt).
      attempt: 0,
      status: auto ? "approved" : "pending",
      auto,
      createdAtMs: nowMs,
      decidedAtMs: auto ? nowMs : null,
      paidAtMs: null,
      lastError: null,
      nextAttemptAtMs: 0,
    };
    row.nextClaimSerial = serial + 1;
    row.claims = pruneClaims([...row.claims, claim]);
    row.totals = { ...row.totals, srpClaims: row.totals.srpClaims + 1 };
    const saved = save(row);
    if (!saved.success) return saved;
    const payout = auto ? runPayouts(corporationID) : Promise.resolve();
    return { success: true, data: { claim: cloneValue(claim), duplicate: false, payout } };
  }

  function findClaim(row, claimID) {
    return row.claims.find((claim) => claim.claimID === String(claimID || "")) || null;
  }

  function updateClaim(corporationID, claimID, patch) {
    const row = load(corporationID);
    const index = row.claims.findIndex((claim) => claim.claimID === claimID);
    if (index < 0) return { saved: refusal("PLAYER_CORP_SRP_CLAIM_NOT_FOUND"), claim: null };
    const claim = { ...row.claims[index], ...patch };
    row.claims = [...row.claims];
    row.claims[index] = claim;
    if (patch.status === "paid") {
      row.totals = { ...row.totals, srpPaid: roundIsk(row.totals.srpPaid + claim.amount) };
      row.claims = pruneClaims(row.claims);
    }
    if (patch.status === "denied" || patch.status === "kept") row.claims = pruneClaims(row.claims);
    return { saved: save(row), claim };
  }

  async function approveClaim(request = {}) {
    const checked = requireCEO(request);
    if (checked.error) return checked.error;
    const corporationID = toPositiveInt(checked.corporation.corporationID, 0);
    const claim = findClaim(load(corporationID), request.claimID);
    if (!claim) return refusal("PLAYER_CORP_SRP_CLAIM_NOT_FOUND");
    if (claim.status !== "pending") return refusal("PLAYER_CORP_SRP_CLAIM_DECIDED", { claim: cloneValue(claim) });
    const { saved, claim: approved } = updateClaim(corporationID, claim.claimID, { status: "approved", decidedAtMs: now(), decidedBy: toPositiveInt(request.requestedByCharacterID, 0) });
    if (!saved.success) return saved;
    await runPayouts(corporationID);
    const after = findClaim(load(corporationID), claim.claimID) || approved;
    return { success: true, data: { claim: cloneValue(after) } };
  }

  function denyClaim(request = {}) {
    const checked = requireCEO(request);
    if (checked.error) return checked.error;
    const corporationID = toPositiveInt(checked.corporation.corporationID, 0);
    const claim = findClaim(load(corporationID), request.claimID);
    if (!claim) return refusal("PLAYER_CORP_SRP_CLAIM_NOT_FOUND");
    if (claim.status !== "pending") return refusal("PLAYER_CORP_SRP_CLAIM_DECIDED", { claim: cloneValue(claim) });
    const { saved, claim: denied } = updateClaim(corporationID, claim.claimID, { status: "denied", decidedAtMs: now(), decidedBy: toPositiveInt(request.requestedByCharacterID, 0) });
    return saved.success ? { success: true, data: { claim: cloneValue(denied) } } : saved;
  }

  // ---- payouts ----

  function due(claim, nowMs) {
    return (claim.status === "approved" || claim.status === "paying" || claim.status === "debited") &&
      !(Number(claim.nextAttemptAtMs) > nowMs);
  }

  function scheduleRetry(corporationID, atMs) {
    if (stopped) return;
    const existing = retryTimers.get(corporationID);
    if (existing && existing.atMs <= atMs) return;
    if (existing) clearTimer(existing.handle);
    const handle = setTimer(() => {
      retryTimers.delete(corporationID);
      runPayouts(corporationID).catch(() => {});
    }, Math.max(0, atMs - now()));
    retryTimers.set(corporationID, { atMs, handle });
  }

  // Pays every approved claim of a corporation, oldest first. Each claim
  // steps approved -> paying -> debited -> paid, saved before each await.
  function runPayouts(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    if (!id || stopped) return Promise.resolve();
    const running = payouts.get(id);
    if (running) {
      running.again = true;
      return running.promise;
    }
    const state = { again: false, promise: null };
    state.promise = (async () => {
      try {
        do {
          state.again = false;
          await payDue(id);
        } while (state.again && !stopped);
      } finally {
        payouts.delete(id);
      }
    })();
    payouts.set(id, state);
    return state.promise;
  }

  async function payDue(corporationID) {
    let nextRetry = Infinity;
    for (let guard = 0; guard < MAX_PENDING_CLAIMS * 2 && !stopped; guard += 1) {
      const nowMs = now();
      const row = load(corporationID);
      const waiting = row.claims.filter((claim) => claim.status === "approved" || claim.status === "paying" || claim.status === "debited");
      for (const claim of waiting) {
        if (Number(claim.nextAttemptAtMs) > nowMs) nextRetry = Math.min(nextRetry, Number(claim.nextAttemptAtMs));
      }
      const claim = waiting.find((entry) => due(entry, nowMs));
      if (!claim) break;
      if (!moneyFlowEnabled()) {
        nextRetry = Math.min(nextRetry, nowMs + FUNDS_RETRY_MS);
        break;
      }
      const outcome = await payClaim(corporationID, claim);
      if (outcome === "failed") break;
    }
    if (Number.isFinite(nextRetry)) scheduleRetry(corporationID, nextRetry);
  }

  async function payClaim(corporationID, claimArg) {
    let claim = claimArg;
    // The wallet cap (see the top), asked once, before the first try.
    const decision = claim.status === "approved" && payGate && !claim.walletCap && !claim.attemptedAtMs
      ? payGate.check(claim.characterID, corporationID) : null;
    if (decision && decision.pay === false) {
      const kept = updateClaim(corporationID, claim.claimID, { status: "kept", walletCap: decision, note: keptNote(decision), lastError: null, nextAttemptAtMs: 0, closedAtMs: now() });
      return kept.saved.success ? "kept" : "failed";
    }
    if (claim.status === "approved" || claim.status === "paying") {
      // The journal line is pinned before the first debit; a claim saved
      // before it was gets the line the old code sent.
      const pin = claim.description ? {} : { description: srpDescription(claim) };
      if (claim.status === "approved" || pin.description) {
        const patch = claim.status === "approved" ? { status: "paying", attemptedAtMs: now(), ...pin, ...(decision ? { walletCap: decision } : {}) } : pin;
        const marked = updateClaim(corporationID, claim.claimID, patch);
        if (!marked.saved.success) return "failed";
        claim = marked.claim;
      }
      // A claim the wallet cap decided is on disk before its debit (see the top); pending waits a short retry.
      if (claim.walletCap && !durableNow(claim.claimID)) {
        updateClaim(corporationID, claim.claimID, { nextAttemptAtMs: now() + RETRY_MS });
        return "deferred";
      }
      // The try's own command ID; attempt 0 (or a claim saved before
      // attempts) is the claim's command ID, so a claim in flight keeps it.
      const attempt = toPositiveInt(claim.attempt, 0);
      const commandID = attemptCommandID(claim.commandID, attempt);
      const debited = await adjustCorp(
        corporationID,
        accountKeyOf(claim.division) || WALLET_DIVISION_FIRST,
        -claim.amount,
        claim.description,
        commandID,
        claim.characterID,
        "player-corp-srp",
      );
      if (!debited.success) {
        const nowMs = now();
        const noFunds = debited.errorMsg === "PLAYER_CORP_PROGRAMS_FUNDS";
        const words = noFunds ? "the SRP division cannot cover it" : String(debited.errorMsg || "the wallet refused");
        // A refusal for want of ISK is definite (the wallet's receipt says no
        // ISK moved under this ID, also when replayed): the next try takes the
        // next ID, saved in the same write that takes the claim back to
        // approved. Any other outcome keeps the attempt, so the next try
        // repeats this ID and finds out what it did.
        const { saved } = updateClaim(corporationID, claim.claimID, {
          status: "approved",
          ...(noFunds ? { attempt: attempt + 1 } : {}),
          lastError: words,
          nextAttemptAtMs: nowMs + (debited.retry ? RETRY_MS : FUNDS_RETRY_MS),
        });
        if (log) log.warn(`[PlayerCorpPrograms] SRP ${claim.claimID} not paid under ${commandID}: ${words}`);
        // Unsaved, the claim stays paying under this attempt and is replayed next run.
        return saved.success ? "deferred" : "failed";
      }
      const marked = updateClaim(corporationID, claim.claimID, { status: "debited", lastError: null });
      if (!marked.saved.success) return "failed";
      claim = marked.claim;
    }
    const credited = wallets.post({
      characterID: claim.characterID,
      key: `${claim.commandID}:member`,
      amount: claim.amount,
      reason: `SRP for the ${claim.hullName || "lost hull"}`,
      // Corp economy step 3a (E10): the payout repays the member's debt to the corp first.
      repay: true,
      corporationID,
    });
    if (!credited.success) {
      updateClaim(corporationID, claim.claimID, { lastError: credited.errorMsg || "member wallet refused", nextAttemptAtMs: now() + RETRY_MS });
      return "deferred";
    }
    const paid = updateClaim(corporationID, claim.claimID, { status: "paid", paidAtMs: now(), lastError: null, nextAttemptAtMs: 0 });
    return paid.saved.success ? "paid" : "failed";
  }

  // The members table handed to the save journal: true when durable now (or no fence).
  function durableNow(claimID) {
    if (!durable) return true;
    let fenced;
    try {
      fenced = durable();
    } catch (error) {
      fenced = { success: false, errorMsg: error.message };
    }
    if (fenced && fenced.success === true && fenced.durable !== false && fenced.pending !== true) return true;
    if (log && !(fenced && fenced.success === true && fenced.pending === true)) {
      log.warn(`[PlayerCorpPrograms] SRP ${claimID} not durable yet: ${(fenced && fenced.errorMsg) || "fence failed"}; retried`);
    }
    return false;
  }

  // Every payout a running caller started, for tests and shutdown.
  function idle() {
    return Promise.all([...payouts.values()].map((state) => state.promise)).then(() => undefined);
  }

  // ---- lifecycle ----

  // Resumes payouts a restart interrupted: the one whole-table read.
  function start() {
    stopped = false;
    let resumed = 0;
    for (const row of store.listPrograms()) {
      const corporationID = toPositiveInt(row && row.corporationID, 0);
      if (!corporationID) continue;
      const claims = Array.isArray(row.claims) ? row.claims : [];
      if (claims.some((claim) => claim.status === "approved" || claim.status === "paying" || claim.status === "debited")) {
        resumed += 1;
        runPayouts(corporationID).catch((error) => {
          if (log) log.warn(`[PlayerCorpPrograms] payout resume failed corp=${corporationID}: ${error.message}`);
        });
      }
    }
    return { success: true, data: { resumedCorporations: resumed } };
  }

  function stop() {
    stopped = true;
    for (const entry of retryTimers.values()) clearTimer(entry.handle);
    retryTimers.clear();
    return idle();
  }

  // ---- reading ----

  function describeClaim(claim, nowMs) {
    return {
      claimID: claim.claimID,
      characterID: claim.characterID,
      name: claimName(claim),
      hullName: claim.hullName,
      typeID: claim.typeID,
      hullClass: claim.hullClass,
      hullClassLabel: SRP_CLASS_LABELS[claim.hullClass] || claim.hullClass,
      cause: claim.cause,
      systemName: claim.solarSystemID ? systemName(claim.solarSystemID) : null,
      value: claim.value,
      amount: claim.amount,
      status: claim.status,
      auto: claim.auto === true,
      lastError: claim.lastError || null,
      // A claim kept unpaid at the wallet cap says why.
      ...(claim.note ? { note: String(claim.note) } : {}),
      ageSeconds: Math.max(0, Math.round((nowMs - Number(claim.createdAtMs)) / 1000)),
      decidedSecondsAgo: claim.decidedAtMs ? Math.max(0, Math.round((nowMs - Number(claim.decidedAtMs)) / 1000)) : null,
    };
  }

  function weekOf(row, nowMs) {
    const since = nowMs - RECORD_WINDOW_MS;
    const buyback = row.buybackEvents.filter((entry) => Number(entry.atMs) > since);
    const claims = row.claims.filter((claim) => Number(claim.createdAtMs) > since);
    const paid = claims.filter((claim) => claim.status === "paid");
    const denied = claims.filter((claim) => claim.status === "denied");
    const overdue = claims.filter((claim) => !isClosed(claim) &&
      Number(claim.createdAtMs) + CLAIM_OVERDUE_MS < nowMs);
    return {
      buyback: {
        windows: buyback.length,
        quantity: buyback.reduce((sum, entry) => sum + entry.quantity, 0),
        value: roundIsk(buyback.reduce((sum, entry) => sum + entry.value, 0)),
        paid: roundIsk(buyback.reduce((sum, entry) => sum + entry.paid, 0)),
        // What members got over what the market would have paid after tax.
        aboveMarket: roundIsk(buyback.reduce((sum, entry) => sum + entry.paid - (entry.marketNet || 0), 0)),
      },
      srp: {
        claims: claims.length,
        paid: paid.length,
        paidAmount: roundIsk(paid.reduce((sum, claim) => sum + claim.amount, 0)),
        denied: denied.length,
        overdue: overdue.length,
        waiting: claims.filter((claim) => claim.status === "pending").length,
      },
    };
  }

  // The Programs tab. Reading it also resumes any payout due.
  function describe(request = {}) {
    const corporation = playerCorporation(request.corporationID);
    if (!corporation) return refusal("PLAYER_CORP_REQUIRED");
    const corporationID = toPositiveInt(corporation.corporationID, 0);
    const nowMs = now();
    const row = load(corporationID);
    if (row.claims.some((claim) => due(claim, nowMs)) && !payouts.has(corporationID)) {
      runPayouts(corporationID).catch(() => {});
    }
    const target = home.resolve(corporation);
    const balance = (division) => {
      try {
        return Number(corpWallet.getBalance(corporationID, division)) || 0;
      } catch (_) {
        return 0;
      }
    };
    const taxRate = taxRateOf(corporation);
    const breakEven = breakEvenPercent(corporation);
    const pending = row.claims.filter((claim) => !isClosed(claim));
    const decided = row.claims.filter(isClosed);
    return {
      success: true,
      data: {
        isCEO: toPositiveInt(corporation.ceoID, 0) === toPositiveInt(request.characterID, 0),
        taxRate,
        hasOffice: Boolean(target && target.office),
        buyback: {
          ...cloneValue(row.buyback),
          divisionNumber: row.buyback.division - WALLET_DIVISION_FIRST + 1,
          divisionBalance: balance(row.buyback.division),
          breakEvenPercent: breakEven,
          // Whether members sell to the corp at this setting.
          buying: row.buyback.enabled && Boolean(target && target.office) &&
            (row.buyback.mode === "required" || row.buyback.percent > breakEven),
        },
        srp: {
          ...cloneValue(row.srp),
          divisionNumber: row.srp.division - WALLET_DIVISION_FIRST + 1,
          divisionBalance: balance(row.srp.division),
          classes: SRP_HULL_CLASSES.map((hullClass) => ({
            hullClass,
            label: SRP_CLASS_LABELS[hullClass],
            fixed: roundIsk(row.srp.fixed[hullClass] || 0),
          })),
        },
        claims: {
          open: pending.map((claim) => describeClaim(claim, nowMs)).reverse(),
          recent: decided.slice(-20).map((claim) => describeClaim(claim, nowMs)).reverse(),
        },
        week: weekOf(row, nowMs),
        totals: cloneValue(row.totals),
      },
    };
  }

  // Phase 7's reputation inputs: the buyback and SRP record of the last week.
  function reputationInputs() {
    const corporationIDOf = (context) => toPositiveInt(context && context.corporation && context.corporation.corporationID, 0);
    return [
      {
        id: "buyback",
        evaluate(context) {
          const corporationID = corporationIDOf(context);
          const nowMs = Number(context.nowMs) || now();
          const row = load(corporationID);
          const week = weekOf(row, nowMs).buyback;
          if (week.windows === 0) {
            return {
              points: 0,
              detail: row.buyback.enabled ? "Buyback on, no sales this week" : "No ore buyback",
              off: !row.buyback.enabled,
            };
          }
          // Two points for a buyback that buys at all, and a point for each
          // two percent members got over the market after tax (or lost, when a
          // required buyback pays less).
          const premium = week.value > 0 ? week.aboveMarket / week.value : 0;
          const points = clamp(2 + Math.round(premium * 50), -10, 6);
          return { points, detail: `Buyback paid ${formatIskShort(week.paid)} ISK this week (${premium >= 0 ? "+" : ""}${percentText(premium)} vs market)` };
        },
      },
      {
        id: "srp",
        evaluate(context) {
          const corporationID = corporationIDOf(context);
          const nowMs = Number(context.nowMs) || now();
          const row = load(corporationID);
          const week = weekOf(row, nowMs).srp;
          const settled = week.paid + week.denied + week.overdue;
          if (settled === 0) {
            return {
              points: row.srp.enabled ? 2 : 0,
              detail: row.srp.enabled ? "SRP on, no claims settled this week" : "No SRP",
              off: !row.srp.enabled,
            };
          }
          // From -4 when nothing is paid to +8 when every claim is.
          const points = clamp(Math.round(-4 + 12 * week.paid / settled), -4, 8);
          return {
            points,
            detail: `SRP paid ${week.paid} of ${settled} claim${settled === 1 ? "" : "s"} this week` +
              (week.overdue ? `, ${week.overdue} overdue` : ""),
          };
        },
      },
    ];
  }

  return Object.freeze({
    approveClaim,
    breakEvenPercent,
    buybackOffer,
    coverFraction,
    denyClaim,
    describe,
    fileClaim,
    idle,
    payBuyback,
    recordBuyback,
    refundBuyback,
    releaseBuybackReceipt,
    reputationInputs,
    runPayouts,
    setBuyback,
    setSrp,
    srpAmount: (corporationID, typeID) => srpAmount(policyOf(corporationID).srp, typeID),
    start,
    stockBuyback,
    stop,
  });
}

module.exports = {
  BUYBACK_MODES,
  DEFAULT_BUYBACK,
  DEFAULT_SRP,
  RECORD_WINDOW_MS,
  SRP_BASES,
  SRP_CLASS_LABELS,
  SRP_HULL_CLASSES,
  attemptCommandID,
  createPrograms,
};
