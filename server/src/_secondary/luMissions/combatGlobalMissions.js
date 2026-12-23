"use strict";

// +810 global combat missions P6 (owner REQ 5 Dec 2026): the offer generator for the global catalog.
//
// The global missions are a separate family from the block-1 LU combat catalog: they are offered by their
// own generator, behind their own switch (luMissionsCombatGlobalEnabled, default ON) and their own share
// setting (luMissionsCombatGlobalSharePercent, default 25). A claimed Security agent keeps offering its
// normal LU combat menu; on a share hit this generator offers one global mission from the day's global
// menu instead, and on a miss it returns null so the combat generator (or stock) answers exactly as before.
// 0 % is off. Default 25 means about one offer in four: a mixed menu of LU combat and global missions.
//
// Only chain HEADS are offered from a menu (part 1): the stock settlement offers parts 2 and 3 at the same
// agent after each completion, with the progress recorded by the chain recorder; offering a later part from
// a menu would skip that arc. The 810-row catalog is unchanged; this module only chooses which offerable
// row a pilot sees and authors its reward.
//
// Deserter groups follow the agent's empire: an Amarr agent offers the Amarr Navy deserters, a Caldari agent
// the Caldari Navy deserters, and so on. A non-empire agent offers the Outlaws and renegades group. The other
// eight global groups are global: every Security agent may offer them, within the plan's group max levels
// (combatGlobalPlan.GROUP_LEVELS) and the builder's P3 difficulty caps (baked into the catalog).
//
// Reward: the ISK legs are exactly what combatGlobalCatalog.rewardsFor authors (level pay x the site's
// baked difficulty ratio), the same values the registered shell carries for chain parts 2-3, so part 1
// never pays zero or a different amount and the stock settlement pays it once. LP is NOT authored here:
// the stock runtime pays the level's base LP x system security x Division Connections for every global
// part, offer or chain continuation (go1q 67d; agentMissionRuntime LU seam -> globalMissionPay.js).
//
// Monitor: stats() is the row luMissions.generators.combatGlobal (framework adds offerFaults/unavailable).

const { dayIndex, dailyMenu, pickFromMenuAvoiding, shareRoll, createOfferMemory } = require("./picker");
const { menuSizeOf, RECENT_KEEP, RECENT_BASES } = require("./combatMissions");
const combatCatalog = require("./combatCatalog");
const combatGlobalCatalog = require("./combatGlobalCatalog");
const { closedMissionID, createHeldSet } = require("./heldSet");
const plan = require("./combatGlobalPlan");

const KIND = "combatGlobal";
const ISK_TYPE_ID = 29;
const DEFAULT_SHARE_PERCENT = 25;
// Plan P6 said "menu <=3": with the 5 Dec menu of 16 and the default share of 25 % the same rule gives a
// four-mission global menu per agent and day; never less than 3 while the share is on.
const MIN_GLOBAL_MENU_SIZE = 3;
// Global menu cache: one list per agent and day (share/menu size changes give a different size and key).
const MAX_CACHED_MENUS = 10000;

// The agent's empire -> its own deserter group. Ammatar Navy profiles are tagged Amarr (500003), so they
// follow the Amarr group; a Security agent outside the four empires gets the non-empire group.
const DESERTER_GROUP_BY_FACTION_ID = Object.freeze({
  500001: "caldari_deserters",
  500002: "minmatar_deserters",
  500003: "deserters",
  500004: "gallente_deserters",
});
const DESERTER_GROUPS = new Set(["deserters", "caldari_deserters", "minmatar_deserters", "gallente_deserters", "renegades"]);

function sharePercentOf(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_SHARE_PERCENT;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function deserterGroupOf(entry) {
  return DESERTER_GROUP_BY_FACTION_ID[Number(entry && entry.factionID)] || "renegades";
}

// Every offerable global row (chain head) by level, inside the plan's group max-level table. The catalog
// builder guarantees the rest (IDs, caps, rewards); a row outside the table is not offered.
function indexOfferable(catalog) {
  const index = combatGlobalCatalog.indexCatalog(catalog);
  const byLevel = new Map();
  for (const row of index.byContentID.values()) {
    if (row.part !== 1) continue;
    if (!(plan.GROUP_LEVELS[row.groupKey] || []).includes(row.level)) continue;
    if (!byLevel.has(row.level)) byLevel.set(row.level, []);
    byLevel.get(row.level).push(row);
  }
  for (const rows of byLevel.values()) rows.sort((a, b) => a.contentID - b.contentID);
  return { index, byLevel };
}

function createCombatGlobalMissions({ catalog, agentIndex, isOrdinarySecurityAgent, settings, clock = null,
  getRecord = null, readHistory = null, log = null }) {
  if (!catalog || !agentIndex || typeof isOrdinarySecurityAgent !== "function" || typeof settings !== "function") {
    throw new TypeError("luMissions combatGlobal: catalog, agentIndex, isOrdinarySecurityAgent and settings are required");
  }
  const { index, byLevel } = indexOfferable(catalog);
  const shells = new Map();
  for (const row of index.byContentID.values()) {
    shells.set(row.contentID, Object.freeze(combatGlobalCatalog.shellWithRewards(combatCatalog.buildShell(catalog, row), row)));
  }
  const memory = createOfferMemory({ keep: RECENT_KEEP });
  const menus = new Map();
  const held = createHeldSet();
  const counters = { offers: 0, shareCombat: 0, accepted: 0, quits: 0, completed: 0,
    byLevel: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, byGroup: {} };
  let offerableCount = 0;
  for (const rows of byLevel.values()) offerableCount += rows.length;
  const baseOf = (contentID) => {
    const row = index.byContentID.get(contentID);
    return row ? row.base : null;
  };

  // A later part of a chain counts as its part 1 (the only part ever offered), so one chain is remembered once.
  const heads = new Map();
  for (const chain of catalog.chains || []) for (const part of chain.parts) heads.set(Number(part), Number(chain.parts[0]));
  const headOf = (contentID) => (shells.has(contentID) ? heads.get(contentID) || contentID : null);

  // The group-filtered offerable list for one agent's level: all global groups plus the agent empire's own
  // deserter group (never another empire's deserters).
  function candidatesFor(level, entry) {
    const wantedDeserters = deserterGroupOf(entry);
    return (byLevel.get(level) || [])
      .filter((row) => !DESERTER_GROUPS.has(row.groupKey) || row.groupKey === wantedDeserters)
      .map((row) => row.contentID);
  }

  function globalMenuSize(current, candidateCount) {
    const share = sharePercentOf(current.sharePercent);
    if (share <= 0) return 0;
    const menuSize = menuSizeOf(current.menuSize);
    const shareSlots = Math.round((menuSize * share) / 100);
    return Math.min(candidateCount, menuSize, Math.max(MIN_GLOBAL_MENU_SIZE, shareSlots));
  }

  // The catalog's host pirate (row.factionKey) is only a site-decor owner (every deserter group is "blood"), so the
  // lore pairing is its own table: the pirate whose story the group belongs to. Groups not listed are neutral.
  const GROUP_AFFINITY = Object.freeze({ mordu: "guristas", clones: "serpentis", eom: "blood", mercs: "angels",
    incursion: "sanshas" });
  // A row whose group belongs to the agent's own pirate (employer empire's usual one) starts ahead in the draw.
  const AFFINITY_BONUS = 0x40000000;
  function menuFor(agentID, day, current, candidates, pirateKey = null) {
    const size = globalMenuSize(current, candidates.length);
    if (size <= 0) return [];
    const key = `${agentID}:${day}:${size}:${pirateKey || ""}`;
    const cached = menus.get(key);
    if (cached) {
      // Refresh recency so the oldest unused agent/day is dropped first.
      menus.delete(key);
      menus.set(key, cached);
      return cached;
    }
    const bias = pirateKey
      ? (id) => { const row = index.byContentID.get(id); return row && GROUP_AFFINITY[row.groupKey] === pirateKey ? AFFINITY_BONUS : 0; }
      : null;
    const menu = dailyMenu({ agentID, day, candidates, size, bias });
    menus.set(key, menu);
    while (menus.size > MAX_CACHED_MENUS) menus.delete(menus.keys().next().value);
    return menu;
  }

  function eligible(agentRecord, current = settings()) {
    const share = sharePercentOf(current.sharePercent);
    if (!current.enabled || share <= 0 || !agentRecord || agentRecord.isInSpace === true) return null;
    if (String(agentRecord.missionKind || "") !== "encounter") return null;
    const entry = agentIndex.get(agentRecord.agentID);
    if (!entry) return null;
    const level = Number(entry.level) || 0;
    if (entry.band === "highsec") {
      if (level < 1 || level > Number(current.highSecMaxLevel)) return null;
    } else if (entry.band === "lowsec") {
      if (level < Number(current.lowSecMinLevel) || level > 5) return null;
    } else {
      return null;
    }
    const candidates = candidatesFor(level, entry);
    if (candidates.length === 0) return null;
    if (!isOrdinarySecurityAgent(agentRecord)) return null;
    return { entry, level, candidates, share };
  }

  function claims(agentRecord) {
    return eligible(agentRecord) !== null;
  }

  function rewardsFor(row) {
    const site = catalog.sites && catalog.sites[row.site];
    if (!site || !site.stats || !Number.isFinite(Number(site.stats.ratio))) {
      throw new Error(`combatGlobal ${row.contentID}: no site difficulty`);
    }
    return combatGlobalCatalog.rewardsFor(catalog, row.level, site.stats.ratio);
  }

  function offer(agentRecord, characterID, nowMs, past) {
    const current = settings();
    const found = eligible(agentRecord, current);
    if (!found) return null;
    const agentID = Number(agentRecord.agentID);
    const day = dayIndex(typeof clock === "function" ? clock() : nowMs);
    const { n, recent } = memory.next(characterID, agentID, past, headOf);
    if (!shareRoll({ characterID, agentID, day, n, percent: found.share })) {
      counters.shareCombat += 1;
      return null;
    }
    const menu = menuFor(agentID, day, current, found.candidates, found.entry.pirateKey || null);
    const contentID = pickFromMenuAvoiding({ menu, characterID, agentID, day, n, recent, baseOf,
      avoidBases: RECENT_BASES });
    const row = contentID && index.byContentID.get(contentID);
    const shell = row && shells.get(contentID);
    if (!shell) return null;
    memory.record(characterID, agentID, contentID);
    const reward = rewardsFor(row);
    const mission = JSON.parse(JSON.stringify(shell));
    mission.missionRewards = {
      reward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: reward.isk },
      bonusReward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: reward.bonusISK },
      bonusTimeInterval: reward.bonusMinutes,
    };
    counters.offers += 1;
    counters.byLevel[found.level] = (counters.byLevel[found.level] || 0) + 1;
    counters.byGroup[row.groupKey] = (counters.byGroup[row.groupKey] || 0) + 1;
    return mission;
  }

  // Lifecycle events (stock seam): a chain continuation is offered by the stock settlement with no
  // generator call, so every global content ID counts here, not only the heads this generator offered.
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

  // Monitor row (luMissions.generators.combatGlobal): framework adds offerFaults and unavailable per kind.
  function stats() {
    const current = settings();
    return { registered: shells.size, offerable: offerableCount, offers: counters.offers,
      enabled: current.enabled === true, setting: "luMissionsCombatGlobalEnabled",
      sharePercent: sharePercentOf(current.sharePercent), accepted: counters.accepted, quits: counters.quits,
      completed: counters.completed, shareCombat: counters.shareCombat,
      offersByLevel: { ...counters.byLevel }, offersByGroup: { ...counters.byGroup },
      offerCounterSize: memory.size(), menuSize: menuSizeOf(current.menuSize), recentKeep: RECENT_KEEP,
      recentBases: RECENT_BASES, globalOnly: true };
  }

  if (log && typeof log.info === "function") {
    log.info(`[LuMissions] combatGlobal generator missions=${shells.size} offerable=${offerableCount}`);
  }

  return { kind: KIND, shells: [...shells.values()], claims, offer, onEvent, stats,
    _testing: { eligible, rewardsFor, candidatesFor, deserterGroupOf, globalMenuSize, menuFor,
      recentOf: (characterID, agentID) => memory.recentOf(characterID, agentID), baseOf } };
}

module.exports = { KIND, DEFAULT_SHARE_PERCENT, MIN_GLOBAL_MENU_SIZE, DESERTER_GROUP_BY_FACTION_ID, DESERTER_GROUPS,
  sharePercentOf, deserterGroupOf, createCombatGlobalMissions };
