"use strict";

const {
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");

const spaceRuntime = require(path.join(__dirname, "../runtime"));
const {
  buildNpcDefinition,
  listNpcProfiles,
} = require(path.join(__dirname, "./npcData"));
const npcService = require(path.join(__dirname, "./npcService"));
const {
  buildWeaponModuleSnapshot,
} = require(path.join(__dirname, "../combat/weaponDogma"));
const {
  resolveItemByTypeID,
} = require(path.join(__dirname, "../../services/inventory/itemTypeRegistry"));
const {
  getNpcCapabilityTypeID,
  isNpcChargeCompatibleWithModule,
} = require(path.join(__dirname, "./npcCapabilityResolver"));
const {
  ENTITY_TYPE,
} = require(path.join(__dirname, "../entityConstants"));

const { createNpcFightScenarios, NPCTEST_OPERATOR_KIND,
  NPCTEST2_OPERATOR_KIND, NPCTEST_DEFAULT_AMOUNT,
} = require(path.join(__dirname, "./npcFightScenarios"));

const scenarios = createNpcFightScenarios({ npcService, buildNpcDefinition,
  listNpcProfiles, buildWeaponModuleSnapshot, resolveItemByTypeID,
  getNpcCapabilityTypeID, isNpcChargeCompatibleWithModule, ENTITY_TYPE });
function toPositiveInt(value, fallback = 0) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : fallback;
}

function spawnNpcTestForSession(session, options = {}) {
  if (!session || !session._space) {
    return {
      success: false,
      errorMsg: "NOT_IN_SPACE",
    };
  }

  const systemID = toPositiveInt(session._space.systemID, 0);
  const shipID = toPositiveInt(session._space.shipID, 0);
  if (!systemID || !shipID) {
    return {
      success: false,
      errorMsg: "SHIP_NOT_FOUND",
    };
  }

  const scene = spaceRuntime.ensureScene(systemID);
  const shipEntity = spaceRuntime.getEntity(session, shipID);
  if (!scene || !shipEntity) {
    return {
      success: false,
      errorMsg: "SHIP_NOT_FOUND",
    };
  }

  return scenarios.stage(scene, shipEntity, options);
}

module.exports = { NPCTEST_OPERATOR_KIND, NPCTEST2_OPERATOR_KIND,
  NPCTEST_DEFAULT_AMOUNT, spawnNpcTestForSession,
  stageNpcFight: scenarios.stage,
  __testing: scenarios.__testing,
};
