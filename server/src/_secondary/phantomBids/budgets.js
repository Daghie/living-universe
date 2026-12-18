"use strict";

// Phantom bids: the ISK ledger and the caps (plan section 0.5, owner ceiling 10B ISK/day).
//
// Four layers, each one alone bounds the tap:
//   per order    quantity from a value cap (set by the generator, enforced by the daemon row)
//   per station  a budget drawn at roll time; spent -> rows zeroed until the next roll
//   per player   playerDailyCapIsk per character per UTC day (rare lane: playerRareDailyCapIsk)
//   per world    worldDailyCapIsk per UTC day; reached -> every phantom row held until UTC midnight
// Rare loot (special-grade) is its own lane INSIDE the world ceiling: its own station budget, its own
// per-player cap and a world rare cap (rareDailyCapIsk), so one rare sale cannot be blocked by a small
// station budget and rare sales cannot eat the whole day.
//
// A sale first RESERVES (holds the ISK against all three counters immediately, so two sales racing
// through the async saga cannot both pass), then SETTLES with the units actually sold (the unused
// part is refunded) or RELEASES when the saga fails. The hold is persisted, so a crash can only
// over-count, never leave the tap open. A token settles once; a second settle is ignored.

const { emptyDaily } = require("./state");

const DAY_MS = 86_400_000;

function round2(value) {
  return Math.round(value * 100) / 100;
}

// Bid price after part of the row has sold: 1 - strength * share sold, never below the floor.
function decayedPrice({ rolledPrice, soldQuantity, initialQuantity, policy }) {
  const share = initialQuantity > 0 ? Math.min(1, Math.max(0, soldQuantity / initialQuantity)) : 1;
  const factor = Math.max(policy.decayFloor, 1 - policy.decayStrength * share);
  return Math.max(0.01, round2(rolledPrice * factor));
}

function top(map, limit, shape) {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]))
    .slice(0, limit)
    .map(([key, value]) => shape(Number(key), value));
}

function createBudgetLedger({ policy, state }) {
  const holds = new Map();
  let nextToken = 1;

  function ensureDay(nowMs) {
    const dayKey = Math.floor(nowMs / DAY_MS);
    let daily = state.getDaily();
    if (daily.dayKey !== dayKey) {
      const meta = state.getMeta();
      if (daily.dayKey > 0 || daily.worldPaid > 0) {
        meta.lastDay = { dayKey: daily.dayKey, worldPaid: daily.worldPaid, units: daily.units, sales: daily.sales,
          players: Object.keys(daily.playerPaid).length, refused: daily.refused };
        state.saveMeta();
      }
      state.resetDaily(dayKey);
      daily = state.getDaily();
    }
    return daily;
  }

  function refuse(daily, reason) {
    daily.refused[reason] = (daily.refused[reason] || 0) + 1;
    state.saveDaily();
    return { token: null, allowedQuantity: 0, refusal: reason };
  }

  function units(remaining, price) {
    return Math.max(0, Math.floor((remaining + 1e-6) / price));
  }

  function reserve({ characterID, stationID, typeID, price, quantity, nowMs, lane = "normal" }) {
    const rare = lane === "rare";
    const daily = ensureDay(nowMs);
    const record = state.getStation(stationID);
    const char = Math.trunc(Number(characterID));
    const unit = Number(price);
    const want = Number(quantity);
    if (!(char > 0) || !(unit > 0) || !Number.isInteger(want) || want <= 0 || !record) {
      return { token: null, allowedQuantity: 0, refusal: record ? "invalid" : "unknown_station" };
    }
    const worldLeft = policy.worldDailyCapIsk - daily.worldPaid;
    // Rare rows bypass the station ISK budget; instead a station sells at most N rare items-sales per cycle
    // and a player makes at most N rare sales per day.
    if (rare && (record.rareSales || 0) >= policy.rareSalesPerStationCycle) return refuse(daily, "rare_station_limit");
    if (rare && (daily.playerRareSales[char] || 0) >= policy.rareSalesPerPlayerDay) return refuse(daily, "rare_player_limit");
    const stationLeft = rare ? Infinity : (record.budgetIsk || 0) - (record.spentIsk || 0);
    const playerRare = daily.playerRarePaid[char] || 0;
    const playerLeft = rare
      ? policy.playerRareDailyCapIsk - playerRare
      : policy.playerDailyCapIsk - ((daily.playerPaid[char] || 0) - playerRare);
    const limits = [["world_ceiling", units(worldLeft, unit)], ["station_budget", units(stationLeft, unit)],
      ["player_cap", units(playerLeft, unit)]];
    if (rare) limits.splice(1, 0, ["rare_ceiling", units(policy.rareDailyCapIsk - daily.rarePaid, unit)]);
    let allowed = want, refusal = null;
    for (const [reason, cap] of limits) {
      if (cap < allowed) { allowed = cap; refusal = reason; }
    }
    if (allowed <= 0) return refuse(daily, refusal);
    const amount = round2(allowed * unit);
    daily.worldPaid = round2(daily.worldPaid + amount);
    daily.playerPaid[char] = round2((daily.playerPaid[char] || 0) + amount);
    daily.stationPaid[stationID] = round2((daily.stationPaid[stationID] || 0) + amount);
    if (rare) {
      daily.rarePaid = round2(daily.rarePaid + amount);
      daily.playerRarePaid[char] = round2((daily.playerRarePaid[char] || 0) + amount);
      daily.playerRareSales[char] = (daily.playerRareSales[char] || 0) + 1;
      record.rareSales = (record.rareSales || 0) + 1;
    } else {
      record.spentIsk = round2((record.spentIsk || 0) + amount);
    }
    if (refusal) daily.refused[refusal] = (daily.refused[refusal] || 0) + 1;
    state.saveDaily();
    state.saveStation(record);
    const token = `h${nextToken++}`;
    holds.set(token, { characterID: char, stationID: Number(stationID), typeID: Number(typeID), price: unit,
      quantity: allowed, dayKey: daily.dayKey, rare });
    return { token, allowedQuantity: allowed, refusal };
  }

  function unwind(hold, unusedQuantity) {
    const refund = round2(unusedQuantity * hold.price);
    if (refund <= 0) return;
    const fullyUnsold = unusedQuantity >= hold.quantity; // a rare sale that never happened gives its slot back
    const record = state.getStation(hold.stationID);
    if (record) {
      if (hold.rare) { if (fullyUnsold) record.rareSales = Math.max(0, (record.rareSales || 0) - 1); }
      else record.spentIsk = Math.max(0, round2((record.spentIsk || 0) - refund));
      state.saveStation(record);
    }
    const daily = state.getDaily();
    if (daily.dayKey === hold.dayKey) {
      if (hold.rare) {
        daily.rarePaid = Math.max(0, round2(daily.rarePaid - refund));
        daily.playerRarePaid[hold.characterID] = Math.max(0, round2((daily.playerRarePaid[hold.characterID] || 0) - refund));
        if (fullyUnsold) daily.playerRareSales[hold.characterID] = Math.max(0, (daily.playerRareSales[hold.characterID] || 0) - 1);
      }
      daily.worldPaid = Math.max(0, round2(daily.worldPaid - refund));
      daily.playerPaid[hold.characterID] = Math.max(0, round2((daily.playerPaid[hold.characterID] || 0) - refund));
      daily.stationPaid[hold.stationID] = Math.max(0, round2((daily.stationPaid[hold.stationID] || 0) - refund));
      state.saveDaily();
    }
  }

  function release(token) {
    const hold = holds.get(token);
    if (!hold) return false;
    holds.delete(token);
    unwind(hold, hold.quantity);
    return true;
  }

  function settle(token, soldQuantity, nowMs) {
    const hold = holds.get(token);
    if (!hold) return { settled: false, stationExhausted: false, worldExhausted: false };
    holds.delete(token);
    const sold = Math.min(hold.quantity, Math.max(0, Math.trunc(Number(soldQuantity) || 0)));
    unwind(hold, hold.quantity - sold);
    const daily = ensureDay(nowMs);
    if (sold > 0 && daily.dayKey === hold.dayKey) {
      const paid = round2(sold * hold.price);
      daily.units += sold;
      daily.sales += 1;
      daily.itemPaid[hold.typeID] = round2((daily.itemPaid[hold.typeID] || 0) + paid);
      daily.itemUnits[hold.typeID] = (daily.itemUnits[hold.typeID] || 0) + sold;
      state.saveDaily();
    }
    const record = state.getStation(hold.stationID);
    const budget = record ? record.budgetIsk || 0 : 0;
    const stationLeft = record ? budget - (record.spentIsk || 0) : 0;
    const worldLeft = policy.worldDailyCapIsk - daily.worldPaid;
    return {
      settled: true,
      soldQuantity: sold,
      lane: hold.rare ? "rare" : "normal",
      // Normal lane: the station ISK budget is spent. Rare lane: the station's rare sale for this cycle is made.
      stationExhausted: hold.rare ? sold > 0 : stationLeft < Math.max(1, 0.01 * budget),
      worldExhausted: worldLeft < Math.max(1, 0.0005 * policy.worldDailyCapIsk),
    };
  }

  function snapshot(nowMs) {
    const daily = ensureDay(nowMs);
    const total = daily.worldPaid;
    const players = top(daily.playerPaid, 1, (characterID, paidIsk) => ({
      characterID, paidIsk, share: total > 0 ? paidIsk / total : 0 }));
    const topPlayer = players[0] || null;
    return {
      dayKey: daily.dayKey,
      worldPaidIsk: total,
      worldCapIsk: policy.worldDailyCapIsk,
      rarePaidIsk: daily.rarePaid || 0,
      rareCapIsk: policy.rareDailyCapIsk,
      worldRatio: policy.worldDailyCapIsk > 0 ? total / policy.worldDailyCapIsk : 0,
      units: daily.units,
      sales: daily.sales,
      distinctPlayers: Object.keys(daily.playerPaid).length,
      playerCapIsk: policy.playerDailyCapIsk,
      topPlayer,
      topStations: top(daily.stationPaid, 5, (stationID, paidIsk) => ({ stationID, paidIsk })),
      topItems: top(daily.itemPaid, 5, (typeID, paidIsk) => ({ typeID, paidIsk, units: daily.itemUnits[typeID] || 0 })),
      refused: { ...daily.refused },
      heldNow: holds.size,
      red: {
        worldCeiling: total >= policy.worldWarnRatio * policy.worldDailyCapIsk,
        // One player dominating the day only means something once real money has moved.
        onePlayerShare: Boolean(topPlayer) && total >= 0.005 * policy.worldDailyCapIsk &&
          topPlayer.share > policy.playerShareWarn,
      },
    };
  }

  return { reserve, settle, release, snapshot, ensureDay, DAY_MS };
}

module.exports = { createBudgetLedger, decayedPrice, emptyDaily };
