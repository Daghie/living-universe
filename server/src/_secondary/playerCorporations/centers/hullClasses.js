"use strict";

// Operation centers (step 4a): which hull class a member's active ship is, for
// the security floors. A combat pilot's class comes from the combat group
// table in playerCorpFieldWork (covert ops count as a frigate). A miner's comes
// from the ship's group name.
//
// Mining ship group names, verified against eve.js type data on a live server
// (`resolveItemByTypeID(typeID).groupName`, 2026-11-12): the Venture is
// "Frigate"; Prospect and Endurance are "Expedition Frigate"; the barges are
// "Mining Barge"; the exhumers "Exhumer"; Porpoise and Orca "Industrial
// Command Ship"; Rorqual "Capital Industrial Ship". The newer mining
// destroyers are "Destroyer" (Pioneer, Pioneer Consortium Issue) and "Command
// Destroyer" (Outrider), and the mining command ship Odysseus is "Expedition
// Command Ship" (checked in the server's itemTypes, 2026-11-24). "Mining
// Frigate" is kept for older type data.
//
// This table applies to miners only: a combat pilot's destroyer is classed by
// the combat table.

const { hullClassForGroup } = require("../playerCorpFieldWork");

const MINING_CLASS_BY_GROUP = Object.freeze({
  "Mining Frigate": "mining_frigate",
  Frigate: "mining_frigate",
  "Expedition Frigate": "mining_frigate",
  Destroyer: "mining_frigate",
  "Command Destroyer": "mining_frigate",
  "Mining Barge": "barge",
  Exhumer: "exhumer",
  "Industrial Command Ship": "industrial_command",
  "Capital Industrial Ship": "industrial_command",
  "Expedition Command Ship": "industrial_command",
});

// Explorers and salvagers (careers explorer and logistics, step 5) are floored
// by the combat table: their hull class is a combat class.
const KIND_BY_CAREER = Object.freeze({ miner: "mining", combat: "combat", explorer: "combat", logistics: "combat" });

function createHullClasses(deps = {}) {
  if (typeof deps.groupNameOf !== "function") throw new TypeError("createHullClasses requires groupNameOf");
  const { groupNameOf } = deps;

  function groupOf(typeID) {
    try {
      return String(groupNameOf(typeID) || "");
    } catch (_) {
      return "";
    }
  }

  // { kind, hullClass, hullName } or null (no hull, an unknown group, or a
  // career that is not placed by survival).
  function classOf(member, hull) {
    const kind = KIND_BY_CAREER[member && member.careerRole];
    const typeID = Math.trunc(Number(hull && hull.typeID)) || 0;
    if (!kind || !typeID) return null;
    const group = groupOf(typeID);
    if (!group) return null;
    let hullClass = null;
    if (kind === "mining") {
      hullClass = MINING_CLASS_BY_GROUP[group] || null;
    } else {
      hullClass = hullClassForGroup(group);
      if (hullClass === "covert_ops") hullClass = "frigate";
    }
    if (!hullClass) return null;
    return { kind, hullClass, hullName: hull && hull.name ? String(hull.name) : null };
  }

  return Object.freeze({ classOf });
}

module.exports = { createHullClasses, MINING_CLASS_BY_GROUP, KIND_BY_CAREER };
