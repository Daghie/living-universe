"use strict";

require("./helpers/testEnv")();

// Ice products in the corp's shortfall (ice and gas mining, step 3): they are
// leaves of the plan's bill like minerals, the job board lists their
// shortfall beside the minerals', gas stays out of scope, and the surplus
// sale keeps ice while ice products are short and always sells gas.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildPlan } = require("../src/_secondary/playerCorporations/planner");
const { deriveBoard } = require("../src/_secondary/playerCorporations/jobs/jobBoard");
const { createStaticDataAdapter } = require("../src/_secondary/playerCorporations/planner/staticDataAdapter");
const { surplusStacks } = require("../src/_secondary/playerCorporations/jobs/surplusSales");

const TRIT = 34;
const HEAVY_WATER = 16272;
const OZONE = 16273;
const GAS = 25268;
const BLOCK = 4051; // a fuel block: built from ice products and minerals
const BLOCK_BP = 4314;
const VELD = 1230;
const BLUE_ICE = 16264;
const INDUSTRY = 3380;

const REGISTRY = {
  [TRIT]: { name: "Tritanium", groupID: 18, categoryID: 4 },
  [HEAVY_WATER]: { name: "Heavy Water", groupID: 423, categoryID: 4, groupName: "Ice Product" },
  [OZONE]: { name: "Liquid Ozone", groupID: 423, categoryID: 4 },
  [GAS]: { name: "Fullerite-C50", groupID: 4168, categoryID: 4 },
  [BLOCK]: { name: "Caldari Fuel Block", groupID: 1136, categoryID: 4 },
  [VELD]: { name: "Veldspar", groupID: 462, categoryID: 25 },
  [BLUE_ICE]: { name: "Blue Ice", groupID: 465, categoryID: 25 },
};

function adapter(registry = REGISTRY) {
  return createStaticDataAdapter({
    getBlueprintDefinitionByProductTypeID: (typeID) => (typeID === BLOCK ? {
      blueprintTypeID: BLOCK_BP,
      activities: { manufacturing: {
        time: 300,
        materials: [{ typeID: HEAVY_WATER, quantity: 40 }, { typeID: OZONE, quantity: 20 }, { typeID: TRIT, quantity: 10 }],
        products: [{ typeID: BLOCK, quantity: 40 }],
        skills: [{ typeID: INDUSTRY, level: 1 }],
      } },
    } : null),
    listBlueprintDefinitions: () => [],
    resolveItemByTypeID: (typeID) => (registry[typeID] ? { typeID, ...registry[typeID] } : null),
  });
}

test("ice products are told by the registry's group (by name when it has one)", () => {
  const data = adapter();
  assert.equal(data.isIceProduct(HEAVY_WATER), true);
  assert.equal(data.isIceProduct(OZONE), true);
  assert.equal(data.isIceProduct(TRIT), false);
  assert.equal(data.isIceProduct(GAS), false);
  // A group named otherwise is not one, whatever its ID.
  const renamed = adapter({ ...REGISTRY, [HEAVY_WATER]: { ...REGISTRY[HEAVY_WATER], groupName: "Something Else" } });
  assert.equal(renamed.isIceProduct(HEAVY_WATER), false);
  assert.equal(data.isGas(GAS), true);
  assert.equal(data.outOfScopeReason(GAS), "gas");
  assert.equal(data.outOfScopeReason(HEAVY_WATER), null);
});

test("the plan bills ice products as leaves and the board lists their shortfall apart from minerals", () => {
  const staticData = adapter();
  const blueprints = [{ itemID: 9001, typeID: BLOCK_BP, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0 }];
  const onHand = { [HEAVY_WATER]: 30, [TRIT]: 5 };
  const plan = buildPlan({
    goal: { goalID: 1, kind: "manufacture", typeID: BLOCK, quantity: 80 },
    stock: { items: onHand, blueprints },
    members: [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [INDUSTRY]: 5 } }],
    staticData,
  });
  const bill = Object.fromEntries(plan.bill.map((row) => [row.typeID, row.short]));
  assert.deepEqual(bill, { [HEAVY_WATER]: 50, [OZONE]: 40, [TRIT]: 15 });
  // Short, not out of scope.
  assert.equal(plan.blockers.some((entry) => entry.code === "OUT_OF_SCOPE"), false);
  const board = deriveBoard({ plans: [{ goalID: 1, goalName: "Blocks", source: "project", tree: plan.tree, bill: plan.bill }],
    staticData, onHand, blueprints, reservations: [] });
  assert.deepEqual(board.minerals.map((row) => [row.typeID, row.short]), [[TRIT, 15]]);
  assert.deepEqual(board.iceProducts.map((row) => [row.typeID, row.short]), [[HEAVY_WATER, 50], [OZONE, 40]]);
});

test("a board from a staticData without ice products lists none", () => {
  const board = deriveBoard({ plans: [{ goalID: 1, goalName: "x", source: "project", tree: null, bill: [{ typeID: HEAVY_WATER, short: 5 }] }],
    staticData: { isMineral: () => false, getBlueprintForProduct: () => null }, onHand: {}, blueprints: [], reservations: [] });
  assert.deepEqual(board.iceProducts, []);
  assert.deepEqual(board.minerals, []);
});

test("surplus keeps ice while ice products are short, keeps ore while minerals are short, and always sells gas", () => {
  const CORP = 98000001;
  const stacks = [
    { itemID: 1, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 1000 },
    { itemID: 2, typeID: BLUE_ICE, categoryID: 25, ownerID: CORP, quantity: 10 },
    { itemID: 3, typeID: GAS, categoryID: 4, ownerID: CORP, quantity: 200 },
    { itemID: 4, typeID: HEAVY_WATER, categoryID: 4, ownerID: CORP, quantity: 500 },
  ];
  const isMineral = (typeID) => typeID === TRIT || typeID === HEAVY_WATER;
  const isIce = (typeID) => typeID === BLUE_ICE;
  const isGas = (typeID) => typeID === GAS;
  const keepWater = { jobs: [{ inputs: [{ typeID: HEAVY_WATER, quantity: 400 }] }], minerals: [], iceProducts: [] };
  const ids = (board) => surplusStacks({ stacks, board, isMineral, corporationID: CORP, isIce, isGas }).map((line) => [line.itemID, line.quantity]);
  assert.deepEqual(ids(keepWater), [[1, 1000], [2, 10], [3, 200], [4, 100]]);
  assert.deepEqual(ids({ ...keepWater, iceProducts: [{ typeID: OZONE, short: 5 }] }), [[1, 1000], [3, 200], [4, 100]]);
  assert.deepEqual(ids({ ...keepWater, minerals: [{ typeID: TRIT, short: 5 }] }), [[2, 10], [3, 200], [4, 100]]);
  // Without the ice and gas predicates it is today's sale: all ore, no gas.
  assert.deepEqual(surplusStacks({ stacks, board: keepWater, isMineral, corporationID: CORP }).map((line) => line.itemID), [1, 2, 4]);
});
