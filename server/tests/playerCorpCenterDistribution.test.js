"use strict";

require("./helpers/testEnv")();

// Corp Centers pilot distribution (owner Q1-Q8, 5 Dec 2026): the auto/even
// switch, a per-center per-role minimum kept in both modes, and the empty
// center's card line + CEO mail. Rows R1-R15 of
// drive1 lu/internal-docs/go1q-35-centers-distribution-scope-20261203.md, plus the
// owner's Q6 (a minimum field for every role) and Q8 (one mail per center per
// empty spell).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { placePilots } = require("../src/_secondary/playerCorporations/centers/placement");
const { createOperationCenters, shownSecurity, ROLES } = require("../src/_secondary/playerCorporations/centers/operationCenters");
const { createBasePlacement } = require("../src/_secondary/playerCorporations/centers/basePlacement");
const { createHullClasses } = require("../src/_secondary/playerCorporations/centers/hullClasses");
const { createPlaces } = require("../src/_secondary/playerCorporations/places");
const { createPlanning, setActivePlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { buildCorpDependencies, CORP_WINDOW_FILE } = require("../src/_secondary/playerCorporations/luCommandBridge");

const CORP = 98000001;
const CEO = 90000001;

// ---- a small universe -------------------------------------------------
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
  10: { name: "Edge", security: 0.2 },
};
const STATIONS = { 101: 1, 102: 2, 103: 3, 104: 4, 105: 5, 106: 6, 107: 7, 108: 8, 109: 9, 110: 10 };
const DIST = { "1:7": 1, "1:8": 2, "1:2": 3, "1:3": 3, "1:4": 4, "1:5": 4, "1:6": 4, "1:9": 5, "1:10": 4, "7:8": 1 };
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
  characterID, careerRole: "miner", state: "active", homeStationID: 101, homeSystemID: 1,
  hullClass: "barge", hullName: "Retriever", ...extra,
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
const HQ = center(101, { isHQ: true, roles: [] });
const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
const countAt = (result, stationID) => Object.values(result.assignments)
  .filter((entry) => entry.stationID === stationID && entry.waiting !== true).length;
const byStation = (result) => [...new Set(Object.values(result.assignments).map((entry) => entry.stationID))].sort()
  .map((stationID) => [stationID, countAt(result, stationID)]);
// On the base (e36cdeb2c) these methods do not exist: fail each row with a
// clear assertion rather than a TypeError.
const hasDistribution = (centers) => assert.equal(typeof centers.setDistribution, "function",
  "operationCenters has no setDistribution (base e36cdeb2c: the distribution field does not exist)");

// ---- (a) auto vs even -------------------------------------------------

test("R1 even: 10 barges over mining bases 0.3 and 0.5 get 5 and 5 (base: 10 and 0)", () => {
  const centers = [HQ, center(102, { roles: ["mining"] }), center(105, { roles: ["mining"] })];
  const result = place(ids(1, 10).map((id) => miner(id)), centers, { distribution: { mode: "even" } });
  assert.deepEqual(byStation(result), [[102, 5], [105, 5]]);
});

test("R6 auto regression (guard row): the same 10 barges all take the 0.3 base", () => {
  const centers = [HQ, center(102, { roles: ["mining"] }), center(105, { roles: ["mining"] })];
  const result = place(ids(1, 10).map((id) => miner(id)), centers, { distribution: { mode: "auto" } });
  assert.deepEqual(byStation(result), [[102, 10]]);
  assert.match(result.assignments[1].reason, /^Lowest-security mining base /);
});

// ---- (b) per-center per-role minimums ---------------------------------

test("R2 even with minimums A=3 B=2 C=10 over 15 combat pilots lands 3/2/10", () => {
  const centers = [HQ,
    center(102, { roles: ["combat"] }), center(104, { roles: ["combat"] }), center(105, { roles: ["combat"] })];
  const distribution = { mode: "even", overrides: { 102: { combat: 3 }, 104: { combat: 2 }, 105: { combat: 10 } } };
  const result = place(ids(1, 15).map((id) => fighter(id, { hullClass: "cruiser", hullName: "Caracal" })), centers, { distribution });
  assert.deepEqual(byStation(result), [[102, 3], [104, 2], [105, 10]]);
});

test("R3 a minimum is kept in auto mode too: only C=10 pulls pilots off the low band", () => {
  const centers = [HQ,
    center(102, { roles: ["combat"] }), center(104, { roles: ["combat"] }), center(105, { roles: ["combat"] })];
  const distribution = { mode: "auto", overrides: { 105: { combat: 10 } } };
  const result = place(ids(1, 15).map((id) => fighter(id, { hullClass: "cruiser", hullName: "Caracal" })), centers, { distribution });
  assert.deepEqual(byStation(result), [[102, 3], [104, 2], [105, 10]]);
});

test("R4 minimums over the pilots: smallest target first (ties station ID), short says wants/has", () => {
  const centers = [HQ, center(102, { roles: ["mining"] }), center(104, { roles: ["mining"] })];
  const distribution = { mode: "even", overrides: { 102: { mining: 10 }, 104: { mining: 10 } } };
  const result = place(ids(1, 15).map((id) => miner(id)), centers, { distribution });
  assert.deepEqual(byStation(result), [[102, 10], [104, 5]]);
  assert.equal(result.notes["104"].miner.short, "Wants 10 miners, has 5.");
  assert.equal((((result.notes["102"] || {}).miner) || {}).short, undefined, "102 got its minimum: no line");
});

test("R5 a minimum on a role-off, lost or decommissioned center is ignored; the rest split", () => {
  const centers = [HQ,
    center(102, { roles: ["mining"] }), center(103, { roles: ["mining"] }),
    center(104, { roles: ["mining"], lost: true }),
    center(105, { roles: ["mining"], decommissioned: true }),
    center(110, { roles: [] })];
  const distribution = {
    mode: "even",
    overrides: { 102: { mining: 3 }, 104: { mining: 3 }, 105: { mining: 3 }, 110: { mining: 3 } },
  };
  const result = place(ids(1, 10).map((id) => miner(id)), centers, { distribution });
  // Only 102 carries a live minimum (3); 103, with no minimum, takes the rest
  // (Q4: leftovers to the centers without one first); the others are ignored.
  assert.deepEqual(byStation(result), [[102, 3], [103, 7]]);
  assert.equal(result.notes["104"], undefined);
  assert.equal(result.notes["105"], undefined);
  assert.equal(result.notes["110"], undefined);
});

test("R7 stability: running the placement again with its own assignments moves nobody", () => {
  const centers = [HQ,
    center(102, { roles: ["combat"] }), center(104, { roles: ["combat"] }), center(105, { roles: ["combat"] })];
  const distribution = { mode: "even", overrides: { 102: { combat: 3 }, 104: { combat: 2 }, 105: { combat: 10 } } };
  const members = ids(1, 15).map((id) => fighter(id, { hullClass: "cruiser", hullName: "Caracal" }));
  const first = place(members, centers, { distribution });
  assert.deepEqual(byStation(first), [[102, 3], [104, 2], [105, 10]], "the minimums placed before the stability check");
  const again = place(members, centers, { distribution, previous: first.assignments });
  const stations = (result) => Object.fromEntries(Object.entries(result.assignments).map(([id, entry]) => [id, entry.stationID]));
  assert.deepEqual(stations(again), stations(first));
  // The auto mode with a minimum is stable too.
  const auto = { mode: "auto", overrides: { 105: { combat: 10 } } };
  const autoFirst = place(members, centers, { distribution: auto });
  assert.deepEqual(byStation(autoFirst), [[102, 3], [104, 2], [105, 10]], "the auto minimum placed too");
  const autoAgain = place(members, centers, { distribution: auto, previous: autoFirst.assignments });
  assert.deepEqual(stations(autoAgain), stations(autoFirst));
});

test("R15 the counts shape stays pinned: notes never leak into counts", () => {
  const w = residentWorld();
  w.centers.set({ corporationID: CORP, characterID: CEO, stationID: 0, roles: [] });
  w.centers.set({ corporationID: CORP, characterID: CEO, stationID: 102, roles: ["mining"] });
  w.state.members.set(1, pilot(1, 1));
  w.placement.refresh(CORP);
  const summary = w.placement.summary(CORP);
  assert.deepEqual(Object.keys(summary.counts["102"]).sort(), ["combat", "guards", "miner"]);
  assert.equal(summary.counts["102"].miner, 1);
});

// ---- (c) the empty qualified center -----------------------------------

test("R8 empty text auto names the lowest-security base that takes them", () => {
  const centers = [HQ, center(102, { roles: ["mining"] }), center(105, { roles: ["mining"] })];
  const result = place(ids(1, 10).map((id) => miner(id)), centers, { distribution: { mode: "auto" } });
  assert.equal(countAt(result, 105), 0);
  assert.equal(result.notes["105"].miner.empty, "Auto: Saisio (0.3) is the lowest-security mining base; it takes them.");
});

test("R9 empty text even with fewer pilots than bases", () => {
  const centers = [HQ,
    center(102, { roles: ["mining"] }), center(104, { roles: ["mining"] }), center(105, { roles: ["mining"] })];
  const result = place([miner(1), miner(2)], centers, { distribution: { mode: "even" } });
  const empty = ["102", "104", "105"].filter((key) => countAt(result, Number(key)) === 0);
  assert.equal(empty.length, 1);
  assert.equal(result.notes[empty[0]].miner.empty, "Even split: fewer pilots than bases.");
});

test("R10 empty text floors and radius explain why no hull reaches the center", () => {
  // The floor: a 0.2 combat center, cruisers floored at 0.3.
  const floored = place([fighter(1, { hullClass: "cruiser", hullName: "Caracal" })],
    [HQ, center(110, { roles: ["combat"] })],
    { floors: { ...FLOORS, combat: { ...FLOORS.combat, cruiser: 0.3 } } });
  assert.equal(floored.notes["110"].combat.empty, "No cruiser may work at 0.2 (floor 0.3).");
  // The radius: the center shows 0.5 but its system is 0.4, so nothing in reach meets 0.5.
  const liar = center(104, { roles: ["combat"], security: 0.5 });
  const radius = place([fighter(2)], [HQ, liar]);
  assert.equal(radius.notes["104"].combat.empty, "No system at 0.5+ in its 1-jump radius.");
});

test("the empty note is not a blocker when no pilot of the corp could work there", () => {
  const floored = place([fighter(1, { hullClass: "cruiser", hullName: "Caracal" })],
    [HQ, center(110, { roles: ["combat"] })],
    { floors: { ...FLOORS, combat: { ...FLOORS.combat, cruiser: 0.3 } } });
  assert.deepEqual(floored.blockers.filter((entry) => entry.code === "CENTER_EMPTY_QUALIFIED"), [],
    "nobody can fill it: no CEO mail for it");
  assert.ok(floored.notes["110"].combat.empty, "the card still explains it");
});

// ---- R14: ore moves and guard fills respect a minimum ------------------

test("R14 an ore move never takes an overridden center below its minimum", () => {
  const centers = [HQ, center(102, { roles: ["mining"] }), center(104, { roles: ["mining"] }), center(105, { roles: ["mining"] })];
  const oreNeed = (entry) => (entry.key === "105" ? { score: 1, ores: ["Veldspar"], minerals: ["Tritanium"] } : null);
  const held = { oreNeedHeld: true, oreNeed };
  // Two miners, minimum 2 at the low base: nobody may leave for the ore base.
  const kept = place([miner(1), miner(2)], centers, { ...held, distribution: { mode: "auto", overrides: { 102: { mining: 2 } } } });
  assert.deepEqual(byStation(kept), [[102, 2]]);
  // Minimum 1: the surplus miner does move for the ore.
  const moved = place([miner(1), miner(2)], centers, { ...held, distribution: { mode: "auto", overrides: { 102: { mining: 1 } } } });
  assert.equal(countAt(moved, 102), 1);
  assert.equal(countAt(moved, 105), 1);
});

test("R14 a guard fill never takes a combat pilot an overridden staging needs", () => {
  const centers = [
    HQ,
    center(107, { roles: ["combat"] }),
    center(108, { roles: ["mining"], guards: 2 }),
  ];
  const based = (id) => fighter(id, { homeStationID: 107, homeSystemID: 7 });
  const members = [based(1), based(2)];
  const previous = {
    1: { stationID: 107, solarSystemID: 7, stationName: "Station 107", waiting: false },
    2: { stationID: 107, solarSystemID: 7, stationName: "Station 107", waiting: false },
  };
  const result = place(members, centers, { previous, distribution: { mode: "auto", overrides: { 107: { combat: 2 } } } });
  assert.deepEqual(byStation(result), [[107, 2]], "both stay at the staging");
  assert.deepEqual(result.guards["108"], { wanted: 2, present: 0 }, "the guard slots stay empty");
  // Without the minimum the same pilots are taken as guards (the guard fill is the base behaviour).
  const unguarded = place(members, centers, { previous });
  assert.deepEqual(byStation(unguarded), [[108, 2]]);
  assert.equal(unguarded.assignments[1].guardOf, 108);
});

// ---- R12: persistence and migration ------------------------------------

const OC_CORP = 98000002;
const OC_HQ = 60000001;
const OC_SAISIO = 60000002;
const OC_STRUCT = 1030000000001;

function ocRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => ({ success: true, data: rows[path] }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
}

function ocWorld() {
  const state = {
    rows: {}, hq: OC_HQ,
    offices: [{ officeID: 1, stationID: OC_HQ }, { officeID: 2, stationID: OC_SAISIO }, { officeID: 9, stationID: OC_STRUCT }],
    structure: { structureID: OC_STRUCT, name: "Acme - Raitaru", solarSystemID: 2, state: 110, serviceStates: { 1: 1, 3: 1, 21: 1 } },
  };
  const repo = ocRepo();
  const stations = {
    [OC_HQ]: { stationID: OC_HQ, stationName: "Jita IV - Moon 4", solarSystemID: 1 },
    [OC_SAISIO]: { stationID: OC_SAISIO, stationName: "Saisio VII - Moon 1", solarSystemID: 2 },
  };
  const places = createPlaces({
    worldData: {
      getStationByID: (id) => stations[id] || null,
      getStructureByID: (id) => (id === OC_STRUCT ? state.structure : null),
    },
  });
  const build = () => createOperationCenters({
    getCorporationRecord: () => ({ corporationID: OC_CORP, stationID: state.hq, ceoID: 1 }),
    getCorporationOffices: () => state.offices,
    getStationByID: (id) => places.placeByID(id),
    getSolarSystem: (id) => ({ solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 }),
    jumps,
    repo,
    table: "t",
    now: () => 1_000_000,
  });
  const ceo = (fields) => ({ corporationID: OC_CORP, characterID: 1, ...fields });
  return { state, repo, build, ceo };
}

test("R12 setDistribution: mode and every role's minimum persist across an instance; old rows read auto", () => {
  const w = ocWorld();
  const centers = w.build();
  hasDistribution(centers);
  centers.set(ceoStation(w));
  assert.deepEqual(centers.of(OC_CORP).distribution.mode, "auto");
  assert.equal(centers.setDistribution(w.ceo({ mode: "even" })).success, true);
  assert.equal(centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role: "mining", minimum: 5 })).success, true);
  assert.equal(centers.setDistribution(w.ceo({ stationID: 0, role: "combat", minimum: 2 })).success, true);
  // Q6: every role takes a minimum, not only miner and combat.
  for (const role of ["manufacturing", "research", "refining", "trade"]) {
    assert.equal(centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role, minimum: 1 })).success, true, role);
  }
  const again = w.build().of(OC_CORP).distribution;
  assert.equal(again.mode, "even");
  assert.deepEqual(again.overrides[String(OC_SAISIO)],
    { mining: 5, manufacturing: 1, research: 1, refining: 1, trade: 1 });
  assert.deepEqual(again.overrides.hq, { combat: 2 });
  // The saved row carries it and clamp copies it.
  assert.deepEqual(w.repo.rows["/centers/98000002"].distribution.overrides[String(OC_SAISIO)].mining, 5);
  // A center edit keeps the mode and the minimums.
  assert.equal(w.build().set(w.ceo({ stationID: OC_SAISIO, radius: 3 })).success, true);
  const edited = w.build().of(OC_CORP).distribution;
  assert.equal(edited.mode, "even");
  assert.equal(edited.overrides[String(OC_SAISIO)].mining, 5);
  // An old {centers, floors} row (no distribution) reads auto with no minimums.
  w.repo.rows["/centers/98000002"] = { centers: { hq: { roles: ["mining"], radius: 2 } }, floors: {} };
  const old = w.build().of(OC_CORP).distribution;
  assert.equal(old.mode, "auto");
  assert.deepEqual(old.overrides, {});
});

test("R12 removeCenter deletes the center's minimums; a minimum 0 clears one role", () => {
  const w = ocWorld();
  const centers = w.build();
  hasDistribution(centers);
  centers.set(ceoStation(w));
  centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role: "mining", minimum: 4 }));
  centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role: "combat", minimum: 2 }));
  assert.equal(centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role: "mining", minimum: 0 })).success, true);
  assert.deepEqual(centers.of(OC_CORP).distribution.overrides[String(OC_SAISIO)], { combat: 2 });
  assert.equal(centers.removeCenter(w.ceo({ stationID: OC_SAISIO })).success, true);
  assert.deepEqual(centers.of(OC_CORP).distribution.overrides[String(OC_SAISIO)], undefined);
});

function ceoStation(w) {
  return { corporationID: OC_CORP, characterID: 1, stationID: OC_SAISIO, roles: ["mining", "combat"] };
}

test("R12 refusals: bad mode, bad role, bad minimum, unknown station, not the CEO", () => {
  const w = ocWorld();
  const centers = w.build();
  hasDistribution(centers);
  centers.set(ceoStation(w));
  assert.equal(centers.setDistribution(w.ceo({ mode: "sometimes" })).errorMsg, "PLAYER_CORP_CENTER_DISTRIBUTION_INVALID");
  assert.equal(centers.setDistribution(w.ceo({})).errorMsg, "PLAYER_CORP_CENTER_DISTRIBUTION_INVALID");
  assert.equal(centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role: "pirate", minimum: 1 })).errorMsg, "PLAYER_CORP_CENTER_ROLE_INVALID");
  for (const minimum of [-1, 1000, 1.5, "x"]) {
    assert.equal(centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role: "mining", minimum })).errorMsg,
      "PLAYER_CORP_CENTER_MINIMUM_INVALID", String(minimum));
  }
  assert.equal(centers.setDistribution(w.ceo({ stationID: 60000999, role: "mining", minimum: 1 })).errorMsg, "PLAYER_CORP_CENTER_UNKNOWN");
  assert.equal(centers.setDistribution({ corporationID: OC_CORP, characterID: 2, mode: "even" }).errorMsg, "PLAYER_CORP_NOT_CEO");
});

test("R12 the service-state save keeps the distribution (the row is rewritten, not reset)", () => {
  const w = ocWorld();
  const centers = w.build();
  hasDistribution(centers);
  centers.setDistribution(w.ceo({ mode: "even" }));
  assert.equal(centers.set(w.ceo({ stationID: OC_STRUCT, roles: ["manufacturing"] })).success, true);
  centers.setDistribution(w.ceo({ stationID: OC_STRUCT, role: "manufacturing", minimum: 3 }));
  assert.deepEqual(centers.serviceBlockers(OC_CORP), [], "online: offered is recorded, nothing to notice");
  w.state.structure.serviceStates = { 1: 1, 3: 1, 21: 2 };
  const notices = centers.serviceBlockers(OC_CORP);
  assert.equal(notices.length, 1);
  const saved = w.repo.rows["/centers/98000002"].distribution;
  assert.equal(saved.mode, "even");
  assert.equal(saved.overrides[String(OC_STRUCT)].manufacturing, 3);
});

test("the card block: fields for the roles on, ignored minima for the rest (Q5/Q6)", () => {
  const w = ocWorld();
  const centers = w.build();
  hasDistribution(centers);
  centers.set(w.ceo({ stationID: OC_SAISIO, roles: ROLES }));
  centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role: "mining", minimum: 4 }));
  centers.setDistribution(w.ceo({ stationID: OC_SAISIO, role: "trade", minimum: 2 }));
  centers.set(w.ceo({ stationID: OC_SAISIO, roles: ["mining", "combat"] }));
  const view = w.build().of(OC_CORP);
  const block = view.centers.find((entry) => entry.stationID === OC_SAISIO).distribution;
  assert.deepEqual(block.minimums, { mining: 4, trade: 2 });
  assert.deepEqual(block.fields.map(([role]) => role), ["mining", "combat"], "a field for every role the center has on");
  assert.deepEqual(block.ignored, ["Trade hub: 2 kept; the role is off, so it is ignored."]);
  assert.ok(block.hint.startsWith("At least this many stay here"));
  // Q-CEN6=A (owner, 5 Dec) + C1c wording (7 Dec): manufacturing and research
  // minima move builders, so their server-sent text says so; mining and combat
  // keep the minimum rule; refining and trade keep "not used for placement
  // yet". On the base e36cdeb2c the fields are [role, word] pairs, so the
  // third element is undefined: red.
  centers.set(w.ceo({ stationID: OC_SAISIO, roles: ROLES }));
  const all = w.build().of(OC_CORP).centers.find((entry) => entry.stationID === OC_SAISIO).distribution;
  assert.deepEqual(all.fields.map(([role]) => role), [...ROLES], "a field for every role the center has on");
  const placementHint = Object.fromEntries(all.fields.map(([role, , hint]) => [role, hint]));
  for (const role of ["mining", "combat", "miningLogistics", "combatLogistics"]) {
    assert.ok(placementHint[role].startsWith("At least this many stay here"), `${role}: ${placementHint[role]}`);
  }
  for (const role of ["manufacturing", "research"]) {
    assert.equal(placementHint[role], "Builders move here to meet this minimum.", role);
  }
  for (const role of ["refining", "trade"]) {
    assert.equal(placementHint[role], "not used for placement yet.", role);
  }
  // The label travels complete ("Miners here"), drawn as sent by the window.
  assert.deepEqual(all.fields.map(([, label]) => label),
    ["Miners here", "Combat here", "Manufacturing here", "Research here", "Refining here", "Trade here",
      "Mining Logistics here", "Combat Supply Hauler here"]);
});

// ---- R13: planning + bridge -------------------------------------------

function planningWorld() {
  const w = ocWorld();
  const centers = w.build();
  const called = [];
  const rolls = [];
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: OC_HQ, note: null }) },
    staticData: { getBlueprintForProduct: () => null, getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null },
    readMembers: () => [],
    getCorporationRecord: () => ({ corporationID: OC_CORP, corporationName: "Test", ceoID: 1, stationID: OC_HQ }),
    sendMail: (mail) => { rolls.push(mail); return { success: true }; },
    repo: w.repo,
    now: () => 1_000_000,
    refreshMs: 60_000,
    centers,
    onCentersChanged: (corporationID) => { called.push(corporationID); },
  });
  centers.set({ corporationID: OC_CORP, characterID: 1, stationID: OC_SAISIO, roles: ["mining", "combat"] });
  return { w, centers, planning, called, rolls };
}

test("R13 SetCenterDistribution reaches planning.setCenterDistribution and relocates", () => {
  const { planning, called } = planningWorld();
  assert.equal(typeof planning.setCenterDistribution, "function",
    "planning has no setCenterDistribution (base e36cdeb2c)");
  const result = planning.setCenterDistribution({ corporationID: OC_CORP, characterID: 1, mode: "even" });
  assert.equal(result.success, true);
  assert.deepEqual(called, [OC_CORP], "the center call places the pilots again");
  const field = planning.setCenterDistribution({ corporationID: OC_CORP, characterID: 1, stationID: OC_SAISIO, role: "mining", minimum: 4 });
  assert.equal(field.success, true);
  assert.equal(field.data.field.stationName, "Saisio VII - Moon 1");
  assert.deepEqual(called, [OC_CORP, OC_CORP]);
  assert.equal(planning.describe(OC_CORP).centers.distribution.mode, "even");
  assert.deepEqual(planning.describe(OC_CORP).centers.distribution.overrides[String(OC_SAISIO)], { mining: 4 });
  // The bridge method sends the same request and names the refusals.
  const { SetCenterDistribution } = buildCorpDependencies().calls;
  assert.equal(typeof SetCenterDistribution, "function", "the bridge has no SetCenterDistribution (base e36cdeb2c)");
  setActivePlanning(planning);
  try {
    const ok = SetCenterDistribution({ characterID: 1, corporationID: OC_CORP, payload: { mode: "auto" } });
    assert.equal(ok.ok, true);
    assert.match(ok.message, /lowest-security base/);
    const min = SetCenterDistribution({ characterID: 1, corporationID: OC_CORP, payload: { stationID: OC_SAISIO, role: "mining", minimum: 3 } });
    assert.equal(min.ok, true);
    assert.match(min.message, /mining minimum at Saisio VII - Moon 1: 3/);
    assert.equal(SetCenterDistribution({ characterID: 2, corporationID: OC_CORP, payload: { mode: "even" } }).message,
      "Only the CEO can change operation centers.");
    assert.equal(SetCenterDistribution({ characterID: 1, corporationID: OC_CORP, payload: { stationID: OC_SAISIO, role: "mining", minimum: 1000 } }).message,
      "A minimum is a whole number, 0 to 999.");
  } finally {
    setActivePlanning(null);
  }
});

// ---- Q8: the empty qualified center's card line and CEO mail ----------

function memoryRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => ({ success: true, data: rows[path] ? JSON.parse(JSON.stringify(rows[path])) : undefined }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
}
const CLIENT_OF_TYPE = { 1: "Mining Barge", 2: "Frigate" };
const hullClasses = createHullClasses({ groupNameOf: (typeID) => CLIENT_OF_TYPE[typeID] || null });

function residentWorld(sharedRepo, options = {}) {
  const state = { hq: 101, offices: [101, 102, 103, 105].map((stationID) => ({ officeID: stationID, stationID, impounded: false })), clock: 1_000_000, members: new Map() };
  const repo = sharedRepo || memoryRepo();
  const centers = createOperationCenters({
    getCorporationRecord: () => (state.hq ? { corporationID: CORP, ceoID: CEO, stationID: state.hq } : null),
    getCorporationOffices: () => state.offices,
    getStationByID: (id) => (STATIONS[id] ? { stationID: id, stationName: `Station ${id}`, solarSystemID: STATIONS[id] } : null),
    getSolarSystem: (id) => (SYSTEMS[id] ? { solarSystemID: id, solarSystemName: SYSTEMS[id].name, security: SYSTEMS[id].security } : null),
    jumps, repo,
  });
  const placement = createBasePlacement({
    centers,
    listMembers: () => [...state.members.values()].map((member) => JSON.parse(JSON.stringify(member))),
    hullClasses, systemsWithin, securityOf: options.securityOf || securityOf, jumps, stationsInSystem, systemNameOf,
    onOp: (member) => Boolean(member && member.onOp === true),
    home: { resolve: () => ({ corporationID: CORP, stationID: state.hq, solarSystemID: STATIONS[state.hq], stationName: `Station ${state.hq}` }) },
    repo, table: "t", now: () => state.clock,
  });
  return { state, repo, centers, placement };
}
const pilot = (characterID, typeID, extra = {}) => ({
  characterID, corporationID: CORP, careerRole: "miner", state: "active", homeStationID: 101, homeSystemID: 1,
  hangar: typeID ? [{ hullID: `${characterID}-1`, typeID, name: "Retriever" }] : [], activeHullID: typeID ? `${characterID}-1` : null, ...extra,
});

test("Q8 a qualified center that stays empty is a card line and one CEO mail per empty spell", () => {
  const w = residentWorld();
  const { state, centers, placement } = w;
  const mails = [];
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: 101, note: null }) },
    staticData: { getBlueprintForProduct: () => null, getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null },
    readMembers: () => [],
    getCorporationRecord: () => ({ corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: state.hq }),
    sendMail: (mail) => { mails.push(mail); return { success: true }; },
    repo: memoryRepo(),
    now: () => state.clock,
    refreshMs: 60_000,
    centers,
    placements: placement,
    onCentersChanged: (corporationID) => placement.refresh(corporationID),
  });
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 0, roles: [] });
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 102, roles: ["mining"] });
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 105, roles: ["mining"] });
  state.members.set(1, pilot(1, 1));
  placement.refresh(CORP);
  const plans = planning.refresh(CORP);
  const empty = plans.ceoBlockers.filter((entry) => entry.code === "CENTER_EMPTY_QUALIFIED");
  assert.deepEqual(empty.map((entry) => entry.typeID), [105], "Saisio takes the miner; the 0.5 base is empty");
  assert.match(empty[0].reason, /^Auto: Saisio \(0\.3\) is the lowest-security mining base; it takes them\.$/);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /Station 105: Auto: Saisio \(0\.3\)/);
  planning.refresh(CORP);
  assert.equal(mails.length, 1, "mailed once while it stays empty");
  // Fill it (even mode with a second miner): the notice clears and no new mail.
  state.members.set(2, pilot(2, 1));
  assert.equal(typeof planning.setCenterDistribution, "function",
    "planning has no setCenterDistribution (base e36cdeb2c)");
  assert.equal(planning.setCenterDistribution({ corporationID: CORP, characterID: CEO, mode: "even" }).success, true);
  planning.refresh(CORP);
  assert.equal(planning.refresh(CORP).ceoBlockers.filter((entry) => entry.code === "CENTER_EMPTY_QUALIFIED").length, 0);
  assert.equal(mails.length, 1);
  // Empty it again: a new empty spell mails again.
  assert.equal(planning.setCenterDistribution({ corporationID: CORP, characterID: CEO, mode: "auto" }).success, true);
  planning.refresh(CORP);
  assert.equal(planning.refresh(CORP).ceoBlockers.filter((entry) => entry.code === "CENTER_EMPTY_QUALIFIED").length, 1);
  assert.equal(mails.length, 2, "one mail per center per empty spell");
  // The card payload carries the line (the window draws it).
  const notes = planning.describe(CORP).centers.notes;
  assert.ok(Array.isArray(notes["105"]) && notes["105"].some((line) => line.startsWith("Auto: Saisio (0.3)")), JSON.stringify(notes));
});

// ---- Q8 across a restart -----------------------------------------------
// A boot builds fresh centers, placement and planning instances over the rows
// the last save left behind; the announced-keys row is what stops a second
// mail for a center that is still empty.

function planningOverRows(w, planRepo, mails) {
  return createPlanning({
    listGoals: () => [],
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: 101, note: null }) },
    staticData: { getBlueprintForProduct: () => null, getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null },
    readMembers: () => [],
    getCorporationRecord: () => ({ corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: w.state.hq }),
    sendMail: (mail) => { mails.push(mail); return { success: true }; },
    repo: planRepo, now: () => w.state.clock, refreshMs: 60_000,
    centers: w.centers, placements: w.placement,
    onCentersChanged: (corporationID) => w.placement.refresh(corporationID),
  });
}

test("Q8 restart: an already-announced empty center is not mailed again on boot", () => {
  const repo = memoryRepo();
  const planRepo = memoryRepo();
  const mails = [];
  const w1 = residentWorld(repo);
  const p1 = planningOverRows(w1, planRepo, mails);
  w1.centers.set({ corporationID: CORP, characterID: CEO, stationID: 0, roles: [] });
  w1.centers.set({ corporationID: CORP, characterID: CEO, stationID: 102, roles: ["mining"] });
  w1.centers.set({ corporationID: CORP, characterID: CEO, stationID: 105, roles: ["mining", "combat"] });
  assert.equal(w1.centers.setDistribution({ corporationID: CORP, characterID: CEO, stationID: 105, role: "combat", minimum: 7 }).success, true);
  assert.equal(w1.centers.setDistribution({ corporationID: CORP, characterID: CEO, stationID: 105, role: "research", minimum: 2 }).success, true);
  w1.state.members.set(1, pilot(1, 1));
  w1.placement.refresh(CORP);
  p1.refresh(CORP);
  const first = mails.length;
  assert.equal(first, 1, "the empty qualified center mailed once before the restart");
  // Restart: fresh instances over the same saved rows.
  const w2 = residentWorld(repo);
  for (const [id, member] of w1.state.members) w2.state.members.set(id, member);
  const distribution = w2.centers.of(CORP).distribution;
  assert.equal(distribution.mode, "auto");
  assert.deepEqual(distribution.overrides["105"], { combat: 7, research: 2 }, "minima survive the restart");
  const p2 = planningOverRows(w2, planRepo, mails);
  p2.refresh(CORP);
  assert.equal(mails.length, first, "boot plans refresh (saved placement) mails nothing new");
  w2.placement.refresh(CORP);
  p2.refresh(CORP);
  p2.refresh(CORP);
  assert.equal(mails.length, first, "after the first placement refresh on boot: still no new mail");
  // Mode survives a restart too.
  assert.equal(w2.centers.setDistribution({ corporationID: CORP, characterID: CEO, mode: "even" }).success, true);
  const w3 = residentWorld(repo);
  assert.equal(w3.centers.of(CORP).distribution.mode, "even");
  assert.deepEqual(w3.centers.of(CORP).distribution.overrides["105"], { combat: 7, research: 2 });
});

// ---- owner 7 Dec: why a center is below its minimum ----------------

test("R16 a center below its minimum counts the pilots it cannot get: hull, held", () => {
  const w = residentWorld();
  const { state, centers, placement } = w;
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 105, roles: ["mining"] });
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 102, roles: ["mining"] });
  // Rancer (0.5) wants 1, Saisio (0.3) wants 5; minima fill smallest first.
  assert.equal(centers.setDistribution({ corporationID: CORP, characterID: CEO, stationID: 105, role: "mining", minimum: 1 }).success, true);
  assert.equal(centers.setDistribution({ corporationID: CORP, characterID: CEO, stationID: 102, role: "mining", minimum: 5 }).success, true);
  state.members.set(1, pilot(1, 1));                   // barge (floor 0.0): Rancer's minimum takes it
  state.members.set(2, pilot(2, 1));                   // barge: Saisio's minimum takes it
  state.members.set(3, pilot(3, 2));                   // mining frigate (floor 0.7): too big for Saisio 0.3
  state.members.set(4, pilot(4, 2));
  state.members.set(5, pilot(5, 2));
  state.members.set(6, pilot(6, 1, { onOp: true }));   // held on an op
  placement.refresh(CORP);
  const summary = placement.summary(CORP);
  assert.equal(summary.counts["105"].miner, 1, "the smaller minimum took its barge");
  assert.equal(summary.counts["102"].miner, 1, "Saisio got the other barge");
  assert.deepEqual(summary.shortfalls["102"], { short: 4, hull: 3, range: 0, held: 1 },
    JSON.stringify(summary.shortfalls));
  assert.equal(summary.shortfalls["105"], undefined, "a center at its minimum has no short line");
  const plans = planningOverRows(w, memoryRepo(), []).refresh(CORP);
  assert.deepEqual(plans.centers.shortfalls["102"], { short: 4, hull: 3, range: 0, held: 1 },
    "the Centers payload (GetCorp) carries the counts");
});

test("R16b a center whose radius has no safe system counts its pilots as out of range", () => {
  // The system's security cannot be read while the center's own security can: the
  // hull floor is met by the center's security, but its radius has no system at it
  // (placement.js's radiusShort rule), so the pilot cannot qualify there.
  const w = residentWorld(undefined, { securityOf: (id) => (id === 3 ? NaN : securityOf(id)) });
  const { state, centers, placement } = w;
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 103, roles: ["mining"] });
  assert.equal(centers.setDistribution({ corporationID: CORP, characterID: CEO, stationID: 103, role: "mining", minimum: 1 }).success, true);
  state.members.set(1, pilot(1, 1));                   // barge (floor 0.0) at a 0.3 center
  placement.refresh(CORP);
  const summary = placement.summary(CORP);
  assert.deepEqual(summary.shortfalls["103"], { short: 1, hull: 0, range: 1, held: 0 },
    JSON.stringify(summary.shortfalls));
});

test("R16c why-short skips lost, decommissioned and role-removed centers", () => {
  const w = residentWorld();
  const { state, centers, placement } = w;
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 102, roles: ["mining"] });
  assert.equal(centers.setDistribution({ corporationID: CORP, characterID: CEO, stationID: 102, role: "mining", minimum: 5 }).success, true);
  state.members.set(1, pilot(1, 1));
  placement.refresh(CORP);
  assert.equal(placement.summary(CORP).shortfalls["102"].short, 4, "the usable center is short");
  // An office lost: the center is not usable, so it is not short.
  state.offices = state.offices.filter((office) => office.stationID !== 102);
  placement.refresh(CORP);
  assert.equal(placement.summary(CORP).shortfalls["102"], undefined, "a lost center has no short line");
  // The office back, the center decommissioned.
  state.offices.push({ officeID: 102, stationID: 102, impounded: false });
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 102, decommissioned: true });
  placement.refresh(CORP);
  assert.equal(placement.summary(CORP).shortfalls["102"], undefined, "a decommissioned center has no short line");
  // Role removed but its stored minimum kept (Q5): still not short.
  centers.set({ corporationID: CORP, characterID: CEO, stationID: 102, roles: [], decommissioned: false });
  placement.refresh(CORP);
  assert.equal(placement.summary(CORP).shortfalls["102"], undefined, "a center without the role has no short line");
  assert.equal(centers.of(CORP).distribution.overrides["102"].mining, 5, "the stored minimum is kept");
});

// ---- R11: the window's controls and their descriptions ----------------

test("R11 the Corp window draws the switch, a field per role and their descriptions", () => {
  // P4 (owner 7 Dec): the Centers page is drawn from layouts/centers.main.json by the kit's
  // components in lu_ui.py, so the controls live in the joined client source (both files) and
  // the layout names the repeated center row.
  const client = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
  // 92-SIZE: the page components ride in the Corp page chunk (lu_ui_pages.py), the kit in lu_ui.py.
  const text = fs.readFileSync(CORP_WINDOW_FILE, "utf8") +
    fs.readFileSync(path.join(client, "lu_ui.py"), "utf8") +
    fs.readFileSync(path.join(client, "lu_ui_pages.py"), "utf8");
  for (const phrase of ["Pilot distribution", "SetCenterDistribution", "'mode': 'even' if on else 'auto'",
    "for role, label, hint in fields", "dim(hint)", "entry['notes']", "centers.main"]) {
    assert.ok(text.includes(phrase), `the window carries ${JSON.stringify(phrase)}`);
  }
  assert.match(text, /'stationID': callID, 'role': role,\s*'minimum': value/);
  const layout = JSON.parse(fs.readFileSync(path.join(client, "layouts", "centers.main.json"), "utf8"));
  assert.equal(layout.page, "centers");
  assert.ok(JSON.stringify(layout.blocks).includes('"center_row"'), "the layout repeats the center row");
});
