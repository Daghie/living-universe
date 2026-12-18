"use strict";

require("./helpers/testEnv")();

// PI phase 5: every PI pilot gets a second-ship order for its "[Auto Corp] PI N"
// hull, built by the corp, taken and fitted by the member, as Salvagers do
// (playerCorporations/playerCorpMemberShips, branch "pi").

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberShips, HULL_SOURCE_ISSUED } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");

const CORP = 98000001;
const STATION = 60003760;
const CHAR = 90000001;
const ITERON = 657, EPITHAL = 655, ORCA = 28606;
const PI_SKILL = 2406;

const IND = [{ index: 0, step: 1, rungID: "industrialist_1", key: "industrialist", label: "Industrial 1", hullTypeID: ITERON,
  hullName: "Iteron Mark V", requirements: [], fit: { fittingID: 1, name: "[Auto Corp] Industrial 1" }, closed: null, modules: [], charges: [] }];
const P = (step, fittingID, hullTypeID, hullName, requirements = []) => ({ index: step - 1, step, rungID: `pi_${step}`, key: "pi",
  branchID: "pi", label: `PI ${step}`, hullTypeID, hullName, requirements,
  fit: { fittingID, name: `[Auto Corp] PI ${step}` }, closed: null, modules: [], charges: [] });

// piLevel: the member's PI skill level; PI step N needs level N. A member below
// level 1 is not a PI pilot.
function setup({ piLevel = 1, member = {}, ladder = null, kits = [], noPlan = false } = {}) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "industrialist", state: "active",
    homeStationID: STATION, homeSystemID: 30000142,
    hangar: [{ hullID: `${CHAR}-1`, typeID: ITERON, name: "Iteron Mark V", source: HULL_SOURCE_ISSUED, itemID: 800, rungID: "industrialist_1", acquiredAtMs: 1 }],
    activeHullID: `${CHAR}-1`, nextHullSerial: 2, ...member,
  });
  const rungs = ladder || [P(1, 11, EPITHAL, "Epithal", [{ typeID: PI_SKILL, level: 1 }]), P(2, 12, ORCA, "Orca", [{ typeID: PI_SKILL, level: 2 }])];
  const queue = [...kits];
  const taken = [];
  const returned = [];
  const levelOf = (requirements) => requirements.every((entry) => (rows.get(CHAR).testLevel ?? piLevel) >= entry.level);
  const isPiPilot = () => !noPlan && (rows.get(CHAR).testLevel ?? piLevel) >= 1;
  const ships = createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => {
        rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
        return { success: true };
      },
    },
    ladders: {
      getLadder: (role) => (role === "industrialist" ? IND : []),
      listCareers: () => ["industrialist"],
      listBranches: () => [],
      branchesFor: (m, skills) => (skills && isPiPilot() ? ["pi"] : []),
      getBranchLadder: (id) => (id === "pi" ? rungs : []),
      branchWord: () => "PI",
    },
    training: { requirementsMet: (skills, requirements) => levelOf(requirements), itemRequirements: () => [],
      summarizeRung: (rung) => ({ rungID: rung.rungID, label: rung.label }) },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: {
      resolve: () => ({ corporationID: CORP, stationID: STATION, solarSystemID: 30000142, office: { officeID: 264 } }),
      destroyIssuedHull: () => ({ success: true }),
      returnHull: () => ({ success: true }),
      moveIssuedHull: () => ({ success: true }),
    },
    projectSkills: (row) => row.skills || {},
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready: true, status: "ready" }),
    takeKit: async (row, order) => {
      taken.push(order);
      const next = queue.shift();
      return next ? { success: true, data: next } : { success: false, errorMsg: "NO_KIT" };
    },
    returnShip: async (row, hull) => {
      returned.push(hull.itemID);
      return { success: true };
    },
    now: () => 5_000,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return { ships, rows, taken, returned };
}

const kit = (itemID, typeID, name) => ({ itemID, typeID, name });

test("a PI pilot gets one order for the PI hull; it joins the hangar beside its own ship", async () => {
  const { ships, rows, taken } = setup({ piLevel: 1, kits: [kit(901, EPITHAL, "Epithal")] });
  await ships.reviewShip(CHAR);
  assert.equal(taken.length, 1);
  assert.deepEqual([taken[0].kind, taken[0].branchID, taken[0].rungID, taken[0].hullTypeID], ["second", "pi", "pi_1", EPITHAL]);
  const row = rows.get(CHAR);
  assert.deepEqual(row.hangar.map((hull) => [hull.typeID, hull.branchID || null]), [[ITERON, null], [EPITHAL, "pi"]]);
  // The Iteron stays its ship; nothing more is ordered.
  assert.equal(row.activeHullID, `${CHAR}-1`);
  const again = await ships.reviewShip(CHAR);
  assert.equal(taken.length, 1);
  assert.equal(again.data.order, null);
});

test("a member who is not a PI pilot orders no PI ship", async () => {
  const { ships, rows, taken } = setup({ piLevel: 0, kits: [kit(901, EPITHAL, "Epithal")] });
  await ships.reviewShip(CHAR);
  assert.equal(taken.length, 0);
  assert.equal(rows.get(CHAR).hangar.length, 1);
});

test("without a saved PI fit there is nothing to order", async () => {
  const { ships, taken } = setup({ ladder: [{ ...P(1, 11, null, null), hullTypeID: null, fit: null, closed: { reason: "NO_FIT" } }], kits: [kit(901, EPITHAL, "Epithal")] });
  await ships.reviewShip(CHAR);
  assert.equal(taken.length, 0);
});

test("a higher PI step with a new fit is a refit order: the new ship comes and the old one goes back", async () => {
  const { ships, rows, taken, returned } = setup({ piLevel: 1, kits: [kit(901, EPITHAL, "Epithal"), kit(902, ORCA, "Orca")] });
  await ships.reviewShip(CHAR);
  rows.get(CHAR).testLevel = 2;
  await ships.reviewShip(CHAR);
  assert.deepEqual([taken[1].rungID, taken[1].hullTypeID, taken[1].branchID], ["pi_2", ORCA, "pi"]);
  assert.deepEqual(returned, [901]);
  assert.deepEqual(rows.get(CHAR).hangar.map((hull) => [hull.typeID, hull.branchID || null, hull.rungID]),
    [[ITERON, null, "industrialist_1"], [ORCA, "pi", "pi_2"]]);
  await ships.reviewShip(CHAR);
  assert.equal(taken.length, 2);
});

test("a higher PI step that keeps the fit orders no new ship", async () => {
  const same = [P(1, 11, EPITHAL, "Epithal", [{ typeID: PI_SKILL, level: 1 }]), P(2, 11, EPITHAL, "Epithal", [{ typeID: PI_SKILL, level: 2 }])];
  const { ships, rows, taken } = setup({ piLevel: 1, ladder: same, kits: [kit(901, EPITHAL, "Epithal"), kit(902, EPITHAL, "Epithal")] });
  await ships.reviewShip(CHAR);
  rows.get(CHAR).testLevel = 2;
  await ships.reviewShip(CHAR);
  assert.equal(taken.length, 1);
});

test("the pickup hold is the PI hold (flag 149), else the cargo hold, and says which", () => {
  const PI_HULL = 7001;
  const BOX_HULL = 7002;
  const NONE = 7003;
  const cargo = { [PI_HULL]: 120, [BOX_HULL]: 3900, [NONE]: 0 };
  const profile = createHoldProfile({
    buildShipResourceState: (charID, ship) => ({ cargoCapacity: cargo[ship.typeID], attributes: {}, pi: ship.typeID === PI_HULL ? 45000 : 0 }),
    holdDefinitions: [{ key: "planetary", flagID: 149, attributeIDs: [1] }],
    specialHoldCapacity: (state, hullTypeID, flagID) => (flagID === 149 ? state.pi : 0),
    requiredSkillsOf: () => [],
    typeOf: (typeID) => ({ capacity: cargo[typeID], name: `hull ${typeID}` }),
    log: { warn() {}, info() {} },
  });
  const levels = new Map();
  assert.deepEqual({ ...profile.pickupHoldOf(PI_HULL, levels) }, { flagID: 149, m3: 45000, special: true });
  assert.deepEqual({ ...profile.pickupHoldOf(BOX_HULL, levels) }, { flagID: 5, m3: 3900, special: false });
  assert.equal(profile.pickupHoldOf(NONE, levels), null);
});

test("a pilot that drops below PI 1 keeps its PI ship and orders nothing", async () => {
  const { ships, rows, taken, returned } = setup({ piLevel: 1, kits: [kit(901, EPITHAL, "Epithal"), kit(902, ORCA, "Orca")] });
  await ships.reviewShip(CHAR);
  rows.get(CHAR).testLevel = 0;
  await ships.reviewShip(CHAR);
  assert.equal(taken.length, 1);
  assert.deepEqual(returned, []);
  assert.deepEqual(rows.get(CHAR).hangar.map((hull) => hull.branchID || null), [null, "pi"]);
});
