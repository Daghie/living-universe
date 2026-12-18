"use strict";

// Market lane C: the text of /tradewars (livingEconomyRuntime.formatTradeWars), kept pure.
//
// Rows from warStatus.js plus a region name and a good-name lookup go in; the exact lines the player
// reads come out. Nothing here reads state, the clock, the catalog or the store, so the wording is
// tested with literal rows (server/tests/tradeWarText.test.js) instead of through a live runtime.
//
// The list is the player-facing half of the war: open wars first, then the recently closed ones, one
// line each with the goods contested, budget spent, units the market moved, time left and the goods
// moving most. The command has NO switch of its own: this text ships whenever the engine runs, so a
// changed word or order is a player-visible change and must update this header and its test.

const positive = value => Math.max(0, Math.trunc(Number(value) || 0));

const NO_WARS_MESSAGE = "No trade war is open or recently closed. A faction starts one when it and another empire trade " +
  "in the same region and the market shows a fight worth having.";

// A duration in the command's words: "9d 4h" while days are left, "3h 15m" in the last hours.
function durationText(ms) {
  const totalMinutes = Math.max(0, Math.floor(Number(ms) / 60_000));
  const days = Math.floor(totalMinutes / 1440), hours = Math.floor((totalMinutes % 1440) / 60);
  return days > 0 ? `${days}d ${hours}h` : `${hours}h ${totalMinutes % 60}m`;
}

function headText(openCount) {
  const open = positive(openCount);
  if (open > 0) {
    return `${open} open trade war${open === 1 ? "" : "s"}. Score counts units players moved: buying ` +
      "the undercut asks or selling into the premium bids.";
  }
  return "No trade war is open. Recently closed:";
}

// One campaign, one line. `regionName` is the catalog's region name when the catalog has one (the
// caller resolves it) and falls back to the raw id; `goodName` names the top movers' types. At most
// three movers are named to keep a line readable in local chat.
function warLine(war, { regionName = "", goodName = typeID => `type ${typeID}` } = {}) {
  const where = String(regionName || `region ${positive(war.regionID)}`);
  const movers = (Array.isArray(war.topMovers) ? war.topMovers : []).slice(0, 3)
    .map(mover => `${goodName(mover.typeID)} ${mover.units}`).join(", ");
  const state = war.status === "open"
    ? `${durationText(war.daysLeftMs)} left`
    : `closed${war.closeReason ? ` (${String(war.closeReason).toLowerCase()})` : ""}`;
  return `${war.factionName} vs ${war.enemyFactionName} in ${where}: ${war.goods} goods, ` +
    `${war.spentPercent}% of ${Math.round(war.budgetISK).toLocaleString("en-US")} ISK spent, ` +
    `score ${war.score.total} units, ${state}${movers ? `, top: ${movers}` : ""}.`;
}

// The whole command answer: the empty message, or the head plus up to `limit` lines, open wars first,
// then closed ones, so the head's count and the lines always agree.
function formatTradeWars(rows, { limit = 8, regionNameOf = () => "", goodName = typeID => `type ${typeID}` } = {}) {
  const wars = Array.isArray(rows) ? rows : [];
  if (wars.length <= 0) return NO_WARS_MESSAGE;
  const cap = Math.max(1, Math.trunc(Number(limit) || 8));
  const open = wars.filter(war => war.status === "open");
  const closed = wars.filter(war => war.status !== "open");
  const shown = open.slice(0, cap).concat(closed.slice(0, Math.max(0, cap - Math.min(open.length, cap))));
  return `${headText(open.length)} ` + shown.map(war => warLine(war, {
    regionName: regionNameOf(war.regionID),
    goodName,
  })).join(" ");
}

module.exports = { NO_WARS_MESSAGE, durationText, headText, warLine, formatTradeWars };
