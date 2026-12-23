"use strict";

// The planner's view of PI (PI phase 3): who the PI pilots are, whether any of
// them can make a good (the NO_PI_SOURCE blocker), and what the corp should
// keep of each PI good and where the pilots make it.
//
// createPiPlanning({ eveJs, rates, colonies, repo, table, workAreaOf, areaSystems,
//                    floorOf?, securityOf?, jumps?, busy?, now?, log? }) -> {
//   begin(corporationID, members, { weeks }) -> {
//     pilots, canMake(typeID) -> bool,
//     finish({ demand, have }) -> plans.pi
//   }
//   warm(corporationID, members, pace) -> Promise
//   belowFloor(corporationID, systemID) -> bool
// }
//
// members: the planner's member rows ({ memberID, name, skills: { [typeID]: level },
// piStep }); piStep (lib/careers/corpLadders) is above 0 for a PI pilot.
// workAreaOf(memberID) -> { solarSystemID, radius, floor } | null and
// areaSystems(area) -> [{ systemID, jumps }] come from lib/centers; the area's
// floor is replaced by floorOf(corporationID), the Industrial hull floor
// (the PI ship is an industrial). busy: see lib/pi/planetPicker.
//
// plans.pi = { weeks, targets: [{ typeID, tier, demand, surplus, target, have,
//   short }], pilots: [{ characterID, name, step, ccLevel, planetCount,
//   planets }], planets: [{ characterID, planetID, solarSystemID, kind,
//   product, perWeek, ccLevel, setupPaid, change }] }

const { createPiTargets } = require("./piTargets");
const { createPlanetPicker } = require("./planetPicker");
const { tenthsOf } = require("../centers/workArea");

const COMMAND_CENTER_UPGRADES = 2505;
const INTERPLANETARY_CONSOLIDATION = 2495;
const MAX_CC_LEVEL = 5;
const DEFAULT_WEEKS = 2;
const MAX_TARGETS_SHOWN = 40;
const MAX_PLANETS_SHOWN = 60;
// How long belowFloor reuses a corp's floor (a CEO's change shows within a minute).
const FLOOR_READ_MS = 60 * 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createPiPlanning(deps = {}) {
  const { eveJs, rates, colonies, repo, table } = deps;
  for (const [name, value] of Object.entries({ eveJs, rates, colonies })) {
    if (!value) throw new TypeError(`createPiPlanning requires ${name}`);
  }
  const workAreaOf = typeof deps.workAreaOf === "function" ? deps.workAreaOf : () => null;
  const areaSystems = typeof deps.areaSystems === "function" ? deps.areaSystems : () => [];
  const floorOf = typeof deps.floorOf === "function" ? deps.floorOf : () => null;
  const securityOf = typeof deps.securityOf === "function" ? deps.securityOf : () => NaN;
  const jumps = typeof deps.jumps === "function" ? deps.jumps : () => 0;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const targets = createPiTargets({ eveJs });
  const picker = createPlanetPicker({ eveJs, rates, colonies, repo, table, busy: deps.busy, now, log });

  function warn(message) {
    if (log) log.warn(`[piPlanning] ${message}`);
  }

  // The corp's PI ship floor, read at most once a minute: belowFloor runs per
  // colony on every pickup pass and queue fit, and floorOf builds the corp's
  // centers view each time. One entry per corp.
  const floors = new Map(); // corpID -> { at, floor }
  function floorNow(corpID) {
    const at = now();
    const hit = floors.get(corpID);
    if (hit && at >= hit.at && at - hit.at < FLOOR_READ_MS) return hit.floor;
    const floor = floorOf(corpID);
    floors.set(corpID, { at, floor });
    return floor;
  }

  // Whether a system's shown security is under the PI ship's floor (false when
  // either is not known).
  function belowFloor(corporationID, systemID) {
    try {
      const floor = floorNow(toPositiveInt(corporationID, 0));
      const security = tenthsOf(securityOf(toPositiveInt(systemID, 0)));
      return floor !== null && Number.isFinite(Number(floor)) && security !== null && security < Math.round(Number(floor) * 10);
    } catch (_) {
      return false;
    }
  }

  // Whether a colony gets no pickup (lib/pi/piPickups restsWhy): its member is
  // no PI pilot (no row), or its system is under the floor or out of reach.
  function idle(corporationID, pilot, record) {
    if (!pilot || belowFloor(corporationID, record.solarSystemID)) return true;
    try {
      return Boolean(pilot.baseSystemID) && !Number.isFinite(Number(jumps(pilot.baseSystemID, record.solarSystemID)));
    } catch (_) {
      return false;
    }
  }

  const ccLevelOf = (member) => Math.min(MAX_CC_LEVEL, Math.max(0, toPositiveInt((member.skills || {})[COMMAND_CENTER_UPGRADES], 0)));

  // Works out the rates finish() asks for before the plan starts, one at a
  // time with the thread given back between them (pace): after a start none
  // are cached, and all of them in one plan step held the server for seconds.
  // Fills the rate cache only: nothing is installed, charged or saved.
  // members: the member rows, or a function giving them (asked only when the
  // corp has colonies).
  async function warm(corporationID, members, pace) {
    try {
      const corpID = toPositiveInt(corporationID, 0);
      const records = corpID ? colonies.list(corpID) : [];
      if (!records.length) return;
      const roster = (typeof members === "function" ? members() : members) || [];
      const levels = new Map(roster.filter((member) => member && toPositiveInt(member.piStep, 0) > 0)
        .map((member) => [toPositiveInt(member.memberID, 0), ccLevelOf(member)]));
      for (const record of records) {
        for (const setup of [record, record.pendingChange]) {
          if (!setup) continue;
          // The colony's CC level, and the pilot's where the picker would move it there.
          for (const ccLevel of new Set([setup.ccLevel, levels.has(record.characterID) ? levels.get(record.characterID) : setup.ccLevel])) {
            await pace();
            rates.rateFor({ planetID: record.planetID, product: setup.product, ccLevel });
          }
        }
      }
    } catch (error) {
      warn(`rates not warmed corp=${corporationID}: ${error.message}`);
    }
  }

  function pilotRow(corporationID, member) {
    const skills = member.skills || {};
    let systems = [];
    let baseSystemID = 0;
    try {
      const area = workAreaOf(member.memberID);
      baseSystemID = toPositiveInt(area && area.solarSystemID, 0);
      const floor = floorOf(corporationID);
      if (area) systems = areaSystems(Number.isFinite(Number(floor)) ? { ...area, floor: Number(floor) } : area) || [];
    } catch (error) {
      warn(`work area unreadable member=${member.memberID}: ${error.message}`);
    }
    return {
      characterID: toPositiveInt(member.memberID, 0),
      name: member.name || String(member.memberID),
      step: toPositiveInt(member.piStep, 0),
      ccLevel: ccLevelOf(member),
      planetCount: 1 + toPositiveInt(skills[INTERPLANETARY_CONSOLIDATION], 0),
      systems,
      baseSystemID,
    };
  }

  function begin(corporationID, members = [], options = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const weeks = Number.isFinite(Number(options.weeks)) && Number(options.weeks) >= 0 ? Number(options.weeks) : DEFAULT_WEEKS;
    // Who is in the corp (none: not known, no other member's colony is dropped).
    const roster = (members || []).map((member) => toPositiveInt(member && member.memberID, 0)).filter(Boolean);
    const pilots = (members || []).filter((member) => member && toPositiveInt(member.piStep, 0) > 0)
      .map((member) => pilotRow(corpID, member)).filter((pilot) => pilot.characterID);
    const verdicts = new Map();

    // Some PI pilot in the corp can make the good in its work area.
    function canMake(typeID) {
      const id = toPositiveInt(typeID, 0);
      if (!verdicts.has(id)) {
        let can = false;
        try {
          can = pilots.some((pilot) => picker.canMake({ ccLevel: pilot.ccLevel, systems: pilot.systems, product: id }));
        } catch (error) {
          warn(`source check failed type=${id}: ${error.message}`);
        }
        verdicts.set(id, can);
      }
      return verdicts.get(id);
    }

    function weeklyOf(planets) {
      const perWeek = {};
      for (const planet of planets) if (!planet.idle) perWeek[planet.product] = (perWeek[planet.product] || 0) + planet.perWeek;
      return perWeek;
    }

    function finish({ demand = {}, have = {} } = {}) {
      const out = { weeks, targets: [], pilots: [], planets: [] };
      if (!pilots.length) {
        out.targets = targets.targetsFor({ demand, perWeek: {}, weeks, have }).slice(0, MAX_TARGETS_SHOWN);
        return out;
      }
      // Targets from what the colonies make now; the pick moves them; the
      // payload shows the targets for what they make after it. A colony that
      // gets no pickup makes nothing here.
      const rows = new Map(pilots.map((pilot) => [pilot.characterID, pilot]));
      const current = colonies.list(corpID).filter((record) => !idle(corpID, rows.get(record.characterID), record)).map((record) => {
        const rate = rates.rateFor({ planetID: record.planetID, product: record.product, ccLevel: record.ccLevel });
        return { product: record.product, perWeek: rate && !rate.reason ? rate.perWeek : 0 };
      });
      const before = targets.targetsFor({ demand, perWeek: weeklyOf(current), weeks, have });
      const picked = picker.pick({ corporationID: corpID, pilots, targets: before, members: roster, idle: (pilot, record) => idle(corpID, pilot, record), now: now() });
      out.targets = targets.targetsFor({ demand, perWeek: weeklyOf(picked.planets), weeks, have }).slice(0, MAX_TARGETS_SHOWN);
      out.planets = picked.planets.slice(0, MAX_PLANETS_SHOWN);
      out.pilots = pilots.map((pilot) => ({
        characterID: pilot.characterID,
        name: pilot.name,
        step: pilot.step,
        ccLevel: pilot.ccLevel,
        planetCount: pilot.planetCount,
        planets: picked.planets.filter((planet) => planet.characterID === pilot.characterID).length,
      }));
      return out;
    }

    return Object.freeze({ pilots, canMake, finish });
  }

  return Object.freeze({ begin, belowFloor, warm });
}

module.exports = { createPiPlanning, DEFAULT_WEEKS, COMMAND_CENTER_UPGRADES, INTERPLANETARY_CONSOLIDATION };
