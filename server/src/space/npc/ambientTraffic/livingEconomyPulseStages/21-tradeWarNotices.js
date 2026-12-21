"use strict";

// Market lane C (owner 7 Dec 2026, "war must feel real"): the in-game news line when a trade war opens
// or ends. A trade war is otherwise visible only to whoever reads the market board; this stage puts one
// local-chat line from a faction pilot into the war region's market system, on the same channel the
// conflict layer already uses for its fight calls (chatRuntime.broadcastSyntheticLocalMessage).
//
// Read-only with respect to the war: it never opens, extends, prices or cancels anything, and it writes
// no state. What it keeps is one process-local map of "campaign id -> status announced last run", so a
// restart announces nothing it did not see change and no notice is repeated. The first run after boot
// takes a baseline silently. The rules themselves live in factionMarkets/warNotices.js.
//
// Switch: livingEconomyTradeWarNoticesEnabled (default off while the lane is being proven; the
// coordinator flips it with the rest of the lane). Off: one flag read, the seen map is cleared so the
// next ON run takes a fresh baseline.
//
// The line is only sent when a faction pilot exists to speak it, and prefers a pilot working in the war
// region; with none, any pilot of that faction. With no pilot at all there is no notice (never a made-up
// character): the Monitor card and /tradewars still show the war.

const path = require("path");

const warStatus = require(path.join(__dirname, "../../../../_secondary/factionMarkets/warStatus"));
const warNotices = require(path.join(__dirname, "../../../../_secondary/factionMarkets/warNotices"));
const employers = require(path.join(__dirname, "../factionProductionOwners"));
const log = require(path.join(__dirname, "../../../../utils/logger"));

// The chat runtime is loaded on first notice, not with the stage: the stage registry loads every stage in
// tests that never send a line, and chatStore is not theirs to open.
function getChatRuntime() {
  return require(path.join(__dirname, "../../../../_secondary/chat/chatRuntime"));
}

let announced = new Map();
let baselineTaken = false;
// Campaign ids whose failed chat send was already reported (one warning per id, never per pulse).
let sendWarned = new Set();
// Campaign id:status pairs already logged as "nobody can speak this yet" (MK-6): one log line per pair, never per pulse.
let noSpeakerLogged = new Set();

const positive = value => Math.max(0, Math.trunc(Number(value) || 0));

function regionOfSystem(systemID) {
  try {
    return positive(require(path.join(__dirname, "../../../worldData"))
      .getSolarSystemByID(positive(systemID))?.regionID);
  } catch (_error) {
    return 0;
  }
}

function factionOfFlight(flight) {
  return positive(flight.homeFactionID) ||
    positive(employers.getEmployer(flight.homeCorporationID)?.factionID);
}

function regionName(port, regionID) {
  for (const station of (port.catalog && port.catalog.STATIONS) || []) {
    if (positive(station.regionID) === positive(regionID) && station.regionName) {
      return String(station.regionName);
    }
  }
  return "";
}

function regionSystem(port, regionID) {
  for (const station of (port.catalog && port.catalog.STATIONS) || []) {
    if (positive(station.regionID) === positive(regionID)) {
      return positive(station.systemID || station.solarSystemID);
    }
  }
  return 0;
}

function announce(port, livingState, row, nowMs) {
  const speaker = warNotices.selectSpeaker(livingState || {}, row.factionID, row.regionID,
    { factionOfFlight, regionOfSystem });
  if (!speaker) return false;
  const solarSystemID = speaker.solarSystemID || regionSystem(port, row.regionID);
  if (!solarSystemID) return false;
  const line = warNotices.noticeLine(row, regionName(port, row.regionID));
  const sent = getChatRuntime().broadcastSyntheticLocalMessage(
    { ...speaker, solarSystemID },
    line,
    { solarSystemID, createdAtMs: nowMs },
  );
  if (sent) log.info(`[TradeWarNotice] ${row.status} ${row.id} in region ${row.regionID}: ${line}`);
  return Boolean(sent);
}

module.exports = {
  id: "tradeWarNotices",
  // 217: after the campaigns check (211) and before procurement (220); the filename sorts with it.
  order: 217,
  requires: ["runtimeState", "tradeWarNoticesEnabled", "catalog"],

  run({ port, livingState, nowMs }) {
    if (port.tradeWarNoticesEnabled() !== true) {
      if (announced.size || sendWarned.size || noSpeakerLogged.size) {
        announced.clear(); sendWarned.clear(); noSpeakerLogged.clear(); baselineTaken = false;
      }
      return;
    }
    // The 15 s pulse reads the campaign statuses only (id -> status). The war score is needed for a line
    // about a campaign that just changed, so the trade walk runs for those ids alone -- never for a pulse
    // that sees no change (FINAL review F1, 8 Dec 2026: trade wars ship ON, the ON path must be cheap).
    const statuses = warStatus.campaignStatuses(port.runtimeState);
    if (!baselineTaken) {
      announced = statuses;
      baselineTaken = true;
      return;
    }
    const changed = warNotices.diffCampaigns(announced,
      [...statuses].map(([id, status]) => ({ id, status })));
    for (const { id, status } of changed) {
      // MK-6: with nobody to speak the line, do not trade-walk the campaign every 15 s pulse. Check the speaker from
      // the campaign's own faction and region first; the change stays unannounced and is sent once a pilot exists.
      const stored = port.runtimeState?.factionMarkets?.tradeWars?.campaigns?.[id];
      if (stored && !warNotices.selectSpeaker(livingState || {}, stored.factionID, stored.regionID,
        { factionOfFlight, regionOfSystem })) {
        const key = `${id}:${status}`;
        if (!noSpeakerLogged.has(key)) {
          noSpeakerLogged.add(key);
          log.info(`[TradeWarNotice] ${status} ${id} in region ${stored.regionID}: no faction pilot to speak it in Local yet; it is sent when one exists`);
        }
        continue;
      }
      const row = warStatus.summarizeCampaign(port.runtimeState, id, nowMs);
      if (!row) continue;
      try {
        if (announce(port, livingState, row, nowMs)) announced.set(row.id, row.status);
      } catch (error) {
        // A news line can never fail the economy pulse (FINAL review F2): drop the line, remember the
        // campaign as announced so a broken chat path is not retried every 15 s, warn once per id.
        if (!sendWarned.has(row.id)) {
          sendWarned.add(row.id);
          log.warn(`[TradeWarNotice] send failed for ${row.id}: ${error && error.message ? error.message : error}`);
        }
        announced.set(row.id, row.status);
      }
    }
    // Keep only the campaigns the engine still keeps, so the map cannot grow with every war of the world.
    for (const id of [...announced.keys()]) if (!statuses.has(id)) announced.delete(id);
  },
};
