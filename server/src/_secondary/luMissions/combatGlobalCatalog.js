"use strict";

// +510 global combat missions (owner GO 2 Dec 2026): block 2 from generated/combat-global.json.
//
// Same site and shell shapes as block 1 (combatCatalog.js) so the runtime, the client and the
// dungeon site service need no new path: one content ID is one fixed mission, its site template is
// answered by templateRegistry for "lu-missions:gen:combatg:<design>:<group>:<level>". The rows carry
// a groupKey (the ID digit) and the host pirate faction whose decor, stock dungeon and scenery the site
// uses; P2 points every wave ship at the group's own mission-only NPC copy (guaranteed loot,
// globalLoot.js) and authors each row's reward from its level and its site's difficulty.
//
// P2 chains (2 Dec 2026): catalog.chains lists 170 chains of three parts and every row names its chain
// and ordinal; this module validates both (indexChains) and configures chains.js with the catalogue the
// registration actually used, so the stock continuation hook answers from the same list.
//
// Design: internal-docs/11-missions-500-plan-20261202.md sections 3-4; ID plan combatGlobalPlan.js;
// chains: internal-docs/24-chains-design-20261202.md.

const { combatGlobalContentID, combatGlobalTemplateID, COMBAT_GLOBAL_ALL_GROUP_KEYS, MAX_LEVEL } = require("./contentIds");
const combatCatalog = require("./combatCatalog");
const chains = require("./chains");
const plan = require("./combatGlobalPlan");
const globalLoot = require("./globalLoot");

const KIND = "combatGlobal";
const CATALOG_FILE = "combat-global.json";
const SOURCE = "lu_missions_gen_global";
const PLACEHOLDER_DUNGEON_ID = 213; // a real level 1 stock security dungeon the client resolves (sample C1)

function rowsOf(catalog) {
  return (catalog && Array.isArray(catalog.missions)) ? catalog.missions : [];
}

// Checks a row against its own IDs so a stale or hand-edited catalog cannot register a mismatched mission.
function checkRow(row) {
  const ids = { design: row.design, groupKey: row.groupKey, level: row.level };
  if (row.contentID !== combatGlobalContentID(ids) || row.templateID !== combatGlobalTemplateID(ids)) {
    throw new Error(`combatGlobal row ${row.contentID}: IDs do not match design ${row.design} ${row.groupKey} L${row.level}`);
  }
  if (!COMBAT_GLOBAL_ALL_GROUP_KEYS.includes(row.groupKey)) throw new Error(`combatGlobal row ${row.contentID}: unknown group`);
  if (row.chainKey !== undefined) {
    if (typeof row.chainKey !== "string" || !row.chainKey) throw new Error(`combatGlobal row ${row.contentID}: bad chainKey`);
    if (!Number.isInteger(row.part) || row.part < 1 || !Number.isInteger(row.totalParts) ||
        row.totalParts < 2 || row.part > row.totalParts) {
      throw new Error(`combatGlobal row ${row.contentID}: bad chain part`);
    }
  }
}

// Chains (owner 2 Dec 2026): `<group>:<level>:chain<n>` with its parts in play order. The parts list is
// the only source of truth for "what follows what"; a row names its chain and its ordinal in it. A
// chained row that no chain lists, a chain part with no row, a duplicated part and a row whose fields
// disagree with its chain all refuse the catalog, so a continuation can never point at a non-mission.
function indexChains(catalog, byContentID) {
  const chains = Array.isArray(catalog.chains) ? catalog.chains : [];
  const chainsByKey = new Map();
  const chainOf = new Map();
  for (const chain of chains) {
    if (!chain || typeof chain.key !== "string" || !chain.key || !Array.isArray(chain.parts) ||
        chain.parts.length < 2) throw new Error(`combatGlobal chain ${chain && chain.key}: wants a key and at least two parts`);
    if (chainsByKey.has(chain.key)) throw new Error(`combatGlobal chain ${chain.key}: duplicate key`);
    const parts = chain.parts.map(Number);
    if (new Set(parts).size !== parts.length) throw new Error(`combatGlobal chain ${chain.key}: duplicate part`);
    parts.forEach((contentID, index) => {
      const row = byContentID.get(contentID);
      if (!row) throw new Error(`combatGlobal chain ${chain.key}: part ${index + 1} ${contentID} is not a mission`);
      if (row.chainKey !== chain.key || row.part !== index + 1 || row.totalParts !== parts.length) {
        throw new Error(`combatGlobal chain ${chain.key}: row ${contentID} disagrees with its chain position`);
      }
      if (chainOf.has(contentID)) throw new Error(`combatGlobal row ${contentID}: in two chains`);
      chainOf.set(contentID, { chainKey: chain.key, groupKey: chain.groupKey, level: chain.level,
        part: index + 1, totalParts: parts.length, nextContentID: index + 1 < parts.length ? parts[index + 1] : null });
    });
    chainsByKey.set(chain.key, { ...chain, parts });
  }
  for (const row of byContentID.values()) {
    if ((row.chainKey !== undefined) !== chainOf.has(row.contentID)) {
      throw new Error(`combatGlobal row ${row.contentID}: chained fields and the chains list disagree`);
    }
  }
  return { chainsByKey, chainOf };
}

function indexCatalog(catalog) {
  const byContentID = new Map();
  const byTemplateKey = new Map();
  for (const row of rowsOf(catalog)) {
    checkRow(row);
    if (byContentID.has(row.contentID)) throw new Error(`combatGlobal row ${row.contentID}: duplicate content ID`);
    byContentID.set(row.contentID, row);
    byTemplateKey.set(`${row.design}:${row.groupKey}:${row.level}`, row);
  }
  const chains = indexChains(catalog, byContentID);
  return { byContentID, byTemplateKey, ...chains };
}

// The reward a mission's offer pays: level pay x the site's difficulty ratio (baked per row by the
// builder from the P0 table). A row without one is a stale catalog, not a zero-reward mission.
function rewardOf(row) {
  const reward = row && row.reward;
  if (!reward || !(reward.isk >= 1) || !(reward.bonusISK >= 1) || !(reward.baseLP >= 1)) {
    throw new Error(`combatGlobal row ${row && row.contentID}: no authored reward (rebuild combat-global.json)`);
  }
  return reward;
}

const ISK_TYPE_ID = 29;

// The stock settlement offers a chain continuation from the registered shell (no generator runs for
// it), so the shell itself must carry the level/difficulty ISK reward or parts 2-3 would pay zero.
// LP is not a shell field: the stock runtime pays the level's base LP x system security x Division
// Connections for every global part, offer or continuation (go1q 67d, luMissions/globalMissionPay.js).
function shellWithRewards(shell, row) {
  const reward = rewardOf(row);
  return { ...shell,
    missionRewards: {
      reward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: reward.isk },
      bonusReward: { rewardTypeID: ISK_TYPE_ID, rewardQuantity: reward.bonusISK },
      bonusTimeInterval: reward.bonusMinutes,
    } };
}

// The fallback catalog of the placeholder shells: every planned ID, one real stock dungeon, plain words.
function placeholderCatalog() {
  const dungeons = {};
  for (let level = 1; level <= MAX_LEVEL; level += 1) dungeons[`guristas:${level}`] = PLACEHOLDER_DUNGEON_ID;
  return {
    dungeons,
    text: { placeholder: { title: "Combat Mission", lines: {
      "messages.mission.briefing": "This mission's details are not available on this server right now.",
      "messages.root.missioninprogress.agentsays": "Finish the job or quit it; I cannot tell you more right now.",
    } } },
  };
}

// When combat-global.json cannot be read or built: one plain shell per planned content ID, so missions
// pilots already accepted keep resolving (the stock reconcile then keeps them); the generator offers
// nothing without a catalog.
function placeholderShells() {
  const catalog = placeholderCatalog();
  return plan.plannedMissions().map((row) => combatCatalog.buildShell(catalog, {
    contentID: row.contentID, templateID: row.templateID, factionKey: "guristas", level: row.level,
    textKey: "placeholder", job: "clear",
  }));
}

// MW-7: the sites name the group's mission-only copy (lu_global_<group>_<stock>), whose rows come from
// generated/combat-global-loot.json. When that file is unreadable the copies do not exist and the rats would not spawn:
// name the stock profile instead (no guaranteed loot, but the site is fought). The boot warns once (luMissionsGlobalLoot).
function withStockProfiles(catalog, row) {
  const prefix = `${globalLoot.PROFILE_PREFIX}${row.groupKey}_`;
  const site = combatCatalog.siteOf(catalog, row);
  const waves = site.waves.map((wave) => ({ ...wave, ships: wave.ships.map(([profileID, ...rest]) =>
    [String(profileID).startsWith(prefix) ? String(profileID).slice(prefix.length) : profileID, ...rest]) }));
  return { ...catalog, sites: { ...catalog.sites, [row.site]: { ...site, waves } } };
}

/** The content kind for content.js: shells of every row, and the gen: template source. */
function contentKind() {
  return {
    kind: KIND,
    file: CATALOG_FILE,
    fallbackShells: placeholderShells,
    shells: (catalog) => {
      const index = indexCatalog(catalog);
      // The continuation hook (missionAuthority) answers from the catalogue that was actually registered.
      chains.configure(catalog);
      return [...index.byContentID.values()].map((row) =>
        shellWithRewards(combatCatalog.buildShell(catalog, row), row));
    },
    templateSource: (catalog) => {
      const index = indexCatalog(catalog);
      return (parsed) => {
        const row = index.byTemplateKey.get(`${parsed.design}:${parsed.groupKey}:${parsed.level}`);
        if (!row) return null;
        return combatCatalog.buildTemplate(globalLoot.load() ? catalog : withStockProfiles(catalog, row), row);
      };
    },
  };
}

// Reward vs level and difficulty (owner 2 Dec 2026: a mission's reward matches its level AND its
// difficulty). The level's stock pay is the basis; a site's EHP ratio against its level envelope
// (0.7-1.3, checked by the builder) scales the ISK legs, so a harder site of the same level pays
// more. LP stays the level's base LP: stock scales it by system security and Division Connections,
// not by the site. The P6 generator authors the ISK legs on each offer; the LP is paid from
// catalog.pay[level].baseLP by the stock runtime for every chain part (go1q 67d). P1 pins the table.
function rewardsFor(catalog, level, difficulty) {
  const pay = catalog && catalog.pay && catalog.pay[level];
  if (!pay) throw new Error(`combatGlobal reward: no stock pay for level ${level}`);
  const ratio = Number(difficulty);
  const band = (catalog && catalog.band) || { min: 0.7, max: 1.3 };
  if (!Number.isFinite(ratio) || ratio < band.min || ratio > band.max) {
    throw new RangeError(`combatGlobal reward: difficulty ${difficulty} outside ${band.min}-${band.max}`);
  }
  return {
    isk: Math.max(1, Math.round(pay.isk * ratio)),
    bonusISK: Math.max(1, Math.round(pay.bonusISK * ratio)),
    bonusMinutes: pay.bonusMinutes,
    baseLP: pay.baseLP,
  };
}

module.exports = { KIND, CATALOG_FILE, SOURCE, PLACEHOLDER_DUNGEON_ID, placeholderShells, indexCatalog, contentKind,
  rewardsFor, rewardOf, shellWithRewards };
