"use strict";

// The slice of LU's doctrineAuthoring that the career ladders call:
// defineDoctrine, itemTypeIDByName and derivePilotSkills, with the same output
// shape (doctrineID, shipTypeID, hullName, modules, charges, pilotSkills).
//
// LU's doctrine catalog is a luFleetCore item (overlap map row 13). Until core
// offers it, this resolves fits by exact published name against raw eve.js's
// item registry and derives skills from the requiredSkill closure, as LU does.
// It does not validate fits (CPU/powergrid); the ladder fits are LU's own,
// already validated there.

const DEFAULT_SKILL_LEVEL_FLOOR = 4;
const SKILL_CATEGORY_ID = 16;

// LU's COMMON_PILOT_SKILL_LEVELS: support skills every fit needs and no module
// lists as a requirement.
const COMMON_PILOT_SKILL_LEVELS = Object.freeze({
  "Spaceship Command": 5,
  "CPU Management": 5,
  "Power Grid Management": 5,
  "Capacitor Management": 5,
  "Capacitor Systems Operation": 5,
  "Shield Operation": 5,
  "Shield Management": 5,
  "Tactical Shield Manipulation": 4,
  Navigation: 5,
  "Evasive Maneuvering": 5,
  "Weapon Upgrades": 5,
  "Advanced Weapon Upgrades": 5,
  "Shield Upgrades": 5,
  "Energy Grid Upgrades": 5,
});

class DoctrineAuthoringError extends Error {
  constructor(message, data = {}) {
    super(message);
    this.name = "DoctrineAuthoringError";
    this.data = data;
  }
}

function normalizeName(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function parseQuantifiedName(entry) {
  const text = String(entry || "").trim();
  const match = text.match(/^(.*?)\s*[x*]\s*(\d+)$/i);
  if (match) return { name: match[1].trim(), quantity: Math.max(1, Math.trunc(Number(match[2]) || 1)) };
  return { name: text, quantity: 1 };
}

function clampLevel(value) {
  return Math.max(1, Math.min(5, Math.trunc(Number(value) || 0)));
}

// deps: { itemTypeRegistry: { listItemTypes, resolveItemByTypeID },
//         liveFittingState: { getRequiredSkillRequirements } }
function createDoctrineLite(deps = {}) {
  const { itemTypeRegistry, liveFittingState } = deps;
  if (!itemTypeRegistry || !liveFittingState) throw new TypeError("createDoctrineLite requires itemTypeRegistry and liveFittingState");
  let index = null;

  function nameIndex() {
    if (index) return index;
    const published = new Map();
    for (const row of itemTypeRegistry.listItemTypes() || []) {
      if (!row || !(Number(row.typeID) > 0) || !row.name || row.published === false) continue;
      const key = normalizeName(row.name);
      if (!published.has(key)) published.set(key, []);
      published.get(key).push({ typeID: Number(row.typeID), name: row.name });
    }
    index = published;
    return index;
  }

  function hasItemRegistry() {
    return nameIndex().size > 0;
  }

  function itemTypeIDByName(name, context = "") {
    const trimmed = String(name || "").trim();
    const matches = nameIndex().get(normalizeName(trimmed)) || [];
    if (matches.length === 1) return matches[0].typeID;
    const where = context ? ` in ${context}` : "";
    if (matches.length > 1) {
      throw new DoctrineAuthoringError(`"${trimmed}"${where} names ${matches.length} published items`, { name: trimmed, context });
    }
    throw new DoctrineAuthoringError(`no published item named "${trimmed}"${where}`, { name: trimmed, context });
  }

  function itemNameByTypeID(typeID) {
    const record = itemTypeRegistry.resolveItemByTypeID(Number(typeID) || 0);
    return record && record.name ? String(record.name) : null;
  }

  function requiredSkillClosure(typeIDs) {
    const levels = new Map();
    const queue = typeIDs.filter((typeID) => Number(typeID) > 0);
    const seen = new Set();
    while (queue.length) {
      const typeID = queue.shift();
      if (seen.has(typeID)) continue;
      seen.add(typeID);
      for (const requirement of liveFittingState.getRequiredSkillRequirements(typeID) || []) {
        const skillTypeID = Math.trunc(Number(requirement && requirement.skillTypeID) || 0);
        if (skillTypeID <= 0) continue;
        levels.set(skillTypeID, Math.max(clampLevel(requirement.level), levels.get(skillTypeID) || 0));
        queue.push(skillTypeID);
      }
    }
    return levels;
  }

  function derivePilotSkills(typeIDs, options = {}) {
    const floor = clampLevel(options.levelFloor || DEFAULT_SKILL_LEVEL_FLOOR);
    const levels = requiredSkillClosure(Array.isArray(typeIDs) ? typeIDs : []);
    const named = hasItemRegistry()
      ? { ...(options.common === false ? {} : COMMON_PILOT_SKILL_LEVELS), ...(options.extraSkills || {}) }
      : {};
    for (const [skillName, override] of Object.entries(named)) {
      const skillTypeID = itemTypeIDByName(skillName, "pilotSkills override");
      const record = itemTypeRegistry.resolveItemByTypeID(skillTypeID);
      if (!record || Number(record.categoryID) !== SKILL_CATEGORY_ID) {
        throw new DoctrineAuthoringError(`"${skillName}" is not a skill`, { skillName, skillTypeID });
      }
      const level = clampLevel(override && typeof override === "object" ? override.level : override);
      levels.set(skillTypeID, Math.max(level, levels.get(skillTypeID) || 0));
    }
    for (const [skillTypeID, level] of levels) levels.set(skillTypeID, Math.max(level, floor));
    return [...levels.entries()]
      .map(([typeID, level]) => ({ typeID, level, name: itemNameByTypeID(typeID) || `Skill ${typeID}` }))
      .sort((left, right) => left.typeID - right.typeID);
  }

  function defineDoctrine(spec = {}) {
    const doctrineID = String(spec.doctrineID || "").trim();
    if (!doctrineID) throw new DoctrineAuthoringError("defineDoctrine requires a doctrineID", { spec });
    const passthrough = { ...spec };
    for (const key of ["hull", "modules", "charges", "drones", "pilotSkills", "validationOptions"]) delete passthrough[key];
    if (!hasItemRegistry()) {
      return Object.freeze({
        ...passthrough, doctrineID, shipTypeID: 0, hullName: String(spec.hull || "").trim() || null,
        modules: [], charges: [], droneBay: [], defenseFlights: [], pilotSkills: [],
      });
    }
    const shipTypeID = itemTypeIDByName(spec.hull, `${doctrineID} hull`);
    const modules = (spec.modules || []).map((entry) => {
      const { name, quantity } = parseQuantifiedName(entry);
      const typeID = itemTypeIDByName(name, `${doctrineID} modules`);
      return { typeID, quantity, name: itemNameByTypeID(typeID) };
    });
    const moduleTypeIDs = new Set(modules.map((entry) => entry.typeID));
    const charges = Object.entries(spec.charges || {}).map(([moduleName, chargeEntry]) => {
      const moduleTypeID = itemTypeIDByName(moduleName, `${doctrineID} charges`);
      if (!moduleTypeIDs.has(moduleTypeID)) {
        throw new DoctrineAuthoringError(`${doctrineID}: charge keyed to "${moduleName}", which this fit does not carry`);
      }
      const { name, quantity } = parseQuantifiedName(chargeEntry);
      const typeID = itemTypeIDByName(name, `${doctrineID} charges`);
      return { typeID, name: itemNameByTypeID(typeID), moduleTypeIDs: [moduleTypeID], quantityPerModule: quantity };
    });
    const skillOptions = spec.pilotSkills && typeof spec.pilotSkills === "object" ? spec.pilotSkills : {};
    const pilotSkills = derivePilotSkills(
      [shipTypeID, ...modules.map((entry) => entry.typeID), ...charges.map((entry) => entry.typeID)],
      { levelFloor: skillOptions.floor, extraSkills: skillOptions.extra, common: skillOptions.common },
    );
    return Object.freeze({
      ...passthrough,
      doctrineID,
      shipTypeID,
      hullName: itemNameByTypeID(shipTypeID),
      modules,
      charges,
      droneBay: [],
      defenseFlights: [],
      pilotSkills,
    });
  }

  return Object.freeze({ defineDoctrine, derivePilotSkills, hasItemRegistry, itemNameByTypeID, itemTypeIDByName });
}

module.exports = { COMMON_PILOT_SKILL_LEVELS, DoctrineAuthoringError, createDoctrineLite };
