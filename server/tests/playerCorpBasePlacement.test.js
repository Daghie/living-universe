"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { placePilots, blockerTypeID, coverFloorTenths } = require("../src/_secondary/playerCorporations/centers/placement");
const { createBasePlacement } = require("../src/_secondary/playerCorporations/centers/basePlacement");
const { createOperationCenters, shownSecurity } = require("../src/_secondary/playerCorporations/centers/operationCenters");
const { createHullClasses } = require("../src/_secondary/playerCorporations/centers/hullClasses");
const { createMemberShips } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { createPlayerCorpMemberService } = require("../src/_secondary/playerCorporations/playerCorpMemberService");
const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;
const CEO = 90000001;

// ---- a small universe -------------------------------------------------
// System id -> security (raw), name. Station id -> system.
const SYSTEMS = {
  1: { name: "Jita", security: 0.9459 },
  2: { name: "Saisio", security: 0.3 },
  3: { name: "Old Man Star", security: 0.3 },
  4: { name: "Tama", security: 0.4 },
  5: { name: "Rancer", security: 0.5 },
  6: { name: "Nourvukaiken", security: 0.0 },
  7: { name: "Perimeter", security: 0.8 },
  8: { name: "Maurasi", security: 0.9 },
  9: { name: "Outpost", security: -0.2 },
};
const STATIONS = { 101: 1, 102: 2, 103: 3, 104: 4, 105: 5, 106: 6, 107: 7, 108: 8, 109: 9 };
// Jumps from Jita (1): 7 is 1 away, 8 is 2, the lowsec systems are 3 or more.
const DIST = { "1:7": 1, "1:8": 2, "1:2": 3, "1:3": 3, "1:4": 4, "1:5": 4, "1:6": 4, "1:9": 5, "7:8": 1 };
const jumps = (a, b) => (a === b ? 0 : DIST[`${a}:${b}`] ?? DIST[`${b}:${a}`] ?? 6);
const systemsWithin = (systemID, radius) => {
  const found = [];
  for (const id of Object.keys(SYSTEMS).map(Number)) {
    if (id !== systemID && jumps(systemID, id) <= radius) found.push({ systemID: id, jumps: jumps(systemID, id) });
  }
  return found;
};
const securityOf = (id) => (SYSTEMS[id] ? SYSTEMS[id].security : NaN);
const systemNameOf = (id) => (SYSTEMS[id] ? SYSTEMS[id].name : String(id));
const stationsInSystem = (systemID) => Object.entries(STATIONS)
  .filter(([, system]) => system === systemID).map(([id]) => ({ stationID: Number(id), stationName: `Station ${id}` }));

function center(stationID, extra = {}) {
  const systemID = STATIONS[stationID];
  return {
    key: extra.isHQ ? "hq" : String(stationID), stationID, isHQ: false, stationName: `Station ${stationID}`,
    solarSystemID: systemID, systemName: SYSTEMS[systemID].name, security: shownSecurity(SYSTEMS[systemID].security),
    roles: ["mining", "combat"], radius: 1, guards: 0, decommissioned: false, officeID: stationID, lost: false, ...extra,
  };
}
const FLOORS = {
  combat: { frigate: 0.5, destroyer: 0.3, cruiser: 0.1, battlecruiser: -0.3, battleship: -1.0 },
  mining: { mining_frigate: 0.7, barge: 0.0, exhumer: -0.3, industrial_command: 0.0 },
};
const miner = (characterID, extra = {}) => ({
  characterID, careerRole: "miner", state: "active", homeStationID: 101, homeSystemID: 1, hullClass: "barge", hullName: "Retriever", ...extra,
});
const fighter = (characterID, extra = {}) => miner(characterID, { careerRole: "combat", hullClass: "frigate", hullName: "Rifter", ...extra });
const classOf = (member) => (member.hullClass
  ? { kind: member.careerRole === "miner" ? "mining" : "combat", hullClass: member.hullClass, hullName: member.hullName }
  : null);

function place(members, centers, extra = {}) {
  return placePilots({
    corporationID: CORP, members, centers, floors: FLOORS, classOf, hqStationID: 101,
    systemsWithin, securityOf, jumps, stationsInSystem, systemNameOf, ...extra,
  });
}
const HQ = center(101, { isHQ: true, roles: ["mining", "combat", "manufacturing"] });
const stationsOf = (result) => Object.fromEntries(Object.entries(result.assignments).map(([id, entry]) => [id, entry.stationID]));

// ---- floors and groups -------------------------------------------------

test("the lowest-security survivable base wins, and a base within 0.1 shares", () => {
  const result = place([miner(1)], [HQ, center(102), center(104), center(105)]);
  // 0.3 and 0.4 share (within 0.1); 0.5 does not; the HQ is far above.
  const entry = result.assignments[1];
  assert.ok([102, 104].includes(entry.stationID));
  assert.equal(entry.waiting, false);
  assert.match(entry.reason, /^Lowest-security mining base its Retriever \(barge, floor 0\.0\) survives: (Saisio \(0\.3\)|Tama \(0\.4\)), shared with 1 other base within 0\.1\.$/);
  // Many pilots over the shared pair use both, never the 0.5 base.
  const many = place([1, 2, 3, 4].map((id) => miner(id)), [HQ, center(102), center(104), center(105)]);
  assert.deepEqual([...new Set(Object.values(stationsOf(many)))].sort(), [102, 104]);
});

test("a lone lowest base gets the plain reason", () => {
  const result = place([miner(1)], [HQ, center(103), center(105)]);
  assert.equal(result.assignments[1].stationID, 103);
  assert.equal(result.assignments[1].reason, "Lowest-security mining base its Retriever (barge, floor 0.0) survives: Old Man Star (0.3).");
});

test("a floor equal to the security qualifies; a base under the floor does not", () => {
  const atFloor = place([miner(1, { hullClass: "mining_frigate", hullName: "Venture" })], [center(101, { isHQ: true, roles: [] }), center(107)], {
    floors: { ...FLOORS, mining: { ...FLOORS.mining, mining_frigate: 0.8 } },
  });
  assert.equal(atFloor.assignments[1].stationID, 107);
  const under = place([fighter(2)], [HQ, center(105)], { floors: { ...FLOORS, combat: { ...FLOORS.combat, frigate: 0.6 } } });
  assert.equal(under.assignments[2].stationID, 101, "0.5 is under a 0.6 floor, so the HQ");
});

test("security compares in tenths: 0.45 shows as 0.5 and meets a 0.5 floor", () => {
  const original = SYSTEMS[5].security;
  SYSTEMS[5].security = 0.45;
  try {
    const result = place([fighter(1)], [HQ, center(105)]);
    assert.equal(result.assignments[1].stationID, 105);
    assert.match(result.assignments[1].reason, /Rancer \(0\.5\)/);
  } finally {
    SYSTEMS[5].security = original;
  }
});

test("only miners, combat pilots, explorers and salvagers with a hull class are placed (step 5: the last two)", () => {
  const members = [
    miner(1), fighter(2),
    { characterID: 3, careerRole: "hauler", state: "active", hullClass: "barge" },
    { characterID: 4, careerRole: "industrialist", state: "active", hullClass: "barge" },
    { characterID: 5, careerRole: "explorer", state: "active", hullClass: "frigate" },
    { characterID: 6, careerRole: "logistics", state: "active", hullClass: "frigate" },
    miner(7, { hullClass: null }),
    miner(8, { state: "departed" }),
  ];
  const result = place(members, [HQ, center(103)]);
  assert.deepEqual(Object.keys(result.assignments).sort(), ["1", "2", "5", "6"]);
});

test("a center without the role, lost or decommissioned is not a candidate", () => {
  const result = place([miner(1), fighter(2, { hullClass: "battleship", hullName: "Raven" })], [
    HQ,
    center(103, { roles: ["combat"] }),
    center(102, { lost: true }),
    center(104, { decommissioned: true }),
  ]);
  assert.equal(result.assignments[1].stationID, 101, "the 0.3 base has no mining role");
  assert.equal(result.assignments[2].stationID, 103);
});

test("members an op holds are skipped and listed", () => {
  const result = place([miner(1), miner(2)], [HQ, center(103)], { onOp: (member) => member.characterID === 2 });
  assert.deepEqual(Object.keys(result.assignments), ["1"]);
  assert.deepEqual(result.skipped, [2]);
});

// ---- balance and stickiness ------------------------------------------

const TWINS = () => [HQ, center(102), center(103)];

test("four pilots on one of two equal bases split 2 and 2", () => {
  const members = [1, 2, 3, 4].map((id) => miner(id, { homeStationID: 102, homeSystemID: 2 }));
  const result = place(members, TWINS());
  const at = Object.values(stationsOf(result));
  assert.equal(at.filter((id) => id === 102).length, 2);
  assert.equal(at.filter((id) => id === 103).length, 2);
});

test("a 3 and 1 split moves one pilot; a 2 and 1 split stays", () => {
  const split = (counts) => {
    const members = [];
    let id = 1;
    for (const [station, count] of counts) {
      for (let n = 0; n < count; n += 1) members.push(miner(id++, { homeStationID: station, homeSystemID: STATIONS[station] }));
    }
    return { members, result: place(members, TWINS()) };
  };
  const threeOne = split([[102, 3], [103, 1]]);
  const moved = threeOne.members.filter((member) => stationsOf(threeOne.result)[member.characterID] !== member.homeStationID);
  assert.equal(moved.length, 1);
  assert.deepEqual(moved.map((member) => member.characterID), [1], "the first pilot in order moves");
  const twoOne = split([[102, 2], [103, 1]]);
  assert.ok(twoOne.members.every((member) => stationsOf(twoOne.result)[member.characterID] === member.homeStationID));
});

test("a pilot relocating counts at the base it is heading for, and a tie goes to the nearer base", () => {
  const heading = miner(1, { homeStationID: 101, homeSystemID: 1, movement: { kind: "relocating", toStationID: 103, toSystemID: 3 } });
  const result = place([heading], TWINS());
  assert.equal(result.assignments[1].stationID, 103, "stays on the way to its group base");
  // From Jita both are 3 jumps; the lower station ID wins the tie.
  assert.equal(place([miner(2)], TWINS()).assignments[2].stationID, 102);
  // A pilot standing in Old Man Star (system 3) with equal counts takes the base there, not the lower ID.
  assert.equal(place([miner(3, { homeStationID: 109, homeSystemID: 3 })], TWINS()).assignments[3].stationID, 103);
});

test("a pilot whose pod flies to its base counts there", () => {
  // Two pilots at 102, one pod heading for 103 (its saved base): nobody moves.
  const members = [
    miner(1, { homeStationID: 102, homeSystemID: 2, movement: { kind: "podded", toStationID: 103, toSystemID: 3 } }),
    miner(2, { homeStationID: 102, homeSystemID: 2 }),
    miner(3, { homeStationID: 102, homeSystemID: 2 }),
  ];
  assert.deepEqual(stationsOf(place(members, TWINS())), { 1: 103, 2: 102, 3: 102 });
});

test("a held pilot (no hull, or on an op) still fills its base, so nobody is moved in its place", () => {
  const previous = { 3: { stationID: 103, solarSystemID: 3, waiting: false, reason: "kept" } };
  const members = [
    miner(1, { homeStationID: 102, homeSystemID: 2 }),
    miner(2, { homeStationID: 102, homeSystemID: 2 }),
    miner(3, { homeStationID: 103, homeSystemID: 3, hullClass: null }),
  ];
  const result = place(members, TWINS(), { previous });
  assert.deepEqual(stationsOf(result), { 1: 102, 2: 102, 3: 103 }, "a 2 and 1 split stays while pilot 3 has no ship");
  assert.equal(result.assignments[3], previous[3], "the held pilot keeps its saved base");
  const onOp = place(members.map((member) => ({ ...member, hullClass: "barge" })), TWINS(), {
    previous, onOp: (member) => member.characterID === 3,
  });
  assert.deepEqual(stationsOf(onOp), { 1: 102, 2: 102, 3: 103 });
});

test("a waiting pilot held without a ship keeps its blocker", () => {
  const first = place([miner(1, { hullClass: "mining_frigate", hullName: "Venture" })], [HQ, center(103)], {
    floors: { ...FLOORS, mining: { ...FLOORS.mining, mining_frigate: 1.0 } },
  });
  assert.equal(first.assignments[1].waiting, true);
  assert.equal(first.blockers.length, 1);
  const podded = place([miner(1, { hullClass: null })], [HQ, center(103)], { previous: first.assignments });
  assert.equal(podded.assignments[1].waiting, true);
  assert.deepEqual(podded.blockers.map((entry) => [entry.typeID, entry.name]), first.blockers.map((entry) => [entry.typeID, entry.name]));
});

// ---- radius guard ------------------------------------------------------

test("a center whose radius holds no system at the floor is no candidate and the reason names it", () => {
  // The center says 0.7 but the system lookup says 0.3: nothing in reach meets 0.7.
  const liar = center(102, { security: 0.7 });
  const result = place([miner(1, { hullClass: "mining_frigate", hullName: "Venture" })], [center(101, { isHQ: true, roles: [] }), liar]);
  const entry = result.assignments[1];
  assert.equal(entry.waiting, true);
  assert.match(entry.reason, /^No safe base: Saisio's 1-jump radius has no system at 0\.7 or above\. Waiting in /);
});

// ---- waiting ----------------------------------------------------------

test("no candidate: wait at the nearest station to the HQ that meets the floor, and name the cause", () => {
  const lowHq = center(102, { isHQ: true, roles: ["manufacturing"] });
  const members = [miner(1, { hullClass: "mining_frigate", hullName: "Venture" }), miner(2, { hullClass: "mining_frigate", hullName: "Venture" })];
  // HQ is Saisio (0.3); Perimeter (0.8) is the nearest system at 0.7 or above.
  const result = place(members, [lowHq, center(103)], { hqStationID: 102 });
  for (const id of [1, 2]) {
    assert.equal(result.assignments[id].waiting, true);
    assert.equal(result.assignments[id].solarSystemID > 0, true);
  }
  assert.equal(result.assignments[1].reason, "No safe base: no mining base at 0.7 or above has a system at 0.7 or above in its radius. Waiting in " + systemNameOf(result.assignments[1].solarSystemID) + ".");
  assert.ok(SYSTEMS[result.assignments[1].solarSystemID].security >= 0.7);
});

test("the waiting station is in the nearest qualifying system, lowest station ID first", () => {
  // Jita is the HQ system here but has no HQ role center; Jita itself (0.9) qualifies.
  const members = [miner(1, { hullClass: "mining_frigate", hullName: "Venture" })];
  const result = place(members, [center(101, { isHQ: true, roles: [] }), center(103)]);
  assert.equal(result.assignments[1].stationID, 101, "the HQ station itself when its system qualifies");
  assert.equal(result.assignments[1].waiting, true);
  // A floor only Maurasi (0.9, two jumps) meets, from the lowsec HQ at Saisio: stations by distance.
  const farFloor = place(members, [center(102, { isHQ: true, roles: [] })], {
    hqStationID: 102, floors: { ...FLOORS, mining: { ...FLOORS.mining, mining_frigate: 0.9 } },
    jumps: (a, b) => (a === b ? 0 : { "2:7": 3, "2:8": 2, "2:1": 3 }[`${a}:${b}`] ?? 6),
    systemsWithin: () => [{ systemID: 7, jumps: 3 }, { systemID: 8, jumps: 2 }, { systemID: 1, jumps: 3 }],
  });
  assert.equal(farFloor.assignments[1].stationID, 108);
});

test("no qualifying station anywhere: wait at the HQ", () => {
  const members = [miner(1, { hullClass: "mining_frigate" })];
  const result = place(members, [center(102, { isHQ: true, roles: [] })], {
    hqStationID: 102, stationsInSystem: () => [], systemsWithin: () => [{ systemID: 7, jumps: 3 }],
  });
  assert.equal(result.assignments[1].stationID, 102);
  assert.equal(result.assignments[1].waiting, true);
});

test("one blocker per career and hull class with waiting pilots, with a stable key", () => {
  const lowHq = center(102, { isHQ: true, roles: ["manufacturing"] });
  const centers = [lowHq];
  const members = [
    miner(1, { hullClass: "mining_frigate", hullName: "Venture" }), miner(2, { hullClass: "mining_frigate", hullName: "Venture" }),
    miner(3, { hullClass: "mining_frigate", hullName: "Venture" }), miner(4, { hullClass: "mining_frigate", hullName: "Venture" }),
    miner(5, { hullClass: "mining_frigate", hullName: "Venture" }),
    fighter(6), fighter(7, { hullClass: "destroyer" }),
  ];
  const result = place(members, centers, { hqStationID: 102, systemsWithin: () => [], stationsInSystem: () => [] });
  assert.equal(result.blockers.length, 3);
  const byName = Object.fromEntries(result.blockers.map((blocker) => [blocker.name, blocker]));
  const five = byName["5 miners in mining frigates"];
  assert.ok(five);
  assert.deepEqual([five.code, five.typeID, five.goals], ["CENTER_NO_SAFE_BASE", 1_000_000, []]);
  // No center is a mining base: the fix is the role, not a new office.
  assert.equal(five.reason, "have no base: no center is a mining base. Turn that role on for a center.");
  assert.equal(byName["1 combat pilot in a frigate"].reason, "has no base: no center is combat staging. Turn that role on for a center.");
  // A mining base exists but is too low for the hull: open an office.
  const low = place([miner(9, { hullClass: "mining_frigate" })], [center(102, { isHQ: true, roles: ["mining"], security: 0.3 })],
    { hqStationID: 102, systemsWithin: () => [], stationsInSystem: () => [] });
  assert.equal(low.blockers[0].reason, "has no safe base. Open an office in highsec near Station 102.");
  assert.equal(byName["1 combat pilot in a frigate"].typeID, 1_000_100);
  assert.equal(byName["1 combat pilot in a destroyer"].typeID, 1_000_101);
  // a or an by the next word's first letter.
  const exhumer = place([miner(8, { hullClass: "exhumer", hullName: "Skiff" })], [lowHq], { hqStationID: 102, systemsWithin: () => [], stationsInSystem: () => [] });
  assert.equal(exhumer.blockers[0].name, "1 miner in an exhumer");
  // The key does not change with the count.
  const fewer = place(members.slice(0, 2), centers, { hqStationID: 102, systemsWithin: () => [], stationsInSystem: () => [] });
  assert.equal(fewer.blockers[0].typeID, five.typeID);
  assert.equal(fewer.blockers[0].name, "2 miners in mining frigates");
  assert.equal(blockerTypeID("miner", "industrial_command"), 1_000_003);
  assert.equal(blockerTypeID("combat", "battleship"), 1_000_104);
});

// ---- the store ---------------------------------------------------------

function memoryRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => ({ success: true, data: rows[path] ? JSON.parse(JSON.stringify(rows[path])) : undefined }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
}

const GROUP_OF_TYPE = { 1: "Mining Barge", 2: "Frigate", 3: "Mining Frigate", 89240: "Destroyer" };
const hullClasses = createHullClasses({ groupNameOf: (typeID) => GROUP_OF_TYPE[typeID] || null });

function world(extra = {}) {
  const state = {
    hq: 101,
    offices: [101, 102, 103].map((stationID) => ({ officeID: stationID, stationID, impounded: false })),
    clock: 1_000_000,
    members: new Map(),
    onOp: new Set(),
    onTrip: new Set(),
    ...extra,
  };
  const repo = memoryRepo();
  const centers = createOperationCenters({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: state.hq } : null),
    getCorporationOffices: () => state.offices,
    getStationByID: (id) => (STATIONS[id] ? { stationID: id, stationName: `Station ${id}`, solarSystemID: STATIONS[id] } : null),
    getSolarSystem: (id) => (SYSTEMS[id] ? { solarSystemID: id, solarSystemName: SYSTEMS[id].name, security: SYSTEMS[id].security } : null),
    jumps,
    repo,
  });
  const home = {
    resolve: () => ({ corporationID: CORP, stationID: state.hq, solarSystemID: STATIONS[state.hq], stationName: `Station ${state.hq}` }),
  };
  const placement = createBasePlacement({
    centers,
    listMembers: () => [...state.members.values()].map((member) => JSON.parse(JSON.stringify(member))),
    hullClasses,
    systemsWithin, securityOf, jumps, stationsInSystem, systemNameOf,
    onOp: (member) => state.onOp.has(member.characterID),
    onTrip: (member) => state.onTrip.has(member.characterID),
    home,
    repo, table: "t", now: () => state.clock,
  });
  return { state, repo, centers, home, placement };
}
const pilot = (characterID, typeID, extra = {}) => ({
  characterID, corporationID: CORP, careerRole: "miner", state: "active", homeStationID: 101, homeSystemID: 1,
  hangar: typeID ? [{ hullID: `${characterID}-1`, typeID, name: "Retriever" }] : [], activeHullID: typeID ? `${characterID}-1` : null, ...extra,
});
const ceoCall = (extra) => ({ corporationID: CORP, characterID: CEO, ...extra });

test("refresh saves the placements and baseOf reads them; other careers stay at the HQ", () => {
  const { state, repo, centers, placement } = world();
  centers.set(ceoCall({ stationID: 103, roles: ["mining"] }));
  state.members.set(1, pilot(1, 1));
  state.members.set(2, pilot(2, 1, { careerRole: "industrialist" }));
  state.members.set(3, pilot(3, 0));
  assert.deepEqual(placement.baseOf(state.members.get(1)), { stationID: 101, solarSystemID: 1 }, "no saved base yet: the HQ");
  placement.refresh(CORP);
  assert.deepEqual(placement.baseOf(state.members.get(1)), { stationID: 103, solarSystemID: 3 });
  assert.deepEqual(placement.baseOf(state.members.get(2)), { stationID: 101, solarSystemID: 1 }, "an industrialist stays at the HQ");
  assert.deepEqual(placement.baseOf(state.members.get(3)), { stationID: 101, solarSystemID: 1 }, "no hull, never placed: the HQ");
  assert.equal(placement.reasonOf(CORP, 1).startsWith("Lowest-security mining base"), true);
  assert.equal(placement.reasonOf(CORP, 2), null);
  const saved = repo.rows[`/placements/${CORP}`];
  assert.deepEqual(Object.keys(saved.assignments), ["1"]);
  assert.equal(saved.updatedAtMs, 1_000_000);
  // A new instance reads the saved row.
  const again = createBasePlacement({
    centers, listMembers: () => [], hullClasses, systemsWithin, securityOf, repo, table: "t",
    home: { resolve: () => ({ stationID: 101, solarSystemID: 1 }) },
  });
  assert.equal(again.baseOf(state.members.get(1)).stationID, 103);
});

test("a pilot an op holds, or with no usable hull, keeps the base it had", () => {
  const { state, centers, placement } = world();
  centers.set(ceoCall({ stationID: 103, roles: ["mining"] }));
  centers.set(ceoCall({ stationID: 102, roles: ["mining"] }));
  state.members.set(1, pilot(1, 1));
  state.members.set(2, pilot(2, 1));
  placement.refresh(CORP);
  const before = placement.baseOf(state.members.get(1)).stationID;
  assert.ok([102, 103].includes(before));
  // Raise the barge floor above both: the pilots would move to the HQ.
  centers.setFloor(ceoCall({ kind: "mining", hullClass: "barge", floor: 0.5 }));
  state.onOp.add(1);
  state.members.set(2, pilot(2, 0, { homeStationID: 102, homeSystemID: 2 }));
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, before, "on an op");
  assert.ok([102, 103].includes(placement.baseOf(state.members.get(2)).stationID), "lost ship, base kept");
  state.onOp.clear();
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, 101, "after the op, placed again");
});

test("a hauler keeps its current base while the corp has an office there, else the HQ", () => {
  const { state, placement } = world();
  const at = (extra) => pilot(1, 0, { careerRole: "hauler", homeStationID: 103, homeSystemID: 3, ...extra });
  assert.deepEqual(placement.baseOf(at({})), { stationID: 103, solarSystemID: 3 });
  assert.deepEqual(placement.baseOf(at({ careerRole: "industrialist", subOccupation: "hauler" })), { stationID: 103, solarSystemID: 3 });
  assert.deepEqual(placement.baseOf(at({ movement: { kind: "relocating", toStationID: 102, toSystemID: 2 } })), { stationID: 102, solarSystemID: 2 });
  state.offices = state.offices.filter((office) => office.stationID !== 103);
  assert.deepEqual(placement.baseOf(at({})), { stationID: 101, solarSystemID: 1 }, "no office there: the HQ");
  assert.deepEqual(placement.baseOf(at({ careerRole: "industrialist" })), { stationID: 101, solarSystemID: 1 }, "other industrialists stay at the HQ");
});

test("nothing is placed until the server says placement is ready", () => {
  const { state, centers, placement } = world();
  let ready = false;
  const gated = createBasePlacement({
    centers, listMembers: () => [...state.members.values()], hullClasses, systemsWithin, securityOf, jumps,
    home: { resolve: () => ({ stationID: 101, solarSystemID: 1 }) }, ready: () => ready,
  });
  centers.set(ceoCall({ stationID: 103, roles: ["mining"] }));
  state.members.set(1, pilot(1, 1));
  assert.equal(gated.refresh(CORP), null);
  assert.equal(gated.refreshIfStale(CORP), false);
  assert.equal(gated.baseOf(state.members.get(1)).stationID, 101);
  ready = true;
  assert.equal(gated.refreshIfStale(CORP), true);
  assert.equal(gated.baseOf(state.members.get(1)).stationID, 103);
  assert.ok(placement);
});

test("a hauler whose ship is lost mid-trip keeps heading for the office it was bound for", () => {
  const { placement } = world();
  const podded = pilot(1, 0, { careerRole: "hauler", homeStationID: 103, homeSystemID: 3, movement: { kind: "podded", toStationID: 102, toSystemID: 2 } });
  assert.deepEqual(placement.baseOf(podded), { stationID: 102, solarSystemID: 2 });
  assert.equal(placement.detailOf(podded).stationName, "Station 102");
});

test("refreshIfStale runs at most once a minute", () => {
  const { state, placement } = world();
  state.members.set(1, pilot(1, 1));
  assert.equal(placement.refreshIfStale(CORP), true);
  state.clock += 59_000;
  assert.equal(placement.refreshIfStale(CORP), false);
  state.clock += 2_000;
  assert.equal(placement.refreshIfStale(CORP), true);
});

test("summary counts pilots per center and lists each base; blockers come from the saved row", () => {
  const { state, centers, placement } = world();
  centers.set(ceoCall({ stationID: 103, roles: ["mining", "combat"] }));
  state.members.set(1, pilot(1, 1));
  state.members.set(2, pilot(2, 2, { careerRole: "combat" }));
  state.members.set(3, pilot(3, 3));
  placement.refresh(CORP);
  const summary = placement.summary(CORP);
  assert.deepEqual(summary.counts["103"], { miner: 1, combat: 0, guards: { wanted: 0, present: 0 } }, "the barge pilot");
  assert.deepEqual(summary.counts.hq, { miner: 1, combat: 1, guards: { wanted: 0, present: 0 } }, "the Venture needs 0.7 and the frigate 0.5: the HQ");
  assert.equal(summary.placements[1].stationName, "Station 103");
  assert.equal(summary.placements[1].waiting, false);
  assert.deepEqual(placement.blockers(CORP), []);
  assert.deepEqual(placement.detailOf(state.members.get(1)).waiting, false);
});

test("waiting pilots are reported as waiting and as a blocker", () => {
  const { state, home, centers, placement } = world();
  centers.set(ceoCall({ stationID: 101, roles: [] }));
  state.hq = 102;
  state.offices.push({ officeID: 9, stationID: 102, impounded: false });
  centers.set(ceoCall({ stationID: 0, roles: ["manufacturing"] }));
  state.members.set(1, pilot(1, 3));
  placement.refresh(CORP);
  assert.equal(placement.isWaiting(state.members.get(1)), true);
  assert.equal(placement.blockers(CORP)[0].name, "1 miner in a mining frigate");
  assert.match(placement.detailOf(state.members.get(1)).reason, /^No safe base/);
  assert.ok(home);
});

// ---- followHome and the pod go to baseOf -----------------------------

function shipsFor(rows, baseOf, extra = {}) {
  return createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    },
    ladders: { getLadder: () => [], listCareers: () => [] },
    training: {},
    wallets: { getBalance: () => 0 },
    home: {
      resolve: () => ({ corporationID: CORP, stationID: 101, solarSystemID: 1, office: { officeID: 1 } }),
      destroyIssuedHull: () => ({ success: true }),
    },
    projectSkills: () => ({}),
    publish: () => {},
    DeadlineQueue,
    now: () => 5_000,
    setTimer: () => null,
    clearTimer: () => {},
    ...(baseOf ? { baseOf } : {}),
    ...extra,
  });
}

test("followHome and the pod go to the member's base, the HQ without one", () => {
  const rows = new Map([[1, pilot(1, 1)]]);
  const base = { stationID: 103, solarSystemID: 3 };
  const withBase = shipsFor(rows, () => base);
  const moving = withBase.followHome(rows.get(1), CORP, 5_000);
  assert.equal(moving.movement.kind, "relocating");
  assert.equal(moving.movement.toStationID, 103);
  // Already based there: no change.
  const settled = { ...rows.get(1), homeStationID: 103, homeSystemID: 3 };
  assert.equal(withBase.followHome(settled, CORP, 5_000), settled);
  // The pod flies to the base.
  rows.set(1, settled);
  const lost = withBase.recordLoss(rows.get(1), { solarSystemID: 5 });
  assert.equal(lost.success, true);
  assert.equal(lost.data.member.movement.kind, "podded");
  assert.equal(lost.data.member.movement.toStationID, 103);
  // Without a baseOf it is the HQ, as before.
  const plain = shipsFor(new Map(), null);
  assert.equal(plain.followHome({ ...settled }, CORP, 5_000).movement.toStationID, 101);
  const rows2 = new Map([[1, pilot(1, 1)]]);
  const lostPlain = shipsFor(rows2, null).recordLoss(rows2.get(1), {});
  assert.equal(lostPlain.data.member.movement.toStationID, 101);
  // A base of null falls back to the HQ too.
  assert.equal(shipsFor(new Map(), () => null).followHome({ ...settled }, CORP, 5_000).movement.toStationID, 101);
});

// ---- the member service: triggers move members -----------------------

function serviceWorld(extraDeps = {}) {
  const w = world();
  const { state } = w;
  const rows = state.members;
  const saved = [];
  const store = {
    listMembers: ({ corporationID }) => [...rows.values()].filter((row) => row.corporationID === corporationID).map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); saved.push(row.characterID); return { success: true }; },
  };
  const deferred = [];
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory: { syncActorChanges: () => ({ pilots: [] }), syncActors: () => ({ pilots: [] }), prepareActorIdentities: () => [], getPilotRecord: () => null, removePilots() {} },
    chatRuntime: { upsertSyntheticCorporationMembers() {}, syncSyntheticCorporationMembers() {}, removeSyntheticPilotMembers() {} },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: state.hq } : null),
    getStationByID: (id) => ({ stationID: id, solarSystemID: STATIONS[id], stationName: `Station ${id}` }),
    sourceID: "test",
    ladders: { getLadder: () => [], listCareers: () => [], isAvailable: () => true },
    training: { settle: (skills, through) => ({ skills, trainedThroughMs: through }), toPilotSkills: () => [], describe: () => ({}) },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: { ...w.home, destroyIssuedHull: () => ({ success: true }), listHangarHulls: () => [] },
    placement: w.placement,
    ...extraDeps,
    defer: (fn) => deferred.push(fn),
    DeadlineQueue,
    now: () => 9_000,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return { ...w, service, saved, deferred, rows };
}

test("a floor change places the pilots again and the ones whose base changed relocate", () => {
  const { centers, service, rows } = serviceWorld();
  centers.set(ceoCall({ stationID: 103, roles: ["mining"] }));
  rows.set(1, pilot(1, 1, { homeStationID: 103, homeSystemID: 3 }));
  rows.set(2, pilot(2, 1));
  rows.set(3, pilot(3, 1, { careerRole: "explorer", homeStationID: 103, homeSystemID: 3 }));
  assert.equal(service.relocateCorp(CORP).data.moving, 2, "the barge pilot at the HQ goes to the 0.3 base; the explorer goes to the HQ");
  assert.equal(rows.get(2).movement.toStationID, 103);
  assert.equal(rows.get(3).movement.toStationID, 101, "non-placed careers stay at the HQ");
  assert.equal(rows.get(1).movement, undefined);
  // The CEO raises the barge floor to 0.5: the base at 0.3 is no longer safe.
  centers.setFloor(ceoCall({ kind: "mining", hullClass: "barge", floor: 0.5 }));
  const result = service.relocateCorp(CORP);
  assert.equal(result.data.moving, 2);
  assert.equal(rows.get(1).movement.toStationID, 101, "docked at the old base: sets off for the HQ");
  assert.equal(rows.get(2).movement, null, "relocating from the HQ, now bound for it: it never left, so it stops");
  assert.equal(rows.get(2).homeStationID, 101);
});

test("an HQ move still relocates every member", () => {
  const { state, service, rows } = serviceWorld();
  rows.set(1, pilot(1, 1));
  rows.set(2, pilot(2, 0, { careerRole: "explorer" }));
  state.hq = 107;
  state.offices.push({ officeID: 7, stationID: 107, impounded: false });
  const result = service.onHeadquartersMoved({ corporationID: CORP });
  assert.equal(result.data.moving, 2);
  assert.equal(rows.get(1).movement.toStationID > 0, true);
  assert.equal(rows.get(2).movement.toStationID, 107);
});

test("a changed active hull places the corp again once the call is done; joining and leaving too", () => {
  const { state, service, rows, deferred, placement } = serviceWorld();
  rows.set(1, pilot(1, 3));
  const before = rows.get(1);
  service.publishMember(1);
  assert.equal(deferred.length, 0, "the first publish only notes the hull");
  rows.set(1, { ...before, hangar: [{ hullID: "1-2", typeID: 1, name: "Retriever" }], activeHullID: "1-2" });
  service.publishMember(1);
  service.publishMember(1);
  assert.equal(deferred.length, 1, "one placement for the corp, not one per publish");
  state.members.get(1);
  deferred.shift()();
  assert.ok(placement.baseOf(rows.get(1)));
});

test("describing a member carries its base and why", () => {
  const { centers, service, rows, placement } = serviceWorld();
  centers.set(ceoCall({ stationID: 103, roles: ["mining"] }));
  rows.set(1, pilot(1, 1));
  placement.refresh(CORP);
  const described = service.describeCorporation({ corporationID: CORP, characterID: CEO });
  const member = described.data.members.find((entry) => entry.characterID === 1);
  assert.deepEqual(Object.keys(member.base).sort(), ["reason", "stationName", "waiting"]);
  assert.equal(member.base.stationName, "Station 103");
  assert.equal(member.base.waiting, false);
});

test("a pilot fetching its ship at the hub says so, and placement still counts it at its base", () => {
  const { centers, service, rows, placement } = serviceWorld();
  centers.set(ceoCall({ stationID: 103, roles: ["mining"] }));
  rows.set(1, pilot(1, 1));
  placement.refresh(CORP);
  // At the hub (101) with its order open, away from its base (103).
  rows.set(1, { ...rows.get(1), shipOrder: { kind: "replacement", rungID: "r", hullTypeID: 1, hullName: "Retriever" }, pickup: { stationID: 103, solarSystemID: 3 } });
  const member = service.describeCorporation({ corporationID: CORP, characterID: CEO }).data.members.find((entry) => entry.characterID === 1);
  assert.equal(member.base.reason, "Fetching its ship from Station 101");
  assert.equal(member.base.stationName, "Station 103");
  placement.refresh(CORP);
  assert.equal(placement.baseOf(rows.get(1)).stationID, 103, "the base does not follow the pilot to the hub");
});

// ---- planning --------------------------------------------------------

test("the plans carry placements and counts, a CEO call places pilots again, no-safe-base blockers are mailed once", () => {
  const w = world();
  const { state, centers, placement } = w;
  state.members.set(1, pilot(1, 3));
  const called = [];
  const mails = [];
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: 101, note: null }) },
    staticData: { getBlueprintForProduct: () => null, getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null },
    readMembers: () => [],
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: state.hq } : null),
    sendMail: (mail) => { mails.push(mail); return { success: true }; },
    repo: memoryRepo(),
    now: () => state.clock,
    refreshMs: 60_000,
    centers,
    placements: placement,
    onCentersChanged: (corporationID) => { called.push(corporationID); placement.refresh(corporationID); },
  });
  assert.equal(planning.setCenter({ corporationID: CORP, characterID: CEO, stationID: 0, roles: ["manufacturing"] }).success, true);
  assert.deepEqual(called, [CORP]);
  assert.equal(planning.setCenter({ corporationID: CORP, characterID: CEO, stationID: 103, roles: ["mining"] }).success, true);
  assert.deepEqual(called, [CORP, CORP]);
  assert.equal(planning.setCenter({ corporationID: CORP, characterID: CEO + 1, stationID: 102 }).success, false);
  assert.deepEqual(called, [CORP, CORP], "a refused call places nobody");
  const first = planning.describe(CORP).centers;
  assert.deepEqual(Object.keys(first.placements), ["1"]);
  assert.equal(first.placements[1].waiting, true, "a Venture needs 0.7 and the only base is 0.3 (the HQ has no mining role left)");
  assert.deepEqual(planning.describe(CORP).centers.counts.hq, { miner: 0, combat: 0, guards: { wanted: 0, present: 0 } });
  const plans = planning.refresh(CORP);
  const blockers = plans.ceoBlockers.filter((entry) => entry.code === "CENTER_NO_SAFE_BASE");
  assert.deepEqual(blockers.map((entry) => entry.typeID), [1_000_000]);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /1 miner in a mining frigate: has no safe base/);
  planning.refresh(CORP);
  assert.equal(mails.length, 1, "mailed once");
});

test("a hauler fetching its ship at the hub (step 6) still lives at the base it left", () => {
  const { placement } = world();
  const atHub = pilot(1, 0, { careerRole: "hauler", homeStationID: 101, homeSystemID: 1, pickup: { stationID: 103, solarSystemID: 3 } });
  assert.deepEqual(placement.baseOf(atHub), { stationID: 103, solarSystemID: 3 });
  const outbound = { ...atHub, homeStationID: 103, homeSystemID: 3, movement: { kind: "relocating", toStationID: 101, toSystemID: 1 } };
  assert.deepEqual(placement.baseOf(outbound), { stationID: 103, solarSystemID: 3 });
});

// Work queue phase 2, P2-1b: a member on a work trip (the marker on its row)
// docks at the trip's stop, and still lives at the base it left.
const onWorkTrip = (base, leg = "out") => ({ ref: "travel:batch:g1/600#0", stationID: 102, solarSystemID: 2, base, leg });

test("a member on a work trip still counts as living at its base", () => {
  const { state, centers, placement } = world();
  // Two mining bases of one security group (0.3): a pilot stays where it lives.
  centers.set(ceoCall({ stationID: 102, roles: ["mining"] }));
  centers.set(ceoCall({ stationID: 103, roles: ["mining"] }));
  state.members.set(1, pilot(1, 1, { homeStationID: 103, homeSystemID: 3 }));
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, 103);
  // Docked at the stop (102), the other base of its group.
  const atStop = { ...state.members.get(1), homeStationID: 102, homeSystemID: 2 };
  state.members.set(1, { ...atStop, workTrip: onWorkTrip({ stationID: 103, solarSystemID: 3 }) });
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, 103, "the base does not follow it to the stop");
  // Flying home: still that base.
  state.members.set(1, { ...state.members.get(1), movement: { kind: "relocating", toStationID: 103, toSystemID: 3 }, workTrip: onWorkTrip({ stationID: 103, solarSystemID: 3 }, "home") });
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, 103);
  // Without the marker the same pilot at 102 would live at 102: the marker is what keeps it.
  state.members.set(1, atStop);
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, 102);
});

test("a hauler on a work trip still lives at the base it left", () => {
  const { placement } = world();
  const atStop = pilot(1, 0, { careerRole: "hauler", homeStationID: 102, homeSystemID: 2, workTrip: onWorkTrip({ stationID: 103, solarSystemID: 3 }) });
  assert.deepEqual(placement.baseOf(atStop), { stationID: 103, solarSystemID: 3 });
  const outbound = { ...atStop, homeStationID: 103, homeSystemID: 3, movement: { kind: "relocating", toStationID: 102, toSystemID: 2 } };
  assert.deepEqual(placement.baseOf(outbound), { stationID: 103, solarSystemID: 3 });
});

// ---- step 5: explorers and salvagers ----------------------------------

const explorer = (characterID, extra = {}) => miner(characterID, { careerRole: "explorer", hullClass: "frigate", hullName: "Heron", ...extra });
const salvager = (characterID, extra = {}) => miner(characterID, { careerRole: "logistics", hullClass: "frigate", hullName: "Catalyst", ...extra });
const BASE_102 = center(102);
const BASE_105 = center(105);

test("explorers and salvagers live only at bases that have a miner or a combat pilot", () => {
  // The miner (barge, floor 0.0) goes to the 0.3 base; the fighter (frigate, 0.5) to the 0.5 base.
  // Base 104 (0.4) has nobody, so no explorer or salvager goes there.
  const result = place(
    [miner(1), fighter(2), explorer(3, { hullClass: "destroyer" }), salvager(4, { hullClass: "destroyer" })],
    [HQ, BASE_102, center(104), BASE_105],
  );
  assert.equal(result.assignments[1].stationID, 102);
  assert.equal(result.assignments[2].stationID, 105);
  for (const id of [3, 4]) {
    assert.ok([102, 105].includes(result.assignments[id].stationID), `pilot ${id} at ${result.assignments[id].stationID}`);
    assert.equal(result.assignments[id].waiting, false);
  }
  assert.match(result.assignments[3].reason, /^Base of the corp's miners and combat pilots/);
});

test("with no miner or combat pilot the HQ is the base", () => {
  const result = place([explorer(1), salvager(2)], [HQ, BASE_102, BASE_105]);
  assert.deepEqual(stationsOf(result), { 1: 101, 2: 101 });
});

test("explorers and salvagers meet the combat floor of their hull class", () => {
  // Frigate floor 0.5: the 0.3 base is out, the 0.5 base is in.
  const result = place([miner(1), fighter(2), explorer(3), explorer(4), explorer(5), explorer(6)], [HQ, BASE_102, BASE_105]);
  for (const id of [3, 4, 5, 6]) assert.equal(result.assignments[id].stationID, 105, `explorer ${id}`);
  // Raise the frigate floor above every base: they wait, with a blocker.
  const floors = { ...FLOORS, combat: { ...FLOORS.combat, frigate: 1.0 } };
  const waiting = place([explorer(1), salvager(2)], [HQ], { floors });
  assert.equal(waiting.assignments[1].waiting, true);
  assert.equal(waiting.assignments[2].waiting, true);
  assert.match(waiting.assignments[1].reason, /^No safe base: /);
  assert.deepEqual(waiting.blockers.map((entry) => entry.name).sort(), ["1 explorer in a frigate", "1 salvager in a frigate"]);
  assert.notEqual(waiting.blockers[0].typeID, waiting.blockers[1].typeID);
});

test("each career is spread evenly over the bases that qualify", () => {
  const members = [
    miner(1), fighter(2),
    explorer(3, { hullClass: "destroyer" }), explorer(4, { hullClass: "destroyer" }), explorer(5, { hullClass: "destroyer" }), explorer(6, { hullClass: "destroyer" }),
    salvager(7, { hullClass: "destroyer" }), salvager(8, { hullClass: "destroyer" }),
  ];
  const result = place(members, [HQ, BASE_102, BASE_105]);
  const count = (ids, station) => ids.filter((id) => result.assignments[id].stationID === station).length;
  assert.equal(count([3, 4, 5, 6], 102), 2);
  assert.equal(count([3, 4, 5, 6], 105), 2);
  assert.equal(count([7, 8], 102), 1, "salvagers are counted apart from explorers");
  assert.equal(count([7, 8], 105), 1);
  // Placed again, nobody moves (stickiness).
  const homed = members.map((member) => (result.assignments[member.characterID]
    ? { ...member, homeStationID: result.assignments[member.characterID].stationID, homeSystemID: result.assignments[member.characterID].solarSystemID }
    : member));
  const again = place(homed, [HQ, BASE_102, BASE_105]);
  assert.deepEqual(stationsOf(again), stationsOf(result));
});

test("a hull of no class keeps the HQ; no hull at all keeps the base it had", () => {
  const noClass = explorer(1, { hullClass: null });
  const result = place([miner(2), noClass, explorer(3, { hullClass: null })], [HQ, BASE_102], { hasHull: (member) => member.characterID === 1 });
  assert.equal(result.assignments[1].stationID, 101);
  assert.equal(result.assignments[1].reason, "Its hull has no class, kept at the HQ.");
  assert.equal(result.assignments[1].waiting, false);
  assert.equal(result.assignments[3], undefined, "no hull: not placed, keeps what it had");
  const kept = place([explorer(3, { hullClass: null })], [HQ, BASE_102], {
    hasHull: () => false, previous: { 3: { stationID: 102, solarSystemID: 2, waiting: false } },
  });
  assert.equal(kept.assignments[3].stationID, 102);
});

test("an explorer on an op is left where it is", () => {
  const result = place([miner(1), explorer(2)], [HQ, BASE_102], { onOp: (member) => member.characterID === 2, previous: { 2: { stationID: 101, solarSystemID: 1, waiting: false } } });
  assert.equal(result.assignments[2].stationID, 101);
  assert.deepEqual(result.skipped, [2]);
});

test("a pilot on a PI trip keeps its base and work area, then is placed as before", () => {
  const { state, centers, placement } = world();
  centers.set(ceoCall({ stationID: 103, roles: ["mining", "combat"] }));
  const PI_SHIP = { hullID: "pi", typeID: 655, name: "Epithal" };
  // Group "Hauler": a group, but no hull class.
  GROUP_OF_TYPE[655] = "Hauler";
  GROUP_OF_TYPE[4] = "Battleship";
  try {
    const own = (characterID, careerRole, typeID) => pilot(characterID, typeID, { careerRole, hangar: [{ hullID: `${characterID}-1`, typeID }, PI_SHIP] });
    for (const member of [own(1, "miner", 1), own(2, "combat", 4), own(3, "explorer", 4), own(4, "logistics", 4)]) state.members.set(member.characterID, member);
    placement.refresh(CORP);
    const ids = [1, 2, 3, 4];
    const basesOf = () => ids.map((id) => placement.baseOf(state.members.get(id)).stationID);
    const areasOf = () => ids.map((id) => { const area = placement.workAreaOf(state.members.get(id)); return [area.stationID, area.radius]; });
    const board = (id, hullID) => state.members.set(id, { ...state.members.get(id), activeHullID: hullID });
    const before = [basesOf(), areasOf()];
    assert.ok(before[0].every((stationID) => stationID !== 101), "every base is away from the HQ");
    for (const id of ids) {
      board(id, "pi");
      state.onTrip.add(id);
    }
    placement.refresh(CORP);
    placement.refresh(CORP);
    assert.deepEqual([basesOf(), areasOf()], before);
    // The PI ship lost mid-trip: no hull, the base stays.
    board(3, null);
    placement.refresh(CORP);
    assert.deepEqual(basesOf(), before[0]);
    // Home again, in their own ships.
    for (const id of ids) {
      board(id, `${id}-1`);
      state.onTrip.delete(id);
    }
    placement.refresh(CORP);
    assert.deepEqual([basesOf(), areasOf()], before);
    // A pilot whose only ship is the PI ship keeps the base it had while it
    // trips; with no trip a hull of no class lives at the HQ, as before.
    state.members.set(3, { ...state.members.get(3), hangar: [PI_SHIP], activeHullID: "pi" });
    state.onTrip.add(3);
    placement.refresh(CORP);
    assert.equal(basesOf()[2], before[0][2]);
    state.onTrip.delete(3);
    placement.refresh(CORP);
    assert.equal(basesOf()[2], 101);
    assert.equal(placement.reasonOf(CORP, 3), "Its hull has no class, kept at the HQ.");
  } finally {
    delete GROUP_OF_TYPE[655];
    delete GROUP_OF_TYPE[4];
  }
});

// ---- step 5: the work area --------------------------------------------

test("workAreaOf: the base, its center's radius and the hull class's floor", () => {
  const { state, centers, placement } = world();
  centers.set(ceoCall({ stationID: 103, roles: ["mining"], radius: 2 }));
  state.members.set(1, pilot(1, 1));
  state.members.set(2, pilot(2, 2, { careerRole: "combat" }));
  state.members.set(3, pilot(3, 0));
  state.members.set(4, pilot(4, 2, { careerRole: "explorer" }));
  placement.refresh(CORP);
  assert.deepEqual(placement.workAreaOf(state.members.get(1)), { stationID: 103, solarSystemID: 3, radius: 2, floor: 0, kind: "mining", hullClass: "barge" });
  const fighterArea = placement.workAreaOf(state.members.get(2));
  assert.deepEqual([fighterArea.stationID, fighterArea.radius, fighterArea.floor, fighterArea.kind], [101, 1, 0.5, "combat"], "the HQ entry's radius (default 1)");
  const noHull = placement.workAreaOf(state.members.get(3));
  assert.deepEqual([noHull.stationID, noHull.floor, noHull.kind, noHull.hullClass], [101, -1, null, null], "no class: no filter");
  assert.equal(placement.workAreaOf(state.members.get(4)).kind, "combat", "an explorer is floored by the combat table");
  const homeless = createBasePlacement({ centers, listMembers: () => [], hullClasses, systemsWithin, securityOf });
  assert.equal(homeless.workAreaOf(state.members.get(1)), null, "no base and no HQ: no area");
});

test("areaSystems lists the base system first, then by jumps, at the floor or above", () => {
  const { placement } = world();
  // The HQ is Jita (0.9); Perimeter (0.8) is 1 jump away, Maurasi (0.9) 2.
  const area = { solarSystemID: 1, radius: 2, floor: 0.9 };
  assert.deepEqual(placement.areaSystems(area).map((entry) => entry.systemID), [1, 8]);
  assert.deepEqual(placement.areaSystems({ ...area, floor: 0.5 }).map((entry) => [entry.systemID, entry.jumps]), [[1, 0], [7, 1], [8, 2]]);
  assert.deepEqual(placement.areaSystems(null), []);
});

// ---- step 9: guards and combat cover -----------------------------------

const MINING_ONLY = ["mining"];
const hqNoRoles = () => center(101, { isHQ: true, roles: ["manufacturing"] });
const guarded = (stationID, guards, extra = {}) => center(stationID, { roles: MINING_ONLY, guards, ...extra });
const destroyer = (characterID, extra = {}) => fighter(characterID, { hullClass: "destroyer", hullName: "Catalyst", ...extra });
const cruiser = (characterID, extra = {}) => fighter(characterID, { hullClass: "cruiser", hullName: "Thorax", ...extra });
const venture = (characterID, extra = {}) => miner(characterID, { hullClass: "mining_frigate", hullName: "Venture", ...extra });
const guardsOf = (result, stationID) => Object.entries(result.assignments)
  .filter(([, entry]) => entry.guardOf === stationID).map(([id]) => Number(id)).sort((a, b) => a - b);

test("guards: the wanted number survive the base, the ones already there first, then the smallest margin", () => {
  // Saisio is 0.3: a frigate (0.5) does not survive, a destroyer (0.3) and a cruiser (0.1) do.
  const members = [fighter(1), destroyer(2), cruiser(3), cruiser(4, { homeStationID: 102, homeSystemID: 2 })];
  const result = place(members, [hqNoRoles(), guarded(102, 2)]);
  assert.deepEqual(guardsOf(result, 102), [2, 4], "pilot 4 is based there; then the destroyer (margin 0) beats the cruiser");
  assert.equal(result.assignments[4].reason, "Guards Station 102's miners (1 of 2).");
  assert.equal(result.assignments[2].reason, "Guards Station 102's miners (2 of 2).");
  assert.equal(result.assignments[2].waiting, false);
  assert.deepEqual(result.guards, { 102: { wanted: 2, present: 2 } });
  // The rest are placed as before (the frigate has no combat base: the HQ has no roles).
  assert.equal(result.assignments[1].guardOf, undefined);
});

test("guards: a pilot guards one base, and a base with no survivor stays short", () => {
  const members = [destroyer(1), destroyer(2), fighter(3)];
  const result = place(members, [hqNoRoles(), guarded(102, 2), guarded(103, 2)]);
  const all = [...guardsOf(result, 102), ...guardsOf(result, 103)];
  assert.deepEqual(all.sort(), [1, 2], "two guards over four slots, nobody twice; the frigate cannot guard 0.3");
  assert.equal(new Set(all).size, 2);
  assert.deepEqual(Object.values(result.guards).map((entry) => entry.present).sort(), [0, 2]);
});

test("guards: a guard with no hull or on an op keeps its slot but is not present", () => {
  const members = [destroyer(1), destroyer(2), destroyer(3, { hullClass: null }), destroyer(4)];
  const previous = { 3: { stationID: 102, solarSystemID: 2, stationName: "Station 102", waiting: false, guardOf: 102, reason: "Guards Station 102's miners (1 of 2)." } };
  const result = place(members, [hqNoRoles(), guarded(102, 2)], { previous });
  assert.equal(result.assignments[3].guardOf, 102, "the shipless guard keeps its assignment");
  assert.deepEqual(guardsOf(result, 102).filter((id) => id !== 3), [1], "its slot is held, so one more guard is placed");
  assert.deepEqual(result.guards[102], { wanted: 2, present: 1 });
  const busy = place([destroyer(1), destroyer(2)], [hqNoRoles(), guarded(102, 1)], {
    previous: { 1: { ...previous[3] } }, onOp: (member) => member.characterID === 1,
  });
  assert.deepEqual(busy.guards[102], { wanted: 1, present: 0 }, "on an op: not present, nobody else takes the slot");
  assert.equal(busy.assignments[1].guardOf, 102);
});

test("cover: a fully guarded base lowers a miner's floor one hull class", () => {
  const centers = [hqNoRoles(), guarded(102, 1)];
  const ventures = [venture(1), miner(2, { hullClass: "barge" }), miner(3, { hullClass: "exhumer", hullName: "Skiff" })];
  // Not guarded yet: a Venture needs 0.7, so it waits.
  assert.equal(place([venture(1)], centers).assignments[1].waiting, true);
  const result = place([...ventures, destroyer(9)], centers);
  assert.deepEqual(result.guards[102], { wanted: 1, present: 1 });
  assert.equal(result.assignments[1].stationID, 102);
  assert.equal(result.assignments[1].waiting, false);
  assert.equal(result.assignments[1].coverDependent, true);
  assert.equal(result.assignments[1].coverBy, "guards");
  assert.match(result.assignments[1].reason, /floor 0\.0\).*\(covered by guards\)\.$/);
  // The barge needed 0.0 anyway; the exhumer (-0.3) is not cover dependent.
  assert.equal(result.assignments[2].coverDependent, undefined);
  assert.equal(result.assignments[3].coverDependent, undefined);
  // The lowered floors: frigate -> barge -> exhumer -> industrial command, which keeps its own.
  assert.equal(coverFloorTenths(FLOORS.mining, "mining_frigate"), 0);
  assert.equal(coverFloorTenths(FLOORS.mining, "barge"), -3);
  assert.equal(coverFloorTenths(FLOORS.mining, "exhumer"), -3, "never above its own");
  assert.equal(coverFloorTenths(FLOORS.mining, "industrial_command"), 0);
  const command = place([miner(4, { hullClass: "industrial_command" }), destroyer(9)], centers, {
    floors: { ...FLOORS, mining: { ...FLOORS.mining, industrial_command: 0.5 } },
  });
  assert.equal(command.assignments[4].waiting, true, "industrial command keeps its own floor under cover");
});

test("cover: a base inside another center's combat staging radius lowers the floor, not the staging itself", () => {
  const near = (systemID, radius) => (systemID === 3 && radius >= 2 ? [{ systemID: 2, jumps: 2 }] : []);
  const staging = center(103, { roles: ["combat"], radius: 2 });
  const base = center(102, { roles: MINING_ONLY });
  const result = place([venture(1)], [hqNoRoles(), staging, base], { systemsWithin: near });
  assert.equal(result.assignments[1].stationID, 102);
  assert.equal(result.assignments[1].coverDependent, true);
  assert.equal(result.assignments[1].coverBy, "staging");
  assert.match(result.assignments[1].reason, /\(covered by Station 103's combat staging\)\.$/);
  // Outside the radius: no cover.
  assert.equal(place([venture(1)], [hqNoRoles(), staging, base], { systemsWithin: () => [] }).assignments[1].waiting, true);
  // A center with both roles does not cover itself.
  assert.equal(place([venture(1)], [hqNoRoles(), center(102, { radius: 2 })], { systemsWithin: () => [] }).assignments[1].waiting, true);
});

test("cover: a miner who would survive anyway is not cover dependent, so lost guards do not dock it", () => {
  const centers = [hqNoRoles(), guarded(102, 1)];
  const first = place([miner(2, { hullClass: "barge" }), venture(1), destroyer(9)], centers);
  const lost = place([miner(2, { hullClass: "barge" }), venture(1)], centers, { previous: first.assignments });
  assert.equal(lost.assignments[2].waiting, false);
  assert.equal(lost.assignments[1].waiting, true);
  assert.equal(lost.assignments[1].coverLost, true);
});

test("guards lost: dependent miners dock at their base and the CEO is told once per base", () => {
  const centers = [hqNoRoles(), guarded(102, 2)];
  const members = [venture(1), venture(2), miner(3, { hullClass: "barge" }), destroyer(8), destroyer(9)];
  const full = place(members, centers);
  assert.deepEqual(full.blockers, []);
  assert.deepEqual([1, 2].map((id) => full.assignments[id].coverDependent), [true, true]);
  // One guard is lost.
  const short = place(members.filter((member) => member.characterID !== 9), centers, { previous: full.assignments });
  assert.deepEqual(short.guards[102], { wanted: 2, present: 1 });
  for (const id of [1, 2]) {
    assert.equal(short.assignments[id].waiting, true);
    assert.equal(short.assignments[id].stationID, 102, "it stays at its base");
    assert.equal(short.assignments[id].reason, "Docked: Station 102 has 1 of 2 guards");
  }
  assert.equal(short.assignments[3].waiting, false, "a miner that does not depend on cover is unaffected");
  assert.deepEqual(short.blockers, [{
    code: "CENTER_COVER_LOST", typeID: 102, name: "2 miners docked at Station 102",
    reason: "1 of 2 guards. Replace the lost guards or move the miners.", goals: [],
  }]);
  // Still short next round: still docked, same blocker key.
  const again = place(members.filter((member) => member.characterID !== 9), centers, { previous: short.assignments });
  assert.deepEqual(again.blockers.map((entry) => [entry.code, entry.typeID]), [["CENTER_COVER_LOST", 102]]);
  assert.equal(again.assignments[1].waiting, true);
  // Guards restored: miners work again, no notice.
  const back = place(members, centers, { previous: again.assignments });
  assert.deepEqual(back.blockers, []);
  assert.equal(back.assignments[1].waiting, false);
  assert.equal(back.assignments[1].stationID, 102);
  assert.equal(back.assignments[1].coverDependent, true);
  // Staging cover that is still there keeps the miners working without guards.
  const stagingCentre = center(103, { roles: ["combat"], radius: 2 });
  const covered = place(members.filter((member) => member.characterID < 8), [...centers, stagingCentre], {
    previous: full.assignments, systemsWithin: (systemID) => (systemID === 3 ? [{ systemID: 2, jumps: 2 }] : []),
  });
  assert.equal(covered.assignments[1].waiting, false);
  assert.deepEqual(covered.blockers, []);
});

test("guards lost: a docked miner without a ship stays docked, and is freed when the guards are back", () => {
  const centers = [hqNoRoles(), guarded(102, 1)];
  const full = place([venture(1), destroyer(9)], centers);
  const short = place([venture(1)], centers, { previous: full.assignments });
  const podded = place([venture(1, { hullClass: null })], centers, { previous: short.assignments });
  assert.equal(podded.assignments[1].waiting, true);
  assert.deepEqual(podded.blockers.map((entry) => entry.name), ["1 miner docked at Station 102"]);
  const restored = place([venture(1, { hullClass: null }), destroyer(9)], centers, { previous: podded.assignments });
  assert.equal(restored.assignments[1].waiting, false);
  assert.deepEqual(restored.blockers, []);
});

function coverWorld() {
  const w = world();
  w.state.offices.push({ officeID: 105, stationID: 105, impounded: false });
  assert.equal(w.centers.set(ceoCall({ stationID: 0, roles: ["manufacturing"] })).success, true);
  assert.equal(w.centers.set(ceoCall({ stationID: 105, roles: ["mining"], guards: 1 })).success, true);
  return w;
}

test("a Pioneer (group Destroyer) is a mining frigate: covered, lowered floor like a Venture, and a floor even with no base", () => {
  const { state, placement } = coverWorld();
  state.members.set(1, pilot(1, 89240));
  state.members.set(3, pilot(3, 2, { careerRole: "combat" }));
  // Before any placement: no base saved, but the hull still gives its floor and class.
  const before = placement.workAreaOf(state.members.get(1));
  assert.deepEqual([before.kind, before.hullClass, before.floor], ["mining", "mining_frigate", 0.7], "not -1.0 with no class");
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, 105);
  const area = placement.workAreaOf(state.members.get(1));
  assert.deepEqual([area.stationID, area.floor, area.hullClass], [105, 0, "mining_frigate"], "the lowered cover floor");
  // A combat pilot in the same destroyer group is not touched by the mining table.
  state.members.set(4, pilot(4, 89240, { careerRole: "combat" }));
  const fighterArea = placement.workAreaOf(state.members.get(4));
  assert.deepEqual([fighterArea.kind, fighterArea.hullClass], ["combat", "destroyer"]);
});

test("workAreaOf uses the lowered floor for a cover dependent miner; summary counts guards", () => {
  const { state, placement } = coverWorld();
  // A Venture (floor 0.7), a barge pilot, and a frigate pilot who guards Rancer (0.5).
  state.members.set(1, pilot(1, 3));
  state.members.set(2, pilot(2, 1));
  state.members.set(3, pilot(3, 2, { careerRole: "combat" }));
  placement.refresh(CORP);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, 105);
  const venture_ = placement.workAreaOf(state.members.get(1));
  assert.deepEqual([venture_.stationID, venture_.floor, venture_.hullClass], [105, 0, "mining_frigate"], "the barge floor, not 0.7");
  assert.equal(placement.workAreaOf(state.members.get(2)).floor, 0, "a barge pilot is not cover dependent: its own floor");
  assert.equal(placement.assignmentOf(state.members.get(1)).coverDependent, true);
  assert.deepEqual(placement.summary(CORP).counts["105"], { miner: 2, combat: 1, guards: { wanted: 1, present: 1 } });
  assert.deepEqual(placement.summary(CORP).counts.hq.guards, { wanted: 0, present: 0 });
  // The guard is lost: the Venture docks and does no field work.
  state.members.delete(3);
  placement.refresh(CORP);
  assert.equal(placement.isWaiting(state.members.get(1)), true);
  assert.equal(placement.isWaiting(state.members.get(2)), false);
  assert.equal(placement.baseOf(state.members.get(1)).stationID, 105);
  assert.equal(placement.detailOf(state.members.get(1)).reason, "Docked: Station 105 has 0 of 1 guards");
  assert.deepEqual(placement.summary(CORP).counts["105"].guards, { wanted: 1, present: 0 });
  assert.deepEqual(placement.blockers(CORP).map((entry) => [entry.code, entry.typeID, entry.name]), [["CENTER_COVER_LOST", 105, "1 miner docked at Station 105"]]);
});

test("CENTER_COVER_LOST reaches the CEO's blockers, is mailed once per episode and clears", () => {
  const { state, centers, placement } = coverWorld();
  state.members.set(1, pilot(1, 3));
  state.members.set(3, pilot(3, 2, { careerRole: "combat" }));
  placement.refresh(CORP);
  const mails = [];
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: 101, note: null }) },
    staticData: { getBlueprintForProduct: () => null, getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null },
    readMembers: () => [],
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: state.hq } : null),
    sendMail: (mail) => { mails.push(mail); return { success: true }; },
    repo: memoryRepo(),
    now: () => state.clock,
    refreshMs: 60_000,
    centers,
    placements: placement,
  });
  const lost = () => planning.refresh(CORP).ceoBlockers.filter((entry) => entry.code === "CENTER_COVER_LOST");
  assert.deepEqual(lost(), []);
  const guard = state.members.get(3);
  state.members.delete(3);
  placement.refresh(CORP);
  assert.equal(lost().length, 1);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /1 miner docked at Station 105: 0 of 1 guards\. Replace the lost guards or move the miners\./);
  lost();
  assert.equal(mails.length, 1, "mailed once");
  state.members.set(3, guard);
  placement.refresh(CORP);
  assert.deepEqual(lost(), [], "cleared when the guards are full again");
  state.members.delete(3);
  placement.refresh(CORP);
  assert.equal(lost().length, 1);
  assert.equal(mails.length, 2, "a new episode is mailed again");
});

test("relocateCorp runs its member loop inside the stockPass dep, and only the loop", () => {
  const events = [];
  let inPass = false;
  const { centers, service, rows } = serviceWorld({
    stockPass: (fn) => { events.push("pass-start"); inPass = true; try { return fn(); } finally { inPass = false; events.push("pass-end"); } },
  });
  centers.set(ceoCall({ stationID: 103, roles: ["mining"] }));
  rows.set(2, pilot(2, 1));
  const result = service.relocateCorp(CORP);
  assert.equal(result.data.moving, 1);
  assert.deepEqual(events, ["pass-start", "pass-end"], "one pass around the loop");
  assert.equal(inPass, false);
});
