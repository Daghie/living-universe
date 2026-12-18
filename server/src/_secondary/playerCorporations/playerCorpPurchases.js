"use strict";

// Members buy their ship kits from the corp (corp economy step 3a,
// 2026-11-21; docs/plans/corp-economy.md E6-E12). The member's side, the
// balance and the debt, is its wallet row (playerCorpWallet buy, post
// with repay). This is the corp's side:
//
//   buyKit(member, order, taken)  charges a taken kit at cost
//     (market/memberPrices): what the ship stands as after fitting (a new
//     ship's hull and what it carries; state, not delta, so a resumed take
//     prices the same) less what the member owned at the station when the
//     take first started (taken.owned, pinned on the order: its loose items,
//     and for a refit what the ship carried). So a refit pays only for what
//     it added (E10a: nothing back for what went), and nothing the member
//     owned is charged. Key buy:kit:<characterID>:<placedAtMs>:<kind>:<rungID>
//     (kitKey), charged once. Synchronous. null (free) without prices, and for anyone who is not
//     an active member of the charging corp: real players and My Crew pilots
//     have no member row and are never charged.
//   spendableOf(member)  the wallet a purchase may use: all of it while the
//     member holds nothing in the member ledger, or its ship kit or an op;
//     otherwise 0 and the whole price is a loan (sale-run proceeds and the
//     reprocessing tax pass through the wallet while their work holds it).
//     A PI pilot keeps its PI money: the last 7 days of PI costs (setup fees,
//     changes and customs taxes, its raw:pi- journal entries) plus any setup
//     fee or change still open (deps.piOpenFees) stay in the wallet; the rest
//     of the price goes on the loan.
//   roomOf(member, need?)  DEBT_CAP - owed + the wallet's balance less its PI
//     reserve, for the order cap (E11): what a charge may take, a ledger hold
//     aside (a member on a trip still has its balance, and a cap that read 0
//     then would drop and re-place its orders). With need, the loan room alone
//     when it covers need.
//   paid(member, order)  whether the order's kit is already charged (its key
//     is on the debt): such an order is never dropped or re-priced.
//   boughtOf(member, order)  a paid order's bought line, which carries the
//     taken ship ({ itemID, stationID, typeID }), or null.
//   buySupplies({ characterID, corporationID, key, lines, what })  charges the
//     supplies the corp delivered after a kit (step 3c: the reloads a member
//     burned, jobs/ammoUse onDrawn), lines [{ typeID, quantity }], at the
//     same cost basis and the same wallet-then-loan rules as a kit, once per
//     key (buy:ammo:<corpID>:<eventKey>). null when nothing is charged (no
//     prices, no lines, not an active member of the corp).
//   estimate(member, rung, fromRung?, refit?)  the rung's kit priced the same
//     way; a refit never counts the hull, and with fromRung counts only what
//     its kit adds to fromRung's.
//   priced()  whether anything can be priced yet (the member prices are built).
//   estimateRead(rung)  false while the market has not answered for something
//     the rung's estimate is priced from (market/memberPrices linesRead): the
//     member wallet cap (playerCorpWalletCap) waits for it.
//   collect(characterID)  moves what the member's wallet owes the corp (paid
//     purchases, repayments) into the master wallet: the wallet pins it as one
//     batch first (pinBatch), the corp wallet is credited under the batch key
//     (as the command ID) and cleared. A crash replays the same batch key. One collect per member at a
//     time; a credit that fails parks its batch under its key (parkBatch), the
//     member's other corps are still collected, and it is tried again RETRY_MS
//     later; a corp that no longer exists drops its batch with a warning.
//     LU's wallet authority answers a command ID with its first answer for
//     ever, refusals too: a batch the corp wallet refused is parked with its
//     attempt raised and credited again under attemptCommandID(batchKey,
//     attempt) (playerCorpPrograms). A credit that threw may have landed, so
//     it keeps its command ID. A credit that may have moved logs the fixed
//     "fund move of N ISK unsure:" text; a definite refusal (INSUFFICIENT_FUNDS,
//     CORPORATION_NOT_FOUND) logs none of it.
//   sweep()  the boot pass: collects every member that owes the corp.
//   sweepSupplies()  the periodic pass (review, N9): collects only the members
//     whose supply buys took ISK from their wallet since the last pass (an
//     in-memory set; a restart's boot sweep covers what it loses), so it never
//     reads every member and wallet row of the world.
//   corpTotal(corpID)  { owed, members, repaid7d, writtenOff, memberPay7d }
//     over the corp's active members. memberPay7d is summed from their wallet
//     rows: kits and supplies paid from the wallet and repayments, 7 days.
//
// lossOf(hull) -> { corpCost, srp }: a lost hull the corp gave is its cost; one
// the member brought or bought is the SRP's (E10: SRP covers bought ships, and
// the payout repays the debt first). hullLossCost(member, hull, value, nowMs):
// the corp's cost-ledger entry for it, or null.

const { DEBT_CAP } = require("./playerCorpWallet");
const { attemptCommandID } = require("./playerCorpPrograms");
const { kitOf } = require("./ships/kitTaker");

const CORP_WALLET_KEY = 1000;
const PLAYER_DONATION_ENTRY_TYPE = 10;
const SPEND_HOLDS = Object.freeze(new Set(["kit", "op"]));
const RETRY_MS = 5 * 60 * 1000;
const ESTIMATE_TTL_MS = 60 * 1000;
const ESTIMATE_CAPACITY = 512;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const BOUGHT_SHOWN = 5;
const PI_JOURNAL_PREFIX = "raw:pi-";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const roundIsk = (value) => Math.round((Number(value) || 0) * 100) / 100;

// A hull the corp gave the member: taken through a ship order ("issued") or
// a corp hull handed over before ship orders ("corp").
function corpProvidedHull(hull) {
  return Boolean(hull) && (hull.source === "issued" || hull.source === "corp");
}

// A hull the member paid for: its purchase has a price above 0, or no price
// (a paid order whose bought line had left the list: { key } only). A kit
// charged nothing (unpriced, or a take from before kits were bought) is still
// the corp's (review, N9): SRP never pays for a hull nobody paid for.
function boughtHull(hull) {
  const purchase = hull && hull.purchase;
  if (!purchase || typeof purchase !== "object") return false;
  return purchase.price === undefined || purchase.price === null || Number(purchase.price) > 0;
}

function lossOf(hull) {
  const given = corpProvidedHull(hull);
  const bought = boughtHull(hull);
  return { corpCost: given && !bought, srp: !given || bought };
}

// The cost-ledger entry of a lost hull (wiring.js onMemberLost, V-9: its
// replacement value, once per loss), or null when the loss is not the corp's.
function hullLossCost(member, hull, value, nowMs) {
  if (!lossOf(hull).corpCost) return null;
  const atMs = (member && member.lastLoss && member.lastLoss.atMs) || nowMs;
  return { key: `hull:${member && member.characterID}:${atMs}`, kind: "hull", isk: Number(value) || 0, sale: false };
}

// A member's debt as the window shows it (its own corp's only).
function debtView(debt, corporationID) {
  const own = Boolean(debt) && toPositiveInt(debt.corporationID, 0) === toPositiveInt(corporationID, 0);
  return {
    owed: own ? roundIsk(debt.owed) : 0,
    writtenOff: own ? roundIsk(debt.writtenOff) : 0,
    cap: DEBT_CAP,
    bought: own ? (debt.bought || []).slice(-BOUGHT_SHOWN).reverse() : [],
    repaid7d: own ? roundIsk(debt.repaid7d) : 0,
    supplies7d: own ? roundIsk(debt.supplies7d) : 0,
    paid7d: own ? roundIsk(debt.paid7d) : 0,
  };
}

// The corp's member debt summed from its active members' debt views (the
// window's GetCorp read builds those views anyway, so its Finance card costs
// no second pass over the members' wallet rows).
function debtTotal(views) {
  const total = { owed: 0, members: 0, repaid7d: 0, writtenOff: 0, memberPay7d: 0 };
  for (const view of views || []) {
    if (!view) continue;
    total.owed += Number(view.owed) || 0;
    total.repaid7d += Number(view.repaid7d) || 0;
    total.writtenOff += Number(view.writtenOff) || 0;
    total.memberPay7d += Number(view.paid7d) || 0;
    if (Number(view.owed) > 0) total.members += 1;
  }
  for (const key of ["owed", "repaid7d", "writtenOff", "memberPay7d"]) total[key] = roundIsk(total[key]);
  return total;
}

// Every item of a rung's kit: Map typeID -> quantity (the hull counts one).
function kitLines(rung) {
  const kit = kitOf(rung);
  const lines = new Map();
  const add = (typeID, quantity) => {
    const id = toPositiveInt(typeID, 0);
    if (id && quantity > 0) lines.set(id, (lines.get(id) || 0) + quantity);
  };
  add(kit.hullTypeID, 1);
  for (const counts of [kit.modules, kit.drones, kit.fighters]) for (const [typeID, quantity] of counts) add(typeID, quantity);
  for (const line of [...kit.charges, ...kit.cargo]) add(line.typeID, Number(line.quantity) || 0);
  return lines;
}

// [[typeID, quantity]] summed by type.
function countLines(lines) {
  const counts = new Map();
  for (const [typeID, quantity] of lines || []) {
    const id = toPositiveInt(typeID, 0);
    if (id) counts.set(id, (counts.get(id) || 0) + (Number(quantity) || 0));
  }
  return counts;
}

// What after has more of than before: [[typeID, quantity]].
function added(after, before) {
  const had = countLines(before);
  const out = [];
  for (const [typeID, quantity] of countLines(after)) {
    const extra = quantity - (had.get(typeID) || 0);
    if (extra > 0) out.push([typeID, extra]);
  }
  return out;
}

// { itemID, stationID, typeID } of a taken ship, or null without an itemID.
function shipOf(taken, order) {
  const itemID = toPositiveInt(taken && taken.itemID, 0);
  if (!itemID) return null;
  return { itemID, stationID: toPositiveInt(taken.stationID, 0), typeID: toPositiveInt(taken.typeID, 0) || toPositiveInt(order && order.hullTypeID, 0) };
}

// The purchase key of an order's kit.
function kitKey(characterID, order) {
  return `buy:kit:${toPositiveInt(characterID, 0)}:${toPositiveInt(order && order.placedAtMs, 0)}:${order && order.kind}:${order && order.rungID}`;
}

function createMemberPurchases(deps = {}) {
  const { store, wallets } = deps;
  if (!store || !wallets) throw new TypeError("createMemberPurchases requires store and wallets");
  const corpWallet = deps.corpWallet && typeof deps.corpWallet.adjust === "function" ? deps.corpWallet : null;
  // market/memberPrices, or () -> it or null (built with corp plans).
  const pricesOf = typeof deps.prices === "function" ? deps.prices : () => deps.prices || null;
  const ledger = deps.ledger && typeof deps.ledger.holder === "function" ? deps.ledger : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // (corporationID, characterID) -> ISK of PI setup fees and changes not yet
  // paid (pi/colonies), or 0. Optional.
  const piOpenFees = typeof deps.piOpenFees === "function" ? deps.piOpenFees : null;
  const setTimer = deps.setTimer || ((fn, ms) => {
    const handle = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpPurchases", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const running = new Map();
  // Members whose supply buys left ISK owed to the corp since the last sweepSupplies.
  const supplyDue = new Set();
  // Kit keys whose wait at the debt cap was warned about (one warning an order).
  const capWarned = new Set();
  // () -> { success, durable } | { success, pending }: the members' wallet
  // table handed to the save journal without waiting (store.handoffWallets,
  // the handoff fence). A supply buy is durable before the caller marks its
  // event charged in another table (N9 reviews; the PI fee's rule, #485
  // review 25, without its synchronous flush: a pending answer leaves the
  // event uncharged, and the next try buys again under the same key, a
  // duplicate, and fences again).
  const walletsDurable = typeof deps.walletsDurable === "function" ? deps.walletsDurable : null;
  const again = new Set();
  const retrying = new Set();

  function warn(message) {
    if (log) log.warn(`[purchases] ${message}`);
  }

  function spendableOf(member) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    if (!characterID) return 0;
    if (ledger) {
      let held;
      try {
        held = ledger.holder(toPositiveInt(member.corporationID, 0), characterID);
      } catch (_) {
        return 0;
      }
      if (held && !SPEND_HOLDS.has(held.kind)) return 0;
    }
    const balance = Math.max(0, Number(wallets.getBalance(characterID)) || 0);
    return roundIsk(Math.max(0, balance - piReserveOf(member)));
  }

  // What a PI pilot keeps for PI: its last 7 days of PI costs and the fees
  // still open on its colonies.
  function piReserveOf(member) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const sinceMs = now() - WEEK_MS;
    let reserve = 0;
    for (const entry of wallets.getWallet(characterID).journal) {
      if (!entry || Number(entry.atMs) < sinceMs || !(Number(entry.amount) < 0)) continue;
      if (String(entry.key || "").startsWith(PI_JOURNAL_PREFIX)) reserve += -Number(entry.amount);
    }
    if (piOpenFees) {
      try {
        reserve += Math.max(0, Number(piOpenFees(toPositiveInt(member.corporationID, 0), characterID)) || 0);
      } catch (error) {
        warn(`PI fees of ${characterID} unreadable: ${error.message}`);
      }
    }
    return roundIsk(reserve);
  }

  // The row's debt as stored: no journal scan (debtOf sums 7 days of it).
  function owedTo(member) {
    const debt = wallets.getWallet(toPositiveInt(member && member.characterID, 0)).debt;
    return debt && toPositiveInt(debt.corporationID, 0) === toPositiveInt(member && member.corporationID, 0) ? Number(debt.owed) || 0 : 0;
  }

  // The order cap's room: the loan room plus what a charge may take from the
  // wallet, its balance less the PI reserve (the figure buyKit spends, a
  // ledger hold aside). With need, the wallet and the reserve are read only
  // when the loan room alone is short of it.
  function roomOf(member, need = Infinity) {
    const loanRoom = roundIsk(DEBT_CAP - owedTo(member));
    if (loanRoom >= need) return loanRoom;
    const balance = Math.max(0, Number(wallets.getBalance(toPositiveInt(member && member.characterID, 0))) || 0);
    return roundIsk(loanRoom + Math.max(0, balance - piReserveOf(member)));
  }

  function paid(member, order) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    if (!characterID || !order || !order.kind) return false;
    const debt = wallets.debtOf(characterID);
    return Array.isArray(debt.keys) && debt.keys.includes(kitKey(characterID, order));
  }

  // The paid order's bought line ({ key, price, atMs, ship, ... }), { key }
  // when the line has left the list, or null when the order is not paid.
  function boughtOf(member, order) {
    if (!paid(member, order)) return null;
    const characterID = toPositiveInt(member && member.characterID, 0);
    const key = kitKey(characterID, order);
    return wallets.debtOf(characterID).bought.find((line) => line && line.key === key) || { key };
  }

  // A kit's estimate is the same for every member of a corp on that step, and
  // the window's 10 s GetCorp poll asks it for each member (the order cap), so
  // it is kept per corp and kit lines: owned by this instance, derived prices
  // only, ESTIMATE_TTL_MS old at most (memberPrices reads 30-day averages and
  // 7-day wages), at most ESTIMATE_CAPACITY entries (cleared whole when full).
  const estimates = new Map();
  function estimate(member, rung, fromRung = null, refit = false) {
    const prices = pricesOf();
    if (!prices || !rung) return 0;
    const lines = kitLines(rung);
    const hullTypeID = toPositiveInt(rung.hullTypeID, 0);
    const kit = refit || fromRung ? [...lines].filter(([typeID]) => typeID !== hullTypeID) : [...lines];
    const corpID = toPositiveInt(member && member.corporationID, 0);
    const asked = fromRung ? added(kit, kitLines(fromRung)) : kit;
    const cacheKey = `${corpID}|${asked.map(([typeID, quantity]) => `${typeID}x${quantity}`).sort().join(",")}`;
    const nowMs = now();
    const kept = estimates.get(cacheKey);
    if (kept && kept.prices === prices && nowMs - kept.atMs < ESTIMATE_TTL_MS && nowMs >= kept.atMs) return kept.isk;
    const isk = prices.priceLines(corpID, asked).isk;
    if (estimates.size >= ESTIMATE_CAPACITY) estimates.clear();
    estimates.set(cacheKey, { isk, prices, atMs: nowMs });
    return isk;
  }

  // The charging corp's active member, or null.
  function chargeable(member) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const row = characterID ? store.getMember(characterID) : null;
    return row && row.state === "active" && corporationID && toPositiveInt(row.corporationID, 0) === corporationID ? row : null;
  }

  function buyKit(member, order, taken = {}) {
    const prices = pricesOf();
    const row = prices && order ? chargeable(member) : null;
    if (!row) return null;
    const characterID = toPositiveInt(row.characterID, 0);
    const corporationID = toPositiveInt(row.corporationID, 0);
    const refit = order.kind === "refit" || taken.refit === true;
    const key = kitKey(characterID, order);
    const contents = Array.isArray(taken.contents) ? taken.contents : [];
    // What the member owned before the take (a take without a snapshot: a
    // refit's ship as it was, a new ship nothing).
    const owned = Array.isArray(taken.owned) ? taken.owned : refit ? taken.before : [];
    const lines = added(refit ? contents
      : [[toPositiveInt(taken.typeID, 0) || toPositiveInt(order.hullTypeID, 0), 1], ...contents], owned);
    const priced = prices.priceLines(corporationID, lines);
    const what = `${order.hullName || "ship"} ${refit ? "refit" : "kit"}`;
    if (priced.unpriced) warn(`${what} of ${characterID}: ${priced.unpriced} item type(s) unpriced, charged nothing for them`);
    // The taken ship goes on the bought line, so a paid order can always be
    // finished onto the member's row (playerCorpMemberShips finishTaken).
    const ship = shipOf(taken.ship || taken, order);
    // E11 (review, N9): only a member with no ship has what is over the cap
    // written off. Any other kit over the cap is refused: the taken ship stays
    // recorded on its order, and a later docked review charges it once the
    // member's hold clears or its debt falls (playerCorpMemberShips finishTaken).
    // Second review: shipless (no ship it can fly, from the member row) decides; without it, the kind.
    const writeOff = typeof taken.shipless === "boolean" ? taken.shipless : order.kind === "starter" || order.kind === "replacement";
    const bought = wallets.buy({
      characterID, corporationID, key, price: priced.isk, spendable: spendableOf(row), what, kind: order.kind, unpriced: priced.unpriced,
      ...(ship ? { ship } : {}), ...(writeOff ? {} : { refuseOverCap: true }),
    });
    if (!bought || bought.success !== true) {
      // A kit waiting at the debt cap is warned about once per order.
      const capped = Boolean(bought && bought.errorMsg === "PLAYER_CORP_DEBT_CAP");
      if (!capped || !capWarned.has(key)) warn(`${what} of ${characterID} not charged: ${bought && bought.errorMsg}${capped ? "; it waits until the member can pay" : ""}`);
      if (capped) capWarned.add(key);
      return bought || { success: false, errorMsg: "PLAYER_CORP_KIT_NOT_BOUGHT" };
    }
    capWarned.delete(key);
    const entry = bought.data.entry || {};
    return {
      success: true,
      data: {
        key, duplicate: Boolean(bought.data.duplicate), price: entry.price !== undefined ? entry.price : priced.isk,
        paid: Number(entry.paid) || 0, loan: Number(entry.loan) || 0, writtenOff: Number(entry.writtenOff) || 0,
        atMs: entry.atMs || now(), unpriced: priced.unpriced,
      },
    };
  }

  // sinceMs: when the supplies were drawn (a retry of an old draw whose key
  // the wallet no longer remembers is settled uncharged, playerCorpWallet buy).
  function buySupplies({ characterID, corporationID, key, lines, what = "supplies", sinceMs = 0 } = {}) {
    const prices = pricesOf();
    const row = prices && key && Array.isArray(lines) && lines.length
      ? chargeable({ characterID, corporationID }) : null;
    if (!row) return null;
    const priced = prices.priceLines(toPositiveInt(row.corporationID, 0), lines.map((line) => [line.typeID, line.quantity]));
    if (priced.unpriced) warn(`${what} of ${row.characterID}: ${priced.unpriced} item type(s) unpriced, charged nothing for them`);
    const bought = wallets.buy({
      characterID: row.characterID, corporationID: toPositiveInt(row.corporationID, 0), key, price: priced.isk,
      spendable: spendableOf(row), what, kind: "supplies", unpriced: priced.unpriced, sinceMs,
    });
    if (!bought || bought.success !== true) {
      warn(`${what} of ${row.characterID} not charged: ${bought && bought.errorMsg}`);
      return bought || { success: false, errorMsg: "PLAYER_CORP_SUPPLIES_NOT_BOUGHT" };
    }
    if (bought.data.forgotten) warn(`${what} of ${row.characterID} under ${key} not charged: drawn before the supply keys it remembers`);
    if (!bought.data.duplicate && Number(bought.data.entry && bought.data.entry.paid) > 0) supplyDue.add(toPositiveInt(row.characterID, 0));
    // A fence that fails is "try again": the same key answers duplicate and fences again.
    if (!durableNow(`${what} of ${row.characterID}`)) return { success: false, errorMsg: "PLAYER_CORP_SUPPLIES_NOT_DURABLE" };
    return bought;
  }

  // The members' wallet table handed to the save journal: true when durable
  // now (or there is no fence), false while pending or failed.
  function durableNow(what) {
    if (!walletsDurable) return true;
    let fenced;
    try {
      fenced = walletsDurable();
    } catch (error) {
      fenced = { success: false, errorMsg: error.message };
    }
    if (fenced && fenced.success === true && fenced.durable !== false && fenced.pending !== true) return true;
    // Pending is normal under load: no warning for it, the retry fences again.
    if (!(fenced && fenced.success === true && fenced.pending === true)) {
      warn(`${what} not durable yet: ${(fenced && fenced.errorMsg) || "fence failed"}; tried again`);
    }
    return false;
  }

  function retryLater(characterID) {
    if (retrying.has(characterID)) return;
    retrying.add(characterID);
    setTimer(() => {
      retrying.delete(characterID);
      collect(characterID).catch(() => undefined);
    }, RETRY_MS);
  }

  async function collectOnce(characterID) {
    let moved = 0;
    // Corps whose credit failed this run: their batch is parked under its key
    // and the next corp's entries are collected (one corp never blocks another).
    const failed = new Set();
    let failure = null;
    // refused: the corp wallet answered no, so the next try needs a new command ID.
    const park = (batch, errorMsg, refused = false) => {
      const parked = wallets.parkBatch(characterID, batch.batchKey, { refused });
      if (!parked || parked.success !== true) {
        warn(`${batch.batchKey} not parked: ${(parked && parked.errorMsg) || "write failed"}; tried again later`);
        return false;
      }
      failed.add(toPositiveInt(batch.corporationID, 0));
      failure = failure || errorMsg;
      return true;
    };
    for (let guard = 0; guard < 20; guard += 1) {
      const pinned = wallets.pinBatch(characterID, [...failed]);
      if (!pinned || pinned.success !== true) {
        const errorMsg = (pinned && pinned.errorMsg) || "PLAYER_CORP_MEMBER_PAY_NOT_PINNED";
        warn(`member ${characterID} payments not pinned: ${errorMsg}; tried again later`);
        retryLater(characterID);
        return { success: false, errorMsg, data: { moved } };
      }
      const batch = pinned.data && pinned.data.batch;
      if (!batch) break;
      const corpID = toPositiveInt(batch.corporationID, 0);
      if (!(Number(batch.amount) > 0) || !corpID) {
        if (!settled(characterID, batch)) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_PAY_NOT_SETTLED", data: { moved } };
        continue;
      }
      // The pin is durable before the durable corp credit: the batch key names
      // its entries, so a pin lost in a crash after the credit would pin the
      // restored entries under another key and credit them again. The batch
      // stays pinned; the next collect fences again and credits it under the
      // same key.
      if (!durableNow(`member ${characterID} payments`)) {
        retryLater(characterID);
        return { success: false, errorMsg: "PLAYER_CORP_MEMBER_PAY_NOT_DURABLE", data: { moved } };
      }
      let credited;
      try {
        credited = await corpWallet.adjust(corpID, CORP_WALLET_KEY, roundIsk(batch.amount), {
          description: `Member payments: ${batch.keys.length} purchase or repayment line(s)`,
          entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
          ownerID1: characterID,
          ownerID2: corpID,
          referenceID: characterID,
          // No idempotencyKey (2026-11-21): the live server runs the wallet
          // authority in process mode, where the command ID dedupes, and stock
          // EveJS never prunes adjustmentReceipts, so each idempotency key
          // would add a lasting receipt to the corp wallet row.
        }, { commandID: attemptCommandID(batch.batchKey, batch.attempt), source: "player-corp-member-pay" });
      } catch (error) {
        // The credit may have landed: the batch keeps its key (parked). The
        // fixed 'unsure' text is what the boot pin 'wallet/scheduler non-ok
        // outcome handled' looks for after a non-ok wallet outcome.
        warn(`fund move of ${Math.round(batch.amount)} ISK unsure: ${error.message} (member payments, retried under ${batch.batchKey})`);
        if (!park(batch, "PLAYER_CORP_MEMBER_PAY_FAILED")) {
          retryLater(characterID);
          return { success: false, errorMsg: "PLAYER_CORP_MEMBER_PAY_FAILED", data: { moved } };
        }
        continue;
      }
      if (!credited || !credited.success) {
        const errorMsg = (credited && credited.errorMsg) || "PLAYER_CORP_MEMBER_PAY_FAILED";
        // Only a definite refusal moved no ISK under this command ID (also when
        // replayed). An uncertain answer (the wallet changed, then its flush
        // failed), or a receipt for another payload (fingerprintMismatch,
        // IDEMPOTENCY_KEY_REUSED), may have landed: the batch keeps its ID and
        // is tried again under it, never re-keyed, or the corp would be paid
        // twice (as saleRuns.js does).
        const definite = Boolean(credited && credited.uncertain !== true && credited.fingerprintMismatch !== true &&
          errorMsg !== "IDEMPOTENCY_KEY_REUSED");
        if (!definite) {
          warn(`fund move of ${Math.round(batch.amount)} ISK unsure: ${errorMsg} (member payments, retried under ${batch.batchKey})`);
          if (!park(batch, errorMsg)) {
            retryLater(characterID);
            return { success: false, errorMsg, data: { moved } };
          }
          continue;
        }
        if (errorMsg !== "CORPORATION_NOT_FOUND") {
          // A definite refusal moved nothing: no 'unsure' text for it.
          if (errorMsg !== "INSUFFICIENT_FUNDS") warn(`${batch.batchKey}: the corp wallet refused ${Math.round(batch.amount)} ISK: ${errorMsg}; tried again under a new ID`);
          if (!park(batch, errorMsg, true)) {
            retryLater(characterID);
            return { success: false, errorMsg, data: { moved } };
          }
          continue;
        }
        warn(`${batch.batchKey} dropped: corp ${corpID} not found`);
      } else {
        moved = roundIsk(moved + batch.amount);
      }
      if (!settled(characterID, batch)) return { success: false, errorMsg: "PLAYER_CORP_MEMBER_PAY_NOT_SETTLED", data: { moved } };
    }
    if (failure) {
      retryLater(characterID);
      return { success: false, errorMsg: failure, data: { moved } };
    }
    return { success: true, data: { moved } };
  }

  // Clears a batch the corp wallet has; a failed write keeps it pinned, and the
  // retry credits it again under the same key (the corp wallet dedupes it).
  function settled(characterID, batch) {
    const cleared = wallets.settleBatch(characterID, batch.batchKey);
    if (cleared && cleared.success) return true;
    warn(`${batch.batchKey} not cleared: ${(cleared && cleared.errorMsg) || "write failed"}; tried again later`);
    retryLater(characterID);
    return false;
  }

  function collect(characterIDArg) {
    const characterID = toPositiveInt(characterIDArg, 0);
    if (!characterID || !corpWallet) return Promise.resolve({ success: true, data: { moved: 0 } });
    if (running.has(characterID)) {
      again.add(characterID);
      return running.get(characterID);
    }
    const run = collectOnce(characterID).catch((error) => {
      warn(`member ${characterID} collect failed: ${error.message}`);
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_PAY_FAILED" };
    }).finally(() => {
      running.delete(characterID);
      if (again.delete(characterID)) collect(characterID).catch(() => undefined);
    });
    running.set(characterID, run);
    return run;
  }

  async function sweep() {
    let members;
    try {
      members = store.listMembers();
    } catch (error) {
      warn(`members unreadable: ${error.message}`);
      return;
    }
    for (const member of members) {
      const characterID = toPositiveInt(member && member.characterID, 0);
      const debt = characterID ? wallets.debtOf(characterID) : null;
      if (debt && (debt.pending.length > 0 || debt.collecting || (debt.parked || []).length > 0)) await collect(characterID);
    }
  }

  async function sweepSupplies() {
    const due = [...supplyDue];
    supplyDue.clear();
    for (const characterID of due) {
      await Promise.resolve().then(() => collect(characterID))
        .then((result) => { if (!result || result.success !== true) supplyDue.add(characterID); })
        .catch(() => supplyDue.add(characterID));
    }
  }

  function corpTotal(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return debtTotal([]);
    return debtTotal(store.listMembers({ corporationID: corpID })
      .filter((member) => member && member.state === "active")
      .map((member) => debtView(wallets.debtOf(member.characterID), corpID)));
  }

  const priced = () => Boolean(pricesOf());

  function estimateRead(rung) {
    const prices = pricesOf();
    if (!prices || !rung) return false;
    return typeof prices.linesRead !== "function" || prices.linesRead([...kitLines(rung)]);
  }

  return Object.freeze({
    boughtOf, buyKit, buySupplies, collect, corpTotal, estimate, estimateRead, paid, priced, roomOf, spendableOf, sweep, sweepSupplies,
  });
}

// The running purchases, for the window bridge (set by wiring.js).
let active = null;
const setActivePurchases = (purchases) => {
  active = purchases || null;
};
const getActivePurchases = () => active;

module.exports = {
  RETRY_MS,
  boughtHull,
  corpProvidedHull,
  createMemberPurchases,
  debtTotal,
  debtView,
  getActivePurchases,
  hullLossCost,
  kitKey,
  kitLines,
  lossOf,
  setActivePurchases,
};
