"use strict";

// Off-grid salvage (step 3, phase 4). A member takes a bookmark from the
// corp's To Salvage folder and works the corp's wrecks at that spot: each
// wreck's loot goes to the corp hangar's division 1 through eve.js's
// itemCustody, as a player loots it (blueprint copies stay copies), the wreck
// is salvaged with eve.js's own chance and reward pools, the salvage goes to
// the same division, and the bookmark is deleted.
//
// Off grid means no player is in the system to see it, so nothing flies:
// the work is the salvager module's outcome, not its cycles in space. The
// rules are eve.js's (space/modules/salvagerRuntime.js):
// - chance = the wreck's access difficulty + the module's access bonus
//   (attr 902), rolled once a cycle until it lands;
// - rewards from buildSalvageRewardEntries, the same pools a player's
//   salvager draws from;
// - a salvaged wreck is gone.
//
// Only the corp's own wrecks are touched (loot rights). A wreck the member
// can't salvage (chance 0, e.g. a sleeper wreck with a low bonus) still has
// its loot taken and is left to expire, as a player would leave it.
//
// eve.js keeps native NPC wrecks only while their system's scene is loaded
// (an empty system with player-owned wrecks stays loaded for up to 2 hours;
// checked live 2026-11-09: site rats' wrecks carry no dungeon tag, so they go
// with the scene too) and never across a restart. A To Salvage bookmark whose
// wrecks are gone is deleted with nothing found, and the member goes
// on to the next one in the same window.

// How far from the bookmark a wreck still counts as on its site. Combat
// sites spread over tens of km; a grid is far larger.
const SITE_RADIUS_METERS = 300_000;
// A member gives up on a wreck after this many failed cycles.
const MAX_CYCLES_PER_WRECK = 100;
// eve.js's accessDifficultyBonus attribute.
const ATTRIBUTE_ACCESS_DIFFICULTY_BONUS = 902;
const SALVAGING_SKILL_TYPE_ID = 25863;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function toFinite(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function errorText(error) {
  return (error && (error.errorMsg || error.code || error.message)) || String(error);
}

function distance(a, b) {
  const dx = toFinite(a && a.x) - toFinite(b && b.x);
  const dy = toFinite(a && a.y) - toFinite(b && b.y);
  const dz = toFinite(a && a.z) - toFinite(b && b.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

// The salvager's access bonus as eve.js's dogma computes it: the module's
// 902 is pre-multiplied by the Salvaging level (effect 4801), then rigs and
// implants add their own 902 (effect 2794).
function salvageAccessBonus({ moduleTypeID, salvagingLevel, extraTypeIDs = [], typeAttributes } = {}) {
  if (typeof typeAttributes !== "function") return 0;
  const attr = (typeID) => toFinite((typeAttributes(typeID) || {})[ATTRIBUTE_ACCESS_DIFFICULTY_BONUS], 0);
  const base = attr(toPositiveInt(moduleTypeID, 0)) * Math.max(0, Math.min(5, toFinite(salvagingLevel, 0)));
  return extraTypeIDs.reduce((sum, typeID) => sum + attr(toPositiveInt(typeID, 0)), base);
}

// A salvage drone's access bonus as eve.js's dogma computes it. The drone
// takes its owner's skill modifiers (charID domain), not the ship's, so
// Salvaging does not apply to it. Each skill whose own 902 or 3110 is set
// adds that value times its level to every drone that requires the skill:
// Salvage Drone Operation (effects 5170 + 5168) and Salvage Drone
// Specialization (8105 + 8104).
const DRONE_SKILL_BONUS_ATTRIBUTES = [ATTRIBUTE_ACCESS_DIFFICULTY_BONUS, 3110];

function salvageDroneAccessBonus({ droneTypeID, skillLevels, typeAttributes } = {}) {
  if (typeof typeAttributes !== "function") return 0;
  const attributes = typeAttributes(toPositiveInt(droneTypeID, 0)) || {};
  const base = toFinite(attributes[ATTRIBUTE_ACCESS_DIFFICULTY_BONUS], 0);
  if (base <= 0) return 0;
  const levelOf = typeof skillLevels === "function" ? skillLevels : (typeID) => toFinite(skillLevels && skillLevels.get && skillLevels.get(typeID), 0);
  return requiredSkillsOf(attributes).reduce((sum, { skillTypeID }) => {
    const skill = typeAttributes(skillTypeID) || {};
    const level = Math.max(0, Math.min(5, toFinite(levelOf(skillTypeID), 0)));
    return sum + DRONE_SKILL_BONUS_ATTRIBUTES.reduce((add, attributeID) => add + toFinite(skill[attributeID], 0) * level, 0);
  }, base);
}

// A type's required skills (requiredSkill1..6 and their levels).
const REQUIRED_SKILL_ATTRIBUTES = [[182, 277], [183, 278], [184, 279], [1285, 1286], [1289, 1287], [1290, 1288]];

function requiredSkillsOf(attributes = {}) {
  return REQUIRED_SKILL_ATTRIBUTES
    .map(([skillAttributeID, levelAttributeID]) => ({
      skillTypeID: toPositiveInt(attributes[skillAttributeID], 0),
      level: Math.max(1, toPositiveInt(attributes[levelAttributeID], 1)),
    }))
    .filter((entry) => entry.skillTypeID > 0);
}

function createOffGridSalvage(deps = {}) {
  const { bookmarks, wrecks, salvager, home } = deps;
  for (const [name, value] of Object.entries({ bookmarks, wrecks, salvager, home })) {
    if (!value) throw new TypeError(`createOffGridSalvage requires ${name}`);
  }
  const getScene = typeof deps.getScene === "function" ? deps.getScene : () => null;
  // A random stream per wreck, seeded by its key, so a run interrupted after
  // the salvage was deposited rolls the same salvage again (its receipt then
  // answers duplicate instead of mismatching).
  const createRandom = typeof deps.createRandom === "function" ? deps.createRandom : () => Math.random;
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const log = deps.log || null;

  function playerPresent(systemID) {
    const scene = getScene(systemID);
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  // The corp's live wrecks around a bookmark.
  function wrecksAt(bookmark, corporationID) {
    const systemID = toPositiveInt(bookmark && bookmark.locationID, 0);
    const spot = { x: bookmark && bookmark.x, y: bookmark && bookmark.y, z: bookmark && bookmark.z };
    const nowMs = now();
    return (wrecks.listNativeWrecks() || []).filter((wreck) => wreck &&
      toPositiveInt(wreck.systemID, 0) === systemID &&
      (toPositiveInt(wreck.lootRightCorpID, 0) === corporationID || toPositiveInt(wreck.corporationID, 0) === corporationID) &&
      !(toFinite(wreck.expiresAtMs, 0) > 0 && toFinite(wreck.expiresAtMs, 0) <= nowMs) &&
      distance(wreck.position, spot) <= SITE_RADIUS_METERS);
  }

  // What eve.js's salvager reads off a native wreck entity; it looks the
  // rest (source NPC, faction) up from the wreck record itself.
  function wreckLike(wreck) {
    return {
      itemID: toPositiveInt(wreck.wreckID, 0),
      typeID: toPositiveInt(wreck.typeID, 0),
      itemName: wreck.itemName,
      kind: "wreck",
      nativeNpcWreck: true,
    };
  }

  function removeWreck(wreck) {
    const wreckID = toPositiveInt(wreck.wreckID, 0);
    const scene = getScene(toPositiveInt(wreck.systemID, 0));
    // destroyNativeWreck without a loaded scene would load the system.
    return scene
      ? wrecks.destroyNativeWreck(wreckID, { scene, broadcast: true })
      : wrecks.removeNativeWreckCascade(wreckID);
  }

  // eve.js restarts transient wreck IDs after a reboot, so a wreck's keys
  // carry its creation time too.
  function wreckKey(wreck) {
    return `${toPositiveInt(wreck.wreckID, 0)}:${Math.trunc(toFinite(wreck.createdAtMs, 0))}`;
  }

  // The member works each wreck with its best tool: a salvager module or a
  // salvage drone (2026-11-09: drones count off grid too). units:
  // [{ kind: "module" | "drone", typeID, accessBonusPercent }].
  function bestUnit(like, units) {
    let best = null;
    for (const unit of units) {
      const snapshot = salvager.buildSalvageChanceSnapshot(like, toFinite(unit.accessBonusPercent, 0)) || {};
      const chancePercent = toFinite(snapshot.chancePercent, 0);
      if (!best || chancePercent > best.chancePercent) best = { unit, chancePercent };
    }
    return best || { unit: null, chancePercent: 0 };
  }

  // systemID: where the wreck is; its goods go to the corp office closest to it.
  function salvageWreck({ corporationID, wreck, units, systemID }) {
    const wreckID = toPositiveInt(wreck.wreckID, 0);
    const key = wreckKey(wreck);
    const random = createRandom(`dc-salvage:${key}`);
    const result = { wreckID, loot: [], rewards: [], cycles: 0, salvaged: false };
    for (const item of wrecks.listNativeWreckItemsForWreck(wreckID) || []) {
      // Keyed by the wreck row, acting as the corp: whichever member
      // retries an interrupted run, it is the same transfer.
      const idempotencyKey = `dc-salvage:${key}:${item.wreckItemID}`;
      const moved = home.dropToHangar({
        corporationID,
        division: 1,
        nearSystemID: systemID,
        actorID: corporationID,
        key: idempotencyKey,
        items: [{ wreckID, wreckItemID: item.wreckItemID, idempotencyKey }],
      });
      if (!moved || moved.success !== true) {
        return { ...result, success: false, errorMsg: (moved && moved.errorMsg) || "SALVAGE_LOOT_NOT_MOVED" };
      }
      result.loot.push({ typeID: toPositiveInt(item.typeID, 0), quantity: toPositiveInt(item.quantity, 1) });
    }
    const like = wreckLike(wreck);
    const { unit, chancePercent } = bestUnit(like, units);
    if (chancePercent <= 0) return { ...result, success: true, chancePercent };
    result.unit = { kind: unit.kind || "module", typeID: toPositiveInt(unit.typeID, 0) };
    while (result.cycles < MAX_CYCLES_PER_WRECK) {
      result.cycles += 1;
      if (random() * 100 < chancePercent) {
        result.salvaged = true;
        break;
      }
    }
    if (!result.salvaged) return { ...result, success: true, chancePercent };
    const rewards = salvager.buildSalvageRewardEntries(like, { callbacks: { random } }) || [];
    const items = rewards.map((entry) => ({ typeID: toPositiveInt(entry.itemType, 0), quantity: toPositiveInt(entry.quantity, 0) }))
      .filter((entry) => entry.typeID && entry.quantity);
    const receiptKey = `dc-salvage:${key}`;
    if (items.length > 0) {
      const deposited = home.dropToHangar({ corporationID, division: 1, items, key: receiptKey, nearSystemID: systemID });
      if (!deposited || deposited.success !== true) {
        return { ...result, success: false, errorMsg: (deposited && deposited.errorMsg) || "SALVAGE_DEPOSIT_FAILED" };
      }
    }
    result.rewards = items;
    const removed = removeWreck(wreck);
    if (!removed || removed.success !== true) {
      if (log) log.warn(`[OffGridSalvage] wreck ${wreckID} salvaged but not removed: ${errorText(removed)}`);
    } else if (items.length > 0 && typeof home.releaseReceipt === "function") {
      // The wreck is gone, so no retry can come: its receipt is done.
      home.releaseReceipt(receiptKey, corporationID);
    }
    return { ...result, success: true, chancePercent };
  }

  // One To Salvage bookmark, worked by one member. Returns what came of it;
  // the bookmark is deleted once every wreck there is done.
  // units: the member's salvage tools (see bestUnit); a bare
  // accessBonusPercent stands for one salvager module.
  function salvageSite({ corporationID, characterID, bookmark, accessBonusPercent = 0, units = null } = {}) {
    const tools = Array.isArray(units) && units.length > 0
      ? units
      : [{ kind: "module", typeID: 0, accessBonusPercent }];
    const corpID = toPositiveInt(corporationID, 0);
    const charID = toPositiveInt(characterID, 0);
    const bookmarkID = toPositiveInt(bookmark && bookmark.bookmarkID, 0);
    if (!corpID || !charID || !bookmarkID) return { success: false, errorMsg: "SALVAGE_SITE_INVALID" };
    const systemID = toPositiveInt(bookmark.locationID, 0);
    if (playerPresent(systemID)) return { success: false, errorMsg: "SALVAGE_PLAYER_IN_SYSTEM" };
    const summary = { bookmarkID, systemID, wrecks: [], loot: [], rewards: [] };
    for (const wreck of wrecksAt(bookmark, corpID)) {
      let done;
      try {
        done = salvageWreck({ corporationID: corpID, wreck, units: tools, systemID });
      } catch (error) {
        done = { success: false, errorMsg: errorText(error) };
      }
      if (!done.success) {
        if (log) log.warn(`[OffGridSalvage] bookmark ${bookmarkID} wreck ${wreck.wreckID}: ${done.errorMsg}`);
        // The bookmark stays in To Salvage; the next run picks up the rest.
        return { success: false, errorMsg: done.errorMsg, data: summary };
      }
      summary.wrecks.push({ wreckID: done.wreckID, salvaged: done.salvaged, cycles: done.cycles, ...(done.unit ? { unit: done.unit } : {}) });
      summary.loot.push(...done.loot);
      summary.rewards.push(...done.rewards);
    }
    const moved = bookmarks.markDone({ corporationID: corpID, bookmarkIDs: [bookmarkID] });
    if (!moved || moved.success !== true) {
      return { success: false, errorMsg: (moved && moved.errorMsg) || "SALVAGE_BOOKMARK_NOT_DELETED", data: summary };
    }
    return { success: true, data: summary };
  }

  return { salvageSite, wrecksAt };
}

module.exports = {
  createOffGridSalvage,
  salvageAccessBonus,
  salvageDroneAccessBonus,
  requiredSkillsOf,
  SITE_RADIUS_METERS,
  MAX_CYCLES_PER_WRECK,
  SALVAGING_SKILL_TYPE_ID,
};
