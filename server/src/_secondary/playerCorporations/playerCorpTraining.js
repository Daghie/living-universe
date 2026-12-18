"use strict";

// Skill training for player corporation members, at the stock rates.
//
// A member's skills are a map of skill type ID to skill points, and levels are
// read off the stock curve (skillTrainingMath.getSkillLevelForPoints). Training
// is settled lazily: the row keeps the time it was trained through, and
// settling walks the plan from there. Nothing here runs on a timer, so a corp of
// any size costs nothing until a member is read or changed.
//
// The rate is the stock omega rate for a pilot with no remap and no implants:
// primary + secondary / 2 per minute on the default attributes (20 each), times
// the server's skillTrainingSpeed. The stock alpha halving reads the account's
// licence, and members have no account.

const MS_PER_MINUTE = 60_000;
// One settle crosses at most this many rungs. The longest ladder has five.
const MAX_RUNGS_PER_SETTLE = 16;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createSkillTraining(deps = {}) {
  const { skillTrainingMath, liveFittingState } = deps;
  if (!skillTrainingMath) throw new TypeError("createSkillTraining requires skillTrainingMath");
  if (!liveFittingState) throw new TypeError("createSkillTraining requires liveFittingState");
  const typeName = typeof deps.typeName === "function" ? deps.typeName : () => null;
  const infoByTypeID = new Map();

  function skillInfo(typeID) {
    const id = toPositiveInt(typeID, 0);
    let info = infoByTypeID.get(id);
    if (info) return info;
    info = Object.freeze({
      typeID: id,
      rank: skillTrainingMath.normalizeSkillRank(
        liveFittingState.getTypeAttributeValue(id, "skillTimeConstant"),
      ),
      primaryAttributeID: skillTrainingMath.getPrimaryAttributeID(id),
      secondaryAttributeID: skillTrainingMath.getSecondaryAttributeID(id),
      prerequisites: Object.freeze(
        (liveFittingState.getRequiredSkillRequirements(id) || []).map((entry) => Object.freeze({
          typeID: toPositiveInt(entry && entry.skillTypeID, 0),
          level: Math.max(1, Math.min(5, toPositiveInt(entry && entry.level, 1))),
        })).filter((entry) => entry.typeID > 0),
      ),
      name: typeName(id) || `Skill ${id}`,
    });
    infoByTypeID.set(id, info);
    return info;
  }

  function spPerMinute(typeID) {
    const info = skillInfo(typeID);
    const attributes = skillTrainingMath.normalizeCharacterAttributes({});
    const primary = Number(attributes[info.primaryAttributeID]) || 0;
    const secondary = Number(attributes[info.secondaryAttributeID]) || 0;
    return (primary + secondary / 2) * skillTrainingMath.getGlobalTrainingSpeedMultiplier();
  }

  function pointsFor(typeID, level) {
    return skillTrainingMath.getSkillPointsForLevel(skillInfo(typeID).rank, level);
  }

  function levelOf(skills, typeID) {
    const points = Number(skills && skills[typeID]) || 0;
    return points > 0 ? skillTrainingMath.getSkillLevelForPoints(skillInfo(typeID).rank, points) : 0;
  }

  // Requirements with every prerequisite they imply, as typeID -> level.
  function expandTargets(requirements) {
    const targets = new Map();
    const queue = (Array.isArray(requirements) ? requirements : [])
      .map((entry) => [toPositiveInt(entry && entry.typeID, 0), Math.trunc(Number(entry && entry.level) || 0)]);
    while (queue.length > 0) {
      const [typeID, level] = queue.shift();
      if (!typeID || level <= 0 || (targets.get(typeID) || 0) >= level) continue;
      targets.set(typeID, Math.min(5, level));
      for (const prerequisite of skillInfo(typeID).prerequisites) {
        queue.push([prerequisite.typeID, prerequisite.level]);
      }
    }
    return targets;
  }

  // The skills an item such as a hull requires to use, as requirements.
  function itemRequirements(typeID) {
    return skillInfo(typeID).prerequisites.map((entry) => ({ typeID: entry.typeID, level: entry.level }));
  }

  function requirementsMet(skills, requirements) {
    return (Array.isArray(requirements) ? requirements : [])
      .every((entry) => levelOf(skills, entry.typeID) >= entry.level);
  }

  // Skill points at exactly the levels required, for seeding a new member.
  function seedSkills(requirementSets) {
    const skills = {};
    for (const requirements of requirementSets) {
      for (const [typeID, level] of expandTargets(requirements)) {
        skills[typeID] = Math.max(Number(skills[typeID]) || 0, pointsFor(typeID, level));
      }
    }
    return skills;
  }

  // The levels left to train, one step per level, prerequisites first. Among
  // the steps that are ready, the lowest level goes first and then the
  // shortest, the way a player fills a queue for a new hull.
  function buildPlan(skills, requirements) {
    const targets = expandTargets(requirements);
    const planned = new Map();
    for (const typeID of targets.keys()) planned.set(typeID, levelOf(skills, typeID));
    const steps = [];
    for (;;) {
      let best = null;
      for (const [typeID, target] of targets) {
        const level = planned.get(typeID) + 1;
        if (level > target) continue;
        const ready = skillInfo(typeID).prerequisites
          .every((entry) => (planned.has(entry.typeID) ? planned.get(entry.typeID) : levelOf(skills, entry.typeID)) >= entry.level);
        if (!ready) continue;
        const startPoints = Math.max(Number(skills[typeID]) || 0, pointsFor(typeID, level - 1));
        const endPoints = pointsFor(typeID, level);
        const rate = spPerMinute(typeID);
        const minutes = rate > 0 ? (endPoints - startPoints) / rate : Infinity;
        if (!best || level < best.level || (level === best.level && minutes < best.minutes)) {
          best = { typeID, level, startPoints, endPoints, spPerMinute: rate, minutes };
        }
      }
      if (!best || !Number.isFinite(best.minutes)) break;
      planned.set(best.typeID, best.level);
      steps.push(best);
    }
    return steps;
  }

  // Trains along a plan for up to availableMs. Points are whole numbers, so a
  // partial step consumes only the time its points took; the rest carries to
  // the next settle and nothing is lost to rounding.
  function advance(skills, steps, availableMs) {
    const next = { ...skills };
    let remainingMs = Math.max(0, Number(availableMs) || 0);
    let consumedMs = 0;
    let completedSteps = 0;
    for (const step of steps) {
      const perMs = step.spPerMinute / MS_PER_MINUTE;
      const current = Math.max(Number(next[step.typeID]) || 0, step.startPoints);
      const needed = step.endPoints - current;
      const neededMs = needed / perMs;
      if (neededMs <= remainingMs) {
        next[step.typeID] = step.endPoints;
        remainingMs -= neededMs;
        consumedMs += neededMs;
        completedSteps += 1;
        continue;
      }
      const gained = Math.floor(remainingMs * perMs);
      if (gained > 0) {
        next[step.typeID] = current + gained;
        consumedMs += gained / perMs;
      }
      break;
    }
    return { skills: next, consumedMs, completedSteps, finished: completedSteps === steps.length };
  }

  // the steps of an ordered plan (the corp's skill plans), in
  // plan order. Each entry trains one level at a time from what is trained;
  // a skill's prerequisites train first, also in order.
  function buildOrderedPlan(skills, entries) {
    const planned = new Map();
    const steps = [];
    const current = (typeID) => (planned.has(typeID) ? planned.get(typeID) : levelOf(skills, typeID));
    function place(typeID, level, depth) {
      if (!typeID || level <= 0 || depth > 32 || current(typeID) >= level) return;
      for (const prerequisite of skillInfo(typeID).prerequisites) place(prerequisite.typeID, prerequisite.level, depth + 1);
      for (let next = current(typeID) + 1; next <= Math.min(5, level); next += 1) {
        const startPoints = Math.max(Number(skills[typeID]) || 0, pointsFor(typeID, next - 1));
        const endPoints = pointsFor(typeID, next);
        const rate = spPerMinute(typeID);
        const minutes = rate > 0 ? (endPoints - startPoints) / rate : Infinity;
        if (!Number.isFinite(minutes)) return;
        planned.set(typeID, next);
        steps.push({ typeID, level: next, startPoints, endPoints, spPerMinute: rate, minutes });
      }
    }
    for (const entry of Array.isArray(entries) ? entries : []) {
      place(toPositiveInt(entry && entry.typeID, 0), Math.trunc(Number(entry && entry.level) || 0), 0);
    }
    return steps;
  }

  // what to train next. With a plan (planFor(skills) returns
  // entries) the plan's order; without one, the next rung's skills.
  function stepsFor(skills, ladder, planFor) {
    const entries = typeof planFor === "function" ? planFor(skills) : null;
    if (Array.isArray(entries)) return buildOrderedPlan(skills, entries);
    const target = nextRung(ladder, skills);
    return target ? buildPlan(skills, target.requirements) : [];
  }

  function nextRung(ladder, skills) {
    return (Array.isArray(ladder) ? ladder : []).find((rung) => !requirementsMet(skills, rung.requirements)) || null;
  }

  // Trains a member's skills from trainedThroughMs to nowMs along its ladder,
  // rung after rung. Returns the new skills and the time they are trained
  // through, which stops short of nowMs by less than one skill point.
  function settle(skills, trainedThroughMs, ladder, nowMs, planFor = null) {
    let current = { ...(skills || {}) };
    let through = Number(trainedThroughMs);
    if (!Number.isFinite(through) || through > nowMs) through = nowMs;
    // No ladder and no plan at all (a corp whose CEO has saved nothing yet):
    // the clock waits rather than running out, so the time trains once there
    // is something to train.
    const planned = typeof planFor === "function" && Array.isArray(planFor(current));
    if (!planned && !(Array.isArray(ladder) && ladder.length > 0)) {
      return { skills: current, trainedThroughMs: through };
    }
    for (let rungs = 0; rungs < MAX_RUNGS_PER_SETTLE && through < nowMs; rungs += 1) {
      const steps = stepsFor(current, ladder, planFor);
      if (steps.length === 0) {
        // Top of the ladder, or nothing trainable: the queue is empty.
        through = nowMs;
        break;
      }
      const result = advance(current, steps, nowMs - through);
      current = result.skills;
      through += result.consumedMs;
      if (!result.finished) break;
    }
    return { skills: current, trainedThroughMs: through };
  }

  function totalPoints(skills) {
    return Object.values(skills || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
  }

  // What the roster shows: the rung trained toward, how far along it is, the
  // skill in training and when the rung completes at the current rate.
  function describe(skills, ladder, planFor = null) {
    const rungs = Array.isArray(ladder) ? ladder : [];
    const metRungs = rungs.filter((rung) => requirementsMet(skills, rung.requirements));
    const target = nextRung(rungs, skills);
    const base = {
      totalSkillPoints: Math.floor(totalPoints(skills)),
      qualifiedRung: metRungs.length > 0 ? summarizeRung(metRungs[metRungs.length - 1]) : null,
      ladder: rungs.map((rung) => ({ ...summarizeRung(rung), met: metRungs.includes(rung) })),
    };
    const queued = stepsFor(skills, ladder, planFor);
    if (!target) {
      const step = queued[0] || null;
      return { ...base, nextRung: null, training: step ? describeStep(skills, step) : null };
    }
    const planned = typeof planFor === "function" && Array.isArray(planFor(skills));
    // With a plan, the rung completes when the plan's steps have trained its
    // skills; a skill no plan lists never trains (remainingSeconds null).
    const steps = planned ? stepsUntilMet(skills, queued, target.requirements) : buildPlan(skills, target.requirements);
    const targets = expandTargets(target.requirements);
    // Progress runs from the rung below to this one, so the support skills
    // both rungs share do not make a new step look nearly done.
    const below = rungs[rungs.indexOf(target) - 1];
    const baseLevels = below ? expandTargets(below.requirements) : new Map();
    let rungPoints = 0;
    let rungTrained = 0;
    for (const [typeID, level] of targets) {
      const needed = pointsFor(typeID, level);
      const base = Math.min(needed, pointsFor(typeID, baseLevels.get(typeID) || 0));
      rungPoints += needed - base;
      rungTrained += Math.max(0, Math.min(needed, Number(skills[typeID]) || 0) - base);
    }
    const remainingMinutes = steps === null ? null : steps.reduce((sum, step) => {
      const current = Math.max(Number(skills[step.typeID]) || 0, step.startPoints);
      return sum + (step.endPoints - current) / step.spPerMinute;
    }, 0);
    const first = queued[0] || null;
    return {
      ...base,
      nextRung: {
        ...summarizeRung(target),
        progress: rungPoints > 0 ? rungTrained / rungPoints : 1,
        remainingSkillPoints: Math.ceil(rungPoints - rungTrained),
        remainingSeconds: remainingMinutes === null ? null : Math.ceil(remainingMinutes * 60),
        requirements: [...targets].map(([typeID, level]) => ({
          typeID,
          name: skillInfo(typeID).name,
          level,
          trainedLevel: levelOf(skills, typeID),
        })).sort((left, right) => (left.trainedLevel >= left.level) - (right.trainedLevel >= right.level) ||
          left.name.localeCompare(right.name)),
      },
      training: first ? describeStep(skills, first) : null,
    };
  }

  function describeStep(skills, step) {
    const currentPoints = Math.max(Number(skills[step.typeID]) || 0, step.startPoints);
    const levelStart = pointsFor(step.typeID, step.level - 1);
    return {
      typeID: step.typeID,
      name: skillInfo(step.typeID).name,
      level: step.level,
      progress: (currentPoints - levelStart) / (step.endPoints - levelStart),
      spPerHour: Math.round(step.spPerMinute * 60),
      remainingSeconds: Math.ceil(((step.endPoints - currentPoints) / step.spPerMinute) * 60),
    };
  }

  // The plan's steps up to the one that meets the requirements, or null when
  // the plan never meets them.
  function stepsUntilMet(skills, steps, requirements) {
    const levels = new Map();
    const met = () => expandTargetsList(requirements)
      .every(([typeID, level]) => (levels.has(typeID) ? levels.get(typeID) : levelOf(skills, typeID)) >= level);
    if (met()) return [];
    const out = [];
    for (const step of steps) {
      out.push(step);
      levels.set(step.typeID, step.level);
      if (met()) return out;
    }
    return null;
  }

  function expandTargetsList(requirements) {
    return [...expandTargets(requirements)];
  }

  function skillName(typeID) {
    return skillInfo(typeID).name;
  }

  function summarizeRung(rung) {
    return {
      rungID: rung.rungID,
      label: rung.label,
      hullTypeID: rung.hullTypeID || null,
      doctrineID: rung.doctrineID || null,
      // The step as the CEO's plans and fits define it: its number, its hull,
      // the saved fit it flies (inherited from a lower step or not) and why
      // it is closed (no fit, fit refused), if it is.
      step: Number.isFinite(Number(rung.step)) ? Number(rung.step) : null,
      hullName: rung.hullName || null,
      fit: rung.fit && rung.fit.name ? rung.fit.name : null,
      inheritedFit: Boolean(rung.inheritedFit),
      closed: rung.closed ? rung.closed.reason || "CLOSED" : null,
      closedDetail: rung.closed && rung.closed.detail ? rung.closed.detail : null,
    };
  }

  // The trained levels as the pilotSkills list fittedShipProfile reads.
  function toPilotSkills(skills) {
    return Object.keys(skills || {})
      .map((typeID) => ({ typeID: toPositiveInt(typeID, 0), level: levelOf(skills, typeID) }))
      .filter((entry) => entry.typeID > 0 && entry.level > 0)
      .sort((left, right) => left.typeID - right.typeID);
  }

  return Object.freeze({
    advance,
    buildOrderedPlan,
    buildPlan,
    describe,
    expandTargets,
    itemRequirements,
    levelOf,
    nextRung,
    pointsFor,
    requirementsMet,
    seedSkills,
    settle,
    skillName,
    spPerMinute,
    stepsFor,
    summarizeRung,
    toPilotSkills,
    totalPoints,
  });
}

module.exports = {
  createSkillTraining,
};
