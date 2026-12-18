"use strict";

// Salvage runs as a logistics pilot's idle work (step 3, phase 4; the user
// chose logistics pilots on 2026-11-09). A logistics pilot flies them in its
// dedicated salvage ship (2026-11-09): its second ship, a step of
// the Salvager sub occupation ("[Auto Corp] Salvager <N>" fits;
// lib/careers/occupations), which the corp builds and the member takes from
// the corp hangar and fits through a ship order. In a simulation window, a
// logistics member with that ship takes the oldest bookmark in the corp's
// To Salvage folder and salvages it off grid (lib/salvage/offGridSalvage).
//
// The access bonus is what eve.js's dogma gives that fit: each salvager's
// accessDifficultyBonus times the member's Salvaging level, plus the rigs'
// (and implants', none for members) own bonus. A fit with several salvagers
// uses the best one: a wreck is salvaged by one module at a time here.
// Salvage drones in the fit's drone bay count too (2026-11-09),
// each drone type the member has the skills for: a wreck goes to whichever
// tool, module or drone, has the best chance on it.

const {
  salvageAccessBonus,
  salvageDroneAccessBonus,
  requiredSkillsOf,
  SALVAGING_SKILL_TYPE_ID,
} = require("./offGridSalvage");

const SALVAGE_BRANCH = "salvage";
const ATTRIBUTE_ACCESS_DIFFICULTY_BONUS = 902;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

// deps: { fits (autoCorpFits), ladders (corpLadders: getBranchLadder),
//   bookmarks (salvageBookmarks), offGrid (offGridSalvage),
//   typeAttributes(typeID), skillLevel(characterID, typeID),
//   shipDrones?(shipItemID) -> Map typeID -> count, systemName?(systemID),
//   areaSystems?(member) -> [{ systemID, jumps }] | null (operation centers,
//   step 5: a salvager takes only To Salvage bookmarks whose system is in its
//   base's area; null takes any), log? }
function createSalvageWork(deps = {}) {
  const { fits, ladders, bookmarks, offGrid } = deps;
  for (const [name, value] of Object.entries({ fits, ladders, bookmarks, offGrid })) {
    if (!value) throw new TypeError(`createSalvageWork requires ${name}`);
  }
  if (typeof deps.typeAttributes !== "function") throw new TypeError("createSalvageWork requires typeAttributes");
  if (typeof deps.skillLevel !== "function") throw new TypeError("createSalvageWork requires skillLevel");
  const { typeAttributes, skillLevel } = deps;
  const systemName = typeof deps.systemName === "function" ? deps.systemName : (id) => String(id);
  // What the member's real ship carries in its drone bay: Map typeID -> count.
  // A drone counts only when the ship actually has it ("if the fit has it and
  // the pilot has them, they use it"; 2026-11-09).
  const shipDrones = typeof deps.shipDrones === "function" ? deps.shipDrones : () => new Map();
  // A member flying a site on grid (lib/salvage/onGridSalvage) does no
  // other work: a member runs one job at a time.
  const flyingOnGrid = typeof deps.flyingOnGrid === "function" ? deps.flyingOnGrid : () => null;
  const areaSystems = typeof deps.areaSystems === "function" ? deps.areaSystems : () => null;

  const bonusOf = (typeID) => Number((typeAttributes(typeID) || {})[ATTRIBUTE_ACCESS_DIFFICULTY_BONUS]) || 0;

  // The fit's best salvager and the rest of its 902 sources, or null.
  function salvageKit(fit) {
    const moduleTypeIDs = [...new Set(((fit && fit.moduleLines) || []).map((entry) => toPositiveInt(entry.typeID, 0)).filter(Boolean))];
    const sources = moduleTypeIDs.filter((typeID) => bonusOf(typeID) > 0);
    // A salvager requires the Salvaging skill and cycles (duration, attr
    // 73); salvage rigs add their own 902 to it (effect 2794).
    const needsSalvaging = (typeID) => {
      const attributes = typeAttributes(typeID) || {};
      return requiredSkillsOf(attributes).some(({ skillTypeID }) => skillTypeID === SALVAGING_SKILL_TYPE_ID) &&
        Number(attributes[73]) > 0;
    };
    const salvagers = sources.filter(needsSalvaging);
    if (salvagers.length === 0) return null;
    const best = salvagers.reduce((left, right) => (bonusOf(right) > bonusOf(left) ? right : left));
    const extras = sources.filter((typeID) => !salvagers.includes(typeID));
    // A rig fitted twice counts twice.
    const counted = extras.flatMap((typeID) => {
      const line = ((fit && fit.moduleLines) || []).find((entry) => entry.typeID === typeID);
      return Array(Math.max(1, toPositiveInt(line && line.count, 1))).fill(typeID);
    });
    return { moduleTypeID: best, extraTypeIDs: counted };
  }

  // The fit's salvage drones the member can fly, as salvage tools:
  // [{ kind: "drone", typeID, count, accessBonusPercent }].
  // carried: what the ship's drone bay holds (Map typeID -> count); anything
  // else means nothing is aboard.
  function droneUnits(fit, levelOf, carried = null) {
    const units = [];
    for (const line of (fit && fit.droneLines) || []) {
      const typeID = toPositiveInt(line.typeID, 0);
      const inBay = carried instanceof Map ? toPositiveInt(carried.get(typeID), 0) : 0;
      const count = Math.min(toPositiveInt(line.count, 0), inBay);
      if (!typeID || !count || bonusOf(typeID) <= 0) continue;
      const attributes = typeAttributes(typeID) || {};
      const trained = requiredSkillsOf(attributes).every(({ skillTypeID, level }) => levelOf(skillTypeID) >= level);
      if (!trained) continue;
      const accessBonusPercent = salvageDroneAccessBonus({ droneTypeID: typeID, skillLevels: levelOf, typeAttributes });
      units.push({ kind: "drone", typeID, count, accessBonusPercent });
    }
    return units;
  }

  // Runs one salvage run in a member's window. Returns { worked, note,
  // systemID?, data? }: worked false when there was nothing to do.
  // salvagingLevel: the member's trained level when the caller has it (the
  // simulation reads its actor's skills); otherwise skillLevel is asked.
  // The member's salvage ship and the rung it was fitted for: the highest
  // salvage branch rung among the ships it took, or null.
  function salvageShipOf(member, corporationID) {
    const rungs = ladders.getBranchLadder(SALVAGE_BRANCH, corporationID) || [];
    let best = null;
    for (const hull of Array.isArray(member.hangar) ? member.hangar : []) {
      if (hull.branchID !== SALVAGE_BRANCH) continue;
      const typeID = toPositiveInt(hull.typeID, 0);
      // A hull whose rung id the ladder no longer has (renamed fits, older
      // ladders) counts as the lowest step on its hull type.
      const rung = rungs.find((entry) => entry.rungID === hull.rungID && entry.hullTypeID === typeID) ||
        rungs.find((entry) => entry.hullTypeID === typeID);
      if (rung && (!best || rung.index > best.rung.index)) best = { hull, rung };
    }
    return best;
  }

  // skillLevels: the member's trained levels (Map typeID -> level) when the
  // caller has them; skillLevel is asked for the rest.
  function run({ member, salvagingLevel, skillLevels } = {}) {
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const characterID = toPositiveInt(member && member.characterID, 0);
    if (!corporationID || !characterID) return { worked: false, note: "no corp" };
    const flying = flyingOnGrid(characterID);
    if (flying) return { worked: false, note: `salvaging on grid${flying.where ? ` in ${flying.where}` : ""}` };
    const ship = salvageShipOf(member, corporationID);
    if (!ship) return { worked: false, note: "no salvage ship yet" };
    const { hull, rung } = ship;
    // What the ship was fitted with: its step's saved fit.
    const fit = rung.fit ? fits.describe(corporationID, rung.fit.fittingID) : null;
    if (!fit) return { worked: false, note: `no saved ${(rung.closed && rung.closed.detail) || rung.label} fit` };
    const levelOf = (typeID) => {
      if (typeID === SALVAGING_SKILL_TYPE_ID && salvagingLevel !== null && salvagingLevel !== undefined && Number.isFinite(Number(salvagingLevel))) {
        return Number(salvagingLevel);
      }
      if (skillLevels instanceof Map && skillLevels.has(typeID)) return Number(skillLevels.get(typeID)) || 0;
      return Number(skillLevel(characterID, typeID)) || 0;
    };
    const kit = salvageKit(fit);
    let carried = new Map();
    try {
      carried = shipDrones(toPositiveInt(hull.itemID, 0)) || new Map();
    } catch (error) {
      if (deps.log) deps.log.warn(`[SalvageWork] drone bay of ship ${hull.itemID} unreadable: ${error.message}`);
    }
    const drones = droneUnits(fit, levelOf, carried);
    if (!kit && drones.length === 0) {
      const hasDrones = ((fit && fit.droneLines) || []).some((line) => bonusOf(toPositiveInt(line.typeID, 0)) > 0);
      return { worked: false, note: hasDrones ? `${fit.name}'s salvage drones are not aboard or not trained` : `${fit.name} has no salvager` };
    }
    const level = levelOf(SALVAGING_SKILL_TYPE_ID);
    if (!(level >= 1)) return { worked: false, note: "not trained in Salvaging yet" };
    const waiting = bookmarks.listToSalvage(corporationID)
      .slice()
      .sort((left, right) => toPositiveInt(left.bookmarkID, 0) - toPositiveInt(right.bookmarkID, 0));
    if (waiting.length === 0) return { worked: false, note: "nothing in To Salvage" };
    // Only the sites in the base's area (step 5).
    let area = null;
    try {
      area = areaSystems(member);
    } catch (error) {
      if (deps.log) deps.log.warn(`[SalvageWork] area of ${characterID} unreadable: ${error.message}`);
    }
    const inArea = Array.isArray(area) ? new Set(area.map((entry) => toPositiveInt(entry && entry.systemID, 0))) : null;
    const queue = inArea ? waiting.filter((bookmark) => inArea.has(toPositiveInt(bookmark.locationID, 0))) : waiting;
    if (queue.length === 0) return { worked: false, note: "nothing in To Salvage inside its base's radius" };
    const units = [
      ...(kit ? [{ kind: "module", typeID: kit.moduleTypeID, accessBonusPercent: salvageAccessBonus({ ...kit, salvagingLevel: level, typeAttributes }) }] : []),
      ...drones,
    ];
    let lastError = null;
    let emptied = 0;
    let lastEmpty = null;
    for (const bookmark of queue) {
      const done = offGrid.salvageSite({ corporationID, characterID, bookmark, units });
      if (done.success) {
        const data = done.data;
        // A site whose wrecks are already gone (expired, or lost with its
        // scene or a restart) is deleted and costs no time: go on
        // to the next one in the same window.
        if (data.wrecks.length === 0) {
          emptied += 1;
          lastEmpty = { bookmark, data };
          continue;
        }
        const salvaged = data.wrecks.filter((wreck) => wreck.salvaged).length;
        const where = systemName(data.systemID);
        const cleared = emptied > 0 ? ` (and cleared ${emptied} empty site${emptied === 1 ? "" : "s"})` : "";
        const note = `salvaged ${salvaged} of ${data.wrecks.length} wrecks at ${bookmark.memo || "a bookmark"} in ${where}${cleared}`;
        return { worked: true, note, systemID: data.systemID, data };
      }
      // A player is in that system (it waits for on-grid salvage) or the run
      // failed part way: try the next bookmark.
      lastError = done.errorMsg;
    }
    if (lastEmpty) {
      const where = systemName(lastEmpty.data.systemID);
      const note = emptied === 1
        ? `found no wrecks left at ${lastEmpty.bookmark.memo || "a bookmark"} in ${where}`
        : `found no wrecks left at ${emptied} To Salvage sites`;
      return { worked: true, note, systemID: lastEmpty.data.systemID, data: lastEmpty.data };
    }
    return { worked: false, note: lastError === "SALVAGE_PLAYER_IN_SYSTEM" ? "every To Salvage site has a player in its system" : `salvage failed: ${String(lastError || "unknown").toLowerCase()}` };
  }

  // shipDrones: the drone bay reader, shared with on-grid salvage.
  return { run, salvageKit, droneUnits, salvageShipOf, shipDrones };
}

module.exports = { createSalvageWork, SALVAGE_BRANCH };
