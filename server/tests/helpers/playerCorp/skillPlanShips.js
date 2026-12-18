"use strict";

// Shared setup for the skill-plan-edit tests: a member-ships service over an in-memory store
// whose ladders can differ per corporation.

const { createMemberShips, HULL_SOURCE_ISSUED } = require("../../../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../../../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;
const STATION = 60003760;
const CHAR = 90000011;
const NEW_PLAN_SKILL = 999; // added to All 1 by the CEO
const hasAll = (skills, requirements) => requirements.every(([typeID, level]) => (skills[typeID] || 0) >= level);

function rung(index, hullTypeID, fitRequirements, planRequirements = []) {
  return {
    index, step: index + 1, rungID: `combat_${index + 1}`, label: `Combat ${index + 1}`, hullTypeID, hullName: `Hull${hullTypeID}`,
    requirements: [...planRequirements, ...fitRequirements], fitRequirements, fit: { fittingID: index + 1, name: `Combat ${index + 1}` },
    closed: null, modules: [], charges: [],
  };
}

function setup({ rungs, member = {}, laddersByCorp = null }) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active", homeStationID: STATION, homeSystemID: 30000142,
    hangar: [], ...member,
  });
  const ships = createMemberShips({
    store: {
      getMember: (id) => JSON.parse(JSON.stringify(rows.get(id))),
      saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    },
    ladders: { getLadder: (career, corporationID) => (laddersByCorp ? laddersByCorp[corporationID] || [] : rungs), listCareers: () => ["combat"] },
    training: { requirementsMet: hasAll, itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true, data: {} }) },
    home: {
      resolve: () => ({ corporationID: CORP, stationID: STATION, solarSystemID: 30000142, office: { officeID: 264 } }),
      destroyIssuedHull: () => ({ success: true }), returnHull: () => ({ success: true }), moveIssuedHull: () => ({ success: true }),
    },
    projectSkills: (row) => row.skills || {},
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready: false, status: "short", reason: "short" }),
    now: () => 5_000,
  });
  return { ships, rows };
}

const hull = (typeID, rungID) => ({ hullID: `${CHAR}-${typeID}`, typeID, name: `Hull${typeID}`, source: HULL_SOURCE_ISSUED, acquiredAtMs: 1, rungID });

module.exports = { CORP, STATION, CHAR, NEW_PLAN_SKILL, rung, setup, hull };
