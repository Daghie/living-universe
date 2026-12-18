"use strict";

// The ships a miner can mine with this window and what each mines (ice and
// gas mining, step 3), handed to the family chooser (./familyChooser).
//
// A miner's ships are its career hulls (a Miner step with several fits gives
// it one ship per fit). Each counts when the member can fly its step with
// its trained skills and the step's fit has modules. What a fit mines comes
// from eve.js's own module family check (lib/careers/miningCapability); when
// that reads nothing, eve.js's own mining snapshots per family stand in
// (fallbackFamilies, through core's off-grid mining), so a fit is never
// classified by its name.
//
// deps: {
//   ladders: { getLadder(careerRole, corporationID) },
//   training: { requirementsMet(skills, requirements) },
//   capability: { familiesOfFit({ modules }) },
//   shortfallOf(corporationID) -> { minerals: {}, iceProducts: {} },
//   fallbackFamilies?({ shipTypeID, modules }) -> Set,
//   log?
// }

const { chooseMiningFamilies } = require("./familyChooser");
const { flightRequirements } = require("../careers/rungSkills");
const { rungOfHull } = require("../careers/corpLadders");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createMiningChoice(deps = {}) {
  const { ladders, training, capability, shortfallOf } = deps;
  if (!ladders || !training || !capability || typeof shortfallOf !== "function") {
    throw new TypeError("createMiningChoice requires ladders, training, capability and shortfallOf");
  }
  const fallbackFamilies = typeof deps.fallbackFamilies === "function" ? deps.fallbackFamilies : null;
  const log = deps.log || null;
  const fallbackCache = new Map();

  function familiesOf(rung, shipTypeID) {
    const families = capability.familiesOfFit({ modules: rung.modules || [] });
    if (families.size > 0 || !fallbackFamilies) return families;
    const key = `${shipTypeID}:${(rung.modules || []).map((entry) => `${entry.typeID}x${entry.quantity || 1}`).sort().join(",")}`;
    if (!fallbackCache.has(key)) {
      let found = new Set();
      try {
        found = new Set(fallbackFamilies({ shipTypeID, modules: rung.modules || [] }) || []);
      } catch (_) {
        found = new Set();
      }
      fallbackCache.set(key, found);
    }
    return fallbackCache.get(key);
  }

  // [{ hull, rung, families }] for the member's career hulls it can mine with.
  function shipsOf(member) {
    const ladder = ladders.getLadder(member.careerRole, member.corporationID) || [];
    const out = [];
    for (const hull of Array.isArray(member.hangar) ? member.hangar : []) {
      if (!hull || hull.branchID) continue;
      const rung = rungOfHull(ladder, hull);
      if (!rung || !Array.isArray(rung.modules) || rung.modules.length === 0) continue;
      // A held ship needs only its fit's own skills: a skill added to a plan
      // does not stop its pilot mining.
      const needs = flightRequirements(rung);
      if (!training.requirementsMet(member.skills || {}, needs)) continue;
      const families = familiesOf(rung, toPositiveInt(hull.typeID, 0));
      if (families.size > 0) out.push({ hull, rung, families });
    }
    return out;
  }

  // The families to try this window, best first: [{ family, hull, rung }].
  function attemptsFor(member) {
    if (!member) return [];
    const ships = shipsOf(member);
    if (!ships.length) return [];
    let shortfall = {};
    try {
      shortfall = shortfallOf(toPositiveInt(member.corporationID, 0)) || {};
    } catch (error) {
      if (log) log.warn(`[mining] shortfall of corp ${member.corporationID} unreadable: ${error.message}`);
      shortfall = {};
    }
    return chooseMiningFamilies({ ships, shortfall, activeHullID: member.activeHullID || null })
      .map(({ family, ship }) => ({ family, hull: ship.hull, rung: ship.rung }));
  }

  return Object.freeze({ attemptsFor, shipsOf });
}

module.exports = { createMiningChoice };
