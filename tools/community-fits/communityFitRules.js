"use strict";

// The replacement rules for the FitALL community fits, with no data access.
//
// The FitALL corpus is real player losses off zKillboard: 411 fits, one per
// hull, shown to the PLAYER under Hulls & Fits > Community Fittings. They are
// never AI pilot fits. Two kinds of module in them cannot be bought or fitted
// normally:
//
//   * Abyssal (mutated) modules -- a killmail does not carry the rolled stats,
//     so "equal" cannot be measured. Owner (28 Oct 2026): replace each with the
//     STRONGEST same-kind module that still fits the ship.
//   * Nine unpublished/discontinued types (civilian guns, an old neutralizer).
//
// Every other module stays exactly as the pilot flew it.
//
// "Strongest" is the group's main SDE stat (velocity bonus, damage x rate of
// fire, HP, rep per second ...), not price and not name. The grade order
// officer > deadspace X>A>B>C > faction > storyline > T2 > T1 > meta/compact
// breaks ties, then lower CPU, then lower powergrid. The search starts at the
// strongest and steps a slot down only when the whole fit would exceed its
// CPU, powergrid or calibration.

const ABYSSAL_META_GROUP_ID = 15;
const SCHEMA = "x-eve.community-fits.fitall.v1";
const NAME_LIMIT = 50;
const DESCRIPTION_LIMIT = 500;
const NAME_PREFIX = "FitALL | ";

const META_GROUP_GRADES = Object.freeze({
  5: { grade: "officer", rank: 70 },
  6: { grade: "deadspace", rank: 60 },
  4: { grade: "faction", rank: 50 },
  3: { grade: "storyline", rank: 40 },
  2: { grade: "t2", rank: 30 },
});
const DEADSPACE_SUBRANK = Object.freeze({ X: 4, A: 3, B: 2, C: 1 });

function isAbyssalType(type) {
  if (!type) return false;
  if (Number(type.metaGroupID) === ABYSSAL_META_GROUP_ID) return true;
  return /\bAbyssal\b|^Mutated\b|\bMutated\b/.test(String(type.name || ""));
}

function gradeOf(type) {
  const metaGroupID = Number(type && type.metaGroupID) || 0;
  const name = String(type && type.name || "");
  const known = META_GROUP_GRADES[metaGroupID];
  if (known) {
    if (known.grade === "deadspace") {
      const match = /\b([XABC])-Type\b/.exec(name);
      return { grade: known.grade, rank: known.rank + (match ? DEADSPACE_SUBRANK[match[1]] : 0) };
    }
    return { ...known };
  }
  // Tech I: the variation parent itself; meta/compact variants name it as
  // their parent.
  if (Number(type && type.variationParentTypeID) > 0) {
    return { grade: "meta", rank: 10 };
  }
  return { grade: "t1", rank: 20 };
}

// Strength per SDE group: a vector compared left to right, higher is
// stronger. Each entry reads named dogma attributes off the type.
function perSecond(amountName, durationName = "duration") {
  return (read) => need(read, amountName) / need(read, durationName);
}
function damageOverRof(damageName, rofName = "speedMultiplier") {
  return (read) => need(read, damageName) / need(read, rofName);
}
function plain(name, sign = 1) {
  return (read) => sign * need(read, name);
}
function optional(name, sign = 1) {
  return (read) => {
    const value = read(name);
    return value === null || value === undefined ? 0 : sign * Number(value);
  };
}

const RESONANCE_NAMES = Object.freeze(["hull", "armor", "shield"].flatMap((layer) => (
  ["Em", "Explosive", "Kinetic", "Thermal"].map((damage) => `${layer}${damage}DamageResonance`)
)));

function resistanceSum(read) {
  let total = 0;
  let found = 0;
  for (const name of RESONANCE_NAMES) {
    const value = read(name);
    if (value === null || value === undefined) continue;
    total += 1 - Number(value);
    found += 1;
  }
  if (found === 0) {
    throw new Error("MISSING_STRENGTH_ATTRIBUTE: no damage resonance");
  }
  return total;
}

// Combat drones: damage per second of one drone.
function droneDamage(read) {
  const damage = ["emDamage", "thermalDamage", "kineticDamage", "explosiveDamage"]
    .reduce((sum, name) => sum + (Number(read(name)) || 0), 0);
  return need(read, "damageMultiplier") * damage / need(read, "speed");
}

const STRENGTH_BY_GROUP = Object.freeze({
  100: [droneDamage], // Combat Drone (only with --swap-mutated-drones)
  38: [plain("capacityBonus")], // Shield Extender
  40: [perSecond("shieldBonus")], // Shield Booster
  46: [plain("speedFactor")], // Propulsion Module
  52: [plain("warpScrambleStrength"), plain("maxRange")], // Warp Scrambler / Disruptor
  53: [damageOverRof("damageMultiplier", "speed"), optional("maxRange")], // Energy Weapon
  59: [damageOverRof("damageMultiplier")], // Gyrostabilizer
  60: [resistanceSum], // Damage Control
  61: [plain("capacitorBonus")], // Capacitor Battery
  62: [perSecond("armorDamageAmount")], // Armor Repair Unit
  65: [plain("speedFactor", -1), plain("maxRange")], // Stasis Web
  68: [perSecond("powerTransferAmount"), plain("maxRange")], // Energy Nosferatu
  71: [perSecond("energyNeutralizerAmount"), plain("maxRange")], // Energy Neutralizer
  74: [damageOverRof("damageMultiplier", "speed"), optional("maxRange")], // Hybrid Weapon
  205: [damageOverRof("damageMultiplier")], // Heat Sink
  302: [damageOverRof("damageMultiplier")], // Magnetic Field Stabilizer
  329: [plain("armorHPBonusAdd")], // Armor Plate
  367: [damageOverRof("missileDamageMultiplierBonus")], // Ballistic Control System
  515: [plain("siegeTurretDamageBonus"), plain("siegeMissileDamageBonus"), optional("siegeLocalLogisticsAmountBonus")], // Siege Module
  645: [plain("droneDamageBonus")], // Drone Damage Modules
  1156: [perSecond("shieldBonus")], // Ancillary Shield Booster
  1199: [perSecond("armorDamageAmount")], // Ancillary Armor Repairer
  1988: [damageOverRof("damageMultiplier")], // Entropic Radiation Sink
});

function need(read, name) {
  const value = read(name);
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    throw new Error(`MISSING_STRENGTH_ATTRIBUTE: ${name}`);
  }
  return Number(value);
}

function strengthOf(groupID, read) {
  const parts = STRENGTH_BY_GROUP[Number(groupID)];
  if (!parts) {
    throw new Error(`UNKNOWN_STRENGTH_GROUP: ${groupID}`);
  }
  return parts.map((part) => part(read));
}

function compareStrength(left, right) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = Number(left[index] || 0);
    const b = Number(right[index] || 0);
    if (Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))) {
      return a > b ? 1 : -1;
    }
  }
  return 0;
}

// Strongest first. Ties: better grade, lower CPU, lower powergrid, typeID.
function compareCandidates(a, b) {
  return (
    -compareStrength(a.strength, b.strength) ||
    (b.gradeRank - a.gradeRank) ||
    (a.cpu - b.cpu) ||
    (a.power - b.power) ||
    (a.typeID - b.typeID)
  );
}

function rankCandidates(list) {
  return [...list].sort(compareCandidates);
}

const RESOURCES = Object.freeze(["cpu", "power", "calibration"]);

function overflowScore(evaluation) {
  let score = 0;
  for (const resource of RESOURCES) {
    const over = Number(evaluation.overflow && evaluation.overflow[resource]) || 0;
    if (over <= 0) continue;
    const output = Number(evaluation.resources && evaluation.resources[resource] && evaluation.resources[resource].output) || 1;
    score += over / Math.max(1, output);
  }
  return score;
}

function overflowingResources(evaluation) {
  return RESOURCES.filter((resource) => (Number(evaluation.overflow && evaluation.overflow[resource]) || 0) > 0);
}

function candidateCost(candidate, resource) {
  if (resource === "calibration") return Number(candidate.calibration) || 0;
  return Number(candidate[resource]) || 0;
}

function choiceTypeMap(choice) {
  const map = new Map();
  for (const [flag, candidate] of choice) map.set(flag, candidate.typeID);
  return map;
}

// targets: [{ flag, candidates: ranked strongest first }]
// evaluate(Map flag -> typeID) -> { ok, resources, overflow, problems }
function chooseReplacements({ targets, evaluate, maxSteps = 500 }) {
  for (const target of targets) {
    if (!target.candidates || target.candidates.length === 0) {
      throw new Error(`NO_REPLACEMENT_CANDIDATE: flag ${target.flag}`);
    }
  }
  const position = new Map(targets.map((target) => [target.flag, 0]));
  const choice = new Map(targets.map((target) => [target.flag, target.candidates[0]]));
  let evaluation = evaluate(choiceTypeMap(choice));

  for (let step = 0; step < maxSteps && !evaluation.ok; step += 1) {
    const over = overflowingResources(evaluation);
    if (over.length === 0) break; // not a resource problem; stepping cannot help
    const output = (resource) => Math.max(1, Number(evaluation.resources[resource].output) || 1);
    const weight = (candidate) => over.reduce((sum, resource) => sum + candidateCost(candidate, resource) / output(resource), 0);
    // The hungriest slot steps down to its next cheaper candidate.
    let best = null;
    for (const target of targets) {
      const current = choice.get(target.flag);
      const currentWeight = weight(current);
      let next = -1;
      for (let index = position.get(target.flag) + 1; index < target.candidates.length; index += 1) {
        if (weight(target.candidates[index]) < currentWeight - 1e-9) {
          next = index;
          break;
        }
      }
      if (next < 0) continue;
      if (!best || currentWeight > best.weight + 1e-9) {
        best = { target, next, weight: currentWeight };
      }
    }
    if (!best) break;
    position.set(best.target.flag, best.next);
    choice.set(best.target.flag, best.target.candidates[best.next]);
    evaluation = evaluate(choiceTypeMap(choice));
  }

  // Stepping one slot at a time can step a slot further than the final fit
  // needs, once later steps freed room. Give each slot back the strongest
  // candidate that still lets the whole fit pass.
  function upgradeWhileFitting() {
    for (let pass = 0; pass < 3; pass += 1) {
      let changed = false;
      for (const target of targets) {
        const current = position.get(target.flag);
        for (let index = 0; index < current; index += 1) {
          const trialChoice = new Map(choice);
          trialChoice.set(target.flag, target.candidates[index]);
          const trial = evaluate(choiceTypeMap(trialChoice));
          if (trial.ok) {
            position.set(target.flag, index);
            choice.set(target.flag, target.candidates[index]);
            evaluation = trial;
            changed = true;
            break;
          }
        }
      }
      if (!changed) break;
    }
  }

  if (evaluation.ok) {
    upgradeWhileFitting();
    return { status: "fits", choice, evaluation };
  }
  if (overflowingResources(evaluation).length === 0) {
    return { status: "invalid", choice, evaluation };
  }

  // The greedy walk can stall where a combination of cheaper grades would
  // still fit. Try every replaced slot at its cheapest candidate for the
  // overflowing resources; if that fits, climb back up from there.
  const over = overflowingResources(evaluation);
  const outputs = evaluation.resources;
  const floorWeight = (candidate) => over.reduce(
    (sum, resource) => sum + candidateCost(candidate, resource) / Math.max(1, Number(outputs[resource].output) || 1),
    0,
  );
  const floor = new Map();
  for (const target of targets) {
    let best = 0;
    for (let index = 1; index < target.candidates.length; index += 1) {
      if (floorWeight(target.candidates[index]) < floorWeight(target.candidates[best]) - 1e-12) best = index;
    }
    floor.set(target.flag, best);
  }
  const floorChoice = new Map(targets.map((target) => [target.flag, target.candidates[floor.get(target.flag)]]));
  const floorEvaluation = evaluate(choiceTypeMap(floorChoice));
  if (floorEvaluation.ok) {
    for (const target of targets) {
      position.set(target.flag, floor.get(target.flag));
      choice.set(target.flag, floorChoice.get(target.flag));
    }
    evaluation = floorEvaluation;
    upgradeWhileFitting();
    return { status: "fits", choice, evaluation };
  }

  // Even the cheapest same-kind modules cannot make it fit: keep every one of
  // the pilot's own modules and give each replaced slot the grade that
  // minimises the overflow, strongest on a tie. The caller labels it: with
  // replaced slots this is "over limit after swap".
  const minimal = new Map(floorChoice);
  let minimalEvaluation = floorEvaluation;
  let minimalScore = overflowScore(floorEvaluation);
  for (let pass = 0; pass < 2; pass += 1) {
    for (const target of targets) {
      let bestCandidate = minimal.get(target.flag);
      for (const candidate of target.candidates) {
        if (candidate === bestCandidate) continue;
        const trialChoice = new Map(minimal);
        trialChoice.set(target.flag, candidate);
        const trial = evaluate(choiceTypeMap(trialChoice));
        const score = trial.ok ? -1 : overflowScore(trial);
        const better = score < minimalScore - 1e-12 ||
          (Math.abs(score - minimalScore) <= 1e-12 && compareCandidates(candidate, bestCandidate) < 0);
        if (better) {
          bestCandidate = candidate;
          minimalScore = score;
          minimalEvaluation = trial;
        }
      }
      minimal.set(target.flag, bestCandidate);
    }
  }
  if (minimalEvaluation.ok) {
    return { status: "fits", choice: minimal, evaluation: minimalEvaluation };
  }
  return { status: "overLimitAfterSwap", choice: minimal, evaluation: minimalEvaluation };
}

function applySwaps(fitData, typeByFlag) {
  return fitData.map(([typeID, flag, quantity]) => (
    isSlotFlag(flag) && typeByFlag.has(flag)
      ? [typeByFlag.get(flag), flag, quantity]
      : [typeID, flag, quantity]
  ));
}

function isSlotFlag(flag) {
  const value = Number(flag);
  return (value >= 11 && value <= 34) || (value >= 92 && value <= 99) || (value >= 125 && value <= 132);
}

function isShippedFlag(flag) {
  const value = Number(flag);
  return isSlotFlag(value) || value === 5 || value === 87 || value === 158;
}

function formatName(name, shipName) {
  let text = String(name || "").trim() || `${NAME_PREFIX}${shipName}`;
  if (!text.startsWith(NAME_PREFIX)) text = `${NAME_PREFIX}${shipName}`;
  return text.length <= NAME_LIMIT ? text : text.slice(0, NAME_LIMIT).trimEnd();
}

function formatDescription(description, abyssalCount) {
  const suffix = abyssalCount > 0 ? ` Abyssal replaced: ${abyssalCount}` : "";
  const base = String(description || "").trim();
  const limit = DESCRIPTION_LIMIT - suffix.length;
  if (base.length <= limit) return `${base}${suffix}`;
  const link = /https:\/\/zkillboard\.com\/kill\/\d+\/?/.exec(base);
  const keep = link ? ` zkill=${link[0]}` : "";
  return `${base.slice(0, limit - keep.length).trimEnd()}${keep}${suffix}`;
}

function buildDocument({ fits, source, generatedAt }) {
  return {
    schema: SCHEMA,
    generatedAt,
    source: {
      tool: source.tool,
      generatedAt: source.generatedAt,
      sdeBuild: source.sdeBuild,
      inputRecords: source.inputRecords,
    },
    fits: [...fits]
      .sort((a, b) => a.shipTypeID - b.shipTypeID)
      .map((fit) => ({
        shipTypeID: fit.shipTypeID,
        shipName: fit.shipName,
        name: fit.name,
        description: fit.description,
        fitData: fit.fitData.map(([typeID, flag, quantity]) => [typeID, flag, quantity]),
        swaps: fit.swaps.map((swap) => ({
          flag: swap.flag,
          fromTypeID: swap.fromTypeID,
          fromName: swap.fromName,
          toTypeID: swap.toTypeID,
          toName: swap.toName,
          reason: swap.reason,
        })),
      })),
  };
}

// Two-space JSON with each [typeID, flag, qty] tuple on one line. LF only.
function serializeDocument(document) {
  return `${JSON.stringify(document, null, 2).replace(
    /\[\n\s+(-?\d+),\n\s+(-?\d+),\n\s+(-?\d+)\n\s+\]/g,
    "[$1, $2, $3]",
  )}\n`;
}

module.exports = {
  ABYSSAL_META_GROUP_ID,
  SCHEMA,
  STRENGTH_BY_GROUP,
  isAbyssalType,
  gradeOf,
  strengthOf,
  compareStrength,
  compareCandidates,
  rankCandidates,
  chooseReplacements,
  overflowScore,
  applySwaps,
  isSlotFlag,
  isShippedFlag,
  formatName,
  formatDescription,
  buildDocument,
  serializeDocument,
};
