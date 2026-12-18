"use strict";

require("./helpers/testEnv")();

// Operation centers step 8b: supplies per base, decommissioning and the Hauler
// bottleneck (playerCorporations/jobs/plannerDeliveries, centerHauls, planningRuntime). The
// real corp stock and haul engine run over fake offices, items and members.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");
const { createCenterHauls, kindOf } = require("../src/_secondary/playerCorporations/jobs/centerHauls");
const { createPlannerDeliveries, STACK_WAIT_MS } = require("../src/_secondary/playerCorporations/jobs/plannerDeliveries");
const { placePilots } = require("../src/_secondary/playerCorporations/centers/placement");
const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");
const { deliverItem } = require("./helpers/playerCorp/goalConfig");

const CORP = 98000001;
const CEO = 90000001;
const HQ_STATION = 60000001;
const FAR_STATION = 60000002;
const HQ_OFFICE = 500;
const FAR_OFFICE = 600;
const SYSTEM = { [HQ_STATION]: 10, [FAR_STATION]: 11 };
const VELDSPAR = 1230; // ore, 0.1 m3
const TRITANIUM = 34; // minerals, 0.01 m3
const MODULE = 2048; // items, 5 m3
const PLATE = 500; // items, 5 m3, built from Tritanium and Pyerite
const PYERITE = 35;
const SMALL = 1002; // a hull with 100 m3 of cargo
const START = 1_700_000_000_000;

const TYPES = {
  [VELDSPAR]: { volume: 0.1, groupID: 462, categoryID: 25, name: "Veldspar" },
  [TRITANIUM]: { volume: 0.01, groupID: 18, categoryID: 4, name: "Tritanium" },
  [PYERITE]: { volume: 0.01, groupID: 18, categoryID: 4, name: "Pyerite" },
  [MODULE]: { volume: 5, groupID: 60, categoryID: 7, name: "Damage Control" },
  [PLATE]: { volume: 5, groupID: 60, categoryID: 7, name: "Hull Plate" },
  17366: { volume: 1000, groupID: 12, categoryID: 2, name: "Cargo Container" },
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
function world({ members = [BUILDER, HAULER], contents = {}, targets = {}, decommissioned = false, deps = {} } = {}) {
  const clock = { t: START };
  const moves = [];
  const state = { decommissioned };
  const repo = memRepo();
  const offices = [
    { stationID: HQ_STATION, officeID: HQ_OFFICE, officeFolderID: 501, itemID: 502 },
    { stationID: FAR_STATION, officeID: FAR_OFFICE, officeFolderID: 601, itemID: 602 },
  ];
  const place = { [HQ_OFFICE]: [], [FAR_OFFICE]: [], ...contents };
  const everything = () => Object.values(place).flat();
  const hauls = createCenterHauls({
    readMembers: () => members.map((member) => ({ ...member })),
    reservations: { heldBy: () => null },
    holdProfile: holdProfile(),
    listOfficeItem: (itemID) => {
      const item = everything().find((entry) => entry.itemID === itemID);
      return item ? { ownerID: CORP, singleton: 0, ...item } : null;
    },
    transferItem: (request) => { moves.push(request); return { success: true }; },
    officeByID: (corpID, officeID) => {
      const office = offices.find((entry) => entry.officeID === officeID);
      return office ? { officeID, stationID: office.stationID, solarSystemID: SYSTEM[office.stationID] } : null;
    },
    divisionFlag: (corpID, kind, division) => (division === "consumables" ? 118 : 115),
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
  const centers = {
    of: () => ({
      hqStationID: HQ_STATION,
      centers: [
        { stationID: HQ_STATION, isHQ: true, decommissioned: false, lost: false, stationName: "HQ station" },
        { stationID: FAR_STATION, isHQ: false, decommissioned: state.decommissioned, lost: state.lost === true, reinforced: state.reinforced === true, stationName: "Far station" },
      ],
    }),
  };
  const byStation = { ...targets };
  const deliveries = createPlannerDeliveries({
    corpStock, centerHauls: hauls, centers, ammoByStation: () => byStation, consumablesFlag: () => 118,
    repo, table: "t", now: () => clock.t, log: { warn() {} }, ...deps,
  });
  return { clock, repo, place, offices, hauls, corpStock, deliveries, moves, state, byStation, centersFake: centers };
}

const stack = (itemID, typeID, quantity, extra = {}) => ({ itemID, typeID, quantity, flagID: 115, singleton: 0, categoryID: 4, ...extra });
const open = (w) => w.hauls.open(CORP).sort((a, b) => a.deliveryID.localeCompare(b.deliveryID));



const CHARGE = 209; // items, 0.01 m3, a missile
TYPES[CHARGE] = { volume: 0.01, groupID: 83, categoryID: 8, name: "Missile" };
const charge = (itemID, quantity, extra = {}) => stack(itemID, CHARGE, quantity, { flagID: 118, categoryID: 8, ...extra });

test("supply: a base short of charges gets one delivery from the HQ's spare, landing in Consumables, never twice", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [charge(1, 1000), charge(2, 500)], [FAR_OFFICE]: [charge(3, 100)] },
    targets: { [HQ_STATION]: [{ typeID: CHARGE, quantity: 1000 }], [FAR_STATION]: [{ typeID: CHARGE, quantity: 400 }] },
  });
  w.deliveries.sync(CORP);
  const [supply] = open(w);
  assert.equal(open(w).length, 1);
  assert.equal(supply.priority, "normal");
  assert.equal(supply.kind, "items");
  assert.equal(supply.fromOfficeID, HQ_OFFICE);
  assert.equal(supply.toOfficeID, FAR_OFFICE);
  assert.equal(supply.division, "consumables");
  assert.match(supply.reason, /^supply/);
  // The base needs 300 more; the HQ holds 1500 against its own 1000.
  assert.deepEqual(supply.lines, [{ itemID: 1, typeID: CHARGE, quantity: 300 }]);
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 1, "one open supply delivery per base and kind");
});

test("supply: only what the HQ has above its own target goes; nothing when it has none; nothing when the base is stocked", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [charge(1, 1100)], [FAR_OFFICE]: [] },
    targets: { [HQ_STATION]: [{ typeID: CHARGE, quantity: 1000 }], [FAR_STATION]: [{ typeID: CHARGE, quantity: 400 }] },
  });
  w.deliveries.sync(CORP);
  assert.deepEqual(open(w)[0].lines, [{ itemID: 1, typeID: CHARGE, quantity: 100 }]);
  const none = world({ contents: { [HQ_OFFICE]: [charge(1, 1000)] }, targets: { [HQ_STATION]: [{ typeID: CHARGE, quantity: 1000 }], [FAR_STATION]: [{ typeID: CHARGE, quantity: 400 }] } });
  none.deliveries.sync(CORP);
  assert.equal(open(none).length, 0, "the HQ has no spare");
  const full = world({ contents: { [HQ_OFFICE]: [charge(1, 5000)], [FAR_OFFICE]: [charge(3, 400)] }, targets: { [FAR_STATION]: [{ typeID: CHARGE, quantity: 400 }] } });
  full.deliveries.sync(CORP);
  assert.equal(open(full).length, 0, "the base holds its target");
});

test("supply: an HQ stack a for-sale delivery took in the same pass is not promised to a base again", () => {
  // The whole HQ stack is for sale and goes to the trade hub (the far office) as a full load.
  const w = world({
    contents: { [HQ_OFFICE]: [charge(1, 10000)], [FAR_OFFICE]: [] },
    targets: { [FAR_STATION]: [{ typeID: CHARGE, quantity: 400 }] },
    deps: {
      routing: { destinationFor: (corpID, kind, office, options) => (options && options.forSale ? FAR_STATION : 0) },
      saleItems: (corpID, stationID) => (stationID === HQ_STATION ? new Set([1]) : null),
    },
  });
  w.deliveries.sync(CORP);
  const promised = open(w).flatMap((delivery) => delivery.lines).filter((line) => line.itemID === 1).reduce((sum, line) => sum + line.quantity, 0);
  assert.ok(open(w).some((delivery) => /sale/i.test(delivery.reason || "")), "the for-sale delivery is made");
  assert.equal(promised, 10000, "the stack is promised once, not to the sale and a base supply both");
});

test("supply: the charges a base keeps up to its target are not sent back as leftovers", () => {
  const w = world({ contents: { [FAR_OFFICE]: [charge(3, 100)] }, targets: { [FAR_STATION]: [{ typeID: CHARGE, quantity: 400 }] } });
  w.deliveries.sync(CORP);
  w.clock.t = START + STACK_WAIT_MS + 1000;
  w.deliveries.sync(CORP);
  assert.equal(open(w).length, 0);
  // Without a target the same stack does go home after 48 hours.
  const plain = world({ contents: { [FAR_OFFICE]: [charge(3, 100)] } });
  plain.deliveries.sync(CORP);
  plain.clock.t = START + STACK_WAIT_MS + 1000;
  plain.deliveries.sync(CORP);
  assert.equal(open(plain).length, 1);
});

test("a supply delivery unloads into the Consumables division", () => {
  const w = world({
    contents: { [HQ_OFFICE]: [charge(1, 1000)] },
    targets: { [FAR_STATION]: [{ typeID: CHARGE, quantity: 400 }] },
  });
  w.deliveries.sync(CORP);
  for (let step = 0; step < 4; step += 1) {
    w.hauls.tick(CORP);
    w.clock.t += 24 * 3600 * 1000;
  }
  assert.equal(w.moves.length, 1);
  assert.equal(w.moves[0].flagID, 118);
  assert.equal(w.moves[0].locationID, FAR_OFFICE);
});

test("decommission: every free stack goes out to the HQ, full load or not, up to 3 per kind", () => {
  const w = world({
    decommissioned: true,
    contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 10), stack(11, TRITANIUM, 20), stack(12, MODULE, 1, { categoryID: 7 })] },
  });
  w.deliveries.sync(CORP);
  assert.deepEqual(open(w).map((delivery) => [delivery.kind, delivery.priority, delivery.toOfficeID, delivery.reason]).sort(),
    [["items", "normal", HQ_OFFICE, "center decommissioned"], ["minerals", "normal", HQ_OFFICE, "center decommissioned"], ["ore", "normal", HQ_OFFICE, "center decommissioned"]]);
  const again = world({ decommissioned: true, contents: { [FAR_OFFICE]: [1, 2, 3, 4, 5].map((index) => stack(10 + index, VELDSPAR, 1000)) } });
  for (let pass = 0; pass < 4; pass += 1) again.deliveries.sync(CORP);
  assert.equal(open(again).length, 3, "at most 3 open per kind");
  const kept = world({ contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 10)] } });
  kept.deliveries.sync(CORP);
  assert.equal(open(kept).length, 0, "a center still in use keeps its small stack");
});

test("decommission: the office counts as empty only with nothing left to haul and no delivery from it", () => {
  const w = world({ decommissioned: true, contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 10)] } });
  assert.deepEqual(w.deliveries.emptiedOffices(CORP), []);
  w.deliveries.sync(CORP);
  assert.deepEqual(w.deliveries.emptiedOffices(CORP), [], "a delivery is still to fly");
  w.place[FAR_OFFICE] = [];
  for (const path of Object.keys(w.repo.rows)) if (path.startsWith("/deliveries/")) delete w.repo.rows[path];
  assert.deepEqual(w.deliveries.emptiedOffices(CORP), [{ stationID: FAR_STATION, name: "Far station" }]);
  w.state.decommissioned = false;
  assert.deepEqual(w.deliveries.emptiedOffices(CORP), [], "brought back");
});

test("decommission: pilots are placed away from a decommissioned center", () => {
  const systems = { 1: 0.9, 2: 0.3 };
  const base = { key: "x", isHQ: false, roles: ["mining"], radius: 0, guards: 0, lost: false, officeID: 1, stationName: "S" };
  const centers = [
    { ...base, key: "hq", isHQ: true, stationID: 101, solarSystemID: 1, systemName: "A", security: 0.9, decommissioned: false },
    { ...base, stationID: 102, solarSystemID: 2, systemName: "B", security: 0.3, decommissioned: false },
  ];
  const run = (list) => placePilots({
    corporationID: CORP, members: [{ characterID: 1, careerRole: "miner", state: "active", homeStationID: 101, homeSystemID: 1 }],
    centers: list, floors: { combat: {}, mining: { barge: 0.0 } }, hqStationID: 101,
    classOf: () => ({ kind: "mining", hullClass: "barge", hullName: "Retriever" }),
    systemsWithin: () => [], securityOf: (id) => systems[id], jumps: () => 0, stationsInSystem: () => [], systemNameOf: String,
  }).assignments[1].stationID;
  assert.equal(run(centers), 102);
  assert.equal(run(centers.map((entry) => (entry.stationID === 102 ? { ...entry, decommissioned: true } : entry))), 101);
});

// ---- the planner: CEO notice, trigger and bottleneck ----

function planner(w) {
  const mails = [];
  const changed = [];
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: (corpID) => w.corpStock.read(corpID), readAll: (corpID) => w.corpStock.readAll(corpID) },
    staticData: { getBlueprintForProduct: () => null, getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null },
    readMembers: () => [BUILDER],
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: HQ_STATION } : null),
    deliveries: w.deliveries,
    centers: {
      of: (corpID) => ({ ...w.centersFake.of(corpID), floors: {} }),
      options: () => [],
      blockers: () => [],
      set: (request) => { w.state.decommissioned = request.decommissioned === true; return { success: true, data: {} }; },
    },
    onCentersChanged: (corpID) => changed.push(corpID),
    sendMail: (mail) => { mails.push(mail); return { success: true }; },
    stationName: (id) => `station ${id}`,
    now: () => w.clock.t,
    refreshMs: 60_000,
  });
  return { planning, mails, changed };
}

test("decommissioning a center re-places the pilots, and CENTER_EMPTIED is mailed once when the office is empty, cleared on bring-back", () => {
  const w = world({ contents: { [FAR_OFFICE]: [stack(10, VELDSPAR, 10)] } });
  const { planning, mails, changed } = planner(w);
  assert.deepEqual(planning.refresh(CORP).ceoBlockers, []);
  assert.equal(planning.setCenter({ corporationID: CORP, characterID: CEO, stationID: FAR_STATION, decommissioned: true }).success, true);
  assert.deepEqual(changed, [CORP], "placement and relocation are triggered");
  // Stacks still there: deliveries go out, no notice yet.
  assert.equal(planning.refresh(CORP).ceoBlockers.length, 0);
  assert.equal(open(w).length, 1);
  assert.equal(mails.length, 0);
  // Flown and gone.
  w.place[FAR_OFFICE] = [];
  for (const path of Object.keys(w.repo.rows)) if (path.startsWith("/deliveries/")) delete w.repo.rows[path];
  const emptied = planning.refresh(CORP).ceoBlockers.filter((entry) => entry.code === "CENTER_EMPTIED");
  assert.deepEqual(emptied.map((entry) => [entry.typeID, entry.goals, entry.reason]), [[FAR_STATION, [], "Far station is empty. You can end the office rental in EVE."]]);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /Far station is empty\. You can end the office rental in EVE\./);
  planning.refresh(CORP);
  assert.equal(mails.length, 1, "mailed once");
  planning.setCenter({ corporationID: CORP, characterID: CEO, stationID: FAR_STATION, decommissioned: false });
  assert.equal(planning.refresh(CORP).ceoBlockers.filter((entry) => entry.code === "CENTER_EMPTIED").length, 0, "cleared when the center is back");
});

test("a center that turns lost or reinforced between refreshes re-places the pilots once per change", () => {
  const w = world();
  const { planning, changed } = planner(w);
  planning.refresh(CORP);
  planning.refresh(CORP);
  assert.deepEqual(changed, [], "no change, no re-placing (the first look only records)");
  w.state.reinforced = true;
  planning.refresh(CORP);
  planning.refresh(CORP);
  assert.deepEqual(changed, [CORP], "re-placed once when the center turned reinforced");
  w.state.reinforced = false;
  w.state.lost = true;
  planning.refresh(CORP);
  assert.deepEqual(changed, [CORP, CORP], "and once more when it was lost");
});

function addWait(w, createdAgoMs, waitMs) {
  const entries = ((w.repo.rows[`/deliveryWaits/${CORP}`] || {}).entries) || [];
  entries.push({ deliveryID: `d${entries.length}`, createdAtMs: w.clock.t - createdAgoMs, assignedAtMs: w.clock.t - createdAgoMs + waitMs });
  w.repo.rows[`/deliveryWaits/${CORP}`] = { entries };
}
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

test("bottleneck: appears only after a rising wait held for 3 refreshes, and goes when it falls", () => {
  const w = world();
  const { planning } = planner(w);
  // Yesterday waits of 40 min; today 90 min.
  for (const hours of [26, 30, 40]) addWait(w, hours * HOUR, 40 * MIN);
  for (const hours of [3, 4, 5]) addWait(w, hours * HOUR, 90 * MIN);
  assert.equal(planning.refresh(CORP).centers.bottleneck, null, "first refresh");
  assert.equal(planning.refresh(CORP).centers.bottleneck, null, "second refresh");
  const third = planning.refresh(CORP).centers.bottleneck;
  assert.deepEqual([third.kind, third.waitMin, third.previousMin, third.since], ["haulers", 90, 40, START]);
  assert.equal(third.text, "Deliveries wait 90 min for a Hauler and it keeps rising. One more Hauler pilot would help.");
  // Waits fall back to 50 min: gone at once, and the count starts over.
  w.repo.rows[`/deliveryWaits/${CORP}`] = { entries: [] };
  for (const hours of [26, 30, 40]) addWait(w, hours * HOUR, 40 * MIN);
  for (const hours of [3, 4, 5]) addWait(w, hours * HOUR, 50 * MIN);
  assert.equal(planning.refresh(CORP).centers.bottleneck, null);
});

test("bottleneck: under an hour, or not 25% above the day before, is not one", () => {
  const w = world();
  const { planning } = planner(w);
  for (const hours of [26, 30]) addWait(w, hours * HOUR, 30 * MIN);
  for (const hours of [3, 4]) addWait(w, hours * HOUR, 55 * MIN);
  for (let pass = 0; pass < 4; pass += 1) assert.equal(planning.refresh(CORP).centers.bottleneck, null, "under 60 min");
  w.repo.rows[`/deliveryWaits/${CORP}`] = { entries: [] };
  for (const hours of [26, 30]) addWait(w, hours * HOUR, 80 * MIN);
  for (const hours of [3, 4]) addWait(w, hours * HOUR, 90 * MIN);
  for (let pass = 0; pass < 4; pass += 1) assert.equal(planning.refresh(CORP).centers.bottleneck, null, "only 12% above");
});

test("supply: the delivery records the charges the base has none of (the work queue's high), not the ones it still holds", () => {
  const targets = { [HQ_STATION]: [{ typeID: CHARGE, quantity: 1000 }], [FAR_STATION]: [{ typeID: CHARGE, quantity: 400 }] };
  const empty = world({ contents: { [HQ_OFFICE]: [charge(1, 2000)], [FAR_OFFICE]: [] }, targets });
  empty.deliveries.sync(CORP);
  assert.deepEqual(open(empty)[0].emptyTypes, [CHARGE]);
  const stocked = world({ contents: { [HQ_OFFICE]: [charge(1, 2000)], [FAR_OFFICE]: [charge(3, 100)] }, targets });
  stocked.deliveries.sync(CORP);
  assert.equal(open(stocked).length, 1);
  assert.equal(open(stocked)[0].emptyTypes, undefined);
});
