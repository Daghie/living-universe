"use strict";

// "Would this fit fit?" for an All-V pilot: every published skill at V, no
// implants, no boosts, no overheating.
//
// The CPU, powergrid and calibration numbers are the engine's own:
// `buildShipResourceState`, the same call `validateDoctrine` makes, with a
// skill map instead of a character, so the fitting skills, Weapon Upgrades,
// hull role bonuses and T3 subsystem slots and outputs come from the dogma
// engine rather than a second formula. The slot checks reuse the engine's slot,
// hardpoint, subsystem and canFitShip* helpers. What the engine leaves to the
// client is checked here: hardpoint overflow, maxGroupFitted/maxTypeFitted/
// maxGroupOnline across the whole fit, rig size, and capital-size modules on
// subcapitals.

const SLOT_FAMILY_BY_FLAG = Object.freeze([
  [11, 18, "low"],
  [19, 26, "med"],
  [27, 34, "high"],
  [92, 99, "rig"],
  [125, 132, "subsystem"],
]);

function rackOfFlag(flag) {
  for (const [first, last, family] of SLOT_FAMILY_BY_FLAG) {
    if (flag >= first && flag <= last) return family;
  }
  return "";
}

const CAPITAL_MODULE_VOLUME = 3500;

const ONLINE_STATE = Object.freeze({
  online: true,
  damage: 0,
  charge: 0,
  armorDamage: 0,
  shieldCharge: 0,
  incapacitated: false,
});

function buildAllVSkillMap(skillTypeIDs) {
  const skillMap = new Map();
  for (const typeID of skillTypeIDs) {
    skillMap.set(typeID, {
      typeID,
      skillLevel: 5,
      trainedSkillLevel: 5,
      effectiveSkillLevel: 5,
    });
  }
  return skillMap;
}

// engine: { liveFittingState, resolveItemByTypeID }
function createFitChecker({ engine, skillMap }) {
  const lfs = engine.liveFittingState;
  const resolve = engine.resolveItemByTypeID;
  const attributeID = (name) => lfs.getAttributeIDByNames(name);
  const CPU_OUTPUT = attributeID("cpuOutput");
  const POWER_OUTPUT = attributeID("powerOutput");
  const UPGRADE_CAPACITY = attributeID("upgradeCapacity");
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const typeAttr = (typeID, name) => num(lfs.getTypeAttributeValue(typeID, name));

  // modAdd (2) and postAssign (7) on a fitting limit, from the hull and the
  // fitted modules, with the SDE's own filters (required skill or group).
  function applyLimitModifiers(shipItem, fittedItems, item, limitAttributeID, base) {
    let added = 0;
    let assigned = null;
    const requiredSkills = new Set(lfs.getRequiredSkillRequirements(item.typeID).map((entry) => entry.skillTypeID));
    for (const source of [shipItem, ...fittedItems]) {
      const attributes = lfs.getTypeDogmaAttributes(source.typeID);
      for (const effectID of lfs.getTypeDogmaEffects(source.typeID)) {
        const effect = lfs.getEffectTypeRecord(effectID);
        for (const modifier of (effect && effect.modifierInfo) || []) {
          if (Number(modifier.modifiedAttributeID) !== limitAttributeID || modifier.domain !== "shipID") continue;
          if (modifier.func === "LocationRequiredSkillModifier" && !requiredSkills.has(Number(modifier.skillTypeID))) continue;
          if (modifier.func === "LocationGroupModifier" && Number(modifier.groupID) !== Number(item.groupID)) continue;
          if (modifier.func !== "LocationRequiredSkillModifier" && modifier.func !== "LocationGroupModifier") continue;
          const value = num(attributes[String(modifier.modifyingAttributeID)]);
          if (Number(modifier.operation) === 2) added += value;
          else if (Number(modifier.operation) === 7) assigned = value;
        }
      }
    }
    return assigned !== null ? assigned : base + added;
  }

  function shipItemFor(shipTypeID) {
    const ship = resolve(shipTypeID);
    if (!ship) return null;
    return {
      itemID: -1,
      typeID: ship.typeID,
      groupID: ship.groupID,
      categoryID: ship.categoryID,
      itemName: ship.name,
    };
  }

  function fittedItemsFor(modules) {
    return modules.map((module, index) => {
      const type = resolve(module.typeID) || {};
      return {
        itemID: -1000 - index,
        ownerID: 0,
        locationID: -1,
        typeID: module.typeID,
        groupID: type.groupID,
        categoryID: type.categoryID,
        itemName: type.name,
        flagID: module.flag,
        singleton: 1,
        stacksize: 1,
        quantity: -1,
        moduleState: { ...ONLINE_STATE },
      };
    });
  }

  // Checks that hold for one module on one hull whatever else is fitted.
  function moduleProblems(shipItem, fittedItems, item) {
    const problems = [];
    const at = { flag: item.flagID, typeID: item.typeID };
    const type = resolve(item.typeID);
    if (!type) {
      return [{ code: "UNKNOWN_TYPE", ...at }];
    }
    const family = lfs.getRequiredSlotFamily(item.typeID);
    if (!family) {
      return [{ code: "NOT_FITTABLE", ...at }];
    }
    const allowed = lfs.getSlotFlagsForFamily(family, shipItem.typeID, fittedItems, 0);
    if (rackOfFlag(item.flagID) !== family || !allowed.includes(item.flagID)) {
      problems.push({ code: "INVALID_SLOT", family, ...at });
    }
    if (family === "subsystem") {
      if (
        !lfs.isStrategicCruiserType(shipItem.typeID) ||
        lfs.getSubsystemSlotFlag(item.typeID) !== item.flagID ||
        !lfs.isSubsystemCompatibleWithStrategicCruiser(item, shipItem.typeID)
      ) {
        problems.push({ code: "INVALID_SUBSYSTEM", ...at });
      }
    }
    const restriction = lfs.validateShipTypeOrGroupRestriction(item.typeID, shipItem);
    if (!restriction.success) {
      problems.push({ code: "SHIP_RESTRICTION", reason: restriction.errorMsg, ...at });
    }
    // EVE refuses modules over 3,500 m3 on hulls that are not capital-sized;
    // the SDE marks the hull (isCapitalSize), not the module.
    const capitalModule = typeAttr(item.typeID, "isCapitalSize") === 1 ||
      num(type.volume) > CAPITAL_MODULE_VOLUME;
    if (capitalModule && typeAttr(shipItem.typeID, "isCapitalSize") !== 1) {
      problems.push({ code: "CAPITAL_MODULE_ON_SUBCAPITAL", ...at });
    }
    if (family === "rig") {
      const shipRigSize = num(lfs.getShipBaseAttributeValue(shipItem.typeID, "rigSize"));
      const moduleRigSize = typeAttr(item.typeID, "rigSize");
      if (shipRigSize > 0 && moduleRigSize > 0 && shipRigSize !== moduleRigSize) {
        problems.push({ code: "RIG_SIZE_MISMATCH", shipRigSize, moduleRigSize, ...at });
      }
    }
    return problems;
  }

  // The search re-asks the same fit many times (a rebuild repeats every
  // step); a fit's result depends only on hull and modules, so memoise it.
  // Results are read-only to callers.
  const memo = new Map();
  function check(shipTypeID, modules) {
    const key = `${shipTypeID}:${modules.map((module) => `${module.flag}=${module.typeID}`).sort().join(",")}`;
    let result = memo.get(key);
    if (!result) {
      if (memo.size >= 250000) memo.clear();
      result = checkUncached(shipTypeID, modules);
      memo.set(key, result);
    }
    return result;
  }

  function checkUncached(shipTypeID, modules) {
    const shipItem = shipItemFor(shipTypeID);
    if (!shipItem) {
      return {
        ok: false,
        resources: null,
        overflow: { cpu: 0, power: 0, calibration: 0 },
        problems: [{ code: "UNKNOWN_SHIP", typeID: shipTypeID }],
      };
    }
    const fittedItems = fittedItemsFor(modules);
    const problems = [];
    const warnings = [];
    const seenFlags = new Set();
    for (const item of fittedItems) {
      if (seenFlags.has(item.flagID)) {
        problems.push({ code: "SLOT_OCCUPIED", flag: item.flagID, typeID: item.typeID });
      }
      seenFlags.add(item.flagID);
      problems.push(...moduleProblems(shipItem, fittedItems, item));
    }

    // Whole-fit limits the engine checks one fitting action at a time. The
    // engine's module attribute maps leave out the ship-domain modifiers that
    // raise them (command ships and Command Processors add command bursts;
    // the Apostle line resets capacitor booster limits), so those are applied
    // here from the same SDE effects.
    const effectiveAttr = (item, name) => {
      const base = lfs.getTypeAttributeValue(item.typeID, name);
      if (base === null || base === undefined) return null;
      return applyLimitModifiers(shipItem, fittedItems, item, attributeID(name), Number(base));
    };
    const byGroup = new Map();
    const byType = new Map();
    for (const item of fittedItems) {
      byGroup.set(item.groupID, [...(byGroup.get(item.groupID) || []), item]);
      byType.set(item.typeID, [...(byType.get(item.typeID) || []), item]);
    }
    for (const [typeID, items] of byType) {
      const maxType = Number(effectiveAttr(items[0], "maxTypeFitted")) || 0;
      if (maxType > 0 && items.length > maxType) {
        problems.push({ code: "MAX_TYPE_FITTED", typeID, limit: maxType, count: items.length, flag: items[maxType].flagID });
      }
    }
    for (const [groupID, items] of byGroup) {
      const maxGroup = Math.min(...items.map((item) => Number(effectiveAttr(item, "maxGroupFitted")) || Infinity));
      if (Number.isFinite(maxGroup) && items.length > maxGroup) {
        problems.push({ code: "MAX_GROUP_FITTED", groupID, limit: maxGroup, count: items.length, flag: items[maxGroup].flagID, typeID: items[maxGroup].typeID });
      }
      const limited = items.filter((item) => effectiveAttr(item, "maxGroupOnline") !== null);
      if (limited.length > 0) {
        const maxOnline = Math.min(...limited.map((item) => Math.trunc(effectiveAttr(item, "maxGroupOnline"))));
        // EVE fits modules past maxGroupOnline but cannot online them, so
        // they cost no CPU or powergrid. Offline the extras (highest slots)
        // and say so; it is not a fitting error.
        if (items.length > maxOnline) {
          const byFlag = [...items].sort((a, b) => a.flagID - b.flagID);
          for (const item of byFlag.slice(Math.max(0, maxOnline))) {
            item.moduleState = { ...item.moduleState, online: false };
            warnings.push({ code: "OFFLINE_OVER_GROUP_ONLINE_LIMIT", groupID, limit: maxOnline, flag: item.flagID, typeID: item.typeID });
          }
        }
      }
    }
    const hardpoints = lfs.getShipHardpointCounts(shipTypeID, fittedItems, 0);
    const turrets = fittedItems.filter((item) => lfs.typeHasEffectName(item.typeID, "turretFitted"));
    const launchers = fittedItems.filter((item) => lfs.typeHasEffectName(item.typeID, "launcherFitted"));
    if (turrets.length > hardpoints.turret) {
      problems.push({ code: "TURRET_HARDPOINTS_EXCEEDED", limit: hardpoints.turret, count: turrets.length, flag: turrets[hardpoints.turret].flagID, typeID: turrets[hardpoints.turret].typeID });
    }
    if (launchers.length > hardpoints.launcher) {
      problems.push({ code: "LAUNCHER_HARDPOINTS_EXCEEDED", limit: hardpoints.launcher, count: launchers.length, flag: launchers[hardpoints.launcher].flagID, typeID: launchers[hardpoints.launcher].typeID });
    }

    const state = lfs.buildShipResourceState(0, shipItem, { fittedItems, skillMap });
    const attributes = state.attributes || {};
    const resources = {
      cpu: { load: num(state.cpuLoad), output: num(attributes[CPU_OUTPUT]) },
      power: { load: num(state.powerLoad), output: num(attributes[POWER_OUTPUT]) },
      calibration: { load: num(state.upgradeLoad), output: num(attributes[UPGRADE_CAPACITY]) },
    };
    const overflow = {};
    for (const [name, resource] of Object.entries(resources)) {
      const over = resource.load - resource.output;
      overflow[name] = over > 1e-6 ? Math.round(over * 1e6) / 1e6 : 0;
    }
    const resourceOk = overflow.cpu === 0 && overflow.power === 0 && overflow.calibration === 0;
    return {
      ok: resourceOk && problems.length === 0,
      resourceOk,
      resources,
      overflow,
      problems,
      warnings,
    };
  }

  // Problems one candidate module would have in one slot of this hull,
  // ignoring the rest of the fit. Used to filter replacement candidates.
  const hullMemo = new Map();
  function moduleFitsHull(shipTypeID, typeID, flag, otherModules = []) {
    const others = otherModules.filter((module) => module.flag !== flag);
    const key = `${shipTypeID}:${typeID}@${flag}:${others.map((module) => `${module.flag}=${module.typeID}`).sort().join(",")}`;
    if (hullMemo.has(key)) return hullMemo.get(key);
    const shipItem = shipItemFor(shipTypeID);
    if (!shipItem) return [{ code: "UNKNOWN_SHIP", typeID: shipTypeID }];
    const fittedItems = fittedItemsFor([...others, { typeID, flag }]);
    const problems = moduleProblems(shipItem, fittedItems, fittedItems[fittedItems.length - 1]);
    if (hullMemo.size >= 250000) hullMemo.clear();
    hullMemo.set(key, problems);
    return problems;
  }

  function moduleCost(typeID) {
    return {
      cpu: typeAttr(typeID, "cpu"),
      power: typeAttr(typeID, "power"),
      calibration: typeAttr(typeID, "upgradeCost"),
    };
  }

  return { check, moduleFitsHull, moduleCost };
}

module.exports = {
  buildAllVSkillMap,
  createFitChecker,
  rackOfFlag,
};
