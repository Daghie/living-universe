"use strict";

require("./helpers/testEnv")();

// Operation centers step 10: miners move to a base whose area holds ore the
// plans lack (placement.js oreNeed / oreNeedHeld, basePlacement's 2 hour clock).

const test = require("node:test");
const assert = require("node:assert/strict");
const { placePilots } = require("../src/_secondary/playerCorporations/centers/placement");
const { createBasePlacement, ORE_HOLD_MS } = require("../src/_secondary/playerCorporations/centers/basePlacement");
const { createOperationCenters, shownSecurity } = require("../src/_secondary/playerCorporations/centers/operationCenters");
const { createHullClasses } = require("../src/_secondary/playerCorporations/centers/hullClasses");

const CORP = 98000001;
const CEO = 90000001;
const SYSTEMS = {
  1: { name: "Jita", security: 0.9459 },
  2: { name: "Saisio", security: 0.3 },
  5: { name: "Rancer", security: 0.5 },
  9: { name: "Outpost", security: -0.2 },
};
const STATIONS = { 101: 1, 102: 2, 105: 5, 109: 9 };
const DIST = { "1:2": 3, "1:5": 4, "1:9": 5, "2:5": 2 };
const jumps = (a, b) => (a === b ? 0 : DIST[`${a}:${b}`] ?? DIST[`${b}:${a}`] ?? 6);
const systemsWithin = (systemID, radius) => Object.keys(SYSTEMS).map(Number)
  .filter((id) => id !== systemID && jumps(systemID, id) <= radius).map((id) => ({ systemID: id, jumps: jumps(systemID, id) }));
const securityOf = (id) => (SYSTEMS[id] ? SYSTEMS[id].security : NaN);
const systemNameOf = (id) => (SYSTEMS[id] ? SYSTEMS[id].name : String(id));
const stationsInSystem = (systemID) => Object.entries(STATIONS).filter(([, system]) => system === systemID)
  .map(([id]) => ({ stationID: Number(id), stationName: `Station ${id}` }));

function center(stationID, extra = {}) {
  const systemID = STATIONS[stationID];
  return {
    key: extra.isHQ ? "hq" : String(stationID), stationID, isHQ: false, stationName: `Station ${stationID}`,
    solarSystemID: systemID, systemName: SYSTEMS[systemID].name, security: shownSecurity(SYSTEMS[systemID].security),
    roles: ["mining"], radius: 0, guards: 0, decommissioned: false, officeID: stationID, lost: false, ...extra,
  };
}
const FLOORS = {
  combat: { frigate: 0.5, destroyer: 0.3, cruiser: 0.1, battlecruiser: -0.3, battleship: -1.0 },
  mining: { mining_frigate: 0.7, barge: 0.0, exhumer: -0.3, industrial_command: 0.0 },
};
const miner = (characterID, extra = {}) => ({
  characterID, careerRole: "miner", state: "active", homeStationID: 101, homeSystemID: 1, hullClass: "barge", hullName: "Retriever", ...extra,
});
const classOf = (member) => (member.hullClass ? { kind: "mining", hullClass: member.hullClass, hullName: member.hullName } : null);
const HQ = center(101, { isHQ: true, roles: ["manufacturing"] });
const NEED = { score: 5, ores: ["Veldspar", "Scordite"], minerals: ["Tritanium"] };

function place(members, centers, extra = {}) {
  return placePilots({
    corporationID: CORP, members, centers, floors: FLOORS, classOf, hqStationID: 101,
    systemsWithin, securityOf, jumps, stationsInSystem, systemNameOf, ...extra,
  });
}
const stations = (result) => Object.fromEntries(Object.entries(result.assignments).map(([id, entry]) => [id, entry.stationID]));
const four = [1, 2, 3, 4].map((id) => miner(id));
const bases = [HQ, center(102), center(105)];

test("without a held need nobody is moved for ore", () => {
  const result = place(four, bases, { oreNeed: { 105: NEED }, oreNeedHeld: false });
  assert.deepEqual(Object.values(stations(result)), [102, 102, 102, 102]);
});

test("a held need moves at most half the miners (rounded up) to the base with the ore, and says why", () => {
  const result = place(four, bases, { oreNeed: { 105: NEED }, oreNeedHeld: true });
  assert.deepEqual(stations(result), { 1: 105, 2: 105, 3: 102, 4: 102 });
  assert.equal(result.assignments[1].oreFor, true);
  assert.equal(result.assignments[1].reason, "Mines Veldspar, Scordite for the Tritanium the plans lack: Rancer (0.5).");
  assert.equal(result.assignments[3].oreFor, undefined);
  assert.match(result.assignments[3].reason, /^Lowest-security mining base/);
  const odd = place([1, 2, 3].map((id) => miner(id)), bases, { oreNeed: { 105: NEED }, oreNeedHeld: true });
  assert.equal(Object.values(odd.assignments).filter((entry) => entry.oreFor).length, 2, "3 miners: 2 move");
  const one = place([miner(1)], bases, { oreNeed: { 105: NEED }, oreNeedHeld: true });
  assert.equal(one.assignments[1].stationID, 105, "1 miner: 1 moves");
});

test("a miner whose default base already has needed ore stays, and an unreachable base does not count", () => {
  const here = place(four, bases, { oreNeed: { 102: { ...NEED, score: 2 }, 105: NEED }, oreNeedHeld: true });
  assert.deepEqual(Object.values(stations(here)), [102, 102, 102, 102]);
  assert.equal(Object.values(here.assignments).some((entry) => entry.oreFor), false);
  // Outpost (-0.2) is under the barge floor 0.0: it holds ore but the miners do not qualify.
  const deep = place(four, [HQ, center(102), center(109)], { oreNeed: { 109: NEED }, oreNeedHeld: true });
  assert.deepEqual(Object.values(stations(deep)), [102, 102, 102, 102]);
});

test("oreNeed may be a function of the center and the miner's floor", () => {
  const asked = [];
  const result = place([miner(1)], bases, {
    oreNeedHeld: true,
    oreNeed: (found, floorTenths) => { asked.push([found.stationID, floorTenths]); return found.stationID === 105 ? NEED : { score: 0, ores: [], minerals: [] }; },
  });
  assert.equal(result.assignments[1].stationID, 105);
  assert.ok(asked.some(([station, floor]) => station === 105 && floor === 0));
});

test("a miner moved for ore stays while the need is held, even when the shortfall is gone, and returns after", () => {
  const first = place(four, bases, { oreNeed: { 105: NEED }, oreNeedHeld: true });
  // Shortfall gone for less than 2 hours: oreNeedHeld is still true, oreNeed empty.
  const sticky = place(four, bases, { oreNeed: {}, oreNeedHeld: true, previous: first.assignments });
  assert.deepEqual(stations(sticky), { 1: 105, 2: 105, 3: 102, 4: 102 });
  assert.equal(sticky.assignments[1].oreFor, true);
  assert.equal(sticky.assignments[1].reason, first.assignments[1].reason);
  // Gone for 2 hours: back to the default rule.
  const back = place(four, bases, { oreNeed: {}, oreNeedHeld: false, previous: sticky.assignments });
  assert.deepEqual(Object.values(stations(back)), [102, 102, 102, 102]);
});

test("moved miners are kept first when the cap is tight", () => {
  const first = place(four, bases, { oreNeed: { 105: NEED }, oreNeedHeld: true });
  // Miners 3 and 4 now sit at Rancer too; the cap keeps 1 and 2 (moved before) there.
  const members = four.map((member) => ({ ...member, homeStationID: 105, homeSystemID: 5 }));
  const next = place(members, bases, { oreNeed: { 105: NEED }, oreNeedHeld: true, previous: first.assignments });
  assert.deepEqual([1, 2].map((id) => next.assignments[id].oreFor), [true, true]);
});

// ---- basePlacement: the clock and the need per center ----

function world({ oreIn = null } = {}) {
  const state = { clock: 1_000_000, short: { 34: 1000 }, members: [1, 2, 3, 4].map((id) => ({
    ...miner(id), corporationID: CORP, hangar: [{ hullID: `${id}-1`, typeID: 1 }], activeHullID: `${id}-1`,
  })) };
  const rows = {};
  const repo = {
    read: (table, path) => ({ success: true, data: rows[path] ? JSON.parse(JSON.stringify(rows[path])) : undefined }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
  const centers = createOperationCenters({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: 101 } : null),
    getCorporationOffices: () => [101, 102, 105].map((stationID) => ({ officeID: stationID, stationID, impounded: false })),
    getStationByID: (id) => (STATIONS[id] ? { stationID: id, stationName: `Station ${id}`, solarSystemID: STATIONS[id] } : null),
    getSolarSystem: (id) => (SYSTEMS[id] ? { solarSystemID: id, solarSystemName: SYSTEMS[id].name, security: SYSTEMS[id].security } : null),
    jumps, repo,
  });
  for (const stationID of [102, 105]) assert.equal(centers.set({ corporationID: CORP, characterID: CEO, stationID, roles: ["mining"], radius: 0 }).success, true);
  const ORE_AT = { 1: [], 2: [18], 5: [1230], 9: [] };
  const scores = { 18: 0, 1230: 4 };
  const placement = createBasePlacement({
    centers,
    listMembers: () => JSON.parse(JSON.stringify(state.members)),
    hullClasses: createHullClasses({ groupNameOf: () => "Mining Barge" }),
    systemsWithin, securityOf, jumps, stationsInSystem, systemNameOf,
    home: { resolve: () => ({ stationID: 101, solarSystemID: 1, stationName: "Station 101" }) },
    shortfallOf: () => state.short,
    oreIn: oreIn || ((systemID) => ORE_AT[systemID] || []),
    oreScore: (typeID) => scores[typeID] || 0,
    typeName: (typeID) => ({ 18: "Plagioclase", 1230: "Veldspar", 34: "Tritanium" })[typeID] || `type ${typeID}`,
    repo, table: "t", now: () => state.clock,
  });
  return { state, placement, rows };
}
const baseOf = (placement, state, id) => placement.baseOf(state.members.find((member) => member.characterID === id)).stationID;

test("basePlacement moves miners for ore only after the shortfall held 2 hours, and keeps them until it is gone 2 hours", () => {
  const { state, placement, rows } = world();
  placement.refresh(CORP);
  assert.deepEqual([1, 2, 3, 4].map((id) => baseOf(placement, state, id)), [102, 102, 102, 102], "not held yet");
  state.clock += ORE_HOLD_MS - 1;
  placement.refresh(CORP);
  assert.deepEqual([1, 2, 3, 4].map((id) => baseOf(placement, state, id)), [102, 102, 102, 102], "one ms short of 2 hours");
  state.clock += 1;
  placement.refresh(CORP);
  assert.deepEqual([1, 2, 3, 4].map((id) => baseOf(placement, state, id)), [105, 105, 102, 102]);
  assert.match(placement.detailOf(state.members[0]).reason, /^Mines Veldspar for the Tritanium the plans lack: Rancer \(0\.5\)\.$/);
  assert.equal(rows[`/placements/${CORP}`].ore.active, true);
  // The shortfall ends: the moved miners stay for 2 hours.
  state.short = {};
  state.clock += 60_000;
  placement.refresh(CORP);
  state.clock += ORE_HOLD_MS - 61_000;
  placement.refresh(CORP);
  assert.deepEqual([1, 2].map((id) => baseOf(placement, state, id)), [105, 105], "still within 2 hours without it");
  state.clock += 61_000;
  placement.refresh(CORP);
  assert.deepEqual([1, 2, 3, 4].map((id) => baseOf(placement, state, id)), [102, 102, 102, 102]);
  assert.equal(rows[`/placements/${CORP}`].ore.active, false);
});

test("a shortfall that flickers away resets its clock, and an unknown shortfall (null) changes nothing", () => {
  const { state, placement } = world();
  placement.refresh(CORP);
  state.clock += ORE_HOLD_MS - 60_000;
  state.short = {};
  placement.refresh(CORP);
  state.short = { 34: 1000 };
  state.clock += 120_000;
  placement.refresh(CORP);
  state.clock += ORE_HOLD_MS - 60_000;
  placement.refresh(CORP);
  assert.deepEqual([1, 2, 3, 4].map((id) => baseOf(placement, state, id)), [102, 102, 102, 102], "the clock began again");
  state.short = null;
  state.clock += 5 * ORE_HOLD_MS;
  placement.refresh(CORP);
  assert.deepEqual([1, 2, 3, 4].map((id) => baseOf(placement, state, id)), [102, 102, 102, 102], "null is not a held need");
});

test("miningOreScore answers the best score of any mining base's area", () => {
  const { placement } = world();
  assert.equal(placement.miningOreScore(CORP, { 34: 10 }), 4);
  assert.equal(placement.miningOreScore(CORP, {}), 0);
});

test("oreSystemsOf lists the systems miningOreScore reads the ore of, each once", () => {
  const read = [];
  // An oreIn that records what it is asked.
  const { placement: asked } = world({ oreIn: (systemID) => { read.push(systemID); return [1230]; } });
  asked.miningOreScore(CORP, { 34: 10 });
  assert.deepEqual([...asked.oreSystemsOf(CORP)].sort(), [...new Set(read)].sort());
  assert.ok(read.length > 0);
});
