"use strict";

// The member wallet cap (LU Corp, 2026-12-07): the corp pays a member only
// while the member's wallet is under twice the at-cost price of the dearest
// ship and fit it can fly. Members earn far more than they can spend; ISK paid
// to a member that cannot spend it is ISK the corp no longer has.
//
// The figure (createWalletCaps):
//   walletCap(member, corpID, now) -> { cap, rungKey, rungLabel, hullName, isk, atMs } | null
//     Of the rungs the member could be issued (rungsOf: its career ladder or a
//     Hauler pilot's own ships, and its branch ladders; open, with a fit) the
//     dearest one it flies (flies: its skills fly the fit and the fit goes
//     online for it, the memberShips canFly test), priced as a new ship
//     (estimate: playerCorpPurchases, what the member would pay the corp for
//     that kit, at cost; unpriced lines count 0). A member that flies none (a
//     fresh recruit) gets the cheapest rung of its own ladder, the one it is
//     issued first. null: no cap can be worked out (no ladder, nothing
//     priced), logged once per member and hour; null too while the market has
//     not answered for a price it would rest on (read; just after a start).
//   refresh(member, now) -> the record to keep on the member row
//     (member.walletCap), or null when the saved one still stands: it is for
//     this corp, under an hour old, and the corp's ladders, the member's career
//     and its skill levels are what they were (stamp). Also null while nothing
//     can be priced. PENDING while the market has not answered: nothing is
//     saved, the saved figure stays.
//   update(characterID)  refresh on the stored member, saved only when it
//     changed. A pending one is tried again RETRY_MS later, RETRIES times (then
//     at its next ship review), RETRY_BATCH members at a time. Never throws.
//
// The scan is heavy (a price per rung, a fit check per rung tried), so rungs
// are tried dearest first (the first that flies ends it), a rung's price is
// kept PRICE_KEEP_MS for every member of the corp (this instance owns it: at
// most PRICES_KEPT entries, cleared whole when full), and only the member's
// ship review (playerCorpMemberShips reviewShip) and a career change work one
// out. No view and no payment does: they read the saved figure.
//
//   savedWalletCap(member)  the figure a pay path and the window read: the
//     saved one for the corp the member is in now, or null. No work, any age.
//   atWalletCap(balance, saved)  the balance is at or over the cap (debt does
//     not lower it).
//
// The pay gate (createWalletCapGate): every path that pays a member from the
// corp asks it once, before its corp debit, and saves the answer on its own
// record, so a restart or a retry never asks again and never flips it.
//   check(characterID, corporationID) -> decision
//     { pay: true,  why: "under" | "nocap" | "unread", cap, balance, atMs }
//     { pay: false, why: "cap" | "left", cap, balance, atMs }
//   under   the balance before the payment is under the cap: paid in full,
//           even when this payment takes it over.
//   cap     at or over it: nothing moves (a member that owes the corp is not
//           paid either, so nothing repays its debt), goods stay corp stock.
//   nocap   no saved cap for the corp the member is in: paid (fail open),
//           logged once per member and hour. A payment is never lost to a
//           missing figure.
//   unread  the member row or the wallet could not be read: paid, logged likewise.
//   left    no active member row in the paying corp: real players and My Crew
//           pilots have none, and a member that left is not paid by its old
//           corp. Paths that pay players too (op shares) hold only on "cap".
//   A hold writes no member log line: the path's record keeps the decision,
//   and the member page shows "At cap: pay held" from the saved figure.

const { createHash } = require("node:crypto");

const CAP_FACTOR = 2;
const REFRESH_MS = 60 * 60 * 1000;
const PRICE_KEEP_MS = 15 * 60 * 1000;
const PRICES_KEPT = 2000;
// An unread rung is not looked at again for this long, whoever asks.
const UNREAD_KEEP_MS = 30 * 1000;
const RETRY_MS = 60 * 1000;
const RETRIES = 5;
const RETRY_BATCH = 5;
const RETRY_GAP_MS = 1000;
const LOG_EVERY_MS = 60 * 60 * 1000;
// The once-an-hour log marks, per member: cleared whole when full.
const LOGGED_KEPT = 5000;
const PENDING = Object.freeze({ pending: true });
// The words a kept SRP claim shows (short: the window's SRP card shows it beside the claim's age).
const KEPT_AT_CAP = "kept: wallet at cap";
const KEPT_LEFT = "kept: member left";

function toPositiveInt(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : 0;
}

const roundIsk = (value) => Math.round((Number(value) || 0) * 100) / 100;

function savedWalletCap(member) {
  const saved = member && member.walletCap;
  if (!saved || !(Number(saved.cap) > 0) || toPositiveInt(saved.corporationID) !== toPositiveInt(member.corporationID)) return null;
  return {
    cap: Number(saved.cap),
    rungKey: saved.rungKey || null,
    rungLabel: saved.rungLabel || null,
    hullName: saved.hullName || null,
    isk: Number(saved.isk) || 0,
    atMs: Number(saved.atMs) || 0,
  };
}

function atWalletCap(balance, saved) {
  return Boolean(saved) && Number(saved.cap) > 0 && Number(balance) >= Number(saved.cap);
}

// The words a held decision's record keeps (null for one that pays).
const keptNote = (decision) => (!decision || decision.pay !== false ? null : decision.why === "left" ? KEPT_LEFT : KEPT_AT_CAP);

// Logs at most once per key and LOG_EVERY_MS; the marks are bounded.
function onceAnHour(log) {
  const loggedAt = new Map();
  return (key, nowMs, message) => {
    const last = loggedAt.get(key);
    if (last !== undefined && nowMs >= last && nowMs - last < LOG_EVERY_MS) return;
    if (loggedAt.size >= LOGGED_KEPT) loggedAt.clear();
    loggedAt.set(key, nowMs);
    if (log) log.warn(`[walletCap] ${message}`);
  };
}

// deps:
//   rungsOf(member, skills) -> { rungs: every rung it could be issued, ladder: its own ladder's } (usable fits only)
//   flies(member, skills, rung) -> its skills fly the fit and it goes online
//   estimate(member, rung) -> ISK of the rung as a new ship; priced() -> whether anything can be priced yet
//   read(member, rung) -> false while the market has not answered for something in that price
//   load(characterID), save(member), setTimer(fn, ms), now()  for update
//   projectSkills(member, nowMs), levelOf(skills, typeID), ladderKey(corporationID) -> changes with the corp's ladders
function createWalletCaps(deps = {}) {
  const { rungsOf, flies, estimate, projectSkills } = deps;
  for (const [name, value] of Object.entries({ rungsOf, flies, estimate, projectSkills })) {
    if (typeof value !== "function") throw new TypeError(`createWalletCaps requires ${name}`);
  }
  const priced = typeof deps.priced === "function" ? deps.priced : () => true;
  const read = typeof deps.read === "function" ? deps.read : () => true;
  const { load, save, setTimer } = deps;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const levelOf = typeof deps.levelOf === "function" ? deps.levelOf : null;
  const ladderKey = typeof deps.ladderKey === "function" ? deps.ladderKey : () => "";
  const log = deps.log || null;
  const logOnce = onceAnHour(log);
  // characterID -> { atMs: when to try again, tries }; only members whose market reads were pending.
  const retries = new Map();
  let armed = false;
  const prices = new Map();

  // A rung's kit price in the member's corp, { isk, read }, kept a while: the same for every member.
  function priceOf(member, rung, key, nowMs) {
    const at = `${toPositiveInt(member.corporationID)}:${key}:${rung.rungID}:${rung.hullTypeID}`;
    const kept = prices.get(at);
    if (kept && nowMs >= kept.atMs && nowMs - kept.atMs < (kept.read ? PRICE_KEEP_MS : UNREAD_KEEP_MS)) return kept;
    const answered = read(member, rung) !== false;
    const entry = { isk: answered ? roundIsk(Math.max(0, Number(estimate(member, rung)) || 0)) : 0, read: answered, atMs: nowMs };
    if (!answered || entry.isk > 0) {
      if (prices.size >= PRICES_KEPT) prices.clear();
      prices.set(at, entry);
    }
    return entry;
  }

  // The rung that sets the cap: { rung, isk } | null | PENDING.
  function settingRung(member, skills, nowMs) {
    const { rungs, ladder } = rungsOf(member, skills);
    const key = ladderKey(toPositiveInt(member.corporationID));
    // Every rung is priced (so every missing read starts), and one unread leaves the dearest unknown.
    const priceList = (list) => list.map((rung) => ({ rung, ...priceOf(member, rung, key, nowMs) }));
    const dearest = priceList(rungs);
    if (dearest.some((entry) => !entry.read)) return PENDING;
    dearest.sort((a, b) => b.isk - a.isk || Number(b.rung.index) - Number(a.rung.index));
    const best = dearest.find((entry) => flies(member, skills, entry.rung));
    if (best) return best.isk > 0 ? best : null;
    return priceList(ladder).filter((entry) => entry.isk > 0)
      .sort((a, b) => a.isk - b.isk || Number(a.rung.index) - Number(b.rung.index))[0] || null;
  }

  function noCap(member, nowMs, why) {
    const characterID = toPositiveInt(member.characterID);
    logOnce(characterID, nowMs, `no wallet cap for member ${characterID} of corp ${toPositiveInt(member.corporationID)}: ${why}`);
  }

  function compute(member, skills, nowMs) {
    try {
      const found = settingRung(member, skills, nowMs);
      if (found === PENDING) {
        noCap(member, nowMs, "market prices not read yet");
        return PENDING;
      }
      if (!found) {
        noCap(member, nowMs, "no ladder rung with a price");
        return null;
      }
      return {
        cap: roundIsk(found.isk * CAP_FACTOR),
        rungKey: found.rung.rungID,
        rungLabel: found.rung.label || null,
        hullName: found.rung.hullName || null,
        isk: found.isk,
        atMs: nowMs,
      };
    } catch (error) {
      noCap(member, nowMs, error.message);
      return null;
    }
  }

  function walletCap(member, corporationID, nowMs = now()) {
    if (!member || !toPositiveInt(corporationID) || !priced()) return null;
    const there = { ...member, corporationID: toPositiveInt(corporationID) };
    const record = compute(there, projectSkills(there, nowMs), nowMs);
    return record === PENDING ? null : record;
  }

  // What the saved figure was worked out from, besides the corp and the hour.
  function stampOf(member, skills) {
    const levels = Object.keys(skills || {}).sort()
      .map((typeID) => `${typeID}:${levelOf ? levelOf(skills, Number(typeID)) : JSON.stringify(skills[typeID])}`);
    return createHash("sha1")
      .update([member.careerRole, member.subOccupation || "", ladderKey(toPositiveInt(member.corporationID)), levels.join(",")].join("|"))
      .digest("hex").slice(0, 16);
  }

  // characterID -> when a scan last found the saved figure unchanged (it is not
  // written again for that): the hour runs from the later of this and the
  // saved atMs. Owned here, derived only, at most LOGGED_KEPT entries (cleared
  // whole when full); a restart forgets it and costs one scan per member.
  const checkedAt = new Map();

  function refresh(member, nowMs = now()) {
    const corporationID = toPositiveInt(member && member.corporationID);
    if (!corporationID || !priced()) return null;
    const characterID = toPositiveInt(member.characterID);
    const skills = projectSkills(member, nowMs);
    const stamp = stampOf(member, skills);
    const saved = member.walletCap;
    const same = Boolean(saved) && toPositiveInt(saved.corporationID) === corporationID && saved.stamp === stamp;
    const lastMs = Math.max(Number(saved && saved.atMs) || 0, checkedAt.get(characterID) || 0);
    if (same && nowMs >= lastMs && nowMs - lastMs < REFRESH_MS) return null;
    const record = compute(member, skills, nowMs);
    if (record === PENDING) return PENDING;
    const next = { cap: null, ...record, corporationID, stamp, atMs: nowMs };
    // Written only when the figure changes: an unchanged one keeps its row.
    if (same && (Number(saved.cap) || null) === (Number(next.cap) || null) && (saved.rungKey || null) === (next.rungKey || null)
      && roundIsk(saved.isk) === roundIsk(next.isk)) {
      if (checkedAt.size >= LOGGED_KEPT) checkedAt.clear();
      checkedAt.set(characterID, nowMs);
      return null;
    }
    checkedAt.delete(characterID);
    return next;
  }

  function armRetry() {
    if (armed || !retries.size || typeof setTimer !== "function") return;
    armed = true;
    const next = Math.min(...[...retries.values()].map((entry) => entry.atMs));
    setTimer(() => {
      armed = false;
      const nowMs = now();
      for (const [characterID] of [...retries].filter(([, entry]) => entry.atMs <= nowMs).slice(0, RETRY_BATCH)) update(characterID);
      armRetry();
    }, Math.max(RETRY_GAP_MS, next - now()));
  }

  function retryLater(characterID) {
    const tries = (retries.get(characterID) || { tries: 0 }).tries;
    if (tries >= RETRIES) retries.delete(characterID);
    else retries.set(characterID, { atMs: now() + RETRY_MS, tries: tries + 1 });
    armRetry();
  }

  function update(characterIDArg) {
    const characterID = toPositiveInt(characterIDArg);
    try {
      const member = load(characterID);
      const record = member && member.state === "active" ? refresh(member, now()) : null;
      if (record === PENDING) {
        retryLater(characterID);
        return;
      }
      retries.delete(characterID);
      if (record) save({ ...member, walletCap: record });
    } catch (error) {
      retries.delete(characterID);
      if (log) log.warn(`[walletCap] wallet cap of ${characterID} not refreshed: ${error.message}`);
    }
  }

  return Object.freeze({ refresh, update, walletCap });
}

// memberOf(characterID) -> member row | null (read in place: store.viewMember;
// null only when there is no row, a failed read throws: "unread", paid),
// balanceOf(characterID) -> ISK (wallets.peekBalance; throws when unreadable), now?, log?.
function createWalletCapGate(deps = {}) {
  const { memberOf, balanceOf } = deps;
  if (typeof memberOf !== "function") throw new TypeError("createWalletCapGate requires memberOf");
  if (typeof balanceOf !== "function") throw new TypeError("createWalletCapGate requires balanceOf");
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const logOnce = onceAnHour(deps.log || null);

  function check(characterIDArg, corporationIDArg) {
    const characterID = toPositiveInt(characterIDArg);
    const corporationID = toPositiveInt(corporationIDArg);
    const atMs = now();
    let member;
    try {
      member = memberOf(characterID);
    } catch (error) {
      logOnce(characterID, atMs, `member ${characterID} unreadable (${error.message}): corp ${corporationID} pays it`);
      return { pay: true, why: "unread", cap: null, balance: null, atMs };
    }
    if (!member || member.state !== "active" || toPositiveInt(member.corporationID) !== corporationID) {
      return { pay: false, why: "left", cap: null, balance: null, atMs };
    }
    const saved = savedWalletCap(member);
    if (!saved) {
      logOnce(characterID, atMs, `no wallet cap for member ${characterID} of corp ${corporationID}: paid`);
      return { pay: true, why: "nocap", cap: null, balance: null, atMs };
    }
    let balance;
    try {
      balance = Number(balanceOf(characterID));
      if (!Number.isFinite(balance)) throw new Error("no balance");
    } catch (error) {
      logOnce(characterID, atMs, `wallet of member ${characterID} unreadable (${error.message}): corp ${corporationID} pays it`);
      return { pay: true, why: "unread", cap: saved.cap, balance: null, atMs };
    }
    balance = roundIsk(balance);
    if (atWalletCap(balance, saved)) return { pay: false, why: "cap", cap: saved.cap, balance, atMs };
    return { pay: true, why: "under", cap: saved.cap, balance, atMs };
  }

  return Object.freeze({ check });
}

// The running gate and what a live check sets (wiring.js), for the dev eval.
let active = null;
const setActivePayGate = (value) => {
  active = value || null;
};
const getActivePayGate = () => active;
// The pay paths built later (wages, the reprocessor), added to what a live check reads.
const addActivePayPaths = (paths) => {
  active = { ...(active || {}), ...(paths || {}) };
};

module.exports = {
  addActivePayPaths,
  CAP_FACTOR,
  KEPT_AT_CAP,
  KEPT_LEFT,
  PRICE_KEEP_MS,
  REFRESH_MS,
  RETRIES,
  RETRY_BATCH,
  RETRY_MS,
  UNREAD_KEEP_MS,
  atWalletCap,
  createWalletCapGate,
  createWalletCaps,
  getActivePayGate,
  keptNote,
  savedWalletCap,
  setActivePayGate,
};
