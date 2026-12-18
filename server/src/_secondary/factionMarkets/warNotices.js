"use strict";

// Market lane C: the pure half of the trade-war news line (stage 21-tradeWarNotices).
//
// Kept separate from the stage so the rules -- when a campaign is news, what the line says, and who can
// say it -- are testable without a live universe, a chat hub or the world data. The stage supplies the
// state, the region names and the broadcaster; nothing here writes state or sends anything.

const positive = value => Math.max(0, Math.trunc(Number(value) || 0));

// The statuses announced last run -> the transitions that are news now. A campaign seen for the first
// time open IS news (the engine opened it this run or between runs); one seen for the first time already
// closed is history. Everything else is a repeat and is silent.
function diffCampaigns(seen, rows) {
  const announcements = [];
  for (const row of rows) {
    const previous = seen.get(row.id);
    if (previous === row.status) continue;
    if (previous === undefined && row.status !== "open") continue;
    announcements.push(row);
  }
  return announcements;
}

function noticeLine(row, regionName) {
  const where = String(regionName || `region ${positive(row.regionID)}`);
  if (row.status === "open") {
    return `[Trade war] ${row.factionName} opens a trade war on ${row.enemyFactionName} in ${where}: ` +
      `${positive(row.goods)} goods contested, ${Number(row.spentPercent) || 0}% of its budget committed.`;
  }
  const reason = row.closeReason ? ` (${String(row.closeReason).toLowerCase()})` : "";
  return `[Trade war] ${row.factionName}'s trade war in ${where} has ended${reason}. ` +
    `${positive(row.score && row.score.total)} units moved by the market.`;
}

// The pilot whose name the line carries. In-region pilots first, then any pilot of the faction; null
// when the faction has nobody (never a made-up character).
function selectSpeaker({ flights, actors } = {}, factionID, regionID, { factionOfFlight, regionOfSystem } = {}) {
  const wantedFaction = positive(factionID), wantedRegion = positive(regionID);
  let fallback = null;
  for (const flight of Object.values(flights || {})) {
    if (!flight) continue;
    if (positive(factionOfFlight(flight)) !== wantedFaction) continue;
    const systemID = positive(flight.currentSystemID) || positive(flight.homeSystemID);
    const actor = (actors || {})[(flight.actorIDs || [])[0]];
    const characterID = positive(actor && actor.pilot && actor.pilot.characterID);
    if (!systemID || !characterID) continue;
    const speaker = {
      characterID,
      characterName: String((actor.pilot && actor.pilot.characterName) || characterID),
      corporationID: positive(actor.corporationID || flight.homeCorporationID),
      solarSystemID: systemID,
    };
    if (regionOfSystem(systemID) === wantedRegion) return speaker;
    fallback = fallback || speaker;
  }
  return fallback;
}

module.exports = { diffCampaigns, noticeLine, selectSpeaker };
