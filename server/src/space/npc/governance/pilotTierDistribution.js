"use strict";

// How green the world's pilots are, decided for the population rather than per
// spawn.
//
// A pilot's tier used to be whatever the spawn group it was minted into happened
// to author, and nothing anywhere looked at the population as a whole. The
// catalogs the population draws from are 157 `elite` fits out of 240, so most of
// the world flew the best fit its role has and how many rookies existed was a
// side effect of which spawn groups the plan drew from. There was no visible
// difference between a rookie and a veteran anywhere.
//
// **This distributes `skillTier`, not `equipmentBand`.** They are two axes and
// the difference is the whole reason `roleTaxonomy.SKILL_TIERS` exists beside
// `TIERS`: a tier says which hull a pilot has earned, a band says how rich the
// fit on it is, and a green pilot in a rich fit is an ordinary thing. Measured
// against the imported packages, validating them at a single band collapses
// three of the four tiers into `elite`.
//
// TWO PROPERTIES WORTH THE CODE
//
// **Stable.** Assignment is a hash of the seed and the actor ID, so a replan
// hands the same pilot the same tier. Nothing here reads a clock or an index
// into a list that a resize renumbers.
//
// **Deficit-reconciled.** Pilots that already have a tier keep it, and only the
// shortfall is handed out. Adding pilots later therefore cannot re-tier the ones
// already there -- the same guarantee `reconcilePopulationPlan` gives flights on
// a resize, applied to this axis.
//
// WHERE THIS DELIBERATELY DIVERGES FROM HIS
//
// `assignTierTargets` (sidecar/shadow/law33IdentityGenesisAuthority.js:57-70)
// throws when the persisted counts already exceed a target, rather than
// rebalancing. That is right for a genesis that runs once against a fixed
// thousand pilots and wrong here: `livingUniversePopulationSize` is 1,000 to 20,000
// and `reconcilePopulationPlan` resizes a live world on purpose, so a shrink can
// legitimately leave more experienced pilots than the smaller population's share
// allows. Throwing would turn a supported operation into a crash.
//
// The property he was protecting is that a later run cannot silently re-tier
// existing pilots, and keeping the excess protects it just as well -- a pilot
// with a tier is never reassigned either way. So the excess is kept and reported
// on the result as `overAllocated`, where a caller can log it, instead of
// ending the run.

const path = require("path");

const config = require(path.join(__dirname, "../../../config"));
const {
  SKILL_TIERS,
  normalizeSkillTier,
} = require(path.join(__dirname, "./roleTaxonomy"));
const {
  stableHash32,
} = require(path.join(__dirname, "../ambientTraffic/livingDeterminism"));

// His 20/40/30/10, and it is his balance call rather than an obviously correct
// one -- which is why the runtime reads it from the `xeve` domain and this is
// only the default. Ordered greenest first, matching SKILL_TIERS.
const DEFAULT_SKILL_TIER_WEIGHTS = Object.freeze({
  entry: 0.2,
  competent: 0.4,
  experienced: 0.3,
  specialist: 0.1,
});

// The live weights, from the `xeve` domain. This sits here rather than beside
// the population pass that used to own it because a second caller arrived: the
// flight-family registry deals a *fleet* a tier off the same four numbers, and
// two readers of one setting is how the pilot mix and the fleet mix drift apart.
function readSkillTierWeights() {
  return {
    entry: Number(config.livingUniverseSkillTierWeightEntry),
    competent: Number(config.livingUniverseSkillTierWeightCompetent),
    experienced: Number(config.livingUniverseSkillTierWeightExperienced),
    specialist: Number(config.livingUniverseSkillTierWeightSpecialist),
  };
}

class PilotTierDistributionError extends Error {
  constructor(message, data = {}) {
    super(message);
    this.name = "PilotTierDistributionError";
    this.data = data;
  }
}

function normalizeWeights(weights) {
  const raw = {};
  let total = 0;
  for (const tier of SKILL_TIERS) {
    const value = Number((weights || {})[tier]);
    const weight = Number.isFinite(value) && value > 0 ? value : 0;
    raw[tier] = weight;
    total += weight;
  }
  if (total <= 0) {
    throw new PilotTierDistributionError(
      "skill tier weights sum to zero -- at least one tier needs a positive weight",
      { weights, reason: "EMPTY_WEIGHTS" },
    );
  }
  const normalized = {};
  for (const tier of SKILL_TIERS) {
    normalized[tier] = raw[tier] / total;
  }
  return Object.freeze(normalized);
}

// Largest-remainder rounding, so the counts sum to exactly `count` rather than
// to whatever four independent `Math.round` calls happen to produce. Ties go to
// the greener tier, which is the direction that matters: 20/40/30/10 over 7
// pilots should not quietly become a world with no rookies in it.
function allocateTierTargets(count, weights = DEFAULT_SKILL_TIER_WEIGHTS) {
  const total = Math.max(0, Math.trunc(Number(count) || 0));
  const normalized = normalizeWeights(weights);
  const exact = SKILL_TIERS.map((tier, index) => ({
    tier,
    index,
    exact: total * normalized[tier],
  }));
  const targets = {};
  let assigned = 0;
  for (const entry of exact) {
    targets[entry.tier] = Math.floor(entry.exact);
    assigned += targets[entry.tier];
  }
  const remaining = [...exact].sort((left, right) => {
    const leftRemainder = left.exact - Math.floor(left.exact);
    const rightRemainder = right.exact - Math.floor(right.exact);
    if (rightRemainder !== leftRemainder) {
      return rightRemainder - leftRemainder;
    }
    return left.index - right.index;
  });
  for (let index = 0; assigned < total; index += 1) {
    targets[remaining[index % remaining.length].tier] += 1;
    assigned += 1;
  }
  return targets;
}

// One member's place in the draw. A hash rather than an index, so the order does
// not move when a resize renumbers the actors around it.
function memberDrawKey(seed, member) {
  return stableHash32(String(seed), "skill-tier", String(member && member.id));
}

// Hand every untiered member a tier, per role and faction, without disturbing
// the tiered ones. Members with no faction share a role-only group.
//
//   members    [{ id, role, factionID?, skillTier? }] -- skillTier set means already tiered
//   weights    { entry, competent, experienced, specialist }; defaults above
//   seed       stable across replans; the runtime passes WORLD_GENESIS_SEED
//
// Returns `{ skillTierByID, targetsByRole, assignedByRole, overAllocated }`.
// `skillTierByID` names every member, tiered or not, so a caller can write the
// result out without consulting two sources. Role totals sum the faction deals;
// an over-allocated cell also names its faction when it has one.
function assignSkillTiers({ members, weights = DEFAULT_SKILL_TIER_WEIGHTS, seed = "" } = {}) {
  const list = Array.isArray(members) ? members : [];
  const byRoleFaction = new Map();
  for (const member of list) {
    const role = String(member && member.role || "").trim().toLowerCase() || "traffic";
    const numericFactionID = Number(member && member.factionID);
    const factionID = Number.isSafeInteger(numericFactionID) && numericFactionID > 0 ? numericFactionID : 0;
    const key = `${role}/${factionID}`;
    if (!byRoleFaction.has(key)) {
      byRoleFaction.set(key, { role, factionID, members: [] });
    }
    byRoleFaction.get(key).members.push(member);
  }

  const skillTierByID = new Map();
  const targetsByRole = {};
  const assignedByRole = {};
  const overAllocated = [];

  for (const { role, factionID, members: roleMembers } of byRoleFaction.values()) {
    const targets = allocateTierTargets(roleMembers.length, weights);
    if (!targetsByRole[role]) targetsByRole[role] = {};
    for (const tier of SKILL_TIERS) {
      targetsByRole[role][tier] = (targetsByRole[role][tier] || 0) + targets[tier];
    }

    // Everything already tiered counts against its target first. This is the
    // reconciliation: an existing pilot is never reassigned, it only reduces
    // what is left to give out.
    const held = {};
    for (const tier of SKILL_TIERS) {
      held[tier] = 0;
    }
    const untiered = [];
    for (const member of roleMembers) {
      const existing = normalizeSkillTier(member && member.skillTier);
      if (existing && SKILL_TIERS.includes(existing)) {
        skillTierByID.set(member.id, existing);
        held[existing] += 1;
      } else {
        untiered.push(member);
      }
    }

    const deficit = {};
    for (const tier of SKILL_TIERS) {
      deficit[tier] = targets[tier] - held[tier];
      if (deficit[tier] < 0) {
        overAllocated.push({ role, ...(factionID ? { factionID } : {}), tier, target: targets[tier], held: held[tier] });
        deficit[tier] = 0;
      }
    }

    // Weakest first, so a population too small to fill every tier is green
    // rather than elite -- which is the failure this whole file exists to end.
    const queue = [];
    for (const tier of SKILL_TIERS) {
      for (let index = 0; index < deficit[tier]; index += 1) {
        queue.push(tier);
      }
    }
    // The deficits can sum to fewer than the untiered members when some tier was
    // over-allocated. Whoever is left over takes the greenest tier rather than
    // going untiered, because an untiered pilot is exactly the state this
    // replaces.
    while (queue.length < untiered.length) {
      queue.push(SKILL_TIERS[0]);
    }

    const ordered = [...untiered].sort((left, right) => {
      const leftKey = memberDrawKey(seed, left);
      const rightKey = memberDrawKey(seed, right);
      return leftKey === rightKey
        ? String(left.id).localeCompare(String(right.id))
        : leftKey - rightKey;
    });
    ordered.forEach((member, index) => {
      skillTierByID.set(member.id, queue[index]);
    });

    const counted = assignedByRole[role] || {};
    for (const tier of SKILL_TIERS) {
      counted[tier] = counted[tier] || 0;
    }
    for (const member of roleMembers) {
      counted[skillTierByID.get(member.id)] += 1;
    }
    assignedByRole[role] = counted;
  }

  return { skillTierByID, targetsByRole, assignedByRole, overAllocated };
}

module.exports = {
  DEFAULT_SKILL_TIER_WEIGHTS,
  PilotTierDistributionError,
  allocateTierTargets,
  assignSkillTiers,
  normalizeWeights,
  readSkillTierWeights,
};
