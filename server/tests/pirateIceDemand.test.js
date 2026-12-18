"use strict";

require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createPirateIceDemand } = require("../src/_secondary/pirateIceDemand");
const contracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts");

const HW = 16272, LO = 16273;
const goods = {
  100: { typeID: 100, name: "Home Ice", priceAnchor: 10 },
  200: { typeID: 200, name: "Cheaper Far Ice", priceAnchor: 1 },
};
// Home Ice yields 100 HW + 50 LO per 1 block (portion 1); Far Ice only 100 HW.
const portions = {
  100: { portionSize: 1, perPortion: new Map([[HW, 100], [LO, 50]]) },
  200: { portionSize: 1, perPortion: new Map([[HW, 100]]) },
};
function build(extra = {}) {
  return createPirateIceDemand({
    station: id => ({ stationID: id, systemID: 77 }),
    employer: id => ({ 9001: { factionID: 500011 }, 9002: { factionID: 500010 } }[id]),
    isIceProduct: id => id === HW || id === LO,
    name: id => ({ [HW]: "Heavy Water", [LO]: "Liquid Ozone" }[id]),
    rawIce: () => ({ home: [goods[100]], all: [goods[100], goods[200]] }),
    portion: id => portions[id],
    ...extra,
  });
}
function policy(materials, factionID = 500011) {
  return { revision: 2, factions: [{ factionID, materials, bases: [{ stationID: 5 }],
    miners: [{ corporationID: 9001, stationID: 5, flightID: "f" }] }] };
}
const material = (typeID, over = {}) => ({ typeID, working: 120000, need: 0, covered: 0, needShortfall: 0, ...over });

test("a covered small minimum with no manufacturing need raises no generic shelf request", () => {
  const rows = build().shortages(policy([material(HW, { covered: 100 }), material(LO, { covered: 100 })]), []);
  assert.deepEqual(rows, []);
});

test("a policy need becomes raw ice from the home region, sized by the yield, with coproducts credited", () => {
  const rows = build().shortages(policy([material(HW, { need: 1000, needShortfall: 1000 }),
    material(LO, { need: 200, needShortfall: 200 })]), []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].oreTypeID, 100, "home-region ice wins even though far ice is cheaper");
  assert.equal(rows[0].resourceFamily, "ice");
  assert.equal(rows[0].shortage, 10, "10 blocks give 1000 Heavy Water and 500 Liquid Ozone, covering both");
  assert.equal(rows[0].corporationID, 9001);
  assert.equal(rows[0].stationID, 5);
  assert.ok(rows[0].factoryShortfall > 0);
});

test("a queued factory requirement counts, a reserve-class one does not, and only the faction's own corporation", () => {
  const p = policy([material(HW, { covered: 100 })]);
  const rows = build().shortages(p, [
    { typeID: HW, remainingQuantity: 1100, corporationID: 9001 },
    { typeID: HW, remainingQuantity: 9999999, corporationID: 9001, demandClass: "reserve" },
    { typeID: HW, remainingQuantity: 9999999, corporationID: 9002 },
    { typeID: 34, remainingQuantity: 5000, corporationID: 9001 },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].shortage, 10, "1100 queued - 100 covered = 1000 Heavy Water = 10 blocks");
});

test("falls back to ice anywhere only when no home-region ice yields the product", () => {
  const rows = build({ rawIce: () => ({ home: [], all: [goods[100], goods[200]] }) })
    .shortages(policy([material(HW, { need: 1000, needShortfall: 1000 })]), []);
  assert.equal(rows[0].oreTypeID, 200, "cheapest yield among present ice");
  const none = build({ rawIce: () => ({ home: [], all: [] }) })
    .shortages(policy([material(HW, { need: 1000, needShortfall: 1000 })]), []);
  assert.deepEqual(none, []);
});

// REPLACES the 7 Oct test "blocks already landed cover the need" (it pinned the
// factory's own heldRaw subtraction). Owner decision of 8 Oct (refine raw ice): blocks
// on the dock, awaiting refining, or promised by a pending run are counted once, in the
// reserve policy's `covered`; the factory no longer subtracts them a second time.
test("a need covered by blocks awaiting refining, pending runs or product raises nothing; only the uncovered rest is asked", () => {
  const covered = build().shortages(policy([material(HW, { need: 1000, covered: 1000, needShortfall: 0 })]), []);
  assert.deepEqual(covered, []);
  const partial = build().shortages(policy([material(HW, { need: 1000, covered: 400, needShortfall: 600 })]), []);
  assert.equal(partial[0].shortage, 6, "600 Heavy Water still missing = 6 blocks");
});

test("an empire gets its small minimum rather than the pirate recipe quantity", () => {
  const rows = build().shortages(policy([material(HW, { need: 1000, needShortfall: 1000 })], 500001), []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].shortage, 1, "one block supplies the 100-unit minimum");
  assert.equal(rows[0].factoryShortfall, 0);
});

test("an idle pirate mining wing may leave on an ice expedition; route departure keeps its own check", () => {
  const actors = [{ role: "miner" }, { role: "mining_support" }];
  const pirate = { family: "miner", pirateMining: { resource: "ore" }, routeID: "lowsec_patrol_1", roleWorkContracts: {} };
  assert.equal(contracts.expeditionDepartureBlocker({ flight: pirate, actors }), null);
  assert.equal(contracts.departureBlocker({ flight: pirate, actors }), "NO_VALID_RESOURCE_WORK");
  const empire = { family: "miner", routeID: "mining_region_1", roleWorkContracts: {} };
  assert.equal(contracts.expeditionDepartureBlocker({ flight: empire, actors }), "NO_VALID_RESOURCE_WORK");
  assert.equal(contracts.expeditionDepartureBlocker({ flight: pirate, actors: [{ role: "escort" }] }),
    contracts.departureBlocker({ flight: pirate, actors: [{ role: "escort" }] }));
});
