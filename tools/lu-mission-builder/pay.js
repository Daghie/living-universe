"use strict";

// Mission builder v1 (#565) build tools: what a stock Security mission of each level pays, so an LU combat
// mission pays the same (owner Q2 = A; design DESIGN-mission-builder-v1-20261118.md section 12 A).
//
// A stock security mission at an ordinary Security agent is paid from its pack binding's rewards, with the
// fields the pack only estimated replaced by the stock baseline (securityMissionRewardBaseline.selectFallbacks,
// the same call the stock buildMissionRewards makes). This step runs exactly that merge over every bound
// stock security mission of a level and writes the MEDIAN of the resolved ISK, bonus ISK, base LP and bonus
// window into the combat catalog. The runtime then authors ISK and bonus on each LU offer and the LP as
// fixed LP = base LP x the stock security factor of the agent's system (stock does the same multiplication).
// A fast-lane test compares the catalog with the real stock buildMissionRewards at real agents.
//
// b31 (owner orders 52-54, design DESIGN-missions-variety-20261123.md ADDENDUM 52 B2, OWNER OK 23 Nov): the stock
// L2 sample is 4 missions and L3-L5 are projections from it, so L2 paid like L1. L1 keeps the stock median; L2-L5
// pay the owner-approved LU_LEVEL_PAY table (about x2.5-3 a level, like TQ). The median stays in the catalog as
// pay[level].stock, the logged reference. Scale everything with luMissionsCombatRewardPercent (no new switch).

const path = require("path");
const { REPO_ROOT } = require("./references");
const { median } = require("./envelope");

const ISK_TYPE_ID = 29;
const FIELDS = Object.freeze(["isk", "bonusISK", "baseLP", "bonusMinutes"]);

// Base pay before skills and security; null = the stock median of the level (L1, unchanged).
const LU_LEVEL_PAY = Object.freeze({
  1: null,
  2: Object.freeze({ isk: 130000, bonusISK: 120000, baseLP: 200, bonusMinutes: 120 }),
  3: Object.freeze({ isk: 380000, bonusISK: 350000, baseLP: 550, bonusMinutes: 360 }),
  4: Object.freeze({ isk: 1000000, bonusISK: 900000, baseLP: 1500, bonusMinutes: 360 }),
  5: Object.freeze({ isk: 2600000, bonusISK: 2400000, baseLP: 4000, bonusMinutes: 360 }),
});

function rewardBaseline(repoRoot = REPO_ROOT) {
  return require(path.join(repoRoot, "server", "src", "config", "securityMissionRewardBaseline"));
}

// The binding fields the stock reward path reads (dungeonAuthority builds the same from the pack).
function bindingOf(template) {
  const mission = template.securityMission;
  return {
    missionID: mission.missionID,
    dungeonID: mission.dungeonID,
    agentLevel: mission.agentLevel,
    rewards: mission.rewards || {},
    baselineEvidence: (mission.validationTODOs || []).filter((todo) =>
      /^\/securityMission\/(rewards|standings)\/[^/]+$/.test(todo.fieldPath) &&
      todo.value === (mission[todo.fieldPath.split("/")[2]] || {})[todo.fieldPath.split("/")[3]])
      .map(({ fieldPath, evidenceClass }) => ({ fieldPath, evidenceClass })),
  };
}

function nativeIsk(item) {
  const typeID = Number(item && (item.rewardTypeID ?? item.typeID));
  const quantity = Number(item && (item.rewardQuantity ?? item.quantity));
  return typeID === ISK_TYPE_ID && Number.isFinite(quantity) ? quantity : null;
}

/** What one bound stock mission pays at an ordinary Security agent of its level, before skills and security. */
function resolveStockPay(template, baseline) {
  const binding = bindingOf(template);
  const level = binding.agentLevel;
  const record = { missionID: binding.missionID, killMission: { dungeonID: binding.dungeonID } };
  const alias = { ...binding.rewards, ...baseline.selectFallbacks(binding, record, level) };
  const defaults = baseline.getLevel(level) || {};
  const native = alias.nativeMissionRewards || null;
  const pick = (field) => (Number.isFinite(alias[field]) ? alias[field] : defaults[field]);
  const isk = nativeIsk(native && native.reward) ?? pick("isk");
  const bonusISK = nativeIsk(native && native.bonusReward) ?? pick("bonusISK");
  const bonusMinutes = Number.isFinite(native && native.bonusTimeInterval) ? native.bonusTimeInterval : pick("bonusMinutes");
  return { missionID: binding.missionID, level, isk, bonusISK, baseLP: pick("baseLP"), bonusMinutes };
}

/** pay[level] = { missions, isk, bonusISK, baseLP, bonusMinutes, stock } (LU_LEVEL_PAY, else the stock median; stock = the median). */
function buildPay(references, { levels = [1, 2, 3, 4, 5], baseline = rewardBaseline(), table = LU_LEVEL_PAY } = {}) {
  const pay = {};
  for (const level of levels) {
    const rows = Object.values(references.securityPack(level))
      .filter((template) => template.securityMission && Number(template.securityMission.agentLevel) === level)
      .map((template) => resolveStockPay(template, baseline));
    const value = (field) => median(rows.map((row) => Number(row[field])));
    const stock = {
      isk: Math.round(value("isk")),
      bonusISK: Math.round(value("bonusISK")),
      baseLP: Math.round(value("baseLP") * 1e6) / 1e6,
      bonusMinutes: Math.round(value("bonusMinutes")),
    };
    pay[level] = { missions: rows.length, ...(table[level] || stock), stock };
  }
  return pay;
}

module.exports = { FIELDS, LU_LEVEL_PAY, bindingOf, resolveStockPay, buildPay, rewardBaseline };
