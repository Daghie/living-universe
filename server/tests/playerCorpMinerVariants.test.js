"use strict";

require("./helpers/testEnv")();

// Miner variants (ice and gas mining, step 3): a Miner step may hold several
// fits, like a Hauler step. A miner owns a ship of each fit of its step; a
// Miner ladder with one fit per step behaves exactly as before.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberShips, HULL_SOURCE_ISSUED } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createStockpileRungReader, deriveStockpile } = require("../src/_secondary/playerCorporations/planner/stockpile");
const { hasVariants } = require("../src/_secondary/playerCorporations/careers/occupations");
const { rungOfStep, rungsUpToStep } = require("../src/_secondary/playerCorporations/careers/corpLadders");

const CORP = 98000001;
const STATION = 60003760;
const CHAR = 2129000110;
const VENTURE = 32880;
const RETRIEVER = 17478;
const BARGE = 17940;

const M = (step, fid, hullTypeID, hullName, { variant = true, requirements = [], extra = {} } = {}) => ({
  index: step - 1, step, ...(variant ? { variantOf: step } : {}),
  rungID: variant ? `miner_${step}_f${fid}` : `miner_${step}`, label: `Miner ${step} ${hullName}`, hullTypeID, hullName, requirements,
  fit: { fittingID: fid, name: `[Auto Corp] Miner ${step}` }, closed: null, modules: [{ typeID: 482, quantity: 2 }], charges: [], ...extra,
});

// Step 1 a Venture; step 2 a Retriever for ore (fit 21) and one for ice (fit 22).
const VARIANT_LADDER = [M(1, 11, VENTURE, "Venture", { variant: false }), M(2, 21, RETRIEVER, "Retriever"), M(2, 22, RETRIEVER, "Retriever Ice")];
const PLAIN_LADDER = [M(1, 11, VENTURE, "Venture", { variant: false }), M(2, 21, RETRIEVER, "Retriever", { variant: false })];

function minerSetup({ member = {}, ladder = VARIANT_LADDER, skillsMet = () => true, kits = [] } = {}) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "miner", state: "active",
    homeStationID: STATION, homeSystemID: 30000142, hangar: [], ...member,
  });
  const queue = [...kits];
  const taken = [];
  const returned = [];
  const ships = createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => {
        rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
        return { success: true };
      },
    },
    ladders: { getLadder: (role) => (role === "miner" ? ladder : []), listCareers: () => ["miner"], listBranches: () => [],
      branchesFor: () => [], getBranchLadder: () => [] },
    training: { requirementsMet: (skills, requirements) => skillsMet(requirements), itemRequirements: () => [] },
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
const hull = (serial, typeID, name, itemID, rungID) => ({ hullID: `${CHAR}-${serial}`, typeID, name, source: HULL_SOURCE_ISSUED, itemID, rungID, acquiredAtMs: serial });

test("Miner is a main occupation with variants; Combat is not", () => {
  assert.equal(hasVariants("miner"), true);
  assert.equal(hasVariants("hauler"), true);
  assert.equal(hasVariants("combat"), false);
  assert.equal(hasVariants("industrialist"), false);
});

test("a step's first rung and the first steps' rungs, for ladders with and without variants", () => {
  assert.equal(rungOfStep(PLAIN_LADDER, 1), PLAIN_LADDER[1]);
  assert.equal(rungOfStep(VARIANT_LADDER, 1), VARIANT_LADDER[1]);
  assert.equal(rungOfStep(VARIANT_LADDER, 5), null);
  assert.deepEqual(rungsUpToStep(PLAIN_LADDER, 1), PLAIN_LADDER.slice(0, 1));
  assert.deepEqual(rungsUpToStep(VARIANT_LADDER, 2).map((rung) => rung.rungID), ["miner_1", "miner_2_f21", "miner_2_f22"]);
});

// Corp economy step 3b (E6a): a ladder with one fit per step keeps the old ship as the backup.
test("a one-fit Miner ladder orders as before: an upgrade, the old ship stays as the backup, nothing more", async () => {
  const { ships, rows, taken, returned } = minerSetup({
    ladder: PLAIN_LADDER,
    member: { hangar: [hull(1, VENTURE, "Venture", 900, "miner_1")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    kits: [kit(901, RETRIEVER, "Retriever")],
  });
  await ships.reviewShip(CHAR);
  assert.deepEqual(taken.map((order) => [order.kind, order.rungID]), [["upgrade", "miner_2"]]);
  assert.deepEqual(returned, []);
  const result = await ships.reviewShip(CHAR);
  assert.equal(result.data.order, null);
  assert.equal(taken.length, 1);
  const row = rows.get(CHAR);
  assert.deepEqual(row.hangar.map((entry) => [entry.typeID, entry.rungID]), [[VENTURE, "miner_1"], [RETRIEVER, "miner_2"]]);
  assert.equal(ships.describe(row).flyingRungID, "miner_2");
  assert.deepEqual(ships.describe(row).hangar.map((entry) => entry.backup === true), [true, false]);
});

test("a Miner 2 with ore and ice fits gets a ship of each; its Venture goes back once both are taken", async () => {
  const { ships, rows, taken, returned } = minerSetup({
    member: { hangar: [hull(1, VENTURE, "Venture", 900, "miner_1")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    kits: [kit(902, RETRIEVER, "Retriever"), kit(901, RETRIEVER, "Retriever")],
  });
  await ships.reviewShip(CHAR);
  assert.deepEqual([taken[0].kind, taken[0].rungID], ["upgrade", "miner_2_f22"]);
  // Not yet: the step's ore fit is still missing.
  assert.deepEqual(returned, []);
  await ships.reviewShip(CHAR);
  assert.deepEqual([taken[1].kind, taken[1].rungID], ["second", "miner_2_f21"]);
  assert.deepEqual(returned, [900]);
  const result = await ships.reviewShip(CHAR);
  assert.equal(result.data.order, null);
  const row = rows.get(CHAR);
  assert.deepEqual(row.hangar.map((entry) => entry.rungID).sort(), ["miner_2_f21", "miner_2_f22"]);
  // The second ship joined beside the active one; the active one stays.
  assert.equal(row.hangar.find((entry) => entry.hullID === row.activeHullID).rungID, "miner_2_f22");
  assert.equal(ships.describe(row).flyingRungID, "miner_2_f22");
  assert.equal(ships.describe(row).hangar.some((entry) => entry.backup), false, "a variant ladder keeps no backup");
});

// Corp economy step 3b (E6a): a ladder with several fits at any step keeps today's returns, even on a one-fit step.
test("a Miner ladder with variants keeps no backup: a one-fit upgrade gives the old ship back as before", async () => {
  const { ships, rows, taken, returned } = minerSetup({
    ladder: [M(1, 11, VENTURE, "Venture", { variant: false }), M(2, 31, BARGE, "Barge", { variant: false }),
      M(3, 21, RETRIEVER, "Retriever", { requirements: [{ typeID: 16069, level: 1 }] }),
      M(3, 22, RETRIEVER, "Retriever Ice", { requirements: [{ typeID: 16069, level: 1 }] })],
    skillsMet: (requirements) => requirements.length === 0,
    member: { hangar: [hull(1, VENTURE, "Venture", 900, "miner_1")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    kits: [kit(901, BARGE, "Barge")],
  });
  await ships.reviewShip(CHAR);
  assert.deepEqual(taken.map((order) => [order.kind, order.rungID]), [["upgrade", "miner_2"]]);
  assert.deepEqual(returned, [900]);
  const row = rows.get(CHAR);
  assert.deepEqual(row.hangar.map((entry) => entry.itemID), [901]);
  assert.equal(ships.describe(row).hangar.some((entry) => entry.backup), false);
});

test("a variant the member is not trained for is not ordered; the step it owns stays", async () => {
  const { ships, rows, taken, returned } = minerSetup({
    ladder: [M(1, 11, VENTURE, "Venture", { variant: false }), M(2, 21, RETRIEVER, "Retriever"),
      M(2, 22, BARGE, "Barge Ice", { requirements: [{ typeID: 16069, level: 1 }] })],
    skillsMet: (requirements) => requirements.length === 0,
    member: { hangar: [hull(1, VENTURE, "Venture", 900, "miner_1")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    kits: [kit(901, RETRIEVER, "Retriever")],
  });
  await ships.reviewShip(CHAR);
  assert.deepEqual(taken.map((order) => order.rungID), ["miner_2_f21"]);
  await ships.reviewShip(CHAR);
  assert.equal(taken.length, 1);
  // The step is not complete: the Venture stays until the ice ship is owned.
  assert.deepEqual(returned, []);
  assert.ok(rows.get(CHAR).hangar.some((entry) => entry.itemID === 900));
});

test("a lost variant ship is ordered again", async () => {
  const { ships, taken } = minerSetup({
    member: { hangar: [hull(2, RETRIEVER, "Retriever", 902, "miner_2_f22")], activeHullID: `${CHAR}-2`, nextHullSerial: 3, lossCount: 1 },
    kits: [kit(903, RETRIEVER, "Retriever")],
  });
  await ships.reviewShip(CHAR);
  assert.deepEqual([taken[0].kind, taken[0].rungID], ["second", "miner_2_f21"]);
});

function minerReader(members, ladder) {
  const has = (skills, requirements) => requirements.every((entry) => entry.typeID in skills);
  return createStockpileRungReader({
    listMembers: () => members,
    ladders: { listCareers: () => ["miner"], getLadder: (role) => (role === "miner" ? ladder : []), listBranches: () => [],
      branchesFor: () => [], getBranchLadder: () => [] },
    training: {
      requirementsMet: has,
      nextRung: (rungs, skills) => rungs.find((rung) => !has(skills, rung.requirements)) || null,
      settle: (skills) => ({ skills }),
    },
    now: () => 0,
  });
}

test("the stockpile keeps a kit of every fit of a Miner's step; a one-fit ladder stocks as before", () => {
  const ladder = [M(1, 11, VENTURE, "Venture", { variant: false }), M(2, 21, RETRIEVER, "Retriever", { requirements: [{ typeID: 7, level: 1 }] }),
    M(2, 22, RETRIEVER, "Retriever Ice", { requirements: [{ typeID: 7, level: 1 }] })];
  const rungs = minerReader([{ characterID: 1, careerRole: "miner", skills: {} }], ladder)(77);
  assert.deepEqual(rungs.map((entry) => [entry.rung.rungID, Boolean(entry.starter)]), [
    ["miner_1", false], ["miner_2_f21", false], ["miner_2_f22", false], ["miner_1", true],
  ]);
  const keys = deriveStockpile({ rungs }).map((entry) => entry.key);
  assert.deepEqual(keys, [`stock:${VENTURE}:f11`, `stock:${RETRIEVER}:f21`, `stock:${RETRIEVER}:f22`]);
  const plain = [M(1, 11, VENTURE, "Venture", { variant: false }), M(2, 21, RETRIEVER, "Retriever", { variant: false, requirements: [{ typeID: 7, level: 1 }] })];
  const before = minerReader([{ characterID: 1, careerRole: "miner", skills: {} }], plain)(77);
  assert.deepEqual(before.map((entry) => [entry.rung.rungID, Boolean(entry.starter)]), [["miner_1", false], ["miner_2", false], ["miner_1", true]]);
  // Step 1 with two fits: both are starter kits.
  const twoFirst = [M(1, 11, VENTURE, "Venture"), M(1, 12, VENTURE, "Venture Gas")];
  const starters = minerReader([], twoFirst)(77).filter((entry) => entry.starter).map((entry) => entry.rung.rungID);
  assert.deepEqual(starters, ["miner_1_f11", "miner_1_f12"]);
});
