"use strict";

require("./helpers/testEnv")();

// Planner deliveries (playerCorporations/jobs/plannerDeliveries, corpStock.readAll and the
// planner's use of remote stock; operation centers step 8a). The real corp
// stock, haul engine and planner run over fake offices, items and members.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");
const { createCenterHauls, kindOf } = require("../src/_secondary/playerCorporations/jobs/centerHauls");
const { createPlannerDeliveries, STACK_WAIT_MS } = require("../src/_secondary/playerCorporations/jobs/plannerDeliveries");
const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");
const { deliverItem } = require("./helpers/playerCorp/goalConfig");

const CORP = 98000001;
const CEO = 90000001;
const HQ_STATION = 60000001;
const FAR_STATION = 60000002;
const HQ_OFFICE = 500;
const FAR_OFFICE = 600;
const THIRD_STATION = 60000003;
const THIRD_OFFICE = 700;
const SYSTEM = { [HQ_STATION]: 10, [FAR_STATION]: 11, [THIRD_STATION]: 12 };
const VELDSPAR = 1230; // ore, 0.1 m3
const TRITANIUM = 34; // minerals, 0.01 m3
const MODULE = 2048; // items, 5 m3
const PLATE = 500; // items, 5 m3, built from Tritanium and Pyerite
const PYERITE = 35;
const HULL = 1003; // a packaged frigate hull (ships kind)
const SMALL = 1002; // a hull with 100 m3 of cargo
const START = 1_700_000_000_000;

const TYPES = {
  [VELDSPAR]: { volume: 0.1, groupID: 462, categoryID: 25, name: "Veldspar" },
  [TRITANIUM]: { volume: 0.01, groupID: 18, categoryID: 4, name: "Tritanium" },
  [PYERITE]: { volume: 0.01, groupID: 18, categoryID: 4, name: "Pyerite" },
  [MODULE]: { volume: 5, groupID: 60, categoryID: 7, name: "Damage Control" },
  [PLATE]: { volume: 5, groupID: 60, categoryID: 7, name: "Hull Plate" },
  17366: { volume: 1000, groupID: 12, categoryID: 2, name: "Cargo Container" },
  [HULL]: { volume: 10, groupID: 25, categoryID: 6, name: "Frigate" },
};

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

function holdProfile() {
  return createHoldProfile({
    buildShipResourceState: () => ({ cargoCapacity: 100, attributes: {} }),
    holdDefinitions: [],
    requiredSkillsOf: () => [],
    typeOf: () => ({ capacity: 100 }),
    log: { warn() {}, info() {} },
  });
}

const HAULER = {
  memberID: 2, name: "Hauler", career: "industrialist", sub: "hauler", docked: true, homeStationID: HQ_STATION, activeHullID: null, skills: {},
  hulls: [{ hullID: "h-small", typeID: SMALL, itemID: 9001 }],
};
const BUILDER = { memberID: 1, name: "Builder", career: "industrialist", skills: { 3380: 5 } };

// The offices' contents: { [locationID]: [item] } keyed by the office's
// officeID (the other two location IDs are empty).
function world({ members = [BUILDER, HAULER], contents = {}, kitsOf = null, third = false, deps = {} } = {}) {
  const clock = { t: START };
  const repo = memRepo();
  const offices = [
    { stationID: HQ_STATION, officeID: HQ_OFFICE, officeFolderID: 501, itemID: 502 },
    { stationID: FAR_STATION, officeID: FAR_OFFICE, officeFolderID: 601, itemID: 602 },
    ...(third ? [{ stationID: THIRD_STATION, officeID: THIRD_OFFICE, officeFolderID: 701, itemID: 702 }] : []),
  ];
  const place = { [HQ_OFFICE]: [], [FAR_OFFICE]: [], ...(third ? { [THIRD_OFFICE]: [] } : {}), ...contents };
  const everything = () => Object.values(place).flat();
  const hauls = createCenterHauls({
    readMembers: () => members.map((member) => ({ ...member })),
    reservations: { heldBy: () => null },
    holdProfile: holdProfile(),
    listOfficeItem: (itemID) => {
      const item = everything().find((entry) => entry.itemID === itemID);
      return item ? { ownerID: CORP, singleton: 0, ...item } : null;
    },
    transferItem: () => ({ success: true }),
    officeByID: (corpID, officeID) => {
      const office = offices.find((entry) => entry.officeID === officeID);
      return office ? { officeID, stationID: office.stationID, solarSystemID: SYSTEM[office.stationID] } : null;
    },
    divisionFlag: () => 115,
    typeOf: (typeID) => TYPES[typeID] || { volume: 1 },
    jumps: (from, to) => Math.abs(from - to),
    systemOf: (stationID) => SYSTEM[stationID] || 0,
    hullsAt: (member) => member.hulls,
    stationName: (id) => `station ${id}`,
    repo,
    table: "t",
    now: () => clock.t,
    log: { warn() {} },
  });
  const corpStock = createCorpStock({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ_STATION, ceoID: CEO } : null),
    getCorporationOffices: () => offices,
    listContainerItems: (ownerID, locationID) => place[locationID] || [],
    getBlueprintState: () => null,
    kindOf: (item) => kindOf({ ...(TYPES[item.typeID] || {}), singleton: item.singleton }),
    openDeliveries: (corpID) => hauls.open(corpID),
    log: { warn() {} },
  });
  const deliveries = createPlannerDeliveries({ corpStock, centerHauls: hauls, repo, table: "t", now: () => clock.t, log: { warn() {} }, kits: kitsOf ? kitsOf(place) : null, ...deps });
  return { clock, repo, place, offices, hauls, corpStock, deliveries };
}

const stack = (itemID, typeID, quantity, extra = {}) => ({ itemID, typeID, quantity, flagID: 115, singleton: 0, categoryID: 4, ...extra });
const open = (w) => w.hauls.open(CORP).sort((a, b) => a.deliveryID.localeCompare(b.deliveryID));

test("readAll reads every active office and leaves the HQ read as it is", () => {
  const w = world({
    contents: {
      [HQ_OFFICE]: [stack(1, TRITANIUM, 1000), stack(2, TRITANIUM, 5, { flagID: 4 })],
      [FAR_OFFICE]: [
        stack(10, VELDSPAR, 500),
        stack(11, MODULE, 2, { flagID: 116, categoryID: 7 }),
        stack(12, TRITANIUM, 9, { flagID: 4 }), // not a division
        { itemID: 13, typeID: 1500, quantity: 1, flagID: 117, singleton: 1, categoryID: 9 }, // a blueprint
        { itemID: 14, typeID: 17366, quantity: 1, flagID: 116, singleton: 1, categoryID: 2 }, // a container
      ],
      14: [stack(15, TRITANIUM, 40, { flagID: 0 })],
    },
  });
  const all = w.corpStock.readAll(CORP);
  assert.deepEqual(all.hq, w.corpStock.read(CORP));
  assert.deepEqual(all.hq.items, { 34: 1000 });
  assert.deepEqual(all.offices.map((office) => [office.officeID, office.stationID, office.isHQ]), [[500, HQ_STATION, true], [600, FAR_STATION, false]]);
  const far = all.offices[1];
  // The container's contents count; its stacks are not listed to haul.
  assert.deepEqual(far.items, { 1230: 500, 2048: 2, 17366: 1, 34: 40 });
  assert.deepEqual(far.stacks.map((entry) => [entry.itemID, entry.typeID, entry.quantity, entry.kind, entry.inTransit]), [
    [10, VELDSPAR, 500, "ore", false],
    [11, MODULE, 2, "items", false],
    [14, 17366, 1, "container", false],
  ]);
});

test("readAll marks what open deliveries claimed as in transit", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 500), stack(11, VELDSPAR, 100)] } });
  const made = w.hauls.create(CORP, { kind: "ore", priority: "normal", fromOfficeID: FAR_OFFICE, toOfficeID: HQ_OFFICE, lines: [{ itemID: 10, typeID: VELDSPAR, quantity: 200 }] });
  assert.equal(made.success, true);
  const far = w.corpStock.readAll(CORP).offices[1];
  assert.deepEqual(far.stacks.map((entry) => [entry.itemID, entry.quantity, entry.claimed, entry.inTransit]), [[10, 500, 200, true], [11, 100, 0, false]]);
  assert.deepEqual(far.items, { 1230: 600 }, "claimed goods are still physically there");
});

test("an item in transit is never offered twice", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 1000)] } });
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 1);
  assert.deepEqual(open(w)[0].lines, [{ itemID: 10, typeID: VELDSPAR, quantity: 1000 }]);
  // The planner asking for the same ore finds it on the way, not at the office:
  // it covers from the delivery and creates nothing.
  const remote = w.deliveries.begin(CORP);
  const got = remote.cover(VELDSPAR, 300, "a plan");
  assert.equal(got.qty, 300);
  assert.deepEqual(got.parts, [{ qty: 300, stationID: FAR_STATION }]);
  remote.commit();
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 1);
});

test("volume: one delivery when a full Hauler load of one kind waits", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 600), stack(11, VELDSPAR, 600)] } });
  w.deliveries.sync(CORP);
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(delivery.priority, "normal");
  assert.equal(delivery.kind, "ore");
  assert.equal(delivery.fromOfficeID, FAR_OFFICE);
  assert.equal(delivery.toOfficeID, HQ_OFFICE);
  assert.equal(delivery.reason, "full load");
  // 100 m3 of cargo takes 1000 of the 1200 units, the stacks in order.
  assert.deepEqual(delivery.lines, [{ itemID: 10, typeID: VELDSPAR, quantity: 600 }, { itemID: 11, typeID: VELDSPAR, quantity: 400 }]);
  // Nothing new on the next pass: 200 units are no full load.
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 1);
});

test("volume: less than a full load makes no normal delivery", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 900)] } });
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 0);
});

test("volume: a mixed office yields one delivery per kind", () => {
  const w = world({
    contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 1000), stack(11, TRITANIUM, 10000), stack(12, MODULE, 20, { categoryID: 7 }), stack(13, MODULE, 5, { categoryID: 7 })] },
  });
  w.deliveries.sync(CORP);
  const delivered = open(w);
  assert.deepEqual(delivered.map((delivery) => delivery.kind).sort(), ["items", "minerals", "ore"]);
  const modules = delivered.find((delivery) => delivery.kind === "items");
  assert.deepEqual(modules.lines, [{ itemID: 12, typeID: MODULE, quantity: 20 }], "20 modules of 5 m3 fill the hold; the 5 left do not");
});

test("volume: at most 3 open normal deliveries per office and kind", () => {
  const stacks = [1, 2, 3, 4, 5].map((index) => stack(10 + index, VELDSPAR, 1000));
  const w = world({ contents: { [FAR_OFFICE]: stacks } });
  for (let pass = 0; pass < 6; pass += 1) w.deliveries.sync(CORP);
  const delivered = open(w);
  assert.equal(delivered.length, 3);
  assert.deepEqual(delivered.map((delivery) => delivery.lines[0].itemID).sort(), [11, 12, 13], "each pass takes the next unclaimed stack");
});

test("volume: no Hauler, no deliveries", () => {
  const w = world({ members: [BUILDER], contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 5000)] } });
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 0);
});

test("small stacks: nothing before 48 hours, a leftover delivery after, a gone stack drops its timer", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 10), stack(11, TRITANIUM, 20)] } });
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 0);
  assert.deepEqual(Object.keys(w.repo.rows[`/stackSeen/${CORP}`].entries).sort(), ["600:10", "600:11"]);
  w.clock.t = START + STACK_WAIT_MS - 1000;
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 0);
  // The tritanium goes (an urgent delivery or a sale took it): its timer goes.
  w.place[FAR_OFFICE] = w.place[FAR_OFFICE].filter((item) => item.itemID !== 11);
  w.clock.t = START + STACK_WAIT_MS;
  w.deliveries.sync(CORP);
  const [leftover] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(leftover.priority, "leftover");
  assert.equal(leftover.kind, "ore");
  assert.equal(leftover.reason, "waited 48 h");
  assert.deepEqual(leftover.lines, [{ itemID: 10, typeID: VELDSPAR, quantity: 10 }]);
  assert.deepEqual(Object.keys(w.repo.rows[`/stackSeen/${CORP}`].entries), ["600:10"]);
  // One leftover per office and kind: the next pass adds none.
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 1);
});

test("without the haul engine the planner says deliveries are off", () => {
  const w = world();
  const off = createPlannerDeliveries({ corpStock: w.corpStock, centerHauls: null });
  assert.match(off.begin(CORP).off, /Deliveries are off/);
  assert.match(off.sync(CORP).off, /Deliveries are off/);
});

// ---- the planner ----

const SKILL = 3380;
const RECIPES = { [PLATE]: { bp: 1500, mats: [[TRITANIUM, 100], [PYERITE, 50]] } };
const staticData = Object.freeze({
  getBlueprintForProduct(typeID) {
    const recipe = RECIPES[typeID];
    if (!recipe) return null;
    return {
      blueprintTypeID: recipe.bp,
      activities: {
        manufacturing: {
          time: 100,
          materials: recipe.mats.map(([id, quantity]) => ({ typeID: id, quantity })),
          products: [{ typeID, quantity: 1 }],
          skills: [{ typeID: SKILL, level: 1 }],
        },
      },
    };
  },
  getType: (typeID) => (TYPES[typeID] ? { typeID, name: TYPES[typeID].name, groupID: TYPES[typeID].groupID, categoryID: TYPES[typeID].categoryID } : null),
  isMineral: (typeID) => [TRITANIUM, PYERITE].includes(typeID),
  isInventedBlueprint: () => false,
  outOfScopeReason: () => null,
});

function planner(w) {
  const members = [{ ...BUILDER, skills: { [SKILL]: 5 } }];
  return createPlanning({
    listGoals: () => [{
      goalID: "g1", name: "Plates", corporationID: CORP, state: 1, desiredProgress: 4, currentProgress: 0, contributionConfig: deliverItem([PLATE]),
    }],
    corpStock: {
      read: (corpID) => {
        const stock = w.corpStock.read(corpID);
        return { ...stock, blueprints: [{ itemID: 1, typeID: 1500, isCopy: false, runs: -1 }] };
      },
      readAll: (corpID) => w.corpStock.readAll(corpID),
    },
    staticData,
    readMembers: () => members,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: HQ_STATION } : null),
    deliveries: w.deliveries,
    stationName: (id) => `station ${id}`,
    now: () => w.clock.t,
    refreshMs: 60_000,
  });
}

test("remote stock satisfies a short plan line with one urgent delivery, not a build, and a second refresh adds nothing", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(20, PLATE, 6, { categoryID: 7 })] } });
  const planning = planner(w);
  const row = planning.refresh(CORP).goals[0];
  assert.equal(row.status, "on the way");
  assert.equal(row.reason, "4 Hull Plate at station 60000002, a Hauler brings it");
  assert.equal(row.plan.tree.short, undefined, "short is covered");
  assert.equal(row.plan.tree.children, undefined, "nothing is built");
  assert.equal(row.plan.bill.length, 0);
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(delivery.priority, "urgent");
  assert.equal(delivery.fromOfficeID, FAR_OFFICE);
  assert.equal(delivery.toOfficeID, HQ_OFFICE);
  assert.equal(delivery.reason, "for Plates");
  assert.deepEqual(delivery.lines, [{ itemID: 20, typeID: PLATE, quantity: 4 }]);
  // The same situation again: covered by the delivery on the way.
  const again = planning.refresh(CORP).goals[0];
  assert.equal(open(w).length, 1);
  assert.equal(again.status, "on the way");
  assert.match(again.reason, /4 Hull Plate at station 60000002/);
});

test("the planner lists the goods at other offices in plans.stock.otherOffices (step 8c)", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(20, PLATE, 6, { categoryID: 7 }), stack(21, VELDSPAR, 5)] } });
  const plans = planner(w).refresh(CORP);
  assert.equal(plans.stock.otherOffices.length, 1);
  const [office] = plans.stock.otherOffices;
  assert.equal(office.stationID, FAR_STATION);
  assert.equal(office.centerKey, null, "no operation centers service here");
  assert.deepEqual(office.kinds.map((kind) => [kind.kind, kind.stacks, kind.quantity, kind.volume, kind.inTransit]), [["ore", 1, 5, 1, 0], ["items", 1, 6, 30, 1]]);
  assert.equal(office.activeDeliveries + office.waitingDeliveries, 1, "the urgent delivery for the plate");
  assert.equal(planner(world()).refresh(CORP).stock, undefined, "no goods at other offices: no key");
});

test("a short line with no stock anywhere is still built, and the other offices change nothing", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(20, VELDSPAR, 5)] } });
  const row = planner(w).refresh(CORP).goals[0];
  assert.equal(row.status, "short");
  assert.equal(row.onTheWay, undefined);
  assert.equal(open(w).length, 0);
});

test("remote stock covers only part of the line: the rest is still planned", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(20, PLATE, 3, { categoryID: 7 })] } });
  const row = planner(w).refresh(CORP).goals[0];
  assert.equal(row.status, "short", "one plate is still short");
  assert.equal(row.onTheWay, "3 Hull Plate at station 60000002, a Hauler brings it");
  assert.deepEqual(open(w)[0].lines, [{ itemID: 20, typeID: PLATE, quantity: 3 }]);
  assert.equal(row.plan.tree.short, 1);
  assert.equal(row.plan.tree.runs, 1);
});

// ---- kit deliveries (work queue phase 2, P2-2b) ----

const KIT_PILOT = 90000011;
// The kit taker's side, over the fake offices: the kit comes together at
// `hullOffice`; it needs the hull and 2 modules; the member brings `own`.
const kitsAt = (hullOffice, { required = [{ typeID: HULL, quantity: 1 }, { typeID: MODULE, quantity: 2 }], own = [] } = {}) => () => ({
  officeOf: () => ({ officeID: hullOffice }),
  requiredOf: () => required,
  ownAt: () => own,
});
const shipRow = (extra = {}) => ({
  goalID: `ship:${KIT_PILOT}`, characterID: KIT_PILOT, memberName: "Pilot A", typeID: HULL, typeName: "Frigate", orderKind: "upgrade", grounded: false, ready: true, ...extra,
});
const hullStack = (itemID) => stack(itemID, HULL, 1, { categoryID: 6 });
const moduleStack = (itemID, quantity, extra = {}) => stack(itemID, MODULE, quantity, { categoryID: 7, ...extra });
const linesOf = (w) => open(w).flatMap((delivery) => delivery.lines.map((line) => `${delivery.fromOfficeID}>${delivery.toOfficeID}:${line.itemID}:${line.quantity}`)).sort();

test("kit: a hull at one office and its modules at another make one delivery to the hull's office", () => {
  const w = world({
    contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 5)] },
    kitsOf: kitsAt(FAR_OFFICE),
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  const [delivery] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(delivery.fromOfficeID, HQ_OFFICE);
  assert.equal(delivery.toOfficeID, FAR_OFFICE);
  assert.equal(delivery.kind, "items");
  assert.deepEqual(delivery.lines, [{ itemID: 31, typeID: MODULE, quantity: 2 }]);
  assert.equal(delivery.reason, "kit: Pilot A's Frigate");
  assert.equal(delivery.orderKey, `ship:${KIT_PILOT}`);
  // An upgrade is high, a little below the other high orders.
  assert.equal(delivery.queuePriority, "high");
  assert.equal(delivery.headStartAdjustMin, -60);
});

test("kit: a CEO's module in a division outside the kit divisions is never kept for or hauled into a kit", () => {
  const kitFlags = { kitFlags: () => [117, 118] };
  // The far office holds the hull; the only modules at the HQ sit in division 5 (flag 119).
  const w = world({
    contents: { [FAR_OFFICE]: [hullStack(30), moduleStack(32, 2, { flagID: 119 })], [HQ_OFFICE]: [moduleStack(31, 5, { flagID: 119 })] },
    kitsOf: kitsAt(FAR_OFFICE),
    deps: kitFlags,
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(open(w).filter((delivery) => delivery.orderKey), [], "nothing of division 5 is brought");
  // The same modules in Assets at the HQ are brought.
  const assets = world({
    contents: { [FAR_OFFICE]: [hullStack(30), moduleStack(32, 2, { flagID: 119 })], [HQ_OFFICE]: [moduleStack(31, 5, { flagID: 117 })] },
    kitsOf: kitsAt(FAR_OFFICE),
    deps: kitFlags,
  });
  assets.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(linesOf(assets), [`${HQ_OFFICE}>${FAR_OFFICE}:31:2`], "the kit office's division-5 stack is not counted as the kit's");
});

// b32 (order 57, R19 W4): Assets and Consumables may share a division, so the kit flags come as [117, 117]. A stack in
// that division is the kit's once: counting it twice would hide the missing module.
test("kit: Assets and Consumables on one division count the kit office's stack once", () => {
  const w = world({
    contents: { [FAR_OFFICE]: [hullStack(30), moduleStack(32, 1, { flagID: 117 })], [HQ_OFFICE]: [moduleStack(31, 5, { flagID: 117 })] },
    kitsOf: kitsAt(FAR_OFFICE),
    deps: { kitFlags: () => [117, 117] },
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(linesOf(w), [`${HQ_OFFICE}>${FAR_OFFICE}:31:1`], "the kit holds 1 of the 2 it needs: one more comes, not none");
});

test("kit: the other way round, from a hub to the HQ", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [hullStack(30)], [FAR_OFFICE]: [moduleStack(31, 2)] },
    kitsOf: kitsAt(HQ_OFFICE),
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(open(w).map((delivery) => [delivery.fromOfficeID, delivery.toOfficeID]), [[FAR_OFFICE, HQ_OFFICE]]);
});

test("kit: the delivery's priority follows the ship order (grounded urgent, replacement high, upgrade high and lower)", () => {
  const cases = [
    [{ orderKind: "starter", grounded: true }, "urgent", "urgent", undefined],
    [{ orderKind: "replacement", grounded: true }, "urgent", "urgent", undefined],
    [{ orderKind: "replacement", grounded: false }, "normal", "high", undefined],
    [{ orderKind: "refit", grounded: false }, "normal", "high", undefined],
    [{ orderKind: "second", grounded: false }, "normal", "high", -60],
  ];
  for (const [extra, priority, queuePriority, adjust] of cases) {
    const w = world({ contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 5)] }, kitsOf: kitsAt(FAR_OFFICE) });
    w.deliveries.sync(CORP, { shipOrders: [shipRow(extra)] });
    const [delivery] = open(w);
    assert.deepEqual([delivery.priority, delivery.queuePriority, delivery.headStartAdjustMin], [priority, queuePriority, adjust], JSON.stringify(extra));
  }
});

test("kit: a kit that is whole at one office makes no delivery", () => {
  const w = world({ contents: { [FAR_OFFICE]: [hullStack(30), moduleStack(31, 2)], [HQ_OFFICE]: [moduleStack(32, 5)] }, kitsOf: kitsAt(FAR_OFFICE) });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.equal(open(w).length, 0);
});

test("kit: what the member brings itself is not delivered", () => {
  const w = world({
    contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 5)] },
    kitsOf: kitsAt(FAR_OFFICE, { own: [{ typeID: MODULE, quantity: 1 }] }),
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(linesOf(w), [`${HQ_OFFICE}>${FAR_OFFICE}:31:1`]);
});

test("kit: no new delivery while one is open for the order", () => {
  const w = world({ contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 5)] }, kitsOf: kitsAt(FAR_OFFICE) });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.equal(open(w).length, 1);
  // Not even from another stack: the order has its delivery.
  w.place[HQ_OFFICE].push(moduleStack(33, 9));
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.equal(open(w).length, 1);
});

test("kit: a closed order, or one that is not ready, makes no delivery", () => {
  const w = world({ contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 5)] }, kitsOf: kitsAt(FAR_OFFICE) });
  w.deliveries.sync(CORP, { shipOrders: [] });
  w.deliveries.sync(CORP, { shipOrders: [shipRow({ ready: false })] });
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 0);
  // Without a kit taker the order is not looked at either.
  const bare = world({ contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 5)] } });
  bare.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.equal(open(bare).length, 0);
});

test("kit: one delivery per source office and kind, urgent for a grounded member", () => {
  const w = world({
    contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 1), stack(32, TRITANIUM, 50)] },
    kitsOf: kitsAt(FAR_OFFICE, { required: [{ typeID: HULL, quantity: 1 }, { typeID: MODULE, quantity: 1 }, { typeID: TRITANIUM, quantity: 50 }] }),
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow({ orderKind: "starter", grounded: true })] });
  assert.deepEqual(open(w).map((delivery) => [delivery.fromOfficeID, delivery.kind]).sort(), [[HQ_OFFICE, "items"], [HQ_OFFICE, "minerals"]]);
  assert.ok(open(w).every((delivery) => delivery.orderKey === `ship:${KIT_PILOT}` && delivery.priority === "urgent"));
});

test("kit: three offices: the hull at one, the modules split over the other two make one delivery from each", () => {
  const w = world({
    third: true,
    contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 1)], [THIRD_OFFICE]: [moduleStack(41, 2)] },
    kitsOf: kitsAt(FAR_OFFICE, { required: [{ typeID: HULL, quantity: 1 }, { typeID: MODULE, quantity: 3 }] }),
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(linesOf(w), [`${HQ_OFFICE}>${FAR_OFFICE}:31:1`, `${THIRD_OFFICE}>${FAR_OFFICE}:41:2`]);
  assert.ok(open(w).every((delivery) => delivery.orderKey === `ship:${KIT_PILOT}`));
  // The most first: with more at the third office than needed, it alone sends.
  const most = world({
    third: true,
    contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 1)], [THIRD_OFFICE]: [moduleStack(41, 4)] },
    kitsOf: kitsAt(FAR_OFFICE, { required: [{ typeID: HULL, quantity: 1 }, { typeID: MODULE, quantity: 3 }] }),
  });
  most.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(linesOf(most), [`${THIRD_OFFICE}>${FAR_OFFICE}:41:3`]);
  // Once they land, the kit is whole: nothing more.
  const landed = world({
    third: true,
    contents: { [FAR_OFFICE]: [hullStack(30), moduleStack(31, 1), moduleStack(41, 2)], [THIRD_OFFICE]: [moduleStack(42, 9)] },
    kitsOf: kitsAt(FAR_OFFICE, { required: [{ typeID: HULL, quantity: 1 }, { typeID: MODULE, quantity: 3 }] }),
  });
  landed.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.equal(open(landed).length, 0);
});

test("kit: two orders at one office do not count the same stack twice", () => {
  const OTHER = 90000012;
  const w = world({
    contents: { [FAR_OFFICE]: [hullStack(30), hullStack(35), moduleStack(31, 2)], [HQ_OFFICE]: [moduleStack(32, 5)] },
    kitsOf: kitsAt(FAR_OFFICE),
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow(), shipRow({ goalID: `ship:${OTHER}`, characterID: OTHER, memberName: "Pilot B" })] });
  // The first order keeps the 2 modules there; the second gets its own from the HQ.
  assert.deepEqual(open(w).map((delivery) => [delivery.orderKey, delivery.fromOfficeID, delivery.lines.map((line) => `${line.itemID}:${line.quantity}`)]),
    [[`ship:${OTHER}`, HQ_OFFICE, ["32:2"]]]);
});

test("kit: a stack another delivery has claimed at the hull's office is not counted", () => {
  const w = world({ contents: { [FAR_OFFICE]: [hullStack(30), moduleStack(31, 2)], [HQ_OFFICE]: [moduleStack(32, 5)] }, kitsOf: kitsAt(FAR_OFFICE) });
  // The modules at the hull's office are already leaving for the HQ.
  w.hauls.create(CORP, { kind: "items", priority: "normal", fromOfficeID: FAR_OFFICE, toOfficeID: HQ_OFFICE, lines: [{ itemID: 31, typeID: MODULE, quantity: 2 }], reason: "full load" });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  const kit = open(w).filter((delivery) => delivery.orderKey);
  assert.deepEqual(kit.map((delivery) => [delivery.fromOfficeID, delivery.toOfficeID, delivery.lines]), [[HQ_OFFICE, FAR_OFFICE, [{ itemID: 32, typeID: MODULE, quantity: 2 }]]]);
});

test("kit: its lines are not sent to the HQ as leftovers while the order stands", () => {
  const contents = () => ({ [FAR_OFFICE]: [hullStack(30), moduleStack(31, 2), moduleStack(32, 3)] });
  const w = world({ contents: contents(), kitsOf: kitsAt(FAR_OFFICE) });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  w.clock.t = START + STACK_WAIT_MS + 1000;
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  // The hull and the stack of 2 stay (the kit's stack is the lower itemID); only the spare modules age out.
  const lines = open(w).flatMap((delivery) => delivery.lines.map((line) => `${delivery.kind}:${line.itemID}:${line.quantity}`)).sort();
  assert.deepEqual(lines, ["items:32:3"]);
  // Once the order is gone, everything ages out to the HQ.
  const gone = world({ contents: contents(), kitsOf: kitsAt(FAR_OFFICE) });
  gone.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  gone.clock.t = START + STACK_WAIT_MS + 1000;
  gone.deliveries.sync(CORP, { shipOrders: [] });
  assert.deepEqual(open(gone).flatMap((delivery) => delivery.lines.map((line) => `${delivery.kind}:${line.itemID}`)).sort(), ["items:31", "items:32", "ships:30"]);
});

test("kit: the HQ's charges a kit holds are not supplied to a base", () => {
  const CONSUMABLES = 116;
  const w = world({
    contents: { [HQ_OFFICE]: [hullStack(30), moduleStack(31, 3, { flagID: CONSUMABLES })] },
    kitsOf: kitsAt(HQ_OFFICE),
    deps: { consumablesFlag: () => CONSUMABLES, ammoByStation: () => ({ [FAR_STATION]: [{ typeID: MODULE, quantity: 100 }] }) },
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(linesOf(w), [`${HQ_OFFICE}>${FAR_OFFICE}:31:1`], "only the one the kit does not hold");
  // Without the order the base gets all three.
  const none = world({
    contents: { [HQ_OFFICE]: [hullStack(30), moduleStack(31, 3, { flagID: CONSUMABLES })] },
    kitsOf: kitsAt(HQ_OFFICE),
    deps: { consumablesFlag: () => CONSUMABLES, ammoByStation: () => ({ [FAR_STATION]: [{ typeID: MODULE, quantity: 100 }] }) },
  });
  none.deliveries.sync(CORP, { shipOrders: [] });
  assert.deepEqual(linesOf(none), [`${HQ_OFFICE}>${FAR_OFFICE}:31:3`]);
});

test("kit: a base's own ammo is not drawn for a kit", () => {
  const CONSUMABLES = 116;
  const w = world({
    third: true,
    contents: { [HQ_OFFICE]: [hullStack(30)], [FAR_OFFICE]: [moduleStack(31, 2, { flagID: CONSUMABLES })], [THIRD_OFFICE]: [moduleStack(41, 1)] },
    kitsOf: kitsAt(HQ_OFFICE),
    deps: { consumablesFlag: () => CONSUMABLES, ammoByStation: () => ({ [FAR_STATION]: [{ typeID: MODULE, quantity: 2 }] }) },
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.deepEqual(linesOf(w), [`${THIRD_OFFICE}>${HQ_OFFICE}:41:1`]);
});

test("kit: no kit comes together at a decommissioned office", () => {
  const w = world({
    contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 5)] },
    kitsOf: kitsAt(FAR_OFFICE),
    deps: { centers: { of: () => ({ centers: [{ stationID: FAR_STATION, decommissioned: true }] }) } },
  });
  w.deliveries.sync(CORP, { shipOrders: [shipRow()] });
  assert.ok(!open(w).some((delivery) => delivery.orderKey), "no kit delivery");
  assert.ok(open(w).some((delivery) => delivery.lines.some((line) => line.itemID === 30)), "the hull leaves with the rest");
});

test("kit: one sync reads the kit view's members once, not once per ship order", () => {
  const { kitDeliveryView } = require("../src/_secondary/playerCorporations/wiring");
  let reads = 0;
  const pilots = [KIT_PILOT, KIT_PILOT + 1, KIT_PILOT + 2];
  const service = {
    listMembers: () => {
      reads += 1;
      return pilots.map((characterID) => ({ characterID, shipOrder: { hullTypeID: HULL } }));
    },
  };
  const taker = { kitDeliveryOffice: () => ({ officeID: FAR_OFFICE }), kitLinesOf: () => [{ typeID: HULL, quantity: 1 }], kitOwnAt: () => [] };
  const view = kitDeliveryView(service, () => taker);
  const w = world({ contents: { [FAR_OFFICE]: [hullStack(30)], [HQ_OFFICE]: [moduleStack(31, 5)] }, kitsOf: () => view });
  w.deliveries.sync(CORP, { shipOrders: pilots.map((characterID) => shipRow({ goalID: `ship:${characterID}`, characterID })) });
  assert.equal(reads, 1);
  // The plain view still reads afresh on every call.
  view.officeOf(CORP, shipRow());
  view.officeOf(CORP, shipRow());
  assert.equal(reads, 3);
});
