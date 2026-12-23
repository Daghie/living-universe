"use strict";

// Mission builder v1 (#565): station couriers, the fallback for Distribution agents with no supply or freight
// offer. Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md 2.7 and 10 (owner Q3: every
// Distribution agent offers an LU mission when this switch is on; the agent never ends up with no offer).
//
// A stock courier mission (missionKind "courier", transport): themed cargo is created in the agent's hangar at
// accept, like every stock courier, and carried to a drop-off the STOCK runtime picks (resolveDropoffStation:
// a station of the agent's own faction, 1-3 gate jumps out for level 1 up to 5-7 for level 5, preferring the
// agent's own security band). No LU code names the destination, no faction stock or money moves, and pay, LP
// and standing are the stock courier table's. Ten themes = ten content IDs 910120001-910120010; each offer
// picks one with the daily picker. Cargo is small and cheap by agent level, with the same caps as the freight
// courier (b27 P4), so accepting, selling the cargo and quitting never beats the run.
//
// Per offer: one Map lookup, a few integer hashes, one shell copy. No timer, no sweep, nothing per tick.

const picker = require("./picker");
const { closedMissionID, createHeldSet } = require("./heldSet");
const { buildCourierShell, fillCourierShell, freelanceTitle } = require("./shells");
const { stationCourierContentID } = require("./contentIds");
const { LEVEL_CAPS: FREIGHT_CAPS } = require("./freightCourier");

const KIND = "stationCourier";
// Cargo caps per agent level: volume as the freight courier's; value no higher than what the stock courier pays
// for the level (agentMissionRuntime REWARD_BY_SCALE_AND_LEVEL distribution ISK 13,800 / 30,000 / 65,500 / 143,000 /
// 312,000), so selling the free cargo and quitting never beats doing the run, even at the reference price.
const LEVEL_CAPS = Object.freeze({
  1: { volumeM3: FREIGHT_CAPS[1].volumeM3, cargoValueISK: 13800 },
  2: { volumeM3: FREIGHT_CAPS[2].volumeM3, cargoValueISK: 30000 },
  3: { volumeM3: FREIGHT_CAPS[3].volumeM3, cargoValueISK: 65500 },
  4: { volumeM3: FREIGHT_CAPS[4].volumeM3, cargoValueISK: 143000 },
  5: { volumeM3: FREIGHT_CAPS[5].volumeM3, cargoValueISK: 312000 },
});
// C25 (owner): every cargo is on the menu; none of the last RECENT_KEEP offers at this agent comes back.
const RECENT_KEEP = 8;

// index is part of the content ID and never changes. refPriceISK is a deliberately high estimate per unit
// (the cap is value / refPriceISK): the cargo is free at accept, so the estimate must not be low. Every theme is a
// type with a static base price in the item data (the test requires refPriceISK >= 2 x that price) and NONE is a
// living-economy catalog good: the supply catalog prices its goods up to 24x higher (b29 first pass: Fertilizer 500
// vs 11,967), which let accept-sell-quit pay millions. The offer also values a theme at max(refPriceISK, the catalog's
// price anchor), so a good that later joins the catalog can never be sold above the cap.
const THEMES = Object.freeze([
  { index: 1, key: "reports", title: "Courier: Sealed Reports", typeID: 3814, refPriceISK: 100,
    what: "sealed reports", why: "Our offices have reports that must not go out through the public couriers." },
  { index: 2, key: "data-sheets", title: "Courier: Data Sheets", typeID: 3812, refPriceISK: 300,
    what: "data sheets", why: "A sister office is waiting on survey data sheets that we cannot send over the network." },
  { index: 3, key: "hydrogen-batteries", title: "Courier: Hydrogen Batteries", typeID: 3685, refPriceISK: 1500,
    what: "hydrogen batteries", why: "A repair crew at another station needs a crate of hydrogen batteries today." },
  { index: 4, key: "holoreels", title: "Courier: Holoreels", typeID: 3647, refPriceISK: 800,
    what: "holoreels", why: "A theatre at another station is waiting on a delivery of holoreels." },
  { index: 5, key: "food", title: "Courier: Frozen Food", typeID: 3715, refPriceISK: 300,
    what: "frozen food", why: "A galley at another station has run short, and the food will not keep long." },
  { index: 6, key: "quafe", title: "Courier: Quafe", typeID: 3699, refPriceISK: 200,
    what: "crates of Quafe", why: "A canteen at another station has run out of Quafe and is asking for a resupply." },
  { index: 7, key: "plant-seeds", title: "Courier: Frozen Plant Seeds", typeID: 45, refPriceISK: 300,
    what: "frozen plant seeds", why: "A habitat at another station needs frozen plant seeds for its gardens." },
  { index: 8, key: "electronics", title: "Courier: Electronic Parts", typeID: 3687, refPriceISK: 1500,
    what: "electronic parts", why: "A workshop at another station is waiting on a delivery of electronic parts." },
  { index: 9, key: "antibiotics", title: "Courier: Antibiotics", typeID: 43, refPriceISK: 1000,
    what: "antibiotics", why: "A clinic at another station is running low on antibiotics." },
  { index: 10, key: "spirits", title: "Courier: Spirits", typeID: 9850, refPriceISK: 1500,
    what: "cases of spirits", why: "A bar at another station is waiting on a delivery of spirits." },
]);

function themeLines(theme) {
  return {
    "messages.mission.offered.agentsays":
      `${theme.why}<br><br>The ${theme.what} will be waiting in your item hangar once you accept. Take all of it to ` +
      "the destination station named in your objectives and report in there.",
    "messages.mission.briefing":
      `Carry the ${theme.what} in your objectives from this station to the destination station. They are placed ` +
      "in your item hangar when you accept.",
    "messages.mission.accepted.agentsays":
      `The ${theme.what} are in your item hangar. The destination is in your Agent Missions folder.`,
    "messages.root.missioninprogress.agentsays":
      `The ${theme.what} have not arrived yet. Deliver all of them to the destination station.`,
    "messages.mission.completed.agentsays": "Delivered. That is one less thing to worry about. Thank you.",
    "messages.mission.declined.agentsays": "Then it waits for the next hauler.",
    "messages.mission.quitted.agentsays": "Then bring it back, please.",
  };
}

const THEME_SHELLS = Object.freeze(THEMES.map((theme) => Object.freeze(buildCourierShell({
  missionID: stationCourierContentID(theme.index), title: freelanceTitle(theme.title), lines: themeLines(theme),
}))));

const SHELL_BY_ID = new Map(THEME_SHELLS.map((shell) => [shell.missionID, shell]));

/**
 * Units of a theme's cargo for an agent level: the caps' volume and value, scaled 40-100 % by `fraction`. A unit is
 * valued at max(refPriceISK, priceAnchor) (the living-economy catalog's anchor for the good, 0 when it has none).
 */
function cargoQuantity(theme, level, volumeM3, fraction = 1, priceAnchor = 0) {
  const caps = LEVEL_CAPS[level];
  if (!caps) return 0;
  const volume = Math.max(0.0001, Number(volumeM3) || 0);
  const most = Math.min(Math.floor(caps.volumeM3 / volume), Math.floor(caps.cargoValueISK / Math.max(theme.refPriceISK, Number(priceAnchor) || 0)));
  return most > 0 ? Math.max(1, Math.floor(most * (0.4 + 0.6 * Math.min(1, Math.max(0, fraction))))) : 0;
}

function createStationCourier({ agentIndex, itemVolume, settings, clock = null, getRecord = null, readHistory = null, priceAnchorOf = () => 0,
  log = null }) {
  if (!agentIndex || typeof itemVolume !== "function" || typeof settings !== "function") {
    throw new TypeError("luMissions stationCourier: agentIndex, itemVolume and settings are required");
  }
  const memory = picker.createOfferMemory({ keep: RECENT_KEEP });
  const counters = { offers: 0, shareStock: 0, noCargo: 0, accepted: 0, quits: 0, completed: 0 };
  const held = createHeldSet(); // pilot:agent pairs holding an accepted LU station courier of this process
  const candidates = THEMES.map((theme) => stationCourierContentID(theme.index));

  function eligible(agentRecord) {
    const entry = agentRecord && agentIndex.get(agentRecord.agentID);
    if (!entry || entry.kind !== "courier" || !LEVEL_CAPS[entry.level]) return null;
    if (entry.band !== "highsec" && entry.band !== "lowsec") return null;
    return entry;
  }

  function claims(agentRecord) {
    return settings().enabled === true && eligible(agentRecord) !== null;
  }

  function offer(agentRecord, characterID, nowMs, past) {
    const entry = eligible(agentRecord);
    if (!entry) return null;
    const config = settings();
    const agentID = Number(agentRecord.agentID);
    // The menu day follows the world clock (livingSimClock.simNow) when one is injected, else the offer's time.
    const day = picker.dayIndex(clock ? clock() : nowMs);
    const { n, recent } = memory.next(characterID, agentID, past,
      (contentID) => (SHELL_BY_ID.has(contentID) ? contentID : null));
    if (!picker.shareRoll({ characterID, agentID, day, n, percent: config.sharePercent })) {
      counters.shareStock += 1;
      return null;
    }
    const menu = picker.dailyMenu({ agentID, day, candidates, size: candidates.length });
    const contentID = picker.pickFromMenuAvoiding({ menu, characterID, agentID, day, n, recent });
    const shell = SHELL_BY_ID.get(contentID);
    const theme = THEMES[contentID - stationCourierContentID(1)];
    if (!shell || !theme) return null;
    memory.record(characterID, agentID, contentID);
    const fraction = (picker.hash32("cargo", characterID, agentID, day, n) % 1000) / 1000;
    const quantity = cargoQuantity(theme, entry.level, itemVolume(theme.typeID), fraction, priceAnchorOf(theme.typeID));
    if (!(quantity > 0)) {
      counters.noCargo += 1;
      return null;
    }
    counters.offers += 1;
    const mission = fillCourierShell(shell, { typeID: theme.typeID, quantity, dropoffStationID: 0 });
    delete mission.luCourierDropoffStationID; // the stock runtime picks the destination (same faction, stock jump band)
    return mission;
  }

  // Lifecycle events (stock seam): count accepted / completed / quit LU couriers. A quit leaves the free cargo in the
  // hangar (stock behaviour, bounded by the value caps), so a quit-farm would show here.
  function onEvent({ characterID, agentID, event }) {
    const key = `${characterID}:${agentID}`;
    if (event === "accepted") {
      const record = typeof getRecord === "function" ? getRecord(characterID, agentID) : null;
      if (record && SHELL_BY_ID.has(Number(record.contentID))) {
        held.add(key);
        counters.accepted += 1;
      }
    } else if (event === "quit" || event === "completed") {
      // MW-11: an accept of an earlier process is not held; the saved history says which mission just closed.
      if (held.delete(key) || SHELL_BY_ID.has(closedMissionID(readHistory, characterID, agentID, event))) {
        counters[event === "quit" ? "quits" : "completed"] += 1;
      }
    } else if (event === "offer_expired") {
      held.delete(key);
    }
  }

  function stats() {
    // Numbers only, O(1): runs on every Monitor status read. registered = theme shells of this kind.
    return { ...counters, registered: THEMES.length, themes: THEMES.length, enabled: settings().enabled === true,
      setting: "luMissionsStationCourierEnabled", indexBuilds: agentIndex.buildCount() };
  }

  return { kind: KIND, shells: THEME_SHELLS, claims, offer, onEvent, stats };
}

module.exports = { KIND, RECENT_KEEP, LEVEL_CAPS, THEMES, THEME_SHELLS, cargoQuantity, createStationCourier };
