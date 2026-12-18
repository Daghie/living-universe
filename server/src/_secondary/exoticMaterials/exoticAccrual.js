"use strict";

// Station accrual of exotic materials (#262 X1/X2/X4).
//
// Each faction lane (datacores, decryptors, own pirate ingredient, relic loot)
// keeps ONE durable source row: its authorized source base, online-time
// cursor, fractional progress, lot serial and lifetime totals. A review turns
// online time into whole units, credits them as one finite lot at that base,
// and moves the row forward in the same faction-resources transaction. The
// lot token is `exotic:<factionID>:<lane>:<serial>`, so a replayed review
// either finds the committed row (new serial) or the committed credit (same
// token, same items: replayed, no second credit). A token reused with
// different contents is quarantined, never re-rolled under a new ID.
//
// Nothing here moves stock between stations: other factories receive exotic
// stock only through the existing freight haulers and their custody receipts.
//
// Bounded work: one review per lane per five ONLINE minutes, nine factions by
// four lanes, each a handful of point reads. Online time is the faction usage
// clock, which counts no offline time and at most a minute per pulse.

const policy = require("./exoticPolicy");
const { LANES } = require("./exoticCatalog");
const { chooseBills } = require("./groundedResearch");
const salePile = require("./datacoreSalePile");

const LANE_ORDER = Object.freeze([LANES.DATACORE, LANES.DECRYPTOR, LANES.OWN_INGREDIENT, LANES.RELIC_LOOT]);

function laneTypes(catalog, lane, factionID) {
  if (lane === LANES.DATACORE) return catalog.datacores.map(row => row.typeID);
  if (lane === LANES.DECRYPTOR) return catalog.decryptors.map(row => row.typeID);
  if (lane === LANES.RELIC_LOOT) return catalog.relicLoot.map(row => row.typeID);
  const pirate = catalog.pirate(factionID);
  return pirate?.ingredientTypeID ? [pirate.ingredientTypeID] : [];
}

// pool:        faction resources (available, transaction, credit, read/writeExoticSource)
// catalog:     createExoticCatalog() result
// factions():  [{ factionID, pirate }]
// roster(id):  assigned pilots of a faction
// demand(id, lane): { weights: Map(typeID -> weight), lotFloor }
// sourceBase(id):   { stationID, corporationID } | null   (authorized now)
// employerAt(id, stationID): corporationID authorized at that base, or 0
// ordinary(id, stationID): optional datacore supply view (researchBills.js
//   createDatacoreSupply().get). With it, ordinary sharing completes the
//   faction's usable invention bills one at a time instead of following the
//   consumer weights; without it the weighted mix below is unchanged.
//   datacoreMultiplier(): the configured datacore supply multiplier (livingEconomyDatacoreSupplyMultiplier), read at
//   each review; a missing or invalid value means the policy default.
//   salePileDays(): the configured sale pile days (livingEconomyDatacoreSalePileDays); invalid means the default 7.
//   listed(factionID, typeID, stationID): pile units sitting in open asks (reserved, out of `available`); 0 without it.
//   accrualSpeed(): b24 TEST-ONLY datacore speed-up (EVEJS_LIVING_ECONOMY_DATACORE_ACCRUAL_TEST_MULTIPLIER via
//   exoticPolicy.datacoreAccrualTestMultiplier). Multiplies only the datacore lane's accrual (the rate handed to
//   policy.advance); caps, the sale pile cap and the reported rate stay real. 1 = the real accrual.
function createExoticAccrual({ pool, catalog, factions, roster, demand, sourceBase, employerAt, priority, ordinary,
  datacoreMultiplier = () => undefined, salePileDays = () => undefined, listed = () => 0, accrualSpeed = () => 1,
  onFailure = () => {} }) {
  const status = new Map();
  const sourceID = (factionID, lane) => `${factionID}:${lane}`;

  function note(factionID, lane, fields) {
    const id = sourceID(factionID, lane);
    status.set(id, { ...(status.get(id) || {}), factionID, lane, ...fields });
  }

  function reviewLane(faction, lane, onlineMs, nowMs) {
    const { factionID, pirate } = faction;
    const id = sourceID(factionID, lane);
    const row = pool.readExoticSource(id);
    if (!row) {
      // A new clock starts empty at cutover: no retrospective allocation.
      pool.writeExoticSource(id, { policyVersion: policy.POLICY_VERSION, factionID, lane,
        stationID: 0, corporationID: 0, onlineCursorMs: onlineMs, progress: 0, serial: 0,
        generated: 0, discarded: 0, createdAtMs: nowMs, updatedAtMs: nowMs, lastReason: "STARTED" });
      note(factionID, lane, { reason: "STARTED" });
      return { units: 0 };
    }
    if (row.quarantinedToken) {
      note(factionID, lane, { reason: "QUARANTINED", token: row.quarantinedToken });
      return { units: 0 };
    }
    const elapsed = onlineMs - Number(row.onlineCursorMs || 0);
    if (elapsed < 0) {
      // A restored store rolled the clock back. Re-baseline; never pay the gap.
      pool.writeExoticSource(id, { ...row, onlineCursorMs: onlineMs, progress: 0, updatedAtMs: nowMs,
        lastReason: "CLOCK_REBASED" });
      note(factionID, lane, { reason: "CLOCK_REBASED" });
      return { units: 0 };
    }
    if (elapsed < policy.REVIEW_INTERVAL_MS) return { units: 0, waiting: true };

    const pilots = Number(roster(factionID)) || 0;
    const wanted = demand(factionID, lane) || { weights: new Map(), lotFloor: 1 };
    const types = laneTypes(catalog, lane, factionID);
    const weights = new Map([...wanted.weights].filter(([typeID, weight]) => types.includes(Number(typeID)) && weight > 0));
    const held = new Map(types.map(typeID => [typeID, Number(pool.available(factionID, typeID)) || 0]));
    const heldTotal = [...held.values()].reduce((sum, value) => sum + value, 0);
    const rate = policy.dailyRate(lane, { pilots, pirate, datacoreMultiplier: datacoreMultiplier() });
    const cap = policy.laneCap(lane, { pilots, pirate, lotFloor: wanted.lotFloor, datacoreMultiplier: datacoreMultiplier() });

    // The source base is chosen once and kept; moving a future source never
    // moves stock. It must still be authorized at the moment of credit.
    let stationID = Number(row.stationID) || 0;
    let corporationID = stationID ? Number(employerAt(factionID, stationID)) || 0 : 0;
    let previousStationID = Number(row.previousStationID) || 0;
    if (!corporationID) {
      // No base yet, or the kept one lost its authorization: select the future
      // source again. Stock already credited at the old base stays there.
      const base = sourceBase(factionID);
      if (stationID && Number(base?.stationID) !== stationID) previousStationID = stationID;
      stationID = Number(base?.stationID) || 0;
      corporationID = Number(base?.corporationID) || 0;
    }
    // b22 C3 3b: the datacore SALE PILE. A base move leaves the old station's pile with its stock there; every pile entry
    // is clamped to the stock really there (available plus units in open asks). Pile units in open asks are out of
    // `available`, but still count toward the lane cap.
    let saleHeld = row.saleHeld || {}, saleHeldOld = row.saleHeldOld || {}, listedPile = 0;
    if (lane === LANES.DATACORE && (Object.keys(saleHeld).length || Object.keys(saleHeldOld).length)) {
      const oldStation = Number(row.stationID) || 0;
      if (oldStation > 0 && stationID !== oldStation && Object.keys(saleHeld).length) {
        saleHeldOld = { ...saleHeldOld, [oldStation]: { ...(saleHeldOld[oldStation] || {}), ...saleHeld } };
        saleHeld = {};
      }
      const clampBucket = (station, bucket) => {
        const result = {};
        for (const [typeID, units] of Object.entries(bucket)) {
          const onHand = Number(pool.available(factionID, Number(typeID), station)) || 0;
          const kept = Math.min(Math.floor(Number(units) || 0), onHand + (Number(listed(factionID, Number(typeID), station)) || 0));
          if (kept > 0) { result[typeID] = kept; listedPile += Math.max(0, kept - onHand); }
        }
        return result;
      };
      saleHeld = clampBucket(stationID || oldStation, saleHeld);
      const clampedOld = {};
      for (const [station, bucket] of Object.entries(saleHeldOld)) {
        const kept = clampBucket(Number(station), bucket);
        if (Object.keys(kept).length) clampedOld[station] = kept;
      }
      saleHeldOld = clampedOld;
    }
    const pileHeldNow = salePile.pileTotal({ saleHeld, saleHeldOld });
    const priorityView = lane === LANES.DATACORE && priority ? priority(factionID, stationID) : null;
    const bills = (priorityView?.bills || []).filter(bill => bill.datacores?.length &&
      bill.datacores.every(core => types.includes(Number(core.typeID)) && Number(core.quantity) > 0));
    const priorityHeld = priorityView?.held || new Map();
    const priorityFull = chooseBills(Infinity, bills, priorityHeld);
    const priorityDeficit = priorityFull.reduce((sum, item) => sum + item.quantity, 0);
    // #275, owner 18 Oct 2026: a faction never receives a datacore that none of
    // its usable bills needs. With the supply view, ordinary demand is the
    // missing fields of the bills its factories may start, after grounded bills.
    const supply = lane === LANES.DATACORE && ordinary ? ordinary(factionID, stationID) : null;
    const ordinaryDeficit = supply
      ? supply.choose(Infinity, bills, priorityFull).reduce((sum, item) => sum + item.quantity, 0) : 0;
    // Owner, 23 Oct 2026: when no attempt can use cores yet, bank the supply
    // in the existing progress field, untyped until a usable bill needs it.
    // Inventory plus bank stays within the same cap. Other lanes are unchanged.
    const ordinaryDemand = supply ? true : weights.size > 0;
    // Provisional owner detail: a grounded bill can finish at the aggregate cap,
    // using the same rate. Only its missing fields bypass the cap; ordinary
    // sharing and its bank retain the exact original cap.
    const laneHeld = heldTotal + listedPile;
    const room = ordinaryDemand ? Math.max(0, cap - laneHeld) : 0;
    const accrualCap = laneHeld + Math.max(room, priorityDeficit);
    const pileCap = lane === LANES.DATACORE && supply
      ? policy.salePileCap(rate, policy.resolveSalePileDays(salePileDays())) : 0;
    const pileRoom = Math.max(0, pileCap - pileHeldNow);
    let pileUnits = 0;
    let step = types.length === 0
      ? { units: 0, progress: 0, discarded: 0, reason: "TYPE_UNRESOLVED" }
      : policy.advance({ progress: row.progress, elapsedMs: elapsed,
        rate: lane === LANES.DATACORE ? rate * (Number(accrualSpeed()) || 1) : rate, cap: accrualCap, held: laneHeld,
        hasDemand: ordinaryDemand || priorityDeficit > 0 });
    if (supply && step.units > priorityDeficit + ordinaryDeficit) {
      // More whole units than every usable bill still lacks (a long review):
      // keep the excess as progress for the next bill rather than crediting a
      // field nobody needs. policy.advance bounds inventory plus this bank.
      // b22 C3 3b: the excess goes to the SALE PILE first (up to its room); only the rest is banked.
      const excess = step.units - (priorityDeficit + ordinaryDeficit);
      pileUnits = Math.min(excess, pileRoom);
      const banked = excess - pileUnits;
      if (banked > 0) {
        step = { ...step, units: step.units - banked, progress: step.progress + banked,
          ...(step.units === banked ? { reason: step.reason === "CAP_REACHED" ? "BANK_FULL" : "BANKING" } : {}) };
      }
    }
    if ((step.units > 0 || (supply && step.progress >= 1)) && !(stationID > 0 && corporationID > 0)) {
      step = { units: 0, progress: 0, discarded: step.units + step.progress, reason: "NO_AUTHORIZED_BASE" };
      pileUnits = 0;
    }
    const next = { ...row, policyVersion: policy.POLICY_VERSION, stationID, corporationID, previousStationID,
      onlineCursorMs: onlineMs, progress: step.progress,
      discarded: Number(row.discarded || 0) + step.discarded, updatedAtMs: nowMs, lastReason: step.reason,
      lastRatePerDay: rate, lastCap: cap, lastHeld: heldTotal, lastPilots: pilots,
      ...(lane === LANES.DATACORE ? { saleHeld, saleHeldOld, lastSalePileCap: pileCap } : {}) };
    if (lane !== LANES.DATACORE) { delete next.saleHeld; delete next.saleHeldOld; }
    note(factionID, lane, { reason: step.reason, ratePerDay: rate, cap, held: heldTotal, pilots, stationID,
      generated: next.generated, serial: next.serial,
      ...(lane === LANES.DATACORE ? { salePile: pileHeldNow, salePileCap: pileCap } : {}),
      ...(supply ? { usableBills: supply.bills.length, usableDeficit: ordinaryDeficit } : {}) });
    if (!(step.units > 0)) {
      pool.writeExoticSource(id, next);
      return { units: 0 };
    }
    const priorityItems = chooseBills(step.units, bills, priorityHeld);
    const priorityUnits = priorityItems.reduce((sum, item) => sum + item.quantity, 0);
    const afterPriority = new Map(held);
    for (const item of priorityItems) afterPriority.set(item.typeID, (afterPriority.get(item.typeID) || 0) + item.quantity);
    const quantities = new Map(priorityItems.map(item => [item.typeID, item.quantity]));
    const ordinaryItems = supply ? supply.choose(step.units - priorityUnits - pileUnits, bills, priorityItems)
      : policy.chooseTypes(step.units - priorityUnits, weights, afterPriority);
    for (const item of ordinaryItems) {
      quantities.set(item.typeID, (quantities.get(item.typeID) || 0) + item.quantity);
    }
    // The pile units: one split by the sale weights, balanced against what the pile already holds (per type).
    const pileItems = pileUnits > 0 ? policy.chooseTypes(pileUnits, policy.saleWeights(catalog.datacores),
      new Map(Object.entries(salePile.totalsByType({ saleHeld, saleHeldOld })).map(([t, n]) => [Number(t), n]))) : [];
    for (const item of pileItems) {
      quantities.set(item.typeID, (quantities.get(item.typeID) || 0) + item.quantity);
      saleHeld = { ...saleHeld, [item.typeID]: (Number(saleHeld[item.typeID]) || 0) + item.quantity };
    }
    const items = [...quantities].map(([typeID, quantity]) => ({ typeID, quantity })).sort((a, b) => a.typeID - b.typeID);
    const serial = Number(row.serial || 0) + 1;
    const token = `exotic:${factionID}:${lane}:${serial}`;
    try {
      pool.transaction(() => {
        pool.credit({ corporationID, stationID, token, items, nowMs,
          authority: "exotic-generation", reason: `Exotic ${lane} accrual ${policy.POLICY_VERSION}` });
        pool.writeExoticSource(id, { ...next, ...(lane === LANES.DATACORE ? { saleHeld } : {}), serial, generated: Number(row.generated || 0) + step.units,
          lastToken: token, lastItems: items, lastPriorityUnits: priorityUnits,
          priorityGenerated: Number(row.priorityGenerated || 0) + priorityUnits });
      });
    } catch (error) {
      // A fence failure after the writes were staged leaves the lot and the
      // row together in the store's cache; the next transaction fences them
      // first. Rewriting the row here would roll the serial back under a
      // credited token, so a staged lot is treated as committed.
      if (Number(pool.readExoticSource(id)?.serial || 0) >= serial) {
        // b31 P3b F5 (R19): a PENDING fence is a staged, owed save, not a failure: no note, no failure report; the lot is committed.
        if (require("../persistencePending").isPending(error)) return { units: step.units, token, items, stationID, pending: true };
        note(factionID, lane, { reason: "CREDIT_UNFENCED", error: String(error && error.message || error) });
        onFailure({ factionID, lane, token }, error);
        return { units: step.units, token, items, stationID, error };
      }
      // The lot did not commit. Advance the clock and discard the potential so
      // a refusal (base lost, store fault) never turns into a later lump.
      const quarantined = error && error.message === "FACTION_TOKEN_COLLISION";
      pool.writeExoticSource(id, { ...next, progress: 0,
        discarded: next.discarded + step.units, lastReason: quarantined ? "QUARANTINED" : "CREDIT_REFUSED",
        lastError: String(error && error.message || error),
        ...(quarantined ? { quarantinedToken: token } : {}) });
      note(factionID, lane, { reason: quarantined ? "QUARANTINED" : "CREDIT_REFUSED",
        error: String(error && error.message || error) });
      onFailure({ factionID, lane, token }, error);
      return { units: 0, error };
    }
    note(factionID, lane, { reason: "CREDITED", generated: Number(row.generated || 0) + step.units, serial,
      lastItems: items });
    return { units: step.units, token, items, stationID };
  }

  // One review over every faction lane. A failure stays with its lane.
  function review(onlineMs, nowMs) {
    const result = { lanes: 0, credited: 0, units: 0, failures: 0 };
    for (const faction of factions()) {
      for (const lane of LANE_ORDER) {
        result.lanes += 1;
        try {
          const outcome = reviewLane(faction, lane, onlineMs, nowMs);
          if (outcome.units > 0) { result.credited += 1; result.units += outcome.units; }
          if (outcome.error) result.failures += 1;
        } catch (error) {
          result.failures += 1;
          note(faction.factionID, lane, { reason: "REVIEW_FAILED", error: String(error && error.message || error) });
          onFailure({ factionID: faction.factionID, lane }, error);
        }
      }
    }
    return result;
  }

  return { review, status: () => [...status.values()].map(row => ({ ...row })) };
}

module.exports = { createExoticAccrual, laneTypes, LANE_ORDER };
