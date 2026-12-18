"use strict";

// b26 P3: the faction-money side of shortage-delivery missions. Built by the living economy
// runtime (getLuMissionEconomy) over its own state, so every change rides the faction account's
// existing durable checkpoint (the procurement row, written with each economy save).
//
// Money rules, the exchange's own (treasury.js): whole cents; moving cash into escrow and back
// changes neither side of the treasury ledger; what the faction pays a seller is a payment.
//   offer     cash -> escrow (reward + bonus), row saved on the account beside the cash
//   complete  stock mints the reward to the pilot; here the faction pays the same gross amount:
//             notePayment(paid), escrow -= reserved, unpaid bonus back to cash. Net ISK: zero.
//             The delivered goods are credited to the faction's station stock (token = key).
//   otherwise escrow -> cash (decline, quit, expiry, withdrawal)
// Replays are no-ops: a finished key stays in a small done map for a day.

const treasury = require("../factionMarkets/treasury");
const { isPending } = require("../persistencePending");

const DONE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DONE_PER_ACCOUNT = 200;
const MAX_OWED_ATTEMPTS = 20;
// Freight job states that still carry cargo towards a station (livingFactionLogistics ACTIVE).
const ACTIVE_JOB_STATES = new Set(["planet_trip", "reserving", "in_transit", "delivery_pending", "return_pending",
  "returned_held", "return_release_pending"]);

const cents = (isk) => treasury.cents(isk);
const isk = (value) => value / 100;

function createEconomyPort({ accounts, accountFor, creditStock, commit, requirements = () => [], jobs = () => ({}),
  available = () => 0, employerOf = () => null, priceOf = () => 0, nowMs = () => Date.now() }) {
  function rowsOf(account) {
    return account && account.luMissions && typeof account.luMissions === "object" ? account.luMissions : null;
  }

  // The account behind a row: its corporation's, else (a row naming an NPC agent corporation, as the test
  // lever's does, or a late reservation) the faction's own account.
  function accountForRow(corporationID, factionID) {
    return accountFor(corporationID) ||
      accounts().find((candidate) => Number(candidate && candidate.factionID) === Number(factionID)) || null;
  }

  function spendableCents(corporationID, factionID) {
    const account = accountForRow(corporationID, factionID);
    if (!account) return 0;
    return Math.max(0, treasury.spendable(account, null));
  }

  function findRow(key) {
    for (const account of accounts()) {
      const rows = rowsOf(account);
      if (rows && rows[key]) return { account, row: rows[key] };
    }
    return null;
  }

  function isDone(account, key) {
    return Boolean(account && account.luMissionsDone && account.luMissionsDone[key]);
  }

  function markDone(account, key, outcome, paidCents, at) {
    const done = account.luMissionsDone ||= {};
    done[key] = { at, outcome, paidCents };
    for (const [doneKey, entry] of Object.entries(done)) {
      if (!(at - Number(entry && entry.at) < DONE_TTL_MS)) delete done[doneKey];
    }
    const keys = Object.keys(done);
    for (let index = 0; index < keys.length - MAX_DONE_PER_ACCOUNT; index += 1) delete done[keys[index]];
  }

  // Move reward + bonus from cash to escrow and save the row with it. Refuses when spendable
  // cash (cash minus the treasury's emergency budget) cannot cover it.
  function reserve(row) {
    const account = accountForRow(row.corporationID, row.factionID);
    if (!account) return { success: false, errorMsg: "LU_MISSION_NO_ACCOUNT" };
    const rows = account.luMissions ||= {};
    if (rows[row.key] || isDone(account, row.key)) return { success: true, replayed: true };
    const reservedCents = row.rewardCents + row.bonusCents;
    if (!(reservedCents > 0)) return { success: false, errorMsg: "LU_MISSION_AMOUNT_INVALID" };
    if (spendableCents(row.corporationID, row.factionID) < reservedCents) return { success: false, errorMsg: "FACTION_CASH_UNAVAILABLE" };
    account.cashISK = isk(cents(account.cashISK) - reservedCents);
    account.escrowISK = isk(cents(account.escrowISK) + reservedCents);
    rows[row.key] = { ...row, reservedCents, status: "offered" };
    commit();
    return { success: true };
  }

  function update(key, patch) {
    const found = findRow(key);
    if (!found) return null;
    Object.assign(found.row, patch);
    commit();
    return found.row;
  }

  // The pilot was paid `paidCents` gross by the stock reward (reward, plus the bonus if earned).
  function settle(key, { paidCents, at = nowMs() }) {
    const found = findRow(key);
    if (!found) return { success: true, replayed: true };
    const { account, row } = found;
    const paid = Math.min(row.reservedCents, Math.max(0, Math.round(paidCents)));
    if (account.ledger) treasury.notePayment(account, paid, at);
    account.escrowISK = isk(cents(account.escrowISK) - row.reservedCents);
    account.cashISK = isk(cents(account.cashISK) + (row.reservedCents - paid));
    delete account.luMissions[key];
    markDone(account, key, "settled", paid, at);
    // The money is settled whatever happens to the stock credit; a refused credit is reported.
    let stock = null;
    let stockError = null;
    let stockPending = false;
    const credit = { corporationID: row.corporationID, factionID: row.factionID, stationID: row.stationID, typeID: row.typeID,
      quantity: row.quantity, token: `lu-mission:${key}` };
    try {
      stock = creditStock({ ...credit, nowMs: at });
    } catch (error) {
      // b31 P3b F1 (R18): a pending fence is NOT a failure and the mission row is already gone, so the credit would be lost.
      // The intent stays on the account (same commit) and retryOwedStock replays it under the same token (idempotent).
      if (isPending(error)) {
        stockPending = true;
        (account.luMissionStockOwed ||= {})[key] = { ...credit, attempts: 0 };
      } else stockError = error.message;
    }
    commit();
    return { success: true, row, paidCents: paid, refundedCents: row.reservedCents - paid, stock, stockError, stockPending };
  }

  // Replays the stock credits whose fence was pending at settlement. Pending again = keep; a real failure is counted per
  // entry and given up after MAX_OWED_ATTEMPTS (reported once, as the old swallowed error was).
  function retryOwedStock(at = nowMs()) {
    const out = { credited: 0, pending: 0, failed: [] };
    let changed = false;
    for (const account of accounts()) {
      const owed = account && account.luMissionStockOwed;
      if (!owed) continue;
      for (const [key, entry] of Object.entries(owed)) {
        try {
          const { attempts, ...credit } = entry;
          creditStock({ ...credit, nowMs: at });
          delete owed[key]; out.credited += 1; changed = true;
        } catch (error) {
          if (isPending(error)) { out.pending += 1; continue; }
          entry.attempts = Number(entry.attempts || 0) + 1; changed = true;
          if (entry.attempts >= MAX_OWED_ATTEMPTS) { delete owed[key]; out.failed.push({ key, error: error.message }); }
        }
      }
      if (!Object.keys(owed).length) delete account.luMissionStockOwed;
    }
    if (changed) commit();
    return out;
  }

  function release(key, { outcome = "released", at = nowMs() } = {}) {
    const found = findRow(key);
    if (!found) return { success: true, replayed: true };
    const { account, row } = found;
    account.escrowISK = isk(cents(account.escrowISK) - row.reservedCents);
    account.cashISK = isk(cents(account.cashISK) + row.reservedCents);
    delete account.luMissions[key];
    markDone(account, key, outcome, 0, at);
    commit();
    return { success: true, row };
  }

  // What empire faction stations are short of now: pending replacement-demand requirements (hulls,
  // fittings and their production inputs) summed per faction:station:type, minus what the faction
  // already holds there and what its haulers are bringing. One pass over the pending demands and the
  // active freight jobs; no pilot walk. Pirate employers and goods without a price are left out.
  function listShortages() {
    const needs = new Map();
    for (const row of requirements()) {
      const employer = employerOf(row.corporationID);
      const quantity = Math.max(0, Math.floor(Number(row.remainingQuantity ?? row.requiredQuantity ?? 0)));
      if (!employer || employer.pirate || !(quantity > 0) || !(Number(row.stationID) > 0)) continue;
      const key = `${employer.factionID}:${Number(row.stationID)}:${Number(row.typeID)}`;
      const entry = needs.get(key) || { key, factionID: employer.factionID, corporationID: Number(row.corporationID),
        stationID: Number(row.stationID), typeID: Number(row.typeID), required: 0, netted: 0 };
      // A mining-refit row arrives already net of stock (stockAlreadyNetted); stock is not taken off it again.
      if (row.stockAlreadyNetted) entry.netted += quantity;
      else entry.required += quantity;
      needs.set(key, entry);
    }
    if (!needs.size) return [];
    const inbound = new Map();
    for (const job of Object.values(jobs() || {})) {
      if (!job || !job.factionLogistics || !ACTIVE_JOB_STATES.has(job.status)) continue;
      const key = `${job.factionID}:${Number(job.destinationStationID)}:${Number(job.typeID)}`;
      if (needs.has(key)) inbound.set(key, (inbound.get(key) || 0) + Number(job.quantity || 0));
    }
    const out = [];
    for (const entry of needs.values()) {
      const priceISK = Number(priceOf(entry.typeID) || 0);
      if (!(priceISK > 0)) continue;
      const needed = Math.max(0, entry.required - Number(available(entry.factionID, entry.typeID, entry.stationID) || 0)) + entry.netted -
        (inbound.get(entry.key) || 0);
      if (needed > 0) out.push({ ...entry, needed: Math.floor(needed), priceISK });
    }
    return out;
  }

  // b27 P4: the routes LU faction freight is running now: one pass over the active freight jobs,
  // source -> destination and the good, empire employers and priced goods only.
  function listFreightRoutes() {
    const routes = new Map();
    for (const job of Object.values(jobs() || {})) {
      if (!job || !job.factionLogistics || !ACTIVE_JOB_STATES.has(job.status)) continue;
      const sourceStationID = Number(job.sourceStationID) || 0;
      const destinationStationID = Number(job.destinationStationID) || 0;
      if (!sourceStationID || !destinationStationID || sourceStationID === destinationStationID) continue;
      const employer = employerOf(job.corporationID);
      if (!employer || employer.pirate) continue;
      const priceISK = Number(priceOf(job.typeID) || 0);
      if (!(priceISK > 0)) continue;
      const key = `${sourceStationID}:${destinationStationID}:${Number(job.typeID)}`;
      const route = routes.get(key) || { key, factionID: Number(employer.factionID), sourceStationID, destinationStationID,
        typeID: Number(job.typeID), quantity: 0, priceISK };
      route.quantity += Number(job.quantity || 0);
      routes.set(key, route);
    }
    return [...routes.values()];
  }

  // Review advisory B: escrowISK is shared with procurement and the exchange; LU reservations must
  // never exceed it. Returns the first account where they do.
  function escrowCheck() {
    for (const account of accounts()) {
      const rows = rowsOf(account);
      if (!rows) continue;
      const reserved = Object.values(rows).reduce((sum, row) => sum + Number(row.reservedCents || 0), 0);
      if (reserved > cents(account.escrowISK)) {
        return { mismatch: true, factionID: account.factionID, reservedISK: isk(reserved), escrowISK: Number(account.escrowISK || 0) };
      }
    }
    return { mismatch: false };
  }

  function listRows() {
    const out = [];
    for (const account of accounts()) {
      const rows = rowsOf(account);
      if (rows) out.push(...Object.values(rows));
    }
    return out;
  }

  return { spendableCents, reserve, update, settle, retryOwedStock, release, listRows, listShortages, listFreightRoutes, escrowCheck, priceOf, findRow: (key) => findRow(key)?.row || null };
}

module.exports = { DONE_TTL_MS, MAX_DONE_PER_ACCOUNT, createEconomyPort };
