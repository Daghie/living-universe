"use strict";

// Market lane C (owner 7 Dec 2026 18:03, "war must feel real, players affect it"): the read-only
// trade-war status the Monitor card, /tradewars and the combat-effect sampler show.
//
// This module is a PROJECTION, like projection.js: it writes nothing, marks nothing dirty and never
// touches the store or the daemon. Everything it sums is already durable:
//   * the campaigns themselves, kept by campaigns.js (lane B moves them into their own row group; the
//     in-memory shape `factionMarkets.tradeWars.campaigns` is the same either way),
//   * the war asks' fills: station-trade sell rows tagged `tradeWarCampaignID` (the exchange keeps
//     `quantity` and `remainingQuantity`; B's `vol_remaining` is accepted too),
//   * the premium bids' fills: settled `fillReceipts` on procurement orders tagged `tradeWar`.
//
// The war score is the units the market actually moved for the campaign: units players bought out of
// the undercut asks (sold through the campaign's asks) plus units players sold into the premium bids.
// Both are player actions, which is what makes the score move when players join a side. It is NOT ISK
// and NOT a new money path: no counter here is ever read back by the engine.

const path = require("path");

const TOP_MOVERS = 5;
const DAY_MS = 86_400_000;

const positive = value => Math.max(0, Math.trunc(Number(value) || 0));
const units = value => Math.max(0, Number(value) || 0);

// The named API (modApi), not engine paths, and read on first use: a domain read at module scope is the
// secondary-mod boundary violation modApi.test.js catches. The employer table carries one row per faction
// it has corporations for -- the four empires and the pirate factions -- with the client's factionName.
let factionNames = null;
function factionNameOf(factionID) {
  const id = positive(factionID);
  if (!factionNames) {
    factionNames = new Map();
    const owners = require(path.join(__dirname, "../../modApi")).factionProductionOwners;
    for (const row of (owners && owners.EMPLOYERS) || []) {
      if (row && row.factionID && row.factionName) factionNames.set(Number(row.factionID), String(row.factionName));
    }
  }
  return factionNames.get(id) || `Faction ${id}`;
}

function campaignsOf(root) {
  const wars = root && root.factionMarkets && root.factionMarkets.tradeWars;
  const campaigns = wars && wars.paused !== true && wars.campaigns; // parked wars (switch OFF) are not shown
  return campaigns && typeof campaigns === "object" ? campaigns : {};
}

// Units sold out of one war ask. The row is a sell row; `remainingQuantity` is the exchange's field
// (the board's `vol_remaining` is the same number on a book copy).
function soldUnits(trade) {
  const quantity = units(trade && trade.quantity);
  const remaining = units(trade && (trade.vol_remaining ?? trade.remainingQuantity));
  return Math.min(quantity, Math.max(0, quantity - remaining));
}

// Everything the campaign moved, per side of the score and per type (for the top movers).
function collectMoves(root, campaignID) {
  const id = String(campaignID || "");
  const byType = new Map();
  const add = (typeID, moved) => {
    const key = positive(typeID);
    if (!key || !(moved > 0)) return;
    byType.set(key, (byType.get(key) || 0) + moved);
  };
  let soldThroughAsks = 0, boughtThroughBids = 0;
  for (const trade of Object.values((root && root.stationTrades) || {})) {
    if (!trade || trade.kind !== "sell" || String(trade.tradeWarCampaignID || "") !== id) continue;
    const moved = soldUnits(trade);
    soldThroughAsks += moved;
    add(trade.typeID, moved);
  }
  for (const order of Object.values((root && root.procurement && root.procurement.orders) || {})) {
    if (!order || !order.tradeWar || String(order.tradeWar.campaignID || "") !== id) continue;
    for (const receipt of Object.values(order.fillReceipts || {})) {
      if (!receipt || receipt.state !== "settled") continue;
      const moved = units(receipt.quantity);
      boughtThroughBids += moved;
      add(order.typeID, moved);
    }
  }
  const topMovers = [...byType.entries()]
    .map(([typeID, moved]) => ({ typeID, units: moved }))
    .sort((left, right) => right.units - left.units || left.typeID - right.typeID)
    .slice(0, TOP_MOVERS);
  return { soldThroughAsks, boughtThroughBids, topMovers };
}

// The engine's status for one campaign, spelled the one way every reader spells it.
function statusOf(campaign) {
  return String((campaign && campaign.status) || "") === "open" ? "open" : "closed";
}

// One row, with its war score: the only part that walks the station trades and the procurement
// receipts. `summarizeTradeWars` calls this per campaign; the notice stage calls it once per campaign
// that just changed, so a pulse that sees no change never pays for the walk.
function campaignRow(root, campaign, now) {
  const basket = Array.isArray(campaign.basket) ? campaign.basket : [];
  const moves = collectMoves(root, campaign.id);
  const budgetCents = positive(campaign.budgetCents);
  const spentCents = positive(campaign.spentCents);
  const endsAtMs = positive(campaign.endsAtMs);
  const open = statusOf(campaign) === "open";
  return {
    id: String(campaign.id || ""),
    factionID: positive(campaign.factionID),
    factionName: factionNameOf(campaign.factionID),
    enemyFactionID: positive(campaign.enemyFactionID),
    enemyFactionName: factionNameOf(campaign.enemyFactionID),
    regionID: positive(campaign.regionID),
    goods: basket.length,
    basket: basket.map(row => ({ typeID: positive(row.typeID), mode: String(row.mode || "") })),
    status: open ? "open" : "closed",
    closeReason: campaign.closeReason ? String(campaign.closeReason) : null,
    openedAtMs: positive(campaign.openedAtMs),
    endsAtMs,
    daysLeftMs: open && endsAtMs > now ? endsAtMs - now : 0,
    budgetISK: budgetCents / 100,
    spentISK: spentCents / 100,
    spentPercent: budgetCents > 0 ? Math.round(spentCents / budgetCents * 1000) / 10 : 0,
    score: {
      soldThroughAsks: moves.soldThroughAsks,
      boughtThroughBids: moves.boughtThroughBids,
      total: moves.soldThroughAsks + moves.boughtThroughBids,
    },
    topMovers: moves.topMovers,
  };
}

// The Monitor/chat rows: open campaigns and the ones closed in the last 7 days (the engine keeps them).
// `nowMs` decides the days left; a closed campaign has none.
function summarizeTradeWars(root, nowMs = 0) {
  const now = Number(nowMs) || 0;
  return Object.values(campaignsOf(root)).map(campaign => campaignRow(root, campaign, now))
    .sort((left, right) => (left.status === right.status ? left.factionID - right.factionID
      : left.status === "open" ? -1 : right.status === "open" ? 1 : 0));
}

// One campaign's row on demand (the notice stage's close line needs the score); null when the id is
// not (or no longer) in the engine state.
function summarizeCampaign(root, campaignID, nowMs = 0) {
  const id = String(campaignID || "");
  const now = Number(nowMs) || 0;
  for (const campaign of Object.values(campaignsOf(root))) {
    if (campaign && String(campaign.id || "") === id) return campaignRow(root, campaign, now);
  }
  return null;
}

// What the notice stage needs every 15 s pulse: id -> status, in the order `summarizeTradeWars` emits,
// and NOTHING ELSE -- no station-trade or receipt walk. O(campaigns).
function campaignStatuses(root) {
  const rows = Object.values(campaignsOf(root)).filter(Boolean).map(campaign => ({
    id: String(campaign.id || ""),
    status: statusOf(campaign),
    factionID: positive(campaign.factionID),
  }));
  rows.sort((left, right) => (left.status === right.status ? left.factionID - right.factionID
    : left.status === "open" ? -1 : right.status === "open" ? 1 : 0));
  return new Map(rows.map(row => [row.id, row.status]));
}

// The compact block the combat-effect sampler logs beside the fight counters: how many campaigns are
// open and what they have spent, read from the same state the stage keeps.
function summarizeWarSpend(root) {
  const rows = summarizeTradeWars(root, 0).filter(row => row.status === "open");
  return {
    warsOpen: rows.length,
    warGoods: rows.reduce((sum, row) => sum + row.goods, 0),
    warSpendISK: Math.round(rows.reduce((sum, row) => sum + row.spentISK, 0)),
    warBudgetISK: Math.round(rows.reduce((sum, row) => sum + row.budgetISK, 0)),
    warScoreUnits: rows.reduce((sum, row) => sum + row.score.total, 0),
  };
}

module.exports = {
  DAY_MS,
  TOP_MOVERS,
  campaignStatuses,
  campaignsOf,
  collectMoves,
  soldUnits,
  summarizeCampaign,
  summarizeTradeWars,
  summarizeWarSpend,
};
