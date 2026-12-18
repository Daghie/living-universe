"use strict";

require("./helpers/testEnv")();

// Salvage drones count in off-grid salvage runs (2026-11-09): a
// drone the member's salvage ship carries in its bay, and that the member
// has the skills for, is a salvage tool beside the fit's salvager modules.

const assert = require("node:assert/strict");
const test = require("node:test");

const { createOffGridSalvage, salvageDroneAccessBonus } = require("../src/_secondary/playerCorporations/salvage/offGridSalvage");
const { createSalvageWork } = require("../src/_secondary/playerCorporations/salvage/salvageWork");
const { createAutoCorpFits } = require("../src/_secondary/playerCorporations/careers/autoCorpFits");
const { createRandom } = require("../src/_secondary/playerCorporations/playerCorpRecruitment");

const CORP = 98000001;
const MEMBER = 2129000110;
const SYSTEM = 30000146;
const NOCTIS = 2998;
const SALVAGER_I = 25861;
const SALVAGING = 25863;
const DRONES = 3436;
const SALVAGE_DRONE_OPERATION = 3440;
const SALVAGE_DRONE_SPECIALIZATION = 57164;
const SALVAGE_DRONE_I = 32787;
const SALVAGE_DRONE_II = 55760;

// eve.js SDE 3396210 values for the types involved.
const TYPE_ATTRIBUTES = {
  [SALVAGER_I]: { 902: 5, 73: 10000, 183: SALVAGING, 278: 1 },
  [SALVAGE_DRONE_I]: { 902: 3, 73: 10000, 182: SALVAGE_DRONE_OPERATION, 277: 1, 183: SALVAGING, 278: 2, 184: DRONES, 279: 1 },
  [SALVAGE_DRONE_II]: { 902: 4, 73: 10000, 182: SALVAGE_DRONE_OPERATION, 277: 5, 183: SALVAGING, 278: 4, 184: DRONES, 279: 1, 1285: SALVAGE_DRONE_SPECIALIZATION, 1286: 1 },
  [SALVAGE_DRONE_OPERATION]: { 902: 2 },
  [SALVAGE_DRONE_SPECIALIZATION]: { 3110: 2 },
  [SALVAGING]: {},
  [DRONES]: {},
};
const typeAttributes = (typeID) => TYPE_ATTRIBUTES[typeID] || {};

test("a salvage drone's bonus is its own 902 plus its skills' bonus per level, without Salvaging", () => {
  const levels = new Map([[SALVAGE_DRONE_OPERATION, 3], [SALVAGING, 5], [DRONES, 5]]);
  // 3 + 2 x 3: Salvaging's ship-module multiplier does not reach drones.
  assert.equal(salvageDroneAccessBonus({ droneTypeID: SALVAGE_DRONE_I, skillLevels: levels, typeAttributes }), 9);
  levels.set(SALVAGE_DRONE_OPERATION, 5);
  levels.set(SALVAGE_DRONE_SPECIALIZATION, 2);
  // 4 + 2 x 5 + 2 x 2.
  assert.equal(salvageDroneAccessBonus({ droneTypeID: SALVAGE_DRONE_II, skillLevels: levels, typeAttributes }), 18);
  assert.equal(salvageDroneAccessBonus({ droneTypeID: SALVAGER_I, skillLevels: levels, typeAttributes }), 5);
});

test("each wreck goes to the tool with the best chance on it", () => {
  const wrecks = [
    { wreckID: 1, typeID: 100, systemID: SYSTEM, corporationID: CORP, lootRightCorpID: CORP, position: { x: 0, y: 0, z: 0 } },
    { wreckID: 2, typeID: 200, systemID: SYSTEM, corporationID: CORP, lootRightCorpID: CORP, position: { x: 0, y: 0, z: 0 } },
  ];
  const offGrid = createOffGridSalvage({
    bookmarks: { markDone: () => ({ success: true }) },
    wrecks: {
      listNativeWrecks: () => wrecks,
      listNativeWreckItemsForWreck: () => [],
      removeNativeWreckCascade: () => ({ success: true }),
    },
    // Wreck 200 is too hard for anything below a 16 % bonus.
    salvager: {
      buildSalvageChanceSnapshot: (wreck, bonus) => ({ chancePercent: wreck.typeID === 200 ? Math.max(0, bonus - 16) : 10 + bonus }),
      buildSalvageRewardEntries: () => [],
    },
    home: { dropToHangar: () => ({ success: true, data: {} }) },
    createRandom,
  });
  const done = offGrid.salvageSite({
    corporationID: CORP,
    characterID: MEMBER,
    bookmark: { bookmarkID: 7, locationID: SYSTEM, x: 0, y: 0, z: 0 },
    units: [
      { kind: "module", typeID: SALVAGER_I, accessBonusPercent: 15 },
      { kind: "drone", typeID: SALVAGE_DRONE_II, accessBonusPercent: 18 },
    ],
  });
  assert.equal(done.success, true);
  // The drone has the better chance on both; on wreck 200 only it can work.
  assert.deepEqual(done.data.wrecks.map((wreck) => [wreck.wreckID, wreck.unit.kind]), [[1, "drone"], [2, "drone"]]);
  assert.equal(done.data.wrecks[0].salvaged, true);
});

function salvageWorkWith({ levels, bay }) {
  const runs = [];
  const fit = {
    fittingID: 2,
    name: "[Auto Corp] Salvager 2 Noctis",
    shipTypeID: NOCTIS,
    fitData: [[SALVAGER_I, 27, 1], [SALVAGE_DRONE_I, 87, 5]],
  };
  const fits = createAutoCorpFits({
    getOwnerFittings: () => ({ 2: fit }),
    resolveItem: (typeID) => ({
      [SALVAGER_I]: { name: "Salvager I", categoryID: 7 },
      [SALVAGE_DRONE_I]: { name: "Salvage Drone I", categoryID: 18 },
    })[typeID] || null,
    typeAttributes,
    refreshMs: 0,
  });
  const rung = { index: 1, step: 2, rungID: "salvage_2", branchID: "salvage", label: "Salvager 2 Noctis", hullTypeID: NOCTIS, fit: { fittingID: 2, name: fit.name } };
  const salvageWork = createSalvageWork({
    fits,
    ladders: { getBranchLadder: () => [rung] },
    bookmarks: { listToSalvage: () => [{ bookmarkID: 7, locationID: SYSTEM }] },
    offGrid: {
      salvageSite(request) {
        runs.push(request);
        return { success: true, data: { systemID: SYSTEM, wrecks: [{ wreckID: 1, salvaged: true }], loot: [], rewards: [] } };
      },
    },
    typeAttributes,
    skillLevel: () => 0,
    shipDrones: (shipItemID) => (shipItemID === 9001 ? bay : new Map()),
  });
  const member = {
    characterID: MEMBER,
    corporationID: CORP,
    hangar: [{ hullID: "2", itemID: 9001, typeID: NOCTIS, branchID: "salvage", rungID: "salvage_2" }],
  };
  const done = salvageWork.run({ member, skillLevels: levels });
  return { done, runs, fits };
}

test("the fit's drone bay reads as drone lines", () => {
  const { fits } = salvageWorkWith({ levels: new Map(), bay: new Map() });
  assert.deepEqual(fits.describe(CORP, 2).droneLines, [{ typeID: SALVAGE_DRONE_I, name: "Salvage Drone I", count: 5 }]);
});

test("a salvage run brings the drones the ship carries and the member can fly", () => {
  const trained = new Map([[SALVAGING, 3], [SALVAGE_DRONE_OPERATION, 2], [DRONES, 1]]);
  const { runs } = salvageWorkWith({ levels: trained, bay: new Map([[SALVAGE_DRONE_I, 3]]) });
  assert.deepEqual(runs[0].units, [
    { kind: "module", typeID: SALVAGER_I, accessBonusPercent: 15 },
    { kind: "drone", typeID: SALVAGE_DRONE_I, count: 3, accessBonusPercent: 7 },
  ]);
});

test("drones stay out when the ship doesn't carry them or the member lacks their skills", () => {
  const untrained = new Map([[SALVAGING, 3], [DRONES, 1]]);
  assert.deepEqual(salvageWorkWith({ levels: untrained, bay: new Map([[SALVAGE_DRONE_I, 5]]) }).runs[0].units.map((unit) => unit.kind), ["module"]);
  const trained = new Map([[SALVAGING, 3], [SALVAGE_DRONE_OPERATION, 1], [DRONES, 1]]);
  assert.deepEqual(salvageWorkWith({ levels: trained, bay: new Map() }).runs[0].units.map((unit) => unit.kind), ["module"]);
});
