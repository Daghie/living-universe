"use strict";

// Mission builder v1 (#565): the LU combat generator. Security agents in high-sec (levels 1 to
// luMissionsCombatHighSecMaxLevel, default 4) and low-sec (luMissionsCombatLowSecMinLevel, default 1, to 5)
// offer the generated LU combat missions of their level against their system's local pirate faction.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 2, 3, 6 and 12 A.
//
// Per offer: one Map lookup (shared agent index), a daily menu of luMissionsCombatMenuSize missions by hash
// (default 16; it was a fixed 3 until 22 Nov 2026 and 8 until 5 Dec 2026, owner order item 7: pilots met the same
// missions again and again), the pilot's pick by hash skipping the last 8 missions this pilot was offered at this
// agent and the site layout (base) of the last 4, and one clone of a prebuilt shell with its rewards filled in.
// No world scan, no timer, nothing per tick, no stored state beyond one bounded in-memory map per pilot+agent
// (offer count + last offers, picker.createOfferMemory).
//
// Pay = stock (owner Q2 = A, design 12 A): the catalog carries, per level, the median of what the stock
// security missions of that level pay (ISK, bonus ISK, bonus window, base LP; tools/lu-mission-builder/pay.js).
// Each offer authors that ISK and bonus (bonus at least 1 ISK, design 12 C) and fixed LP = base LP x the stock
// LP security factor of the agent's system (max(0.1, 1.6288 - security rounded to 0.1)), all x
// luMissionsCombatRewardPercent. Stock then applies Negotiation and missionRewardMultiplier as for its own
// missions; the pilot's Division Connections multiplier (stock applies it to computed LP only) is applied here
// to the authored LP, so a skilled pilot gets the same LP from an LU mission as from a stock one.
// Owner Q3 = B: share 100 % by default; a claimed agent whose menu is empty is not claimed (stock offers).

const { combatTemplateID } = require("./contentIds");
const { dayIndex, dailyMenu, pickFromMenuAvoiding, shareRoll, createOfferMemory, hash32 } = require("./picker");

const DRONES = "rogue_drones";
const { buildShell, indexCatalog } = require("./combatCatalog");
const { closedMissionID, createHeldSet } = require("./heldSet");

const KIND = "combat";
const ISK_TYPE_ID = 29;
const LP_SECURITY_CONSTANT = 1.6288; // stock agentMissionRuntime LP rule
const LP_SECURITY_FLOOR = 0.1;
// Menu of the day per agent: luMissionsCombatMenuSize (the schema refuses other values; here a value outside the range
// or not a whole number falls back to the default), never above the bucket.
// The menu grew 8 -> 16 on 5 Dec 2026 (owner: the same missions still repeated too often); the repeat guard doubled
// with it: half the default menu of missions and a quarter of it in site layouts (picker.pickFromMenuAvoiding tiers).
const DEFAULT_MENU_SIZE = 16;
const MIN_MENU_SIZE = 3;
const MAX_MENU_SIZE = 39;
// No pilot is offered one of the last RECENT_KEEP missions it was offered at the same agent, nor a mission on the site
// layout (base) of its last RECENT_BASES offers, while the menu has others (picker.pickFromMenuAvoiding tiers).
const RECENT_KEEP = 8;
const RECENT_BASES = 4;

function menuSizeOf(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < MIN_MENU_SIZE || number > MAX_MENU_SIZE) return DEFAULT_MENU_SIZE;
  return number;
}

function lpSecurityFactor(security) {
  const value = Number(security);
  if (!Number.isFinite(value)) return 1; // stock: unknown security -> factor 1
  const rounded = Math.round(value * 10) / 10;
  return Math.max(LP_SECURITY_FLOOR, LP_SECURITY_CONSTANT - (Object.is(rounded, -0) ? 0 : rounded));
}

/**
 * settings() -> { enabled, sharePercent, rewardPercent, lowSecMinLevel, highSecMaxLevel, menuSize }
 * agentIndex: shared index (get(agentID) -> { band, level, pirateKey, ... })
 * isOrdinarySecurityAgent(agentRecord): stock rule (no storyline, no agent-specific mission list)
 * securityOf(solarSystemID) -> system security
 * connectionsOf(characterID, missionKind) -> stock Division Connections LP multiplier (1 without the skill)
 * clock() -> world time in ms for the day of the menu (design 2.2: simNow); without it, the framework's nowMs
 */
function createCombatMissions({ catalog, agentIndex, isOrdinarySecurityAgent, securityOf, settings,
  connectionsOf = () => 1, clock = null, getRecord = null, readHistory = null, log = null }) {
  if (!catalog || !agentIndex || typeof isOrdinarySecurityAgent !== "function" || typeof securityOf !== "function" ||
      typeof settings !== "function") {
    throw new TypeError("luMissions combat: catalog, agentIndex, isOrdinarySecurityAgent, securityOf and settings are required");
  }
  const index = indexCatalog(catalog);
  const shells = new Map();
  for (const row of index.byContentID.values()) shells.set(row.contentID, Object.freeze(buildShell(catalog, row)));
  const memory = createOfferMemory({ keep: RECENT_KEEP });
  const baseOf = (contentID) => {
    const row = index.byContentID.get(contentID);
    return row ? row.base : null;
  };
  const held = createHeldSet();
  const counters = { offers: 0, shareStock: 0, accepted: 0, quits: 0, completed: 0, byLevel: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } };

  function eligible(agentRecord, current = settings()) {
    if (!current.enabled || !agentRecord || agentRecord.isInSpace === true) return null;
    if (String(agentRecord.missionKind || "") !== "encounter") return null;
    const entry = agentIndex.get(agentRecord.agentID);
    if (!entry) return null;
    const droneShare = Math.max(0, Math.min(100, Number(entry.droneShare) || 0));
    if (!entry.pirateKey && droneShare <= 0) return null;
    const level = Number(entry.level) || 0;
    if (entry.band === "highsec") {
      if (level < 1 || level > Number(current.highSecMaxLevel)) return null;
    } else if (entry.band === "lowsec") {
      if (level < Number(current.lowSecMinLevel) || level > 5) return null;
    } else {
      return null;
    }
    const pirates = (entry.pirateKey && index.byLevelFaction.get(`${level}:${entry.pirateKey}`)) || [];
    const drones = (droneShare > 0 && index.byLevelFaction.get(`${level}:${DRONES}`)) || [];
    if (pirates.length === 0 && drones.length === 0) return null;
    if (!isOrdinarySecurityAgent(agentRecord)) return null;
    return { entry, level, pirates, drones, droneShare };
  }

  function claims(agentRecord) {
    return eligible(agentRecord) !== null;
  }

  function rewardsFor(level, solarSystemID, rewardPercent, connections = 1) {
    const pay = catalog.pay && catalog.pay[level];
    if (!pay) throw new Error(`no stock pay for level ${level}`);
    const scale = Math.max(0, Number(rewardPercent)) / 100;
    return {
      missionRewards: {
        reward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: Math.max(1, Math.round(pay.isk * scale)) },
        bonusReward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: Math.max(1, Math.round(pay.bonusISK * scale)) },
        bonusTimeInterval: Math.max(1, Math.round(pay.bonusMinutes)),
      },
      // Stock order: base LP x security factor x Division Connections x the percent, rounded once (can differ by 1 LP from rounding before the percent).
      fixedLp: Math.max(1, Math.round(pay.baseLP * lpSecurityFactor(securityOf(solarSystemID)) *
        (Number(connections) > 0 ? Number(connections) : 1) * scale)),
    };
  }

  function offer(agentRecord, characterID, nowMs, past) {
    const current = settings();
    const found = eligible(agentRecord, current);
    if (!found) return null;
    const agentID = Number(agentRecord.agentID);
    const day = dayIndex(typeof clock === "function" ? clock() : nowMs);
    const { n, recent } = memory.next(characterID, agentID, past,
      (contentID) => (shells.has(contentID) ? contentID : null));
    if (!shareRoll({ characterID, agentID, day, n, percent: current.sharePercent })) {
      counters.shareStock += 1;
      return null;
    }
    // b31 step 5 (coord Q-D1): per offer, droneShare % of the agent's offers come from the drone menu (own daily menu), the rest from the
    // pirate menu; a missing side falls back to the other. The roll is its own hash, so the pirate pick is untouched.
    const droneOffer = found.drones.length > 0 && (found.pirates.length === 0 ||
      hash32("drone", characterID, agentID, day, n) % 100 < found.droneShare);
    const menu = dailyMenu({ agentID, day, candidates: droneOffer ? found.drones : found.pirates,
      size: menuSizeOf(current.menuSize) });
    const contentID = pickFromMenuAvoiding({ menu, characterID, agentID, day, n, recent, baseOf,
      avoidBases: RECENT_BASES });
    const shell = contentID && shells.get(contentID);
    if (!shell) return null;
    memory.record(characterID, agentID, contentID);
    const rewards = rewardsFor(found.level, found.entry.solarSystemID || agentRecord.solarSystemID, current.rewardPercent,
      connectionsOf(characterID, agentRecord.missionKind));
    const mission = JSON.parse(JSON.stringify(shell));
    mission.missionRewards = rewards.missionRewards;
    mission.fixedLpRewardAlpha = rewards.fixedLp;
    mission.fixedLpRewardOmega = rewards.fixedLp;
    counters.offers += 1;
    counters.byLevel[found.level] = (counters.byLevel[found.level] || 0) + 1;
    return mission;
  }

  // Lifecycle events (stock seam): accepted / completed / quit LU combat missions, so a quit-farm shows on the
  // Monitor (same rule as builder B's mining and station courier; the record is gone when 'quit' arrives).
  function onEvent({ characterID, agentID, event }) {
    const key = `${characterID}:${agentID}`;
    if (event === "accepted") {
      const record = typeof getRecord === "function" ? getRecord(characterID, agentID) : null;
      if (record && shells.has(Number(record.contentID))) {
        held.add(key);
        counters.accepted += 1;
      }
    } else if (event === "quit" || event === "completed") {
      // MW-11: an accept of an earlier process is not held; the saved history says which mission just closed.
      if (held.delete(key) || shells.has(closedMissionID(readHistory, characterID, agentID, event))) {
        counters[event === "quit" ? "quits" : "completed"] += 1;
      }
    } else if (event === "offer_expired") {
      held.delete(key);
    }
  }

  // Monitor row (luMissions.generators.combat): framework adds offerFaults and unavailable per kind.
  function stats() {
    return { registered: shells.size, offers: counters.offers, enabled: settings().enabled === true,
      setting: "luMissionsCombatEnabled", accepted: counters.accepted, quits: counters.quits, completed: counters.completed,
      shareStock: counters.shareStock,
      offersByLevel: { ...counters.byLevel }, offerCounterSize: memory.size(), recentKeep: RECENT_KEEP, recentBases: RECENT_BASES };
  }

  if (log && typeof log.info === "function") {
    log.info(`[LuMissions] combat generator missions=${shells.size}`);
  }

  return { kind: KIND, shells: [...shells.values()], claims, offer, onEvent, stats, _testing: { eligible, rewardsFor,
    recentOf: (characterID, agentID) => memory.recentOf(characterID, agentID), baseOf } };
}

module.exports = { KIND, DEFAULT_MENU_SIZE, MIN_MENU_SIZE, MAX_MENU_SIZE, RECENT_KEEP, RECENT_BASES, menuSizeOf, lpSecurityFactor,
  createCombatMissions, combatTemplateID };
