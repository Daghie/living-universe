"use strict";

require("./helpers/testEnv")();

// Player structures S3: a structure under attack (reinforced), lost
// (destroyed or unanchored) and its fuel. places, centers, hubs, placement,
// the deliveries (playerCorporations/jobs/plannerDeliveries) and fuel (playerCorporations/structures/fuel),
// the planner's notices and eve.js's fuel wiring (playerCorporations/wiring buildFuel).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createPlaces, usable, structureLoss, isReinforced } = require("../src/_secondary/playerCorporations/places");
const { createOperationCenters, shownSecurity } = require("../src/_secondary/playerCorporations/centers/operationCenters");
const { industryHubs } = require("../src/_secondary/playerCorporations/centers/industryHubs");
const { placePilots } = require("../src/_secondary/playerCorporations/centers/placement");
const { createBasePlacement } = require("../src/_secondary/playerCorporations/centers/basePlacement");
const { createStructureFuel, summarize } = require("../src/_secondary/playerCorporations/structures/fuel");
const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");
const { createCenterHauls, kindOf } = require("../src/_secondary/playerCorporations/jobs/centerHauls");
const { createPlannerDeliveries, STACK_WAIT_MS } = require("../src/_secondary/playerCorporations/jobs/plannerDeliveries");
const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");
const { buildFuel } = require("../src/_secondary/playerCorporations/wiring");

const CORP = 98000001;
const CEO = 90000001;
const HQ = 60000001;
const HUB = 60000002;
const STRUCT = 1030000000001;
const HQ_OFFICE = 500;
const HUB_OFFICE = 600;
const STRUCT_OFFICE = 700;
const FUEL = 4247;
const FUEL_B = 4246;
const INDUSTRY = 116;
const ASSETS = 115;
const START = 1_700_000_000_000;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NAME = "Acme - Raitaru";

const STATIONS = {
  [HQ]: { stationID: HQ, stationName: "Jita IV - Moon 4", solarSystemID: 1 },
  [HUB]: { stationID: HUB, stationName: "Saisio VII - Moon 1", solarSystemID: 2 },
};

function record(extra = {}) {
  return {
    structureID: STRUCT, typeID: 35826, name: NAME, ownerCorpID: CORP, solarSystemID: 2, regionID: 10, state: 110,
    destroyedAt: null, unanchoring: false, serviceStates: { 1: 1, 3: 1, 21: 1 }, ...extra,
  };
}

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

// Centers over a mutable structure record.
function centersWorld(initial = {}) {
  const state = { record: record(initial), offices: [{ officeID: HQ_OFFICE, stationID: HQ }, { officeID: HUB_OFFICE, stationID: HUB }, { officeID: STRUCT_OFFICE, stationID: STRUCT }] };
  const places = createPlaces({
    worldData: { getStationByID: (id) => STATIONS[id] || null, getStructureByID: (id) => (id === STRUCT ? state.record : null) },
  });
  const centers = createOperationCenters({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: CEO }),
    getCorporationOffices: () => state.offices,
    getStationByID: (id) => places.placeByID(id),
    getSolarSystem: (id) => ({ solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 }),
    jumps: (from, to) => Math.abs(from - to),
    repo: memRepo(),
  });
  const ceo = (extra) => ({ corporationID: CORP, characterID: CEO, ...extra });
  return { state, places, centers, ceo, set: (extra) => { state.record = record(extra); } };
}

const structureCenter = (w) => w.centers.of(CORP).centers.find((center) => center.stationID === STRUCT);

// ---- places ----

test("places: reinforced (111-114) is usable but flagged; destroyed and unanchored are lost", () => {
  const w = centersWorld();
  const placeAt = () => w.places.placeByID(STRUCT);
  assert.equal(placeAt().reinforced, false);
  assert.equal(isReinforced(placeAt()), false);
  for (const state of [111, 112, 113, 114]) {
    w.set({ state });
    assert.equal(placeAt().reinforced, true, `state ${state}`);
    assert.equal(isReinforced(placeAt()), true);
    assert.equal(usable(placeAt()), true, "still a place for goods");
    assert.equal(structureLoss(placeAt()), null);
  }
  w.set({ destroyedAt: "2026-11-12T10:00:00Z", state: 113 });
  assert.equal(structureLoss(placeAt()), "destroyed");
  assert.equal(isReinforced(placeAt()), false, "a destroyed structure is lost, not reinforced");
  assert.equal(usable(placeAt()), false);
  w.set({ unanchoring: true });
  assert.equal(structureLoss(placeAt()), "unanchored");
  w.set({ state: 1 });
  assert.equal(structureLoss(placeAt()), "unanchored");
  assert.equal(usable(placeAt()), false);
  w.set({ state: 2 });
  assert.equal(structureLoss(placeAt()), null, "anchoring is unusable but not lost");
  assert.equal(usable(placeAt()), false);
  assert.equal(structureLoss({ isStructure: false }), null);
  assert.equal(isReinforced(null), false);
});

// ---- 1. reinforced: centers, notice, hubs ----

test("a reinforced structure center is flagged, still usable, and the CEO is told once with the nearest other center", () => {
  const w = centersWorld();
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["mining", "manufacturing"] }));
  w.centers.set(w.ceo({ stationID: HUB, roles: ["mining"] }));
  assert.equal(structureCenter(w).reinforced, undefined);
  assert.deepEqual(w.centers.structureBlockers(CORP), []);
  w.set({ state: 111 });
  const center = structureCenter(w);
  assert.equal(center.reinforced, true);
  assert.equal(center.lost, false);
  assert.equal(w.centers.officeAt(CORP, STRUCT).stationID, STRUCT, "still an office for goods");
  const [notice] = w.centers.structureBlockers(CORP);
  assert.equal(notice.code, "CENTER_STRUCTURE_REINFORCED");
  assert.equal(notice.typeID, STRUCT);
  assert.equal(notice.name, NAME);
  // The structure is in system 2, the HUB in system 2 too, the HQ in system 1: the hub is nearest.
  assert.equal(notice.reason, "is under attack (reinforced). Its pilots dock at Saisio VII - Moon 1 until it is safe.");
  assert.equal(w.centers.blockers(CORP).length, 0, "no no-office notice for it");
  w.set({ state: 110 });
  assert.deepEqual(w.centers.structureBlockers(CORP), [], "cleared when it is back to 110");
  assert.equal(structureCenter(w).reinforced, undefined);
});

test("reinforced with no other center: the pilots dock at the HQ", () => {
  const w = centersWorld({ state: 112 });
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["mining"] }));
  assert.equal(w.centers.structureBlockers(CORP)[0].reason, "is under attack (reinforced). Its pilots dock at Jita IV - Moon 4 until it is safe.");
});

test("a reinforced structure is not an industry hub (no new batches); an installed job is left alone; the HQ is the fallback", () => {
  const w = centersWorld();
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["manufacturing"] }));
  assert.deepEqual(industryHubs(w.centers, CORP, "manufacturing").map((hub) => hub.stationID), [HQ, STRUCT], "the HQ has every role");
  w.set({ state: 113 });
  const view = w.centers.of(CORP);
  assert.deepEqual(industryHubs(w.centers, CORP, "manufacturing").map((hub) => [hub.stationID, hub.isHQ]), [[HQ, true]]);
  w.centers.set(w.ceo({ stationID: 0, roles: ["mining"] }));
  assert.deepEqual(industryHubs(w.centers, CORP, "manufacturing").map((hub) => [hub.stationID, hub.isHQ]), [[HQ, true]], "the HQ fallback with no other hub");
  assert.equal(view.centers.find((center) => center.stationID === STRUCT).serviceOffline, undefined, "reinforced is not an offline service");
  assert.deepEqual(w.centers.serviceBlockers(CORP), [], "no service-offline notice");
  w.set({ state: 110 });
  w.centers.set(w.ceo({ stationID: 0, roles: ["mining", "manufacturing"] }));
  assert.deepEqual(industryHubs(w.centers, CORP, "manufacturing").map((hub) => hub.stationID), [HQ, STRUCT]);
});

// ---- placement ----

const SYSTEMS = { 1: { name: "Jita", security: 0.9459 }, 2: { name: "Saisio", security: 0.3 }, 3: { name: "Tama", security: 0.4 } };
const SYSTEM_OF = { 101: 1, 102: 2, 103: 3 };
const FLOORS = {
  combat: { frigate: 0.5, destroyer: 0.3, cruiser: 0.1, battlecruiser: -0.3, battleship: -1.0 },
  mining: { mining_frigate: 0.7, barge: 0.0, exhumer: -0.3, industrial_command: 0.0 },
};
function pcenter(stationID, extra = {}) {
  const systemID = SYSTEM_OF[stationID];
  return {
    key: extra.isHQ ? "hq" : String(stationID), stationID, isHQ: false, stationName: `Station ${stationID}`, solarSystemID: systemID,
    systemName: SYSTEMS[systemID].name, security: shownSecurity(SYSTEMS[systemID].security), roles: ["mining", "combat"], radius: 1, guards: 0,
    decommissioned: false, officeID: stationID, lost: false, ...extra,
  };
}
const pminer = (characterID, extra = {}) => ({
  characterID, careerRole: "miner", state: "active", homeStationID: 101, homeSystemID: 1, hullClass: "barge", hullName: "Retriever", ...extra,
});
const pclassOf = (member) => (member.hullClass ? { kind: "mining", hullClass: member.hullClass, hullName: member.hullName } : null);
function place(members, centers, extra = {}) {
  return placePilots({
    corporationID: CORP, members, centers, floors: FLOORS, classOf: pclassOf, hqStationID: 101,
    systemsWithin: () => [], securityOf: (id) => (SYSTEMS[id] ? SYSTEMS[id].security : NaN), jumps: (a, b) => Math.abs(a - b),
    stationsInSystem: () => [], systemNameOf: (id) => SYSTEMS[id].name, ...extra,
  });
}
const PHQ = pcenter(101, { isHQ: true, roles: ["mining", "combat"] });

test("reinforced: a pilot based there is placed at the other usable center, and back when it is safe", () => {
  const members = [pminer(1, { homeStationID: 102, homeSystemID: 2 })];
  const before = place(members, [PHQ, pcenter(102)]);
  assert.equal(before.assignments[1].stationID, 102);
  const under = place(members, [PHQ, pcenter(102, { reinforced: true }), pcenter(103)]);
  assert.equal(under.assignments[1].stationID, 103, "the other low base");
  const alone = place(members, [PHQ, pcenter(102, { reinforced: true })]);
  assert.equal(alone.assignments[1].stationID, 101, "no other base it survives: the HQ");
  const back = place(members, [PHQ, pcenter(102)], { previous: alone.assignments });
  assert.equal(back.assignments[1].stationID, 102, "back at 110");
});

test("lost: a pilot whose hull is gone or on an op no longer stays placed at the lost center (S1 live check)", () => {
  const saved = { 1: { stationID: 102, solarSystemID: 2, stationName: "Station 102", waiting: false, reason: "kept" } };
  const members = [pminer(1, { homeStationID: 102, homeSystemID: 2, hullClass: null })];
  const standing = place(members, [PHQ, pcenter(102)], { previous: saved });
  assert.equal(standing.assignments[1], saved[1], "base standing: kept as before");
  const lost = place(members, [PHQ, pcenter(102, { lost: true })], { previous: saved });
  assert.equal(lost.assignments[1].stationID, 101, "base lost: back at the HQ");
  assert.equal(lost.assignments[1].waiting, false);
  assert.match(lost.assignments[1].reason, /Station 102 is not usable; kept at the HQ/);
  const onOp = place([pminer(1, { homeStationID: 102, homeSystemID: 2 })], [PHQ, pcenter(102, { lost: true })], { previous: saved, onOp: () => true });
  assert.equal(onOp.assignments[1].stationID, 101, "on an op: the same");
  const decommissioned = place(members, [PHQ, pcenter(102, { decommissioned: true })], { previous: saved });
  assert.equal(decommissioned.assignments[1], saved[1], "a decommissioned base is not touched here");
  const under = place(members, [PHQ, pcenter(102, { reinforced: true })], { previous: saved });
  assert.equal(under.assignments[1].stationID, 101);
  assert.match(under.assignments[1].reason, /under attack/);
  // An explorer with no hull class and a pilot docked for lost guards go too.
  const guarded = place(members, [PHQ, pcenter(102, { lost: true })], { previous: { 1: { ...saved[1], waiting: true, coverLost: true } } });
  assert.equal(guarded.assignments[1].stationID, 101);
});

test("lost: the next refresh re-places a lost center's pilots, through the saved row", () => {
  const state = { lost: false, members: [{ characterID: 1, corporationID: CORP, careerRole: "miner", state: "active", homeStationID: 102, homeSystemID: 2, hangar: [], activeHullID: null }] };
  const view = () => ({ hqStationID: 101, floors: FLOORS, centers: [PHQ, pcenter(102, { lost: state.lost })] });
  const repo = memRepo();
  repo.write("t", `/placements/${CORP}`, { assignments: { 1: { stationID: 102, solarSystemID: 2, stationName: "Station 102", waiting: false, reason: "kept" } }, blockers: [], guards: {}, updatedAtMs: 1 });
  const placement = createBasePlacement({
    centers: { of: view, options: () => [] },
    listMembers: () => state.members,
    hullClasses: { classOf: () => null },
    systemsWithin: () => [], securityOf: (id) => SYSTEMS[id].security, jumps: (a, b) => Math.abs(a - b),
    home: { resolve: () => ({ stationID: 101, solarSystemID: 1, stationName: "Station 101" }) },
    repo, table: "t",
  });
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members[0]).stationID, 102, "standing: kept");
  state.lost = true;
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members[0]).stationID, 101, "lost: the HQ on the next refresh");
  assert.equal(repo.rows[`/placements/${CORP}`].assignments[1].stationID, 101);
});

// ---- 2. lost ----

test("destroyed: the center is lost, one CENTER_STRUCTURE_LOST notice with the asset safety text, no no-office notice", () => {
  const w = centersWorld();
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["mining"] }));
  w.set({ destroyedAt: "2026-11-12T10:00:00Z", state: 112 });
  w.state.offices = w.state.offices.filter((office) => office.stationID !== STRUCT); // eve.js removes the offices
  const center = structureCenter(w);
  assert.equal(center.lost, true);
  assert.equal(center.structureLoss, "destroyed");
  assert.equal(center.reinforced, undefined);
  const [notice] = w.centers.structureBlockers(CORP);
  assert.deepEqual([notice.code, notice.typeID, notice.name, notice.sentence], ["CENTER_STRUCTURE_LOST", STRUCT, NAME, true]);
  assert.equal(`${notice.name} ${notice.reason}`, `${NAME} was destroyed. Its goods are in asset safety (you can deliver them after 5 days; eve.js moves them after 20).`);
  assert.deepEqual(w.centers.blockers(CORP), [], "the lost-office notice is replaced by this one");
  assert.equal(w.centers.officeAt(CORP, STRUCT), null);
});

test("unanchored: lost, with its own text; a lost office at a station keeps the old notice", () => {
  const w = centersWorld();
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["mining"] }));
  w.centers.set(w.ceo({ stationID: HUB, roles: ["mining"] }));
  w.set({ unanchoring: true });
  const [notice] = w.centers.structureBlockers(CORP);
  assert.equal(`${notice.name} ${notice.reason}`, `${NAME} was unanchored.`);
  assert.equal(structureCenter(w).structureLoss, "unanchored");
  w.set({ state: 1 });
  assert.equal(w.centers.structureBlockers(CORP)[0].reason, "was unanchored.");
  w.state.offices = w.state.offices.filter((office) => office.stationID !== HUB);
  assert.deepEqual(w.centers.blockers(CORP).map((entry) => [entry.code, entry.stationID]), [["CENTER_NO_OFFICE", HUB]]);
  assert.equal(w.centers.of(CORP).centers.find((center) => center.stationID === HUB).structureLoss, undefined);
});

test("a decommissioned structure center gets no S3 notice", () => {
  const w = centersWorld({ state: 111 });
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["mining"], decommissioned: true }));
  assert.deepEqual(w.centers.structureBlockers(CORP), []);
});

// ---- the fuel module and the eve.js wiring ----

test("summarize: use, days left, bay shortage and the targets", () => {
  const one = summarize({ perHour: { [FUEL]: 12 }, bay: { [FUEL]: 1200 }, expiresAtMs: null }, START);
  assert.equal(one.perHourTotal, 12);
  assert.equal(one.bayBlocks, 1200);
  assert.equal(one.daysLeft, 1200 / 12 / 24);
  // Thirty days of use is 8,640; the bay holds 1,200.
  assert.equal(one.bayShort, 7440);
  // Seven days of use (2,016) plus what the bay lacks.
  assert.deepEqual(one.targets, [{ typeID: FUEL, quantity: 2016 + 7440 }]);
  const full = summarize({ perHour: { [FUEL]: 12 }, bay: { [FUEL]: 8640 }, expiresAtMs: null }, START);
  assert.equal(full.bayShort, 0);
  assert.deepEqual(full.targets, [{ typeID: FUEL, quantity: 2016 }]);
  // Two block types: the shortage is shared by use; any bay block counts.
  const two = summarize({ perHour: { [FUEL]: 6, [FUEL_B]: 6 }, bay: { [FUEL_B]: 8640 }, expiresAtMs: null }, START);
  assert.equal(two.bayShort, 0);
  assert.deepEqual(two.targets, [{ typeID: FUEL_B, quantity: 1008 }, { typeID: FUEL, quantity: 1008 }]);
  // No use known: eve.js's expiry time gives the days, there is nothing to target.
  const expiry = summarize({ perHour: {}, bay: {}, expiresAtMs: START + 3 * DAY }, START);
  assert.equal(expiry.daysLeft, 3);
  assert.deepEqual(expiry.targets, []);
  assert.equal(summarize({ perHour: {}, bay: {}, expiresAtMs: null }, START).daysLeft, null);
});

test("structureFuel: lists the standing structure centers with their numbers; no fuel info, nothing", () => {
  const w = centersWorld();
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["mining"] }));
  w.centers.set(w.ceo({ stationID: HUB, roles: ["mining"] }));
  let calls = 0;
  const status = { expiresAtMs: null, perHour: { [FUEL]: 12 }, bay: { [FUEL]: 1200 } };
  const fuel = createStructureFuel({ fuel: { status: (id) => { calls += 1; return id === STRUCT ? status : null; }, load: () => ({ success: true }) }, centers: w.centers, now: () => START });
  assert.equal(fuel.available(), true);
  const [entry] = fuel.structures(CORP);
  assert.deepEqual([fuel.structures(CORP).length, entry.stationID, entry.name, entry.isHQ, entry.reinforced], [1, STRUCT, NAME, false, false]);
  assert.equal(calls, 1, "read once for a moment");
  assert.deepEqual(fuel.targetsByStation(CORP), { [STRUCT]: [{ typeID: FUEL, quantity: 9456 }] });
  assert.deepEqual(fuel.daysByStation(CORP), { [STRUCT]: 1200 / 12 / 24 });
  w.set({ unanchoring: true });
  fuel.invalidate(CORP);
  assert.deepEqual(fuel.structures(CORP), [], "a lost structure has no fuel plan");
  w.set({ state: 112 });
  fuel.invalidate(CORP);
  assert.equal(fuel.structures(CORP)[0].reinforced, true);
  assert.equal(createStructureFuel({ fuel: null, centers: w.centers }).available(), false);
  assert.deepEqual(createStructureFuel({ fuel: null, centers: w.centers }).structures(CORP), []);
  assert.equal(createStructureFuel({ fuel: { status: () => null }, centers: w.centers }).load(1, 2, 3), false, "no load without a load call");
});

test("buildFuel: use per hour from the online modules, the bay and the expiry, and the load into the bay (fake eve.js)", () => {
  const items = {
    "9:172": [{ itemID: 1, typeID: FUEL, quantity: 900 }],
    "9:164": [{ itemID: 11, typeID: 35878, moduleState: { online: true } }],
    "9:165": [{ itemID: 12, typeID: 35878, moduleState: { online: false } }],
    "9:166": [{ itemID: 13, typeID: 35877, moduleState: { online: true } }],
  };
  const moved = [];
  const engine = {
    itemStore: {
      listContainerItems: (owner, location, flag) => items[`${location}:${flag}`] || [],
      moveItemToLocation: (itemID, location, flag, quantity) => { moved.push([itemID, location, flag, quantity]); return { success: true }; },
    },
    itemTypeRegistry: {
      resolveItemByTypeID: (typeID) => ({ groupID: [FUEL, FUEL_B].includes(typeID) ? 1136 : 1321 }),
      listItemTypes: () => [{ typeID: FUEL_B, groupID: 1136 }, { typeID: FUEL, groupID: 1136 }],
    },
  };
  const modules = {
    getEffectiveStructureServiceModuleCycleFuelNeed: (structureID, item) => (item.typeID === 35878 ? 12 : 8),
    getStructureServiceModuleFuelGroupID: () => 1136,
    estimateStructureServiceFuelExpiresAt: (structureID, nowMs) => nowMs + 45 * HOUR,
  };
  // buildFuel reads eve.js's structureServiceModules through game(); swap the loader for this test.
  const Module = require("node:module");
  const realLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    if (typeof request === "string" && request.replace(/\\/g, "/").endsWith("services/structure/structureServiceModules")) return modules;
    return realLoad.call(this, request, ...rest);
  };
  try {
    const fuel = buildFuel({ engine, now: () => START });
    assert.ok(fuel, "built");
    const status = fuel.status(9);
    // One online 12 an hour and one online 8 an hour; the offline one does not burn. The bay's block type is the one counted.
    assert.deepEqual(status.perHour, { [FUEL]: 20 });
    assert.deepEqual(status.bay, { [FUEL]: 900 });
    assert.equal(status.expiresAtMs, START + 45 * HOUR);
    assert.deepEqual(fuel.load(9, 1, 300), { success: true });
    assert.deepEqual(moved, [[1, 9, 172, 300]], "into the structure's fuel bay, flag 172");
    // An empty bay: the lowest block type of the group.
    items["9:172"] = [];
    assert.deepEqual(fuel.status(9).perHour, { [FUEL_B]: 20 });
    assert.equal(fuel.status(0), null);
  } finally {
    Module._load = realLoad;
  }
  // An older eve.js without the pieces: no fuel info.
  assert.equal(buildFuel({ engine: { itemStore: {} } }), null);
});

// ---- deliveries: loading, supply, reinforced, lost ----

const TYPES = {
  [FUEL]: { volume: 1, groupID: 1136, categoryID: 4, name: "Helium Fuel Block" },
  [FUEL_B]: { volume: 1, groupID: 1136, categoryID: 4, name: "Oxygen Fuel Block" },
  1230: { volume: 0.1, groupID: 462, categoryID: 25, name: "Veldspar" },
};
const SMALL = 1002;
const HAULER = {
  memberID: 2, name: "Hauler", career: "industrialist", sub: "hauler", docked: true, homeStationID: HQ, activeHullID: null, skills: {},
  hulls: [{ hullID: "h-small", typeID: SMALL, itemID: 9001 }],
};

function holdProfile() {
  return createHoldProfile({
    buildShipResourceState: () => ({ cargoCapacity: 100, attributes: {} }),
    holdDefinitions: [],
    requiredSkillsOf: () => [],
    typeOf: () => ({ capacity: 100 }),
    log: { warn() {}, info() {} },
  });
}

const stack = (itemID, typeID, quantity, extra = {}) => ({ itemID, typeID, quantity, flagID: ASSETS, singleton: 0, categoryID: 4, ...extra });

// HQ, the Saisio hub and the structure: offices with contents, a fuel bay, the haul engine.
function deliveryWorld({ members = [HAULER], contents = {}, status = {}, structureExtra = {}, withHub = true } = {}) {
  const w = centersWorld(structureExtra);
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["mining"] }));
  const clock = { t: START };
  const repo = memRepo();
  const bay = { status: { expiresAtMs: null, perHour: { [FUEL]: 1 }, bay: { [FUEL]: 720 }, ...status }, loads: [], fail: false };
  const offices = [
    { stationID: HQ, officeID: HQ_OFFICE, officeFolderID: 501, itemID: 502 },
    ...(withHub ? [{ stationID: HUB, officeID: HUB_OFFICE, officeFolderID: 601, itemID: 602 }] : []),
    { stationID: STRUCT, officeID: STRUCT_OFFICE, officeFolderID: 701, itemID: 702 },
  ];
  w.state.offices = offices;
  const where = { [HQ_OFFICE]: [], [HUB_OFFICE]: [], [STRUCT_OFFICE]: [], ...contents };
  const everything = () => Object.values(where).flat();
  const system = { [HQ]: 1, [HUB]: 2, [STRUCT]: 2 };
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
      const office = w.state.offices.find((entry) => entry.officeID === officeID);
      return office ? { officeID, stationID: office.stationID, solarSystemID: system[office.stationID] } : null;
    },
    divisionFlag: () => INDUSTRY,
    typeOf: (typeID) => TYPES[typeID] || { volume: 1 },
    jumps: (from, to) => Math.abs(from - to),
    systemOf: (stationID) => system[stationID] || 0,
    hullsAt: (member) => member.hulls,
    stationName: (id) => `station ${id}`,
    repo,
    table: "t",
    now: () => clock.t,
    log: { warn() {} },
  });
  const corpStock = createCorpStock({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: CEO }),
    getCorporationOffices: () => w.state.offices,
    listContainerItems: (ownerID, locationID) => where[locationID] || [],
    getBlueprintState: () => null,
    kindOf: (item) => kindOf({ ...(TYPES[item.typeID] || {}), singleton: item.singleton }),
    openDeliveries: (corpID) => hauls.open(corpID),
    log: { warn() {} },
  });
  const fuel = createStructureFuel({
    fuel: {
      status: () => JSON.parse(JSON.stringify(bay.status)),
      load: (structureID, itemID, quantity) => {
        if (bay.fail) return { success: false, errorMsg: "BAY_FULL" };
        bay.loads.push([structureID, itemID, quantity]);
        const item = everything().find((entry) => entry.itemID === itemID);
        item.quantity -= quantity;
        bay.status.bay[FUEL] = (bay.status.bay[FUEL] || 0) + quantity;
        return { success: true };
      },
    },
    centers: w.centers,
    now: () => clock.t,
    log: { warn() {} },
  });
  const deliveries = createPlannerDeliveries({
    corpStock, centerHauls: hauls, repo, table: "t", now: () => clock.t, log: { warn() {} },
    centers: w.centers, fuel, industryFlag: () => INDUSTRY,
  });
  return { ...w, clock, repo, bay, where, hauls, corpStock, deliveries, fuel };
}
const openOf = (d) => d.hauls.open(CORP).sort((a, b) => a.deliveryID.localeCompare(b.deliveryID));

test("fuel: a bay below 30 days is loaded from the office's Industry division, once per refresh", () => {
  const d = deliveryWorld({ status: { bay: { [FUEL]: 600 } }, contents: { [STRUCT_OFFICE]: [stack(10, FUEL, 100, { flagID: INDUSTRY }), stack(11, FUEL, 500, { flagID: ASSETS })] } });
  d.deliveries.sync(CORP);
  // 30 days at 1 an hour is 720; the bay holds 600, so 120 are short: all 100 of the Industry stack go in, the Assets stack is not touched.
  assert.deepEqual(d.bay.loads, [[STRUCT, 10, 100]]);
  assert.equal(d.where[STRUCT_OFFICE][0].quantity, 0);
  assert.equal(d.where[STRUCT_OFFICE][1].quantity, 500);
  d.deliveries.sync(CORP);
  assert.equal(d.bay.loads.length, 1, "nothing left in the Industry division to load");
});

test("fuel: a full-enough bay is not loaded; a refused load does not stop the pass; only unclaimed stock loads", () => {
  const full = deliveryWorld({ contents: { [STRUCT_OFFICE]: [stack(10, FUEL, 300, { flagID: INDUSTRY })] } });
  full.deliveries.sync(CORP);
  assert.deepEqual(full.bay.loads, [], "720 of 720");
  const refused = deliveryWorld({ status: { bay: { [FUEL]: 100 } }, contents: { [STRUCT_OFFICE]: [stack(10, FUEL, 300, { flagID: INDUSTRY })] } });
  refused.bay.fail = true;
  assert.doesNotThrow(() => refused.deliveries.sync(CORP));
  assert.equal(refused.where[STRUCT_OFFICE][0].quantity, 300);
  // A stack an open delivery has claimed is not loaded.
  const claimed = deliveryWorld({ status: { bay: { [FUEL]: 100 } }, contents: { [STRUCT_OFFICE]: [stack(10, FUEL, 300, { flagID: INDUSTRY })] } });
  assert.equal(claimed.hauls.create(CORP, { kind: "items", priority: "normal", fromOfficeID: STRUCT_OFFICE, toOfficeID: HQ_OFFICE, lines: [{ itemID: 10, typeID: FUEL, quantity: 300 }] }).success, true);
  claimed.deliveries.sync(CORP);
  assert.deepEqual(claimed.bay.loads, []);
});

test("fuel: the structure office keeps its target in the Industry division and is not emptied back to the HQ", () => {
  // Target: seven days (168) plus what the bay lacks of 30 days (0).
  const d = deliveryWorld({ contents: { [STRUCT_OFFICE]: [stack(10, FUEL, 168, { flagID: INDUSTRY }), stack(11, FUEL, 300, { flagID: INDUSTRY })] } });
  d.deliveries.sync(CORP);
  assert.deepEqual(d.bay.loads, []);
  const claimedBy = openOf(d).flatMap((delivery) => delivery.lines.map((line) => [delivery.fromOfficeID, line.itemID, line.quantity]));
  // Only what is above the target (stack 11 and the rest) may leave; the first 168 stay.
  for (const [from, itemID, quantity] of claimedBy) if (from === STRUCT_OFFICE) assert.ok(itemID === 11 || quantity <= 0, `item ${itemID}`);
  assert.equal(claimedBy.filter(([, itemID]) => itemID === 10).length, 0);
});

test("fuel supply: a short structure office gets a normal full-load delivery of blocks from the HQ, into its Industry division, one at a time", () => {
  const d = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 500), stack(2, 1230, 10, { categoryID: 25 })] } });
  d.deliveries.sync(CORP);
  const [delivery, ...more] = openOf(d);
  assert.equal(more.length, 0);
  assert.deepEqual([delivery.kind, delivery.priority, delivery.fromOfficeID, delivery.toOfficeID, delivery.division], ["items", "normal", HQ_OFFICE, STRUCT_OFFICE, "industry"]);
  assert.equal(delivery.reason, `fuel: blocks for ${NAME}`);
  // 100 m3 of cargo take 100 blocks of 1 m3: a full load, short of the 168 target.
  assert.deepEqual(delivery.lines, [{ itemID: 1, typeID: FUEL, quantity: 100 }]);
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).length, 1, "one open fuel delivery per office");
});

test("fuel supply: less than a full load waits until it has been short for 48 hours, or the structure has under 7 days", () => {
  const d = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)], [STRUCT_OFFICE]: [stack(10, FUEL, 120, { flagID: INDUSTRY })] } });
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).length, 0, "48 short of 168: no full load yet");
  d.clock.t += STACK_WAIT_MS;
  d.deliveries.sync(CORP);
  assert.deepEqual(openOf(d).map((delivery) => delivery.lines), [[{ itemID: 1, typeID: FUEL, quantity: 48 }]], "the whole shortfall after 48 hours");
  const soon = deliveryWorld({ status: { bay: { [FUEL]: 24 } }, contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)], [STRUCT_OFFICE]: [stack(10, FUEL, 168, { flagID: INDUSTRY })] } });
  soon.deliveries.sync(CORP);
  // One day of fuel left: 696 short of the bay; the Hauler brings a load at once.
  assert.equal(openOf(soon).length, 1);
});

test("fuel supply: from the office with the most spare, the HQ on a tie; another structure's target is not spare", () => {
  const d = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 150)], [HUB_OFFICE]: [stack(2, FUEL, 150)] } });
  d.deliveries.sync(CORP);
  assert.equal(openOf(d)[0].fromOfficeID, HQ_OFFICE);
  const hubFirst = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 150)], [HUB_OFFICE]: [stack(2, FUEL, 200)] } });
  hubFirst.deliveries.sync(CORP);
  assert.equal(openOf(hubFirst)[0].fromOfficeID, HUB_OFFICE);
});

test("fuel supply: no Hauler, no delivery; no fuel info, nothing changes", () => {
  const none = deliveryWorld({ members: [], contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  none.deliveries.sync(CORP);
  assert.equal(openOf(none).length, 0);
  // The same world without a fuel dep: the HQ's blocks are plain leftovers, nothing is kept or loaded.
  const w = deliveryWorld({ contents: { [STRUCT_OFFICE]: [stack(10, FUEL, 300, { flagID: INDUSTRY })] } });
  const off = createPlannerDeliveries({ corpStock: w.corpStock, centerHauls: w.hauls, repo: w.repo, table: "t", now: () => w.clock.t, log: { warn() {} }, centers: w.centers });
  off.sync(CORP);
  assert.deepEqual(w.bay.loads, []);
  assert.deepEqual(off.fuelView(CORP), { structures: [], needs: [] });
  assert.deepEqual(off.fuelNotices(CORP), []);
});

test("fuelView: what the plan must build is the target less what the office holds, is on its way, or is free elsewhere", () => {
  const empty = deliveryWorld();
  assert.deepEqual(empty.deliveries.fuelView(CORP).needs, [{ typeID: FUEL, quantity: 168 }]);
  const held = deliveryWorld({ contents: { [STRUCT_OFFICE]: [stack(10, FUEL, 100, { flagID: INDUSTRY })], [HUB_OFFICE]: [stack(2, FUEL, 20)] } });
  assert.deepEqual(held.deliveries.fuelView(CORP).needs, [{ typeID: FUEL, quantity: 168 - 100 - 20 }]);
  const flying = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  flying.deliveries.sync(CORP);
  assert.deepEqual(flying.deliveries.fuelView(CORP).needs, [{ typeID: FUEL, quantity: 68 }], "100 are on the way; the HQ's own stock counts in the plan, not here");
  const bayShort = deliveryWorld({ status: { bay: { [FUEL]: 120 } } });
  assert.deepEqual(bayShort.deliveries.fuelView(CORP).needs, [{ typeID: FUEL, quantity: 168 + 600 }]);
  const view = bayShort.deliveries.fuelView(CORP);
  assert.equal(view.structures[0].daysLeft, 5);
  const noUse = deliveryWorld({ status: { perHour: {}, bay: {}, expiresAtMs: START + 3 * DAY } });
  assert.deepEqual(noUse.deliveries.fuelView(CORP), { structures: noUse.fuel.structures(CORP), needs: [] });
});

// ---- reinforced and lost: deliveries ----

test("reinforced: no new delivery goes there (fuel included), the ones not yet taken are cancelled, the ones flying land", () => {
  const d = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 500), stack(3, 1230, 2000, { categoryID: 25 })], [HUB_OFFICE]: [stack(4, FUEL, 120)] } });
  d.deliveries.sync(CORP);
  const first = openOf(d);
  assert.equal(first.filter((delivery) => delivery.toOfficeID === STRUCT_OFFICE).length, 1, "a fuel delivery is open");
  // One flies already (assigned to the Hauler), another waits.
  d.hauls.tick(CORP);
  const flying = openOf(d).filter((delivery) => delivery.stage !== "waiting");
  assert.equal(flying.length, 1);
  assert.equal(d.hauls.create(CORP, { kind: "items", priority: "normal", fromOfficeID: HUB_OFFICE, toOfficeID: STRUCT_OFFICE, lines: [{ itemID: 4, typeID: FUEL, quantity: 20 }] }).success, true);
  d.set({ state: 111 });
  d.deliveries.sync(CORP);
  const after = openOf(d).filter((delivery) => delivery.toOfficeID === STRUCT_OFFICE);
  assert.deepEqual(after.map((delivery) => delivery.deliveryID), flying.map((delivery) => delivery.deliveryID), "the waiting one is cancelled, the flying one stays");
  d.clock.t += 5 * STACK_WAIT_MS;
  d.deliveries.sync(CORP);
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).filter((delivery) => delivery.toOfficeID === STRUCT_OFFICE && !flying.some((one) => one.deliveryID === delivery.deliveryID)).length, 0, "no new haul to it");
  // Back to 110: hauls to it are made again.
  d.set({ state: 110 });
  d.where[HQ_OFFICE].push(stack(5, FUEL, 400));
  for (const delivery of openOf(d)) d.hauls.cancel(CORP, delivery.deliveryID);
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).filter((delivery) => delivery.toOfficeID === STRUCT_OFFICE).length, 1);
});

test("reinforced: the HQ itself is never held back from deliveries", () => {
  const d = deliveryWorld({ structureExtra: { state: 112 }, contents: { [HUB_OFFICE]: [stack(3, 1230, 2000, { categoryID: 25 })] } });
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).filter((delivery) => delivery.toOfficeID === HQ_OFFICE).length, 1);
});

test("lost: a delivery whose office is gone is cancelled unless it is unloading", () => {
  const d = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).length, 1);
  assert.equal(d.hauls.create(CORP, { kind: "items", priority: "normal", fromOfficeID: HQ_OFFICE, toOfficeID: STRUCT_OFFICE, lines: [{ itemID: 1, typeID: FUEL, quantity: 5 }] }).success, true);
  // The structure is destroyed: eve.js removes its offices.
  d.set({ destroyedAt: "2026-11-12T10:00:00Z", state: 112 });
  d.state.offices = d.state.offices.filter((office) => office.stationID !== STRUCT);
  d.deliveries.sync(CORP);
  assert.deepEqual(openOf(d), [], "every open delivery to it is cancelled");
  // One already unloading cannot be cancelled and stays.
  const u = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  const made = u.hauls.create(CORP, { kind: "items", priority: "normal", fromOfficeID: HQ_OFFICE, toOfficeID: STRUCT_OFFICE, lines: [{ itemID: 1, typeID: FUEL, quantity: 5 }] }).data;
  u.repo.write("t", `/deliveries/${CORP}/${made.deliveryID}`, { ...made, stage: "unloading", moved: { 1: true } });
  u.set({ destroyedAt: "2026-11-12T10:00:00Z" });
  u.state.offices = u.state.offices.filter((office) => office.stationID !== STRUCT);
  u.deliveries.sync(CORP);
  assert.equal(openOf(u).length, 1);
});

// ---- the forecast and the CENTER_FUEL_LOW notice ----

const low = (extra = {}) => ({ status: { bay: { [FUEL]: 72 }, ...extra } }); // 3 days at 1 an hour

test("notice: under 7 days with no Hauler is stuck, and it names the days and what is stuck", () => {
  const d = deliveryWorld({ members: [], ...low(), contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  const [notice] = d.deliveries.fuelNotices(CORP, { blocked: false });
  assert.equal(notice.code, "CENTER_FUEL_LOW");
  assert.equal(notice.typeID, STRUCT);
  assert.equal(`${notice.name} ${notice.reason}`, `${NAME} runs out of fuel in 3 days. The corp has no Hauler pilot with a hull to bring the 500 fuel blocks held at other offices.`);
});

test("notice: not given while the refuel works (a fresh delivery on its way, stock in the office, blocks being built)", () => {
  const onTheWay = deliveryWorld({ ...low(), contents: { [HQ_OFFICE]: [stack(1, FUEL, 5000)] } });
  onTheWay.deliveries.sync(CORP);
  assert.equal(openOf(onTheWay).length, 1);
  assert.deepEqual(onTheWay.deliveries.fuelNotices(CORP, { blocked: false }), [], "a delivery has been made and is fresh: 72 + 100 blocks hold over 7 days");
  const stocked = deliveryWorld({ ...low(), contents: { [STRUCT_OFFICE]: [stack(10, FUEL, 200, { flagID: INDUSTRY })] } });
  assert.deepEqual(stocked.deliveries.fuelNotices(CORP, { blocked: false }), [], "the office holds it; the bay is loaded next refresh");
  const building = deliveryWorld({ ...low() });
  assert.deepEqual(building.deliveries.fuelNotices(CORP, { blocked: false }), [], "no stock anywhere but a batch can build them");
  const plenty = deliveryWorld({ status: { bay: { [FUEL]: 300 } } });
  assert.deepEqual(plenty.deliveries.fuelNotices(CORP, { blocked: true, reason: "x" }), [], "12 days left");
});

test("notice: no stock anywhere and no batch able to build the blocks", () => {
  const d = deliveryWorld({ ...low() });
  const [notice] = d.deliveries.fuelNotices(CORP, { blocked: true, reason: "the corp owns no blueprint for Helium Fuel Block" });
  assert.equal(notice.reason, "runs out of fuel in 3 days. There are no fuel blocks anywhere and none can be built: the corp owns no blueprint for Helium Fuel Block.");
});

test("notice: a delivery that waited over 48 hours for a Hauler is stuck", () => {
  const d = deliveryWorld({ ...low(), contents: { [HQ_OFFICE]: [stack(1, FUEL, 5000)] } });
  d.deliveries.sync(CORP);
  d.clock.t += 50 * HOUR;
  const [notice] = d.deliveries.fuelNotices(CORP, { blocked: false });
  assert.equal(notice.reason, "runs out of fuel in 3 days. A fuel delivery has waited 50 hours for a Hauler.");
  d.hauls.tick(CORP);
  // A Hauler took it: the notice stays (no new mail) until the structure has 7 days again.
  const [kept] = d.deliveries.fuelNotices(CORP, { blocked: false });
  assert.equal(kept.reason, "runs out of fuel in 3 days. The refuel is under way.");
  d.bay.status.bay[FUEL] = 168;
  d.fuel.invalidate(CORP);
  assert.deepEqual(d.deliveries.fuelNotices(CORP, { blocked: false }), [], "7 days: cleared");
  d.bay.status.bay[FUEL] = 72;
  d.fuel.invalidate(CORP);
  assert.deepEqual(d.deliveries.fuelNotices(CORP, { blocked: false }), [], "a new episode needs the refuel stuck again");
});

test("lost: a structure being unanchored keeps its office, but deliveries to it are cancelled and no new one goes there", () => {
  const d = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)], [STRUCT_OFFICE]: [stack(10, 1230, 2000, { categoryID: 25 })] } });
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).filter((delivery) => delivery.toOfficeID === STRUCT_OFFICE).length, 1);
  d.set({ unanchoring: true });
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).filter((delivery) => delivery.toOfficeID === STRUCT_OFFICE).length, 0, "cancelled, none made again");
  d.clock.t += 5 * STACK_WAIT_MS;
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).filter((delivery) => delivery.toOfficeID === STRUCT_OFFICE).length, 0);
});

test("notice: blocks at other offices with a Hauler but no delivery open", () => {
  const d = deliveryWorld({ ...low(), contents: { [HUB_OFFICE]: [stack(2, FUEL, 30)] } });
  const [notice] = d.deliveries.fuelNotices(CORP, { blocked: false });
  assert.equal(notice.reason, "runs out of fuel in 3 days. 30 fuel blocks sit at other offices but no delivery is open for them.");
});

test("notice: a reinforced structure's refuel is paused, and says so", () => {
  const d = deliveryWorld({ ...low(), structureExtra: { state: 111 }, contents: { [HQ_OFFICE]: [stack(1, FUEL, 5000)] } });
  d.deliveries.sync(CORP);
  assert.equal(openOf(d).length, 0);
  const [notice] = d.deliveries.fuelNotices(CORP, { blocked: false });
  assert.equal(notice.reason, "runs out of fuel in 3 days. Deliveries to it are paused while it is reinforced.");
});

test("notice: under a day reads as such; 7 days or more gives none", () => {
  const d = deliveryWorld({ members: [], status: { bay: { [FUEL]: 10 } }, contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  assert.match(d.deliveries.fuelNotices(CORP, null)[0].reason, /^runs out of fuel in less than a day\./);
  const day = deliveryWorld({ members: [], status: { bay: { [FUEL]: 24 } }, contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  assert.match(day.deliveries.fuelNotices(CORP, null)[0].reason, /^runs out of fuel in 1 day\./);
  const week = deliveryWorld({ members: [], status: { bay: { [FUEL]: 168 } } });
  assert.equal(week.fuel.structures(CORP)[0].daysLeft, 7);
  assert.deepEqual(week.deliveries.fuelNotices(CORP, { blocked: true }), [], "exactly 7 days clears it");
});

// ---- the planner: plans, notice mailed once, cleared ----

// The planner tests' item world, smaller: 500 is built from blueprint 1500 (100 Trit, 50 Pye); no blueprint makes 710.
const PLAN_TYPE = 500;
const NAMES = { 34: "Trit", 35: "Pye", 500: "Hull Plate", 710: "Odd Block" };
const staticData = Object.freeze({
  getBlueprintForProduct: (typeID) => (typeID === PLAN_TYPE ? {
    blueprintTypeID: 1500,
    activities: { manufacturing: { time: 100, materials: [{ typeID: 34, quantity: 100 }, { typeID: 35, quantity: 50 }], products: [{ typeID, quantity: 1 }], skills: [{ typeID: 3380, level: 1 }] } },
  } : null),
  getType: (typeID) => (NAMES[typeID] ? { typeID, name: NAMES[typeID], groupID: 1, categoryID: 1 } : null),
  isMineral: (typeID) => [34, 35].includes(typeID),
  isInventedBlueprint: () => false,
  outOfScopeReason: () => null,
});

test("planner: fuel blocks are planned like ammo, the notice is mailed once and clears at 7 days or more", () => {
  const state = { needs: [{ typeID: PLAN_TYPE, quantity: 6 }], notices: [], mails: [], builds: [], blueprints: [{ itemID: 2, typeID: 1500, isCopy: false, runs: -1 }] };
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: () => ({ items: { 34: 1000, 35: 1000 }, blueprints: state.blueprints.map((entry) => ({ ...entry })), stationID: 1, note: null }) },
    staticData,
    readMembers: () => [{ memberID: 1, name: "Ind", career: "industrialist", skills: { 3380: 5 } }],
    getCorporationRecord: () => ({ corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: 1 }),
    sendMail: (mail) => { state.mails.push(mail); return { success: true }; },
    deliveries: {
      begin: () => ({ off: "no deliveries here" }),
      sync: () => null,
      fuelView: () => ({ structures: [{ stationID: 77, daysLeft: 3.5, name: NAME }], needs: state.needs }),
      fuelNotices: (corpID, build) => { state.builds.push(build); return state.notices; },
    },
    repo: memRepo(),
    now: () => START,
    refreshMs: 60_000,
  });
  let plans = planning.refresh(CORP);
  assert.deepEqual(plans.fuel.map((row) => [row.typeID, row.target, row.name]), [[PLAN_TYPE, 6, plans.fuel[0].name]]);
  assert.ok(JSON.stringify(plans.jobs).includes("Fuel"), "the batches are listed under Fuel blocks");
  assert.equal(state.mails.length, 0);
  state.notices = [{ code: "CENTER_FUEL_LOW", typeID: 77, name: NAME, reason: "runs out of fuel in 3 days. No Hauler.", sentence: true }];
  plans = planning.refresh(CORP);
  assert.equal(plans.ceoBlockers.filter((entry) => entry.code === "CENTER_FUEL_LOW").length, 1);
  assert.equal(state.mails.length, 1);
  assert.match(state.mails[0].body, /Acme - Raitaru runs out of fuel in 3 days\. No Hauler\./);
  assert.doesNotMatch(state.mails[0].body, /Acme - Raitaru: /, "a sentence, not name: reason");
  planning.refresh(CORP);
  assert.equal(state.mails.length, 1, "once");
  state.notices = [];
  assert.equal(planning.refresh(CORP).ceoBlockers.filter((entry) => entry.code === "CENTER_FUEL_LOW").length, 0, "cleared");
  state.notices = [{ code: "CENTER_FUEL_LOW", typeID: 77, name: NAME, reason: "runs out of fuel in 2 days. No Hauler.", sentence: true }];
  planning.refresh(CORP);
  assert.equal(state.mails.length, 2, "again for the next episode");
  // The planner passes whether it can build the blocks.
  assert.deepEqual(state.builds[0], { blocked: false, reason: null });
  state.blueprints = []; // the corp owns no blueprint for the blocks
  planning.refresh(CORP);
  const last = state.builds[state.builds.length - 1];
  assert.equal(last.blocked, true);
  assert.match(last.reason, /blueprint|Hull Plate/i);
});

test("planner: a structure center's days of fuel ride on its card; the S3 structure notices are blockers", () => {
  const w = centersWorld({ state: 111 });
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["mining"] }));
  const state = { mails: [] };
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: HQ, note: null }) },
    staticData,
    readMembers: () => [],
    getCorporationRecord: () => ({ corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: HQ }),
    sendMail: (mail) => { state.mails.push(mail); return { success: true }; },
    deliveries: {
      begin: () => ({ off: "x" }), sync: () => null,
      fuelView: () => ({ structures: [{ stationID: STRUCT, daysLeft: 12.5 }], needs: [] }), fuelNotices: () => [],
    },
    centers: w.centers,
    repo: memRepo(),
    now: () => START,
    refreshMs: 60_000,
  });
  const plans = planning.refresh(CORP);
  assert.equal(plans.centers.list.find((center) => center.stationID === STRUCT).fuel.daysLeft, 12.5);
  assert.equal(plans.centers.list.find((center) => center.isHQ).fuel, undefined);
  assert.deepEqual(plans.ceoBlockers.map((entry) => entry.code), ["CENTER_STRUCTURE_REINFORCED"]);
  assert.match(state.mails[0].body, /Acme - Raitaru is under attack \(reinforced\)\. Its pilots dock at Jita IV - Moon 4 until it is safe\./);
  w.set({ state: 110 });
  assert.deepEqual(planning.refresh(CORP).ceoBlockers, []);
  w.set({ destroyedAt: "2026-11-12T10:00:00Z", state: 112 });
  w.state.offices = w.state.offices.filter((office) => office.stationID !== STRUCT);
  planning.refresh(CORP);
  assert.match(state.mails[1].body, /Acme - Raitaru was destroyed\. Its goods are in asset safety \(you can deliver them after 5 days; eve\.js moves them after 20\)\./);
});

// ---- everything unchanged without structures ----

test("without structures nothing changes: no S3 flags, no fuel, no extra blockers", () => {
  const w = centersWorld();
  w.centers.set(w.ceo({ stationID: HUB, roles: ["mining"] }));
  const view = w.centers.of(CORP).centers;
  for (const center of view) {
    assert.equal(center.reinforced, undefined);
    assert.equal(center.structureLoss, undefined);
  }
  assert.deepEqual(w.centers.structureBlockers(CORP), []);
  const fuel = createStructureFuel({ fuel: { status: () => ({ perHour: { [FUEL]: 1 }, bay: {} }) }, centers: w.centers, now: () => START });
  assert.deepEqual(fuel.structures(CORP), []);
});

test("fuel supply: the delivery records the days of fuel the structure had left", () => {
  const plenty = deliveryWorld({ contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  plenty.deliveries.sync(CORP);
  assert.equal(openOf(plenty)[0].daysLeft, 30, "720 blocks at 1 an hour");
  const soon = deliveryWorld({ status: { bay: { [FUEL]: 24 } }, contents: { [HQ_OFFICE]: [stack(1, FUEL, 500)] } });
  soon.deliveries.sync(CORP);
  assert.equal(openOf(soon)[0].daysLeft, 1);
});
