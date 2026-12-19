"use strict";

// Item 87 lane B, phase P3 (owner A2, coord final decision 87-B): Mining
// Logistics and Combat Logistics are second-ship subs, and the Centers page
// carries a role chip plus a per-center minimum for each; placement picks that
// many members of the career to work the center's logistics duty.
// RED on an earlier dev build: the two roles do not exist (ROLES has six entries, the
// window draws six chips), so every assertion here fails there.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createOperationCenters, shownSecurity, ROLES, DISTRIBUTION_MODES } = require("../src/_secondary/playerCorporations/centers/operationCenters");
const { placePilots } = require("../src/_secondary/playerCorporations/centers/placement");
const { createBasePlacement } = require("../src/_secondary/playerCorporations/centers/basePlacement");
const { createHullClasses } = require("../src/_secondary/playerCorporations/centers/hullClasses");
const { logisticsRoleOf, ownShipsSubOf, parseStepName, stepName, SUB_OCCUPATIONS } = require("../src/_secondary/playerCorporations/careers/occupations");

const CORP = 98000001;
const CEO = 90000001;
const HQ = 60000001;
const MINE = 60000002;
const STAGE = 60000003;
const POSITIONS = {
  [HQ]: 1, [MINE]: 2, [STAGE]: 3,
};
const SYSTEMS = {
  1: { solarSystemID: 1, solarSystemName: "Jita", security: 0.9459 },
  2: { solarSystemID: 2, solarSystemName: "Saisio", security: 0.3 },
  3: { solarSystemID: 3, solarSystemName: "Tama", security: 0.4 },
};
const DIST = { "1:2": 2, "1:3": 3, "2:3": 2 };
const jumps = (a, b) => (a === b ? 0 : DIST[`${a}:${b}`] ?? DIST[`${b}:${a}`] ?? NaN);
const systemsWithin = (systemID, radius) => Object.keys(SYSTEMS).map(Number)
  .filter((id) => id !== systemID && jumps(systemID, id) <= radius)
  .map((id) => ({ systemID: id, jumps: jumps(systemID, id) }));
const securityOf = (id) => (SYSTEMS[id] ? SYSTEMS[id].security : NaN);
const systemNameOf = (id) => (SYSTEMS[id] ? SYSTEMS[id].solarSystemName : String(id));
const stationsInSystem = (systemID) => Object.entries(POSITIONS)
  .filter(([, system]) => system === systemID).map(([stationID]) => ({ stationID: Number(stationID), stationName: `Station ${stationID}` }));
const STATIONS = Object.fromEntries(Object.entries(POSITIONS).map(([stationID, systemID]) => [Number(stationID), {
  stationID: Number(stationID), stationName: `Station ${stationID}`, solarSystemID: systemID,
}]));

function center(stationID, roles, extra = {}) {
  const systemID = POSITIONS[stationID];
  return {
    key: extra.isHQ ? "hq" : String(stationID), stationID, isHQ: false, stationName: `Station ${stationID}`,
    solarSystemID: systemID, systemName: SYSTEMS[systemID].solarSystemName, security: shownSecurity(SYSTEMS[systemID].security),
    roles, radius: 1, guards: 0, decommissioned: false, officeID: stationID, lost: false, ...extra,
  };
}
const FLOORS = {
  combat: { frigate: 0.5, destroyer: 0.3, cruiser: 0.1, battlecruiser: -0.3, battleship: -1.0 },
  mining: { mining_frigate: 0.7, barge: 0.0, exhumer: -0.3, industrial_command: 0.0 },
};
const classOf = (member) => (member.hullClass
  ? { kind: member.careerRole === "miner" ? "mining" : "combat", hullClass: member.hullClass, hullName: member.hullName }
  : null);
const member = (characterID, extra = {}) => ({
  characterID, careerRole: "miner", state: "active", homeStationID: HQ, homeSystemID: 1,
  hullClass: "barge", hullName: "Retriever", ...extra,
});
const fighter = (characterID, extra = {}) => member(characterID, { careerRole: "combat", hullClass: "frigate", hullName: "Rifter", ...extra });

function place(members, centers, extra = {}) {
  return placePilots({
    corporationID: CORP, members, centers, floors: FLOORS, classOf, hqStationID: HQ,
    systemsWithin, securityOf, jumps, stationsInSystem, systemNameOf, ...extra,
  });
}
const dutyOf = (result, role) => Object.values(result.assignments).filter((entry) => entry.logisticsRole === role);
const careers = (result) => Object.values(result.assignments).filter((entry) => !entry.logisticsRole);

test("R1 the two logistics roles exist as second-ship subs, in ROLES and with their own field words", () => {
  assert.ok(ROLES.includes("miningLogistics"), "miningLogistics is a Centers role");
  assert.ok(ROLES.includes("combatLogistics"), "combatLogistics is a Centers role");
  assert.equal(SUB_OCCUPATIONS.miningCommand.word, "Mining Logistics");
  assert.equal(SUB_OCCUPATIONS.miningCommand.title, "Mining Logistics");
  assert.equal(SUB_OCCUPATIONS.miningCommand.secondShip, true, "every miner climbs it beside its own hull");
  assert.equal(SUB_OCCUPATIONS.combatCommand.word, "Combat Supply Hauler");
  assert.equal(SUB_OCCUPATIONS.combatCommand.title, "Combat Supply Hauler");
  assert.equal(SUB_OCCUPATIONS.combatCommand.secondShip, true, "every combat pilot climbs it beside its own hull");
  assert.equal(parseStepName("[Auto Corp] Combat Supply Hauler 2").key, "combatCommand", "the ladder name parses");
  // 15 Dec 2026 rename: saved plans and fits keep the old word and must still map to the same ladder step.
  const old = parseStepName("[Auto Corp] Combat Logistics 2 Heavy");
  assert.deepEqual([old.key, old.sub, old.step, old.label, old.unknown], ["combatCommand", true, 2, "Heavy", undefined], "old word maps to the same sub step");
  assert.equal(parseStepName("[auto corp]  combat   logistics 3").key, "combatCommand", "old word, any case and spacing");
  assert.equal(stepName("combatCommand", 2), "[Auto Corp] Combat Supply Hauler 2", "new names are written with the new word");
  assert.equal(parseStepName("[Auto Corp] Fleet Logistics 1").key, "logistics", "Fleet Logistics is not touched");
  assert.equal(parseStepName("[Auto Corp] Mining Logistics 1").key, "miningCommand");
  // A second ship, not an own-ship sub (the pilot keeps its career hull).
  assert.equal(ownShipsSubOf("combat", "combatCommand"), null);
  assert.equal(ownShipsSubOf("miner", "miningCommand"), null);
  assert.equal(logisticsRoleOf("combat", "combatCommand"), "combatLogistics");
  assert.equal(logisticsRoleOf("miner", "miningCommand"), "miningLogistics");
  assert.equal(logisticsRoleOf("miner", "combatCommand"), null, "a sub of another career does not apply");
});

test("R2 the center card carries a minimum field for each logistics role (PLACING_ROLES)", () => {
  const state = { rows: {}, hq: HQ, offices: [{ officeID: 1, stationID: HQ, impounded: false }] };
  const repo = {
    read: (t, p) => ({ success: true, data: state.rows[p] }),
    write: (t, p, v) => { state.rows[p] = JSON.parse(JSON.stringify(v)); return { success: true }; },
  };
  const centers = createOperationCenters({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ, ceoID: CEO } : null),
    getCorporationOffices: () => state.offices,
    getStationByID: (id) => STATIONS[id] || null,
    getSolarSystem: (id) => SYSTEMS[id] || null,
    jumps, repo,
  });
  const ceo = (extra) => ({ corporationID: CORP, characterID: CEO, ...extra });
  assert.equal(centers.set(ceo({ stationID: HQ, roles: ["mining", "miningLogistics", "combatLogistics"] })).success, true,
    "the CEO may turn both roles on");
  const set = centers.setDistribution(ceo({ stationID: 0, role: "miningLogistics", minimum: 4 }));
  assert.equal(set.success, true, `a minimum for Mining Logistics is accepted: ${set.errorMsg || ""}`);
  assert.equal(centers.setDistribution(ceo({ stationID: 0, role: "combatLogistics", minimum: 2 })).success, true);
  const view = centers.of(CORP);
  const hq = view.centers.find((entry) => entry.isHQ);
  const block = hq.distribution;
  assert.deepEqual(block.minimums, { miningLogistics: 4, combatLogistics: 2 }, "both minima are kept and sent");
  const fields = Object.fromEntries(block.fields.map(([role, label, hint]) => [role, { label, hint }]));
  assert.equal(fields.miningLogistics.label, "Mining Logistics here");
  assert.equal(fields.combatLogistics.label, "Combat Supply Hauler here");
  assert.ok(fields.miningLogistics.hint.startsWith("At least this many stay here"), "the minimum rule, not the not-placed hint");
  assert.ok(fields.combatLogistics.hint.startsWith("At least this many stay here"));
  assert.equal(DISTRIBUTION_MODES.includes("even"), true);
});

test("R3 the center's minimum picks that many miners for Mining Logistics duty", () => {
  const centers = [
    center(HQ, ["mining", "miningLogistics"], { isHQ: true }),
    center(MINE, ["mining"]),
  ];
  const members = [1, 2, 3, 4, 5].map((id) => member(id, { homeStationID: id === 5 ? MINE : HQ }));
  const result = place(members, centers, {
    distribution: { mode: "auto", overrides: { hq: { miningLogistics: 2 } } },
  });
  const duty = dutyOf(result, "miningLogistics");
  assert.equal(duty.length, 2, "the minimum is the demand");
  for (const entry of duty) {
    assert.equal(entry.stationID, HQ);
    assert.match(entry.reason, /^At least 2 Mining Logistics pilots stay here/);
  }
  assert.deepEqual(duty.map((entry) => entry.stationID), [HQ, HQ]);
  assert.equal(careers(result).length, 3, "the other three are placed as miners");
});

test("R4 two logistics centers each keep their own minimum, members already based there first", () => {
  const centers = [
    center(HQ, ["mining", "miningLogistics"], { isHQ: true }),
    center(MINE, ["mining", "miningLogistics"]),
  ];
  const members = [1, 2, 3, 4].map((id) => member(id, { homeStationID: id <= 2 ? HQ : MINE }));
  const result = place(members, centers, {
    distribution: { mode: "even", overrides: { hq: { miningLogistics: 1 }, [String(MINE)]: { miningLogistics: 1 } } },
  });
  const duty = dutyOf(result, "miningLogistics");
  assert.equal(duty.length, 2, "one per center");
  assert.deepEqual(duty.map((entry) => entry.stationID).sort(), [HQ, MINE].sort());
  assert.deepEqual(result.assignments[1].stationID, HQ, "the member already based at the HQ stays there");
  assert.deepEqual(result.assignments[3].stationID, MINE, "the member already based at the mining center stays there");
  assert.equal(careers(result).length, 2);
});

test("R5 a Combat Logistics minimum pulls combat pilots off combat placement", () => {
  const centers = [
    center(HQ, ["combat"]),
    center(STAGE, ["combat", "combatLogistics"]),
  ];
  const members = [fighter(7, { homeStationID: STAGE }), fighter(8)];
  const result = place(members, centers, {
    distribution: { mode: "auto", overrides: { [String(STAGE)]: { combatLogistics: 1 } } },
  });
  const duty = dutyOf(result, "combatLogistics");
  assert.equal(duty.length, 1);
  assert.equal(result.assignments[7].stationID, STAGE, "the pilot based at the staging keeps the duty there");
  assert.match(result.assignments[7].reason, /^At least 1 Combat Supply Hauler pilot stays here/);
  assert.equal(result.assignments[7].logisticsRole, "combatLogistics");
  assert.equal(result.assignments[8].logisticsRole, undefined, "the other stays a combat pilot");
});

test("R6 a logistics role with no minimum keeps nobody on logistics duty", () => {
  const centers = [center(HQ, ["mining", "miningLogistics"], { isHQ: true })];
  const result = place([member(9)], centers, { distribution: { mode: "auto", overrides: {} } });
  assert.equal(dutyOf(result, "miningLogistics").length, 0, "the chip alone asks for no pilots");
  assert.equal(careers(result).length, 1);
});

test("R7 base placement: the duty pilot is not counted as a miner; the reason is kept", () => {
  const centers = [center(HQ, ["mining", "miningLogistics"], { isHQ: true })];
  const members = [member(11)];
  const hullClasses = createHullClasses({ groupNameOf: (typeID) => (typeID === 1 ? "Mining Barge" : typeID === 2 ? "Industrial" : "") });
  const repo = { read: () => ({ success: true, data: null }), write: () => ({ success: true }) };
  const basePlacement = createBasePlacement({
    centers: { of: () => ({
      hqStationID: HQ,
      centers,
      floors: FLOORS,
      distribution: { mode: "auto", overrides: { hq: { miningLogistics: 1 } } },
    }) },
    listMembers: () => members.map((entry) => ({ ...entry, hangar: [{ hullID: 1, typeID: 1, meta: 0 }], activeHullID: 1 })),
    hullClasses,
    systemsWithin, securityOf, jumps, stationsInSystem, systemNameOf, repo,
  });
  const record = basePlacement.refresh(CORP);
  assert.ok(record, "placement ran");
  assert.equal(record.assignments[11].stationID, HQ);
  assert.equal(record.assignments[11].logisticsRole, "miningLogistics");
  assert.match(record.assignments[11].reason, /^At least 1 Mining Logistics pilot stays here/);
  const summary = basePlacement.summary(CORP);
  assert.equal(summary.counts.hq.miner, 0, "a logistics-duty pilot is not counted as a miner");
  assert.equal(summary.counts.hq.combat, 0);
  assert.equal("miningLogistics" in summary.counts.hq, false, "the pinned counts shape is unchanged");
  assert.equal(summary.placements[11].logisticsRole, "miningLogistics", "the member's base still shows");
});

test("R8 the Centers page draws both chips (three rows of chips) and sends their minimum", () => {
  // The role list lives in corpWindow.py; since the P4d layout rework the Centers row (chip rows
  // and the minimum field) is drawn by the center_row block in lu_ui_pages.py.
  const client = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
  const window = fs.readFileSync(path.join(client, "corpWindow.py"), "utf8");
  const pages = fs.readFileSync(path.join(client, "lu_ui_pages.py"), "utf8");
  assert.match(window, /\('miningLogistics', 'Mining Logistics'\)/, "Mining Logistics chip");
  assert.match(window, /\('combatLogistics', 'Combat Supply Hauler'\)/, "Combat Supply Hauler chip");
  // Owner playtest 15 Dec, item 15: the sub's description moved into the Ladders help page.
  assert.match(pages, /'Combat Supply Hauler': "A combat pilot's second ship that hauls supplies for the combat center; not a remote-repair role\."/, "the Ladders help describes the Combat Supply Hauler");
  assert.match(pages, /for start in \(0, 3, 6\):/, "eight chips draw on three rows");
  assert.match(pages, /'role': role,\s*'minimum': value/);
});

test("R9 BC7 countsAsHauler: the logistics second ship (or sub) hauls beside today's Hauler", () => {
  const { countsAsHauler, clearHaulerPredicates } = require("../src/_secondary/playerCorporations/jobs/haulerPredicate");
  const { registerLogisticsHauler, isLogisticsHauler } = require("../src/_secondary/playerCorporations/jobs/logisticsHauler");
  clearHaulerPredicates();
  try {
    assert.equal(countsAsHauler({ career: "industrialist", sub: "hauler", hulls: [] }), true, "today's Hauler is the default");
    assert.equal(countsAsHauler({ career: "miner", sub: null, hulls: [{ branchID: "miningCommand" }] }), false,
      "lane B's predicate is not registered yet");
    assert.equal(isLogisticsHauler({ career: "miner", sub: null, hulls: [{ branchID: "miningCommand" }] }), true);
    registerLogisticsHauler();
    assert.equal(countsAsHauler({ career: "miner", sub: null, hulls: [{ branchID: "miningCommand" }] }), true,
      "a miner with the Mining Logistics second ship hauls");
    assert.equal(countsAsHauler({ career: "combat", sub: null, hulls: [{ branchID: "combatCommand" }] }), true,
      "a combat pilot with the Combat Logistics second ship hauls");
    assert.equal(countsAsHauler({ career: "miner", sub: "miningCommand", hulls: [] }), true, "a row carrying the sub");
    assert.equal(countsAsHauler({ career: "miner", sub: null, hulls: [{ branchID: "pi" }] }), false,
      "a miner with no logistics ship does not haul");
    assert.equal(countsAsHauler({ career: "explorer", sub: null, hulls: [] }), false);
    assert.equal(countsAsHauler(null), false);
    registerLogisticsHauler();
    assert.equal(countsAsHauler({ career: "miner", sub: null, hulls: [{ branchID: "miningCommand" }] }), true,
      "registering twice is harmless");
  } finally {
    clearHaulerPredicates();
  }
});
