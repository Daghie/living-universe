"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOperationCenters, shownSecurity, ROLES, DEFAULT_FLOORS } = require("../src/_secondary/playerCorporations/centers/operationCenters");

const CORP = 98000001;
const HQ = 60000001;
const SAISIO = 60000002;
const FAR = 60000003;
const NEAR = 60000004;
const STATIONS = {
  [HQ]: { stationID: HQ, stationName: "Jita IV - Moon 4", solarSystemID: 1 },
  [SAISIO]: { stationID: SAISIO, stationName: "Saisio VII - Moon 1", solarSystemID: 2 },
  [FAR]: { stationID: FAR, stationName: "Far Away I", solarSystemID: 3 },
  [NEAR]: { stationID: NEAR, stationName: "Near Place II", solarSystemID: 4 },
};
const SYSTEMS = {
  1: { solarSystemID: 1, solarSystemName: "Jita", security: 0.9459 },
  2: { solarSystemID: 2, solarSystemName: "Saisio", security: 0.4499 },
  3: { solarSystemID: 3, solarSystemName: "Far", security: 0.04 },
  4: { solarSystemID: 4, solarSystemName: "Near", security: -0.2 },
};
// Jumps between system ids: 1-2 is 2, 1-4 is 2, 2-4 is 1, 3 is unreachable.
const DIST = { "1:2": 2, "1:4": 2, "2:4": 1, "1:1": 0 };
const jumps = (a, b) => (a === b ? 0 : DIST[`${a}:${b}`] ?? DIST[`${b}:${a}`] ?? NaN);

function setup(overrides = {}) {
  const state = {
    rows: {},
    hq: HQ,
    offices: [{ officeID: 1, stationID: HQ, impounded: false }, { officeID: 2, stationID: SAISIO, impounded: false }],
    readFails: false,
    writeFails: false,
  };
  const repo = {
    read: (t, p) => {
      if (state.readFails) throw new Error("store busy");
      return { success: true, data: state.rows[p] };
    },
    write: (t, p, v) => {
      if (state.writeFails) return { success: false };
      state.rows[p] = JSON.parse(JSON.stringify(v));
      return { success: true };
    },
  };
  const build = () => createOperationCenters({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: state.hq, ceoID: 1 } : null),
    getCorporationOffices: () => state.offices,
    getStationByID: (id) => STATIONS[id] || null,
    getSolarSystem: (id) => SYSTEMS[id] || null,
    jumps,
    repo,
    ...overrides,
  });
  return { state, build, centers: build() };
}
const ceo = (extra) => ({ corporationID: CORP, characterID: 1, ...extra });

test("requires its lookups", () => {
  for (const key of ["getCorporationRecord", "getCorporationOffices", "getStationByID", "getSolarSystem"]) {
    const deps = { getCorporationRecord() {}, getCorporationOffices() {}, getStationByID() {}, getSolarSystem() {} };
    delete deps[key];
    assert.throws(() => createOperationCenters(deps), TypeError);
  }
});

test("no record: the HQ is a center with all roles, radius 1 and default floors", () => {
  const { centers } = setup();
  const view = centers.of(CORP);
  assert.equal(view.hqStationID, HQ);
  assert.equal(view.centers.length, 1);
  const hq = view.centers[0];
  assert.deepEqual([hq.key, hq.isHQ, hq.stationName, hq.systemName, hq.security], ["hq", true, "Jita IV - Moon 4", "Jita", 0.9]);
  assert.deepEqual(hq.roles, ROLES);
  assert.deepEqual([hq.radius, hq.guards, hq.decommissioned, hq.officeID, hq.lost], [1, 0, false, 1, false]);
  assert.deepEqual(view.floors, DEFAULT_FLOORS);
  view.floors.combat.frigate = 9;
  view.centers[0].roles.push("x");
  assert.equal(centers.of(CORP).floors.combat.frigate, 0.5, "copies, never the cache");
  assert.equal(centers.hq(CORP).stationID, HQ);
});

test("clamps a stored record on load", () => {
  const { state, centers } = setup();
  state.rows[`/centers/${CORP}`] = {
    centers: {
      hq: { roles: ["mining", "bogus", "trade"], radius: 9, guards: -1 },
      [SAISIO]: { roles: ["combat"], radius: 2, guards: 99, decommissioned: true },
      junk: { roles: ["mining"] },
    },
    floors: { combat: { frigate: 3.7, destroyer: 0.25, cruiser: -0.2 }, mining: { barge: "x" } },
  };
  const view = centers.of(CORP);
  const [hq, saisio] = view.centers;
  assert.deepEqual(hq.roles, ["mining", "trade"]);
  assert.deepEqual([hq.radius, hq.guards], [1, 0]);
  assert.deepEqual([saisio.roles, saisio.radius, saisio.guards, saisio.decommissioned], [["combat"], 2, 0, true]);
  assert.equal(view.centers.length, 2, "the junk key is dropped");
  assert.deepEqual([view.floors.combat.frigate, view.floors.combat.destroyer, view.floors.combat.cruiser], [0.5, 0.3, -0.2]);
  assert.equal(view.floors.mining.barge, 0.0);
});

test("who may set what", () => {
  const { centers } = setup();
  assert.equal(centers.set({ corporationID: CORP, characterID: 2, stationID: 0, radius: 2 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(centers.set({ corporationID: 5, characterID: 1, stationID: 0 }).errorMsg, "PLAYER_CORP_NOT_FOUND");
  assert.equal(centers.set(ceo({ stationID: FAR, roles: ["mining"] })).errorMsg, "PLAYER_CORP_CENTER_NO_OFFICE");
  assert.equal(centers.set(ceo({ stationID: 0, decommissioned: true })).errorMsg, "PLAYER_CORP_CENTER_HQ_STAYS");
  assert.equal(centers.removeCenter(ceo({ stationID: 0 })).errorMsg, "PLAYER_CORP_CENTER_HQ_STAYS");
  assert.equal(centers.setFloor({ corporationID: CORP, characterID: 2, kind: "combat", hullClass: "frigate", floor: 0 }).errorMsg, "PLAYER_CORP_NOT_CEO");
});

test("the HQ can be set without an office", () => {
  const { state, centers } = setup();
  state.offices = [];
  const result = centers.set(ceo({ stationID: 0, roles: ["mining"] }));
  assert.equal(result.success, true);
  assert.deepEqual(result.data.roles, ["mining"]);
  assert.equal(result.data.lost, true);
});

test("a center that lost its office can still be decommissioned", () => {
  const { state, centers } = setup();
  assert.equal(centers.set(ceo({ stationID: SAISIO, roles: ["mining"] })).success, true);
  state.offices = state.offices.filter((office) => office.stationID !== SAISIO);
  assert.equal(centers.blockers(CORP).length, 1);
  const result = centers.set(ceo({ stationID: SAISIO, decommissioned: true }));
  assert.equal(result.success, true);
  assert.equal(result.data.lost, true);
  assert.equal(centers.blockers(CORP).length, 0, "a decommissioned center raises no blocker");
});

test("set is kept, a field left out keeps its value, strings are accepted", () => {
  const { state, build, centers } = setup();
  const first = centers.set(ceo({ stationID: SAISIO, roles: ["mining", "combat"], radius: "2", guards: "3" }));
  assert.equal(first.success, true);
  assert.deepEqual([first.data.roles, first.data.radius, first.data.guards, first.data.officeID], [["mining", "combat"], 2, 3, 2]);
  centers.set(ceo({ stationID: SAISIO, radius: 4 }));
  const saisio = centers.of(CORP).centers.find((c) => c.stationID === SAISIO);
  assert.deepEqual([saisio.roles, saisio.radius, saisio.guards], [["mining", "combat"], 4, 3]);
  assert.equal(centers.of(CORP).centers[0].isHQ, true, "HQ first");
  assert.equal(build().of(CORP).centers.length, 2, "survives a restart");
  assert.ok(state.rows[`/centers/${CORP}`].updatedAtMs > 0);
  assert.equal(centers.set(ceo({ stationID: SAISIO, radius: "1.5" })).errorMsg, "PLAYER_CORP_CENTER_RADIUS_INVALID");
  assert.equal(centers.set(ceo({ stationID: SAISIO, radius: 6 })).errorMsg, "PLAYER_CORP_CENTER_RADIUS_INVALID");
  assert.equal(centers.set(ceo({ stationID: SAISIO, radius: "" })).errorMsg, "PLAYER_CORP_CENTER_RADIUS_INVALID");
  assert.equal(centers.set(ceo({ stationID: SAISIO, guards: 21 })).errorMsg, "PLAYER_CORP_CENTER_GUARDS_INVALID");
  assert.equal(centers.set(ceo({ stationID: SAISIO, roles: ["mining", "nope"] })).errorMsg, "PLAYER_CORP_CENTER_ROLE_INVALID");
  assert.equal(centers.set(ceo({ stationID: SAISIO, roles: "mining" })).errorMsg, "PLAYER_CORP_CENTER_ROLE_INVALID");
  assert.equal(centers.of(CORP).centers.find((c) => c.stationID === SAISIO).radius, 4, "a refusal changes nothing");
});

test("floors: one decimal from -1 to 1, kept", () => {
  const { centers } = setup();
  assert.deepEqual(centers.setFloor({ corporationID: CORP, characterID: 1, kind: "combat", hullClass: "battleship", floor: "0.3" }).data, { kind: "combat", hullClass: "battleship", floor: 0.3 });
  assert.equal(centers.of(CORP).floors.combat.battleship, 0.3);
  assert.equal(centers.of(CORP).floors.combat.frigate, 0.5);
  const bad = (floor) => centers.setFloor({ corporationID: CORP, characterID: 1, kind: "mining", hullClass: "barge", floor }).errorMsg;
  assert.equal(bad(0.25), "PLAYER_CORP_FLOOR_INVALID");
  assert.equal(bad(1.1), "PLAYER_CORP_FLOOR_INVALID");
  assert.equal(bad(""), "PLAYER_CORP_FLOOR_INVALID");
  assert.equal(centers.setFloor({ corporationID: CORP, characterID: 1, kind: "mining", hullClass: "frigate", floor: 0 }).errorMsg, "PLAYER_CORP_FLOOR_CLASS_INVALID");
  assert.equal(centers.setFloor({ corporationID: CORP, characterID: 1, kind: "trade", hullClass: "barge", floor: 0 }).errorMsg, "PLAYER_CORP_FLOOR_CLASS_INVALID");
});

test("a lost office: listed as lost, out of centersFor, one blocker; back again clears it", () => {
  const { state, centers } = setup();
  centers.set(ceo({ stationID: SAISIO, roles: ["mining", "combat"] }));
  assert.equal(centers.centersFor(CORP, "mining").length, 2);
  state.offices = [{ officeID: 1, stationID: HQ }, { officeID: 2, stationID: SAISIO, impounded: true }];
  const saisio = centers.of(CORP).centers.find((c) => c.stationID === SAISIO);
  assert.deepEqual([saisio.lost, saisio.officeID], [true, null]);
  assert.deepEqual(centers.centersFor(CORP, "mining").map((c) => c.stationID), [HQ]);
  assert.deepEqual(centers.blockers(CORP), [{
    code: "CENTER_NO_OFFICE", stationID: SAISIO, name: "Saisio VII - Moon 1",
    reason: "Mining base and combat staging center Saisio VII - Moon 1 has no corp office; it is skipped until the office is rented again.",
  }]);
  state.offices[1].impounded = false;
  assert.deepEqual(centers.blockers(CORP), []);
  assert.equal(centers.centersFor(CORP, "mining").length, 2);
  // a decommissioned or role-less center is neither listed for a role nor a blocker
  centers.set(ceo({ stationID: SAISIO, decommissioned: true }));
  assert.deepEqual(centers.centersFor(CORP, "mining").map((c) => c.stationID), [HQ]);
  state.offices = [{ officeID: 1, stationID: HQ }];
  assert.deepEqual(centers.blockers(CORP), []);
  assert.deepEqual(centers.centersFor(CORP, "trade").map((c) => c.stationID), [HQ]);
  assert.deepEqual(centers.centersFor(CORP, "nope"), []);
});

test("a center without roles is kept but serves no role", () => {
  const { centers } = setup();
  centers.set(ceo({ stationID: SAISIO, roles: [] }));
  assert.equal(centers.of(CORP).centers.length, 2);
  assert.equal(centers.centersFor(CORP, "mining").every((c) => c.stationID !== SAISIO), true);
});

test("the HQ moved onto a center: the entries are merged", () => {
  const { state, centers } = setup();
  centers.set(ceo({ stationID: 0, roles: ["mining"], radius: 1, guards: 2 }));
  centers.set(ceo({ stationID: SAISIO, roles: ["combat"], radius: 3, guards: 1 }));
  state.hq = SAISIO;
  const view = centers.of(CORP);
  assert.equal(view.centers.length, 1);
  const [hq] = view.centers;
  assert.deepEqual([hq.stationID, hq.isHQ, hq.roles, hq.radius, hq.guards], [SAISIO, true, ["mining", "combat"], 3, 2]);
  assert.equal(centers.hq(CORP).stationID, SAISIO);
  // the next write keeps the merge
  centers.set(ceo({ stationID: 0, guards: 5 }));
  assert.deepEqual(Object.keys(state.rows[`/centers/${CORP}`].centers), ["hq"]);
});

test("closestOffice: nearer non-center office wins, tie goes to the HQ, unreachable skipped", () => {
  const { state, centers } = setup();
  state.offices = [
    { officeID: 1, stationID: HQ }, { officeID: 2, stationID: SAISIO }, { officeID: 3, stationID: NEAR }, { officeID: 4, stationID: FAR },
  ];
  // from Saisio (system 2): its own office is 0 jumps
  assert.deepEqual(centers.closestOffice(CORP, 2), { stationID: SAISIO, officeID: 2, solarSystemID: 2, jumps: 0, isHQ: false });
  // from system 4 (Near): the Near office, not a center, is 0
  assert.equal(centers.closestOffice(CORP, 4).stationID, NEAR);
  // from a system 2 jumps from both HQ (1) and Near (4)... tie: system 5 is not in the table, so use two offices
  state.offices = [{ officeID: 1, stationID: HQ }, { officeID: 3, stationID: NEAR }];
  const tie = createOperationCenters({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => state.offices,
    getStationByID: (id) => STATIONS[id],
    getSolarSystem: (id) => SYSTEMS[id],
    jumps: () => 3,
  });
  assert.equal(tie.closestOffice(CORP, 99).stationID, HQ);
  // unreachable offices are skipped
  state.offices = [{ officeID: 1, stationID: HQ }, { officeID: 4, stationID: FAR }];
  assert.equal(centers.closestOffice(CORP, 2).stationID, HQ);
  state.offices = [{ officeID: 4, stationID: FAR }, { officeID: 2, stationID: SAISIO }];
  assert.equal(centers.closestOffice(CORP, 4).stationID, SAISIO);
  // none reachable: the HQ office if there is one
  state.offices = [{ officeID: 1, stationID: HQ }, { officeID: 4, stationID: FAR }];
  assert.deepEqual(centers.closestOffice(CORP, 3).stationID, FAR, "the same system is 0 jumps");
  assert.equal(centers.closestOffice(CORP, 4).stationID, HQ);
  // impounded and decommissioned offices are not offered
  state.offices = [{ officeID: 1, stationID: HQ }, { officeID: 2, stationID: SAISIO, impounded: true }];
  assert.equal(centers.closestOffice(CORP, 2).stationID, HQ);
  state.offices = [{ officeID: 1, stationID: HQ }, { officeID: 3, stationID: NEAR }];
  state.offices.push({ officeID: 2, stationID: SAISIO });
  centers.set(ceo({ stationID: SAISIO, roles: ["mining"], decommissioned: true }));
  assert.equal(centers.closestOffice(CORP, 2).stationID, NEAR, "Saisio is decommissioned, Near is 1 jump");
  state.offices = [];
  assert.equal(centers.closestOffice(CORP, 2), null);
});

test("options: one per active office, HQ first, with the shown security", () => {
  const { state, centers } = setup();
  state.offices = [
    { officeID: 4, stationID: FAR }, { officeID: 2, stationID: SAISIO }, { officeID: 1, stationID: HQ },
    { officeID: 5, stationID: NEAR, impounded: true },
  ];
  assert.deepEqual(centers.options(CORP), [
    { stationID: HQ, label: "HQ - Jita IV - Moon 4 (0.9)" },
    { stationID: FAR, label: "Far Away I (0.1)" },
    { stationID: SAISIO, label: "Saisio VII - Moon 1 (0.4)" },
  ]);
});

test("shownSecurity is the client's display rounding", () => {
  const table = [[0.04, 0.1], [0.05, 0.1], [0.449, 0.4], [0.45, 0.5], [0.0, 0.0], [-0.04, 0.0], [-0.05, -0.1], [1.0, 1.0]];
  for (const [raw, shown] of table) assert.equal(shownSecurity(raw), shown, String(raw));
  assert.ok(Number.isNaN(shownSecurity(NaN)));
  assert.equal(Object.is(shownSecurity(-0.04), -0), false);
});

test("an unreadable row: defaults are shown and set refuses to write over it", () => {
  const { state, centers } = setup();
  state.rows[`/centers/${CORP}`] = { centers: { hq: { roles: ["trade"], radius: 3 } } };
  state.readFails = true;
  assert.deepEqual(centers.of(CORP).centers[0].roles, ROLES);
  assert.equal(centers.set(ceo({ stationID: 0, guards: 2 })).errorMsg, "PLAYER_CORP_CENTER_NOT_SAVED");
  assert.equal(centers.setFloor({ corporationID: CORP, characterID: 1, kind: "combat", hullClass: "frigate", floor: 0 }).errorMsg, "PLAYER_CORP_CENTER_NOT_SAVED");
  assert.equal(state.rows[`/centers/${CORP}`].centers.hq.radius, 3);
  state.readFails = false;
  assert.deepEqual(centers.of(CORP).centers[0].roles, ["trade"]);
  state.writeFails = true;
  assert.equal(centers.set(ceo({ stationID: 0, guards: 2 })).errorMsg, "PLAYER_CORP_CENTER_NOT_SAVED");
  assert.equal(centers.of(CORP).centers[0].guards, 0, "a failed write is not cached");
});

test("removeCenter drops a center, even one that lost its office", () => {
  const { state, centers } = setup();
  centers.set(ceo({ stationID: SAISIO, roles: ["mining"] }));
  state.offices = [{ officeID: 1, stationID: HQ }];
  assert.equal(centers.removeCenter(ceo({ stationID: SAISIO })).success, true);
  assert.equal(centers.of(CORP).centers.length, 1);
  assert.deepEqual(centers.blockers(CORP), []);
});

// Player structures S1.
const STRUCT = 1030000000001;
function placeFor(overrides = {}) {
  const { createPlaces } = require("../src/_secondary/playerCorporations/places");
  const record = { structureID: STRUCT, typeID: 35826, name: "Acme - Raitaru", ownerCorpID: CORP, solarSystemID: 2, regionID: 10, state: 110, destroyedAt: null, serviceStates: { 1: 1, 3: 1 }, ...overrides };
  const places = createPlaces({ worldData: { getStationByID: (id) => STATIONS[id] || null, getStructureByID: (id) => (id === STRUCT ? record : null) } });
  return { record, getStationByID: (id) => places.placeByID(id) };
}

test("an office in a structure is listed as a center with its name, system and isStructure", () => {
  const place = placeFor();
  const { state } = setup();
  state.offices.push({ officeID: 9, stationID: STRUCT, impounded: false });
  const withPlace = createOperationCenters({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => state.offices,
    getStationByID: place.getStationByID,
    getSolarSystem: (id) => SYSTEMS[id] || null,
    jumps,
    repo: null,
  });
  assert.deepEqual(withPlace.options(CORP).map((entry) => entry.stationID).sort(), [HQ, SAISIO, STRUCT].sort());
  assert.match(withPlace.options(CORP).find((entry) => entry.stationID === STRUCT).label, /^Acme - Raitaru \(0\.4\)$/);
  assert.deepEqual(withPlace.officeAt(CORP, STRUCT), { stationID: STRUCT, solarSystemID: 2, stationName: "Acme - Raitaru", isStructure: true });
  assert.equal(withPlace.officeAt(CORP, SAISIO).isStructure, false);
  const placeOf = withPlace.placeOf(STRUCT);
  assert.equal(placeOf.isStructure, true);
  assert.equal(placeOf.systemName, "Saisio");
  const set = withPlace.set(ceo({ stationID: STRUCT, roles: ["mining"] }));
  assert.equal(set.success, true);
  assert.equal(set.data.isStructure, true);
  assert.equal(set.data.stationName, "Acme - Raitaru");
  assert.equal(set.data.solarSystemID, 2);
  assert.equal(set.data.security, 0.4);
  assert.equal(set.data.lost, false);
  assert.equal(withPlace.centersFor(CORP, "mining").some((center) => center.stationID === STRUCT), true);
});

test("an unusable structure is skipped by options and officeAt, and its center counts as lost", () => {
  const place = placeFor();
  const state = { offices: [{ officeID: 1, stationID: HQ }, { officeID: 9, stationID: STRUCT }] };
  const centers = createOperationCenters({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => state.offices,
    getStationByID: place.getStationByID,
    getSolarSystem: (id) => SYSTEMS[id] || null,
    jumps,
    repo: null,
  });
  assert.equal(centers.set(ceo({ stationID: STRUCT, roles: ["mining"] })).success, true);
  assert.equal(centers.centersFor(CORP, "mining").some((center) => center.stationID === STRUCT), true);
  place.record.serviceStates = { 1: 1, 3: 2 };
  assert.equal(centers.options(CORP).some((entry) => entry.stationID === STRUCT), false);
  assert.equal(centers.officeAt(CORP, STRUCT), null);
  const listed = centers.of(CORP).centers.find((center) => center.stationID === STRUCT);
  assert.equal(listed.lost, true);
  assert.equal(listed.unusable, true);
  assert.equal(centers.centersFor(CORP, "mining").some((center) => center.stationID === STRUCT), false);
  const blocker = centers.blockers(CORP).find((entry) => entry.stationID === STRUCT);
  assert.equal(blocker.code, "CENTER_NO_OFFICE");
  assert.match(blocker.reason, /not usable/);
  assert.equal(centers.closestOffice(CORP, 2).stationID, HQ);
  // A destroyed structure is lost too, and a new center cannot start there.
  place.record.serviceStates = { 1: 1, 3: 1 };
  place.record.destroyedAt = "2026-11-12T00:00:00Z";
  assert.equal(centers.officeAt(CORP, STRUCT), null);
  centers.removeCenter(ceo({ stationID: STRUCT }));
  assert.equal(centers.set(ceo({ stationID: STRUCT, roles: ["mining"] })).errorMsg, "PLAYER_CORP_CENTER_NO_OFFICE");
});

test("trade stays at NPC stations: a structure center refuses the trade role and never is a trade hub", () => {
  // REPROCESSING (4) online: the structure is a refining hub (S2).
  const place = placeFor({ serviceStates: { 1: 1, 3: 1, 4: 1 } });
  const centers = createOperationCenters({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => [{ officeID: 1, stationID: HQ }, { officeID: 2, stationID: SAISIO }, { officeID: 9, stationID: STRUCT }],
    getStationByID: place.getStationByID,
    getSolarSystem: (id) => SYSTEMS[id] || null,
    jumps,
    repo: null,
  });
  const refused = centers.set(ceo({ stationID: STRUCT, roles: ["mining", "trade"] }));
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "PLAYER_CORP_CENTER_TRADE_NPC_ONLY");
  assert.equal(centers.set(ceo({ stationID: SAISIO, roles: ["trade"] })).success, true, "a station still takes trade");
  assert.equal(centers.set(ceo({ stationID: STRUCT, roles: ["mining", "refining"] })).success, true);
  const { industryHubs } = require("../src/_secondary/playerCorporations/centers/industryHubs");
  const hubs = industryHubs(centers, CORP, "trade").map((hub) => hub.stationID);
  assert.equal(hubs.includes(STRUCT), false);
  assert.equal(hubs.includes(SAISIO), true);
  assert.equal(industryHubs(centers, CORP, "refining").some((hub) => hub.stationID === STRUCT), true);
  // Even if a structure center carried trade (older record), it is skipped.
  const fake = { of: () => ({ centers: [{ key: "hq", stationID: HQ, isHQ: true, roles: ["trade"] }, { key: "x", stationID: STRUCT, isStructure: true, roles: ["trade"] }] }) };
  assert.deepEqual(industryHubs(fake, CORP, "trade").map((hub) => hub.stationID), [HQ]);
});
