"use strict";

require("./helpers/testEnv")();

// The dedicated salvage ship (step 3 phase 4; 2026-11-09): a Fleet
// Logistics pilot's second ship, a step of the Salvager sub occupation
// ("[Auto Corp] Salvager <N>"), built by the corp, taken and fitted through a
// ship order, and flown for salvage runs.

const test = require("node:test");
const assert = require("node:assert/strict");

const { COMMON_PILOT_SKILL_LEVELS, createDoctrineLite } = require("../src/_secondary/playerCorporations/adapters/doctrineLite");
const { createSkillTraining } = require("../src/_secondary/playerCorporations/playerCorpTraining");
const { createAutoCorpFits } = require("../src/_secondary/playerCorporations/careers/autoCorpFits");
const { createCorpLadders } = require("../src/_secondary/playerCorporations/careers/corpLadders");
const { createCorpSkillPlans } = require("../src/_secondary/playerCorporations/careers/corpSkillPlans");
const { createMemberShips } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { deriveStockpile, kitIDOf, createStockpileRungReader } = require("../src/_secondary/playerCorporations/planner/stockpile");
const { createSalvageWork } = require("../src/_secondary/playerCorporations/salvage/salvageWork");

const SKILL = 16;
const SHIP = 6;
const MODULE = 7;
const CORP = 98000001;
const CEO = 90000001;
const STATION = 60004048;
const CHAR = 2129000113;

const TYPES = {
  1001: { name: "Spaceship Command", categoryID: SKILL, rank: 1, requires: [] },
  1002: { name: "Caldari Frigate", categoryID: SKILL, rank: 2, requires: [[1001, 1]] },
  1003: { name: "Caldari Destroyer", categoryID: SKILL, rank: 2, requires: [[1002, 3]] },
  1004: { name: "Salvaging", categoryID: SKILL, rank: 3, requires: [] },
  1005: { name: "ORE Hauler", categoryID: SKILL, rank: 3, requires: [] },
  2001: { name: "Bantam", categoryID: SHIP, requires: [[1002, 1]] },
  2002: { name: "Cormorant", categoryID: SHIP, requires: [[1003, 1]] },
  2003: { name: "Noctis", categoryID: SHIP, requires: [[1005, 1], [1004, 1]] },
  3001: { name: "Salvager I", categoryID: MODULE, requires: [[1004, 1]], attributes: { 902: 5, 73: 10000, 183: 25863 } },
  3002: { name: "Small Shield Booster I", categoryID: MODULE, requires: [] },
  3003: { name: "Medium Salvage Tackle I", categoryID: MODULE, requires: [], attributes: { 902: 10 } },
};

// The common pilot skills every doctrine names (luFleetCore's
// COMMON_PILOT_SKILL_LEVELS), as a real registry carries them.
{
  let next = 1900;
  const known = new Set(Object.values(TYPES).map((row) => row.name));
  for (const name of Object.keys(COMMON_PILOT_SKILL_LEVELS)) {
    if (!known.has(name)) TYPES[next++] = { name, categoryID: SKILL, rank: 1, requires: [] };
  }
}

const plan = (name, requirements) => ({ name, requirements: requirements.map(([typeID, level]) => ({ typeID, level })) });
const PLANS = [
  plan("[Auto Corp] Fleet Logistics 1", [[1002, 1]]),
  plan("[Auto Corp] Combat 1", [[1003, 1]]),
  plan("[Auto Corp] Salvager 1", [[1004, 3]]),
  plan("[Auto Corp] Salvager 2", [[1004, 4]]),
  plan("[Auto Corp] Salvager 3 T2", [[1004, 5]]),
];

function world({ fittings = {}, plans: planRows = PLANS } = {}) {
  const itemTypeRegistry = {
    listItemTypes: () => Object.entries(TYPES).map(([typeID, row]) => ({ typeID: Number(typeID), name: row.name, published: true })),
    resolveItemByTypeID: (typeID) => {
      const row = TYPES[typeID];
      return row ? { typeID: Number(typeID), name: row.name, categoryID: row.categoryID, groupID: 0 } : null;
    },
  };
  const liveFittingState = {
    getRequiredSkillRequirements: (typeID) => ((TYPES[typeID] && TYPES[typeID].requires) || [])
      .map(([skillTypeID, level]) => ({ skillTypeID, level })),
    getTypeAttributeValue: (typeID, name) => (name === "skillTimeConstant" ? (TYPES[typeID] && TYPES[typeID].rank) || 1 : 0),
    getTypeDogmaAttributes: (typeID) => (TYPES[typeID] && TYPES[typeID].attributes) || {},
  };
  const POINTS = [0, 250, 1415, 8000, 45255, 256000];
  const skillTrainingMath = {
    normalizeSkillRank: (rank) => Number(rank) || 1,
    getPrimaryAttributeID: () => 165,
    getSecondaryAttributeID: () => 166,
    normalizeCharacterAttributes: () => ({ 165: 20, 166: 20 }),
    getGlobalTrainingSpeedMultiplier: () => 1,
    getSkillPointsForLevel: (rank, level) => POINTS[Math.max(0, Math.min(5, level))] * rank,
    getSkillLevelForPoints: (rank, points) => {
      let level = 0;
      for (let next = 1; next <= 5; next += 1) if (points >= POINTS[next] * rank) level = next;
      return level;
    },
  };
  const doctrine = createDoctrineLite({ itemTypeRegistry, liveFittingState });
  const training = createSkillTraining({ skillTrainingMath, liveFittingState, typeName: (id) => (TYPES[id] ? TYPES[id].name : null) });
  const fits = createAutoCorpFits({
    getOwnerFittings: (ownerID) => fittings[ownerID] || {},
    resolveItem: (typeID) => itemTypeRegistry.resolveItemByTypeID(typeID),
    typeAttributes: (typeID) => liveFittingState.getTypeDogmaAttributes(typeID),
    refreshMs: 0,
  });
  const plans = createCorpSkillPlans({
    listCorpPlans: () => planRows,
    createCorpPlan: () => ({}),
    repo: { read: () => ({ atMs: 1 }), write: () => ({ success: true }) },
    refreshMs: 0,
  });
  const ladders = createCorpLadders({
    doctrineAuthoring: doctrine,
    fits,
    plans,
    training,
    getCorporationRecord: () => ({ corporationID: CORP, ceoID: CEO, isNPC: false }),
  });
  return { doctrine, training, fits, ladders, liveFittingState };
}

const fit = (fittingID, name, shipTypeID, fitData) => ({ fittingID, name, shipTypeID, fitData });
const FITTINGS = {
  [CORP]: {
    1: fit(1, "[Auto Corp] Fleet Logistics 1", 2001, [[3002, 19, 1]]),
    2: fit(2, "[Auto Corp] Combat 1", 2002, [[3002, 19, 1]]),
    3: fit(3, "[Auto Corp] Salvager 1 Cormorant", 2002, [[3001, 27, 1], [3001, 28, 1]]),
    4: fit(4, "[Auto Corp] Salvager 2 Noctis", 2003, [[3001, 27, 1], [3003, 92, 1]]),
  },
};

test("Salvager steps fly their own fits; the combat Cormorant keeps its own", () => {
  const { ladders } = world({ fittings: FITTINGS });
  assert.deepEqual(ladders.listBranches("logistics"), ["salvage"]);
  // Item 87 A2 (secondShip): every combat pilot climbs Combat Supply Hauler, Tackle and Scout (second ships), so they are branches.
  assert.deepEqual(ladders.listBranches("combat"), ["combatCommand", "tackle", "scout"]);
  const branch = ladders.getBranchLadder("salvage", CORP);
  assert.deepEqual(branch.map((rung) => [rung.rungID, rung.branchID, rung.fit && rung.fit.name, rung.inheritedFit, rung.closed]), [
    ["salvage_1", "salvage", "[Auto Corp] Salvager 1 Cormorant", false, null],
    ["salvage_2", "salvage", "[Auto Corp] Salvager 2 Noctis", false, null],
    // Step 3 has a plan and no fit of its own yet: it keeps the Noctis fit.
    ["salvage_3", "salvage", "[Auto Corp] Salvager 2 Noctis", true, null],
  ]);
  assert.equal(branch[0].modules.find((entry) => entry.typeID === 3001).quantity, 2);
  assert.equal(ladders.getLadder("combat", CORP)[0].fit.name, "[Auto Corp] Combat 1");
  // Second-ship hulls never become an op doctrine.
  assert.ok(ladders.listHullDoctrines(CORP).every((entry) => entry.careerRole !== "salvage"));
  const career = ladders.describeCareers(CORP).find((entry) => entry.role === "logistics");
  assert.deepEqual(career.branches[0].ladder.map((rung) => rung.label), ["Salvager 1 Cormorant", "Salvager 2 Noctis", "Salvager 3 T2"]);
});

test("a logistics pilot is warned when the first Salvager step has no saved fit", () => {
  const { ladders } = world({ fittings: { [CORP]: { 1: FITTINGS[CORP][1] } } });
  const warnings = ladders.careerWarnings({ characterID: CHAR, corporationID: CORP, careerRole: "logistics" }, {});
  assert.ok(warnings.some((entry) => entry.branchID === "salvage" && /no \[Auto Corp\] Salvager 1 fit saved/.test(entry.message)));
});

test("a Fleet Logistics pilot trains the Salvager plans; a combat pilot does not", () => {
  const { ladders } = world({ fittings: FITTINGS });
  const logi = ladders.trainingPlan({ characterID: CHAR, corporationID: CORP, careerRole: "logistics" }, {});
  assert.deepEqual(logi.map((entry) => [entry.typeID, entry.level]), [[1002, 1], [1004, 3], [1004, 4], [1004, 5]]);
  const combat = ladders.trainingPlan({ characterID: CHAR, corporationID: CORP, careerRole: "combat" }, {});
  assert.ok(!combat.some((entry) => entry.typeID === 1004), "combat pilots don't train Salvaging");
});

test("a Salvager step is its own stock kit, apart from the combat Cormorant's", () => {
  const { ladders } = world({ fittings: FITTINGS });
  const combat = ladders.getLadder("combat", CORP)[0];
  const salvage = ladders.getBranchLadder("salvage", CORP)[0];
  const kits = deriveStockpile({ rungs: [{ rung: combat }, { rung: salvage }], spares: 1 });
  assert.deepEqual(kits.map((kit) => kit.key), ["stock:2002:f2", "stock:2002:salvage_1"]);
  assert.equal(kitIDOf(salvage), "2002:salvage_1");
  assert.deepEqual(kits[1].lines, [{ typeID: 2002, quantity: 1 }, { typeID: 3001, quantity: 2 }]);
});

test("the stockpile stocks a logistics pilot's salvage ship it flies and the next one", () => {
  const { ladders } = world({ fittings: FITTINGS });
  const fakeTraining = {
    settle: (skills) => ({ skills }),
    requirementsMet: (skills, requirements) => requirements.every((entry) => (skills[entry.typeID] || 0) >= entry.level),
    nextRung: (ladder, skills) => ladder.find((rung) => !rung.requirements.every((entry) => (skills[entry.typeID] || 0) >= entry.level)) || null,
  };
  const read = createStockpileRungReader({
    listMembers: () => [{ characterID: CHAR, careerRole: "logistics", skills: { 1001: 5, 1002: 5, 1003: 3, 1004: 3 } }],
    ladders,
    training: fakeTraining,
  });
  const rungIDs = read(CORP).map((entry) => entry.rung.rungID);
  assert.ok(rungIDs.includes("salvage_1"));
  assert.ok(rungIDs.includes("salvage_2"));
});

// ---- the second ship order ----

function realTraining() {
  const stub = { normalizeSkillRank: () => 1, getPrimaryAttributeID: () => 0, getSecondaryAttributeID: () => 0,
    normalizeCharacterAttributes: () => ({}), getGlobalTrainingSpeedMultiplier: () => 1,
    getSkillPointsForLevel: () => 0, getSkillLevelForPoints: () => 0 };
  return createSkillTraining({ skillTrainingMath: stub, liveFittingState: {} });
}

function shipsWith({ branch, member = {}, skillsMet = () => true, takeKit = null, returnShip = null, ready = true, extraLadders = {} } = {}) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "logistics", state: "active",
    homeStationID: STATION, homeSystemID: 30000146,
    hangar: [{ hullID: `${CHAR}-1`, typeID: 2001, name: "Bantam", source: "brought" }],
    activeHullID: `${CHAR}-1`,
    nextHullSerial: 2,
    ...member,
  });
  const logi = { index: 0, rungID: "logistics_1", hullTypeID: 2001, hullName: "Bantam", requirements: [], fit: { fittingID: 1 }, closed: null };
  const ships = createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => {
        rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
        return { success: true };
      },
    },
    ladders: {
      getLadder: (role) => (role === "logistics" ? [logi] : []),
      listCareers: () => ["logistics"],
      listBranches: (role) => (role === "logistics" ? ["salvage"] : []),
      getBranchLadder: () => branch,
      ...extraLadders,
    },
    training: { requirementsMet: (skills, requirements) => skillsMet(requirements), itemRequirements: () => [], summarizeRung: realTraining().summarizeRung },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: {
      resolve: () => ({ corporationID: CORP, stationID: STATION, solarSystemID: 30000146, office: { officeID: 266 } }),
      returnHull: () => ({ success: true }),
    },
    projectSkills: (row) => row.skills || {},
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready, status: ready ? "ready" : "short" }),
    takeKit,
    returnShip,
    now: () => 7_000,
  });
  return { ships, rows };
}

const BRANCH = [
  { index: 0, rungID: "cormorant_salvage", branchID: "salvage", fitWord: "Salvage", hullTypeID: 2002, hullName: "Cormorant", requirements: [], fit: { fittingID: 3, name: "[Auto Corp] Cormorant Salvage" }, closed: null },
  { index: 1, rungID: "noctis_salvage", branchID: "salvage", fitWord: "Salvage", hullTypeID: 2003, hullName: "Noctis", requirements: [{ typeID: 1005, level: 1 }], fit: { fittingID: 4, name: "[Auto Corp] Noctis Salvage" }, closed: null },
];

test("a logistics pilot with its own ship orders a salvage ship as its second ship", async () => {
  const { ships, rows } = shipsWith({ branch: BRANCH, skillsMet: (requirements) => requirements.length === 0, ready: false });
  await ships.reviewShip(CHAR);
  assert.deepEqual(rows.get(CHAR).shipOrder, {
    kind: "second", rungID: "cormorant_salvage", branchID: "salvage", hullTypeID: 2002, hullName: "Cormorant", placedAtMs: 7_000,
  });
});

test("the salvage ship joins the hangar beside the logi ship, which stays active", async () => {
  const { ships, rows } = shipsWith({
    branch: BRANCH,
    skillsMet: (requirements) => requirements.length === 0,
    takeKit: async () => ({ success: true, data: { itemID: 1_000_050, typeID: 2002, name: "Cormorant" } }),
  });
  await ships.reviewShip(CHAR);
  const row = rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.equal(row.activeHullID, `${CHAR}-1`);
  const salvage = row.hangar.find((hull) => hull.branchID === "salvage");
  assert.deepEqual([salvage.typeID, salvage.rungID, salvage.itemID, salvage.source], [2002, "cormorant_salvage", 1_000_050, "issued"]);
  // With its salvage ship, nothing more until it can fly the Noctis.
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder, null);
});

test("moving up to the Noctis gives back the Cormorant, never the logi ship", async () => {
  const returned = [];
  const { ships, rows } = shipsWith({
    branch: BRANCH,
    member: {
      hangar: [
        { hullID: `${CHAR}-1`, typeID: 2001, name: "Bantam", source: "issued", itemID: 1_000_001 },
        { hullID: `${CHAR}-2`, typeID: 2002, name: "Cormorant", source: "issued", itemID: 1_000_050, branchID: "salvage", rungID: "cormorant_salvage" },
      ],
      activeHullID: `${CHAR}-1`,
      nextHullSerial: 3,
    },
    takeKit: async (member, order) => {
      assert.equal(order.kind, "second");
      assert.equal(order.rungID, "noctis_salvage");
      return { success: true, data: { itemID: 1_000_060, typeID: 2003, name: "Noctis" } };
    },
    returnShip: async (member, hull) => {
      returned.push(hull.itemID);
      return { success: true };
    },
  });
  await ships.reviewShip(CHAR);
  const row = rows.get(CHAR);
  assert.deepEqual(returned, [1_000_050]);
  assert.deepEqual(row.hangar.map((hull) => hull.typeID).sort(), [2001, 2003]);
  assert.equal(row.activeHullID, `${CHAR}-1`);
});

test("with branchesFor (Hauler pilots, specialized haulers phase 3) the Noctis still gives back the Cormorant, never the logi ship", async () => {
  const returned = [];
  const { ships, rows } = shipsWith({
    branch: BRANCH,
    extraLadders: { branchesFor: (m) => (m.careerRole === "logistics" ? ["salvage"] : []) },
    member: {
      hangar: [
        { hullID: `${CHAR}-1`, typeID: 2001, name: "Bantam", source: "issued", itemID: 1_000_001 },
        { hullID: `${CHAR}-2`, typeID: 2002, name: "Cormorant", source: "issued", itemID: 1_000_050, branchID: "salvage", rungID: "cormorant_salvage" },
      ],
      activeHullID: `${CHAR}-1`,
      nextHullSerial: 3,
    },
    takeKit: async (member, order) => {
      assert.equal(order.kind, "second");
      assert.equal(order.rungID, "noctis_salvage");
      return { success: true, data: { itemID: 1_000_060, typeID: 2003, name: "Noctis" } };
    },
    returnShip: async (member, hull) => {
      returned.push(hull.itemID);
      return { success: true };
    },
  });
  await ships.reviewShip(CHAR);
  const row = rows.get(CHAR);
  assert.deepEqual(returned, [1_000_050]);
  assert.deepEqual(row.hangar.map((hull) => hull.typeID).sort(), [2001, 2003]);
  assert.equal(row.activeHullID, `${CHAR}-1`);
});

test("a salvage ship fitted for a rung the ladder no longer has counts as that hull's step", async () => {
  // A Cormorant issued before the ladder came from names keeps its old rung id.
  const renamed = BRANCH.map((rung) => ({ ...rung, rungID: rung.rungID === "cormorant_salvage" ? "salvage_1" : "salvage_2" }));
  const { ships, rows } = shipsWith({
    branch: renamed,
    skillsMet: (requirements) => requirements.length === 0,
    member: {
      hangar: [
        { hullID: `${CHAR}-1`, typeID: 2001, name: "Bantam", source: "brought" },
        { hullID: `${CHAR}-2`, typeID: 2002, name: "Cormorant", source: "issued", itemID: 1_000_050, branchID: "salvage", rungID: "cormorant_salvage" },
      ],
      activeHullID: `${CHAR}-1`,
      nextHullSerial: 3,
    },
    ready: false,
  });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder ?? null, null);
});

test("a lost logi ship comes before the salvage ship", async () => {
  const { ships, rows } = shipsWith({
    branch: BRANCH,
    member: { hangar: [], activeHullID: null, lossCount: 1 },
    ready: false,
  });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder.kind, "replacement");
  assert.equal(rows.get(CHAR).shipOrder.hullTypeID, 2001);
});

test("a closed or gated salvage rung places no order", async () => {
  const closed = BRANCH.map((rung) => ({ ...rung, fit: null, closed: { reason: "NO_FIT" } }));
  const { ships, rows } = shipsWith({ branch: closed, ready: false });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder ?? null, null);
});

// ---- salvage runs need the ship ----

test("a salvage run flies the member's salvage ship with its rung's fit", () => {
  const { ladders, fits, liveFittingState } = world({ fittings: FITTINGS });
  const runs = [];
  const work = createSalvageWork({
    fits,
    ladders,
    bookmarks: { listToSalvage: () => [{ bookmarkID: 9, locationID: 30000146, memo: "Site" }] },
    offGrid: {
      salvageSite(request) {
        runs.push(request);
        return { success: true, data: { systemID: 30000146, wrecks: [{ wreckID: 1, salvaged: true }], loot: [], rewards: [] } };
      },
    },
    typeAttributes: (typeID) => liveFittingState.getTypeDogmaAttributes(typeID),
    skillLevel: () => 0,
    systemName: () => "Saisio",
  });
  const logiOnly = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: "a", typeID: 2001 }] };
  assert.equal(work.run({ member: logiOnly, salvagingLevel: 4 }).note, "no salvage ship yet");
  const withNoctis = {
    ...logiOnly,
    hangar: [
      { hullID: "a", typeID: 2001 },
      { hullID: "b", typeID: 2002, branchID: "salvage", rungID: "salvage_1" },
      { hullID: "c", typeID: 2003, branchID: "salvage", rungID: "salvage_2" },
    ],
  };
  const oldRungID = {
    ...logiOnly,
    hangar: [{ hullID: "a", typeID: 2001 }, { hullID: "b", typeID: 2002, branchID: "salvage", rungID: "cormorant_salvage" }],
  };
  assert.notEqual(work.run({ member: oldRungID, salvagingLevel: 4 }).note, "no salvage ship yet");
  const done = work.run({ member: withNoctis, salvagingLevel: 4 });
  assert.equal(done.worked, true);
  // The Noctis Salvage fit: Salvager I (5) x Salvaging 4 + Medium Salvage Tackle I (10).
  assert.equal(runs[runs.length - 1].units[0].accessBonusPercent, 30);
});

test("Salvager is a sub occupation of Fleet Logistics, flown as a second ship", () => {
  const { SUB_OCCUPATIONS } = require("../src/_secondary/playerCorporations/careers/occupations");
  assert.equal(SUB_OCCUPATIONS.salvage.word, "Salvager");
  assert.equal(SUB_OCCUPATIONS.salvage.of, "logistics");
  assert.equal(SUB_OCCUPATIONS.salvage.secondShip, true);
});

test("a logistics member's panel payload carries its second-ship branch and which step it owns", async () => {
  const { ships, rows } = shipsWith({
    branch: BRANCH,
    skillsMet: (requirements) => requirements.length === 0,
    takeKit: async () => ({ success: true, data: { itemID: 1_000_050, typeID: 2002, name: "Cormorant" } }),
  });
  let described = ships.describe(rows.get(CHAR));
  assert.deepEqual(described.branches.map((branch) => [branch.branchID, branch.word, branch.ownedRungID]), [["salvage", "salvage", null]]);
  assert.equal(described.nextShip.reason, "WANTED");
  assert.equal(described.nextShip.kind, "second");
  assert.equal(described.nextShip.branchID, "salvage");
  await ships.reviewShip(CHAR);
  described = ships.describe(rows.get(CHAR));
  const [branch] = described.branches;
  assert.equal(branch.ownedRungID, "cormorant_salvage");
  assert.deepEqual(branch.ladder.map((rung) => [rung.rungID, rung.met, rung.hullName, rung.fit]), [
    ["cormorant_salvage", true, "Cormorant", "[Auto Corp] Cormorant Salvage"],
    ["noctis_salvage", false, "Noctis", "[Auto Corp] Noctis Salvage"],
  ]);
  // The branch hull is not the member's flown step: the logi ship is.
  assert.equal(described.flyingRungID, "logistics_1");
});
