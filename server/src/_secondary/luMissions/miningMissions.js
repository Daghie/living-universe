"use strict";

// Mission builder v1 (#565), mining generator: every Mining agent of level 1-4 in high-sec and low-sec offers
// LU mining missions built from the 40 stock mining pockets (74 missions, see miningCatalog.js).
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md 2.2, 2.6 and 10 (owner Q1-Q4).
//
// The stock runtime does everything else (offer record, site, hand-in, reward, LP, standing). Pay is the stock
// Mining-agent table at the agent's level, untouched (owner Q2: same as stock, and LP follows the stock security
// rule in low-sec, owner Q4). Only when luMissionsMiningRewardPercent is not 100 does the offer author ISK and
// bonus, as that percentage of what the stock path computes for this agent (LP stays the stock figure).
// One content ID is one fixed mission, so the share of a day's work is chosen by the picker, not by the offer.
// Per offer: one Map lookup, a few integer hashes and one small shell copy. Nothing per tick, no timer.

const picker = require("./picker");
const { closedMissionID, createHeldSet } = require("./heldSet");

const KIND = "mining";
// C25 (owner): the whole level pool is the menu; none of the last RECENT_KEEP offers at this agent comes back.
const RECENT_KEEP = 8;
const LEVELS = Object.freeze([1, 2, 3, 4]);

function createMiningMissions({ catalog, agentIndex, settings, rewardsFor = null, rewardMultiplier = () => 1, clock = null,
  getRecord = null, readHistory = null, log = null }) {
  if (!catalog || !catalog.byLevel || !agentIndex || typeof settings !== "function") {
    throw new TypeError("luMissions mining: catalog, agentIndex and settings are required");
  }
  const memory = picker.createOfferMemory({ keep: RECENT_KEEP });
  const counters = { offers: 0, emptyMenu: 0, shareStock: 0, rewardsAuthored: 0, accepted: 0, quits: 0, completed: 0 };
  // pilot:agent pairs holding an ACCEPTED LU mining mission of this process (the record is gone when 'quit' arrives).
  const held = createHeldSet();

  function eligible(agentRecord) {
    const entry = agentRecord && agentIndex.get(agentRecord.agentID);
    if (!entry || entry.kind !== "mining" || !LEVELS.includes(entry.level)) return null;
    if (entry.band !== "highsec" && entry.band !== "lowsec") return null; // null-sec and unknown stay stock
    const candidates = catalog.byLevel.get(entry.level);
    return candidates && candidates.length ? { entry, candidates } : null;
  }

  function claims(agentRecord) {
    if (!settings().enabled) return false;
    return eligible(agentRecord) !== null;
  }

  function authorRewards(mission, agentRecord, percent) {
    if (typeof rewardsFor !== "function") return mission;
    const base = rewardsFor(agentRecord, mission);
    const multiplier = Number(rewardMultiplier()) || 0;
    if (!base || !(multiplier > 0)) return mission; // payout switched off server-wide: nothing to scale
    // buildMissionRewards already applied the server-wide payout multiplier and the stock path applies it
    // again to an authored amount, so author the amount before it. Never below 1 ISK (a 0 would fall back to
    // the table amount, design 12 C).
    const isk = Math.max(1, Math.round((Number(base.isk) / multiplier) * percent / 100));
    const bonus = Math.max(1, Math.round((Number(base.bonusIsk) / multiplier) * percent / 100));
    mission.missionRewards = {
      reward: { rewardTypeID: 29, rewardQuantity: isk },
      bonusReward: { rewardTypeID: 29, rewardQuantity: bonus },
    };
    counters.rewardsAuthored += 1;
    return mission;
  }

  function offer(agentRecord, characterID, nowMs, past) {
    const found = eligible(agentRecord);
    if (!found) {
      counters.emptyMenu += 1;
      return null; // no LU mission here: the stock pick runs, never "no offer"
    }
    const config = settings();
    const agentID = Number(agentRecord.agentID);
    // The menu day follows the world clock (livingSimClock.simNow) when one is injected, else the offer's time.
    const day = picker.dayIndex(clock ? clock() : nowMs);
    const { n, recent } = memory.next(characterID, agentID, past,
      (contentID) => (catalog.shellByContentID.has(contentID) ? contentID : null));
    if (!picker.shareRoll({ characterID, agentID, day, n, percent: config.sharePercent })) {
      counters.shareStock += 1;
      return null;
    }
    const menu = picker.dailyMenu({ agentID, day, candidates: found.candidates, size: found.candidates.length });
    const contentID = picker.pickFromMenuAvoiding({ menu, characterID, agentID, day, n, recent });
    const shell = catalog.shellByContentID.get(contentID);
    if (!shell) return null;
    memory.record(characterID, agentID, contentID);
    const mission = structuredClone(shell);
    counters.offers += 1;
    const percent = Number(config.rewardPercent);
    return percent === 100 || !Number.isFinite(percent) ? mission : authorRewards(mission, agentRecord, percent);
  }

  // Lifecycle events (stock seam): count accepted / completed / quit LU missions so a quit-farm would show in the Monitor.
  function onEvent({ characterID, agentID, event }) {
    const key = `${characterID}:${agentID}`;
    if (event === "accepted") {
      const record = typeof getRecord === "function" ? getRecord(characterID, agentID) : null;
      if (record && catalog.shellByContentID.has(Number(record.contentID))) {
        held.add(key);
        counters.accepted += 1;
      }
    } else if (event === "quit" || event === "completed") {
      // MW-11: an accept of an earlier process is not held; the saved history says which mission just closed.
      if (held.delete(key) || catalog.shellByContentID.has(closedMissionID(readHistory, characterID, agentID, event))) {
        counters[event === "quit" ? "quits" : "completed"] += 1;
      }
    } else if (event === "offer_expired") {
      held.delete(key);
    }
  }

  function stats() {
    // Numbers only, O(1): runs on every Monitor status read. registered = shells (and site templates) of this kind.
    return { ...counters, registered: catalog.shells.length, missions: catalog.shells.length, enabled: settings().enabled === true,
      setting: "luMissionsMiningEnabled", indexBuilds: agentIndex.buildCount() };
  }

  return { kind: KIND, shells: catalog.shells, claims, offer, onEvent, stats };
}

module.exports = { KIND, RECENT_KEEP, createMiningMissions };
