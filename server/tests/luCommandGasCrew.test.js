"use strict";
require("./helpers/isolatedGameStore");

// LU Command and gas crews: the crew view carries crewTypeID, what the crew can
// mine and a gas crew's search; the client window (Python 2.7, run here under
// python3 against its plain helpers) gives a gas crew a plain Mine, a system
// click that searches for gas, no belts, and its search instead of Route 0%.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const BaseService = require(path.join(__dirname, "..", "src", "services", "baseService"));
const { createLuCommandService } = require(path.join(__dirname, "..", "src", "_secondary", "luCommand", "luCommandService"));
const { describeGasSearchState } = require(path.join(
  __dirname, "..", "src", "services", "industrialHirelings", "industrialHirelingGasSearch",
));

const WINDOW = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "window.py");

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();

function stubService(contracts, extra = {}) {
  const families = { venture_crew: ["ore"], gas_venture_crew: ["gas"], gas_barge_crew: ["gas"], frigate_escort_wing: [] };
  return createLuCommandService({
    BaseService,
    worldData: {
      getSolarSystemByID: (id) => ({ solarSystemID: id, solarSystemName: `S${id}`, security: 0.9 }),
      getStargatesForSystem: () => [],
      getAsteroidBeltsForSystem: () => [],
      getAsteroidBeltByID: () => null,
      getStationByID: (id) => (id === 60 ? { solarSystemID: 1, position: { x: 1, y: 2, z: 3 } } : null),
      getStationsForSystem: () => [],
    },
    command: { executeIndustrialHirelingCommand: () => ({ success: true, message: "ok" }) },
    contracts: { listForCharacter: () => ({ success: true, data: { contracts } }) },
    crewCatalog: {
      listIndustrialMiningCrewPackages: () => [],
      resolveIndustrialMiningCrewPackage: (id) => (families[id] ? { crewTypeID: id, resourceFamilies: families[id] } : null),
    },
    navigation: { describeNavigationProgress: () => ({ inTransit: false, remainingJumps: 0, remainingMs: 0 }) },
    gates: { isEnabled: () => true },
    getConfig: () => ({}),
    structureLocation: { isDockedSession: () => false, getDockedLocationID: () => 0 },
    grid: { summarize: () => null, snapshot: () => ({ live: false, entities: [] }), beltState: () => ({}), orderContext: () => null },
    crewSite: (siteID) => (siteID === 9100002
      ? { itemID: 9100002, itemName: "Gas Site 9100002", solarSystemID: 2, position: { x: 4, y: 5, z: 6 } }
      : null),
    gasSearchView: describeGasSearchState,
    delivery: { acknowledge: () => ({ success: true }) },
    now: () => 20_000,
    ...extra,
  });
}

function crew(contractID, serial, crewTypeID, fields = {}) {
  return {
    contractID, serial, role: "miner", contractKind: "mining_crew", crewTypeID, state: "active",
    order: "support_mining", homeStationID: 60, assignedSystemID: 1, assignedSiteID: 0,
    navigation: { phase: "arrived", currentSystemID: 3, routeSystemIDs: [3], legIndex: 0 },
    ...fields,
  };
}

test("describeCrew: crewTypeID, what it can mine, and a gas crew's search", () => {
  const service = stubService([
    crew("a", 1, "gas_venture_crew", {
      gasSearch: { originSystemID: 1, maxJumps: 5, visited: [1, 2], total: 9, targetSystemID: 3, targetName: "S3",
        surveyUntilMs: 50_000, leftSiteID: 0, startedAtMs: 1 },
    }),
    crew("b", 2, "gas_barge_crew", { assignedSiteID: 9100002, assignedSystemID: 2,
      navigation: { phase: "arrived", currentSystemID: 2, routeSystemIDs: [2], legIndex: 0 } }),
    crew("c", 3, "venture_crew"),
    crew("d", 4, "gas_venture_crew", {
      gasSearch: { originSystemID: 1, maxJumps: 5, visited: [], total: 9, targetSystemID: 4, targetName: "S4",
        surveyUntilMs: 0, leftSiteID: 0, startedAtMs: 1 },
    }),
    crew("e", 5, "gas_venture_crew", {
      gasSearch: { originSystemID: 1, maxJumps: 5, visited: [], total: 9, targetSystemID: 4, targetName: "S4",
        surveyUntilMs: 0, leftSiteID: 0, startedAtMs: 1 },
      navigation: { phase: "arrived", currentSystemID: 4, routeSystemIDs: [4], legIndex: 0 },
    }),
    crew("f", 6, "gas_venture_crew", {
      state: "paused",
      gasSearch: { originSystemID: 1, maxJumps: 5, visited: [], total: 9, targetSystemID: 4, targetName: "S4",
        surveyUntilMs: 0, leftSiteID: 0, startedAtMs: 1 },
    }),
  ]);
  const session = { characterID: 90000001, solarsystemid2: 1, sendNotification: () => {} };
  const state = JSON.parse(service.Handle_GetState([], session));
  const bySerial = new Map(state.crews.map((row) => [row.serial, row]));
  assert.equal(bySerial.get(1).crewTypeID, "gas_venture_crew");
  assert.deepEqual(bySerial.get(1).resourceFamilies, ["gas"]);
  assert.deepEqual(bySerial.get(1).gasSearch, { atTarget: true, scanning: true, scanUntilMs: 50_000, scanSecondsLeft: 30,
    targetName: "S3", searched: 2, total: 9 }, "seconds left by the server's clock (now 20 s)");
  assert.deepEqual(bySerial.get(4).gasSearch, { atTarget: false, scanning: false, scanUntilMs: null, scanSecondsLeft: null,
    targetName: "S4", searched: 0, total: 9 });
  assert.deepEqual(bySerial.get(5).gasSearch, { atTarget: true, scanning: false, scanUntilMs: null, scanSecondsLeft: null,
    targetName: "S4", searched: 0, total: 9 }, "arrived, the survey not yet started: at S4, not flying to it");
  assert.equal(bySerial.get(6).gasSearch, null, "a paused crew's saved search is not shown as searching");
  assert.equal(bySerial.get(2).gasSearch, null, "a gas crew on its site is not searching");
  assert.equal(bySerial.get(2).assignedSiteName, "Gas Site 9100002", "a gas site is named like an ore anomaly");
  assert.deepEqual(bySerial.get(3).resourceFamilies, ["ore"]);
  assert.equal(bySerial.get(3).gasSearch, null);
});

const PROBE = String.raw`
import json, sys
ns = {}
source = open(sys.argv[1]).read()
exec(compile(source, 'window.py', 'exec'), ns)
gas = {'serial': 1, 'kind': 'mining_crew', 'crewTypeID': 'gas_venture_crew', 'resourceFamilies': ['gas'],
       'orders': ['mine', 'standby', 'home', 'withdraw'], 'state': 'active', 'homeSystemID': 1}
old = dict(gas); del old['resourceFamilies']
ore = dict(gas, crewTypeID='venture_crew', resourceFamilies=['ore'])
op = dict(gas, kind='op_squad')
system = {'name': 'S2', 'belts': [{'id': 900, 'name': 'Belt'}]}
features = {'remoteSites': True}
searching = dict(gas, transit={'route': [1, 2]}, gasSearch={'scanning': False, 'targetName': 'S2', 'searched': 1, 'total': 9})
scanning = dict(gas, gasSearch={'atTarget': True, 'scanning': True, 'scanUntilMs': 50000, 'scanSecondsLeft': 30,
                                 'targetName': 'S3', 'searched': 2, 'total': 9})
arrived = dict(gas, gasSearch={'atTarget': True, 'scanning': False, 'targetName': 'S4', 'searched': 0, 'total': 9})
out = {
  'is_gas': [ns['is_gas_crew'](gas), ns['is_gas_crew'](old), ns['is_gas_crew'](ore), ns['is_gas_crew'](op)],
  'system_click': ns['smart_order'](gas, 2, system, [gas], 1, features),
  'belt_click': ns['smart_order'](gas, 2, system, [gas], 1, features, beltID=900),
  'unloaded_system': ns['smart_order'](gas, 2, None, [gas], 1, features),
  'ore_system_click': ns['smart_order'](ore, 2, system, [ore], 1, features).get('label'),
  'travel_text': ns['gas_search_text'](searching),
  'scan_text': ns['gas_search_text'](scanning),
  'arrived_text': ns['gas_search_text'](arrived),
  'ore_text': ns['gas_search_text'](ore),
  'bar_searching': ns['squad_bar'](searching),
  'bar_ore_transit': ns['squad_bar'](dict(ore, transit={'route': [1, 2]}))[0],
  'rail_scanning': ns['describe'](dict(scanning, order='support_mining', systemID=3), {3: 'S3'}),
  'rail_flying': ns['describe'](dict(searching, order='support_mining', systemID=1,
                                     transit={'destinationSystemID': 2, 'remainingJumps': 1, 'remainingSeconds': 20}), {1: 'S1', 2: 'S2'}),
  'rail_ore': ns['describe'](dict(ore, order='support_mining', systemID=2), {2: 'S2'}),
  'event_arrived': ns['diff_alerts'](
      [dict(searching, serial=1, order='support_mining', systemID=1, transit={'destinationSystemID': 3, 'remainingJumps': 1, 'remainingSeconds': 20})],
      [dict(scanning, serial=1, order='support_mining', systemID=3)], {1: 'S1', 3: 'S3'}),
}
print(json.dumps(out))
`;

test("window.py: a gas crew's Mine searches, a belt is not for it, its card shows the search", { skip: python ? false : "python3 is not installed" }, () => {
  const run = spawnSync(python, ["-I", "-c", PROBE, WINDOW], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const out = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.deepEqual(out.is_gas, [true, true, false, false], "families say gas; an older view falls back on the type; never an op squad");
  assert.deepEqual(out.system_click, { verb: "mine", siteID: null, label: "Search for gas",
    detail: "Searches home, then systems up to 5 jumps out" });
  assert.equal(out.belt_click.off, true);
  assert.equal(out.belt_click.label, "A gas crew mines gas only");
  assert.equal(out.unloaded_system.label, "Search for gas", "nothing to load: the search needs no site list");
  assert.match(out.ore_system_click, /^Mine /, "an ore crew still picks a belt");
  assert.equal(out.travel_text, "To S2 to scan · 1 of 9 searched");
  assert.equal(out.scan_text, "Scanning S3 · 30s left · 2 of 9 searched", "the server's seconds, not the client clock");
  assert.equal(out.arrived_text, "Scanning S4 · 0 of 9 searched", "at the system, never 'To S4' there");
  assert.equal(out.ore_text, null);
  assert.equal(out.bar_searching, null, "no Route bar while a gas crew searches");
  assert.equal(out.bar_ore_transit, "Route");
  assert.equal(out.rail_scanning, "Searching for gas · Scanning S3 · 30s left · 2 of 9 searched",
    "the forces rail says what the search does, not 'Mining in'");
  assert.equal(out.rail_flying, "Searching for gas · To S2 to scan · 1 of 9 searched");
  assert.equal(out.rail_ore, "Mining in S2", "an ore crew is unchanged");
  assert.equal(out.event_arrived.length, 1);
  assert.equal(out.event_arrived[0][2], "Searching for gas · Scanning S3 · 30s left · 2 of 9 searched",
    "the arrival event describes the search too");
});

// #577 switch: gas crews are for hire in the window only while industrialHirelingGasSitesEnabled is on.
test("the hire catalog leaves gas crews out while industrialHirelingGasSitesEnabled is off", () => {
  const packages = [
    { crewTypeID: "venture_crew", name: "Venture Crew", contractKind: "mining_crew", resourceFamilies: ["ore"] },
    { crewTypeID: "gas_venture_crew", name: "Gas Venture Crew", contractKind: "mining_crew", resourceFamilies: ["gas"] },
    { crewTypeID: "gas_barge_crew", name: "Gas Barge Crew", contractKind: "mining_crew", resourceFamilies: ["gas"] },
  ];
  const config = { livingUniverseEnabled: true, industrialHirelingsEnabled: true, industrialHirelingsRemoteSitesEnabled: true,
    industrialHirelingGasSitesEnabled: false };
  const service = stubService([], {
    crewCatalog: { listIndustrialMiningCrewPackages: () => packages, resolveIndustrialMiningCrewPackage: () => null },
    gates: require("../src/config/subsystemGates"),
    getConfig: () => config,
  });
  const session = { characterID: 90000001, solarsystemid2: 1, sendNotification: () => {} };
  const ids = () => JSON.parse(service.Handle_GetState([], session)).catalog.map((row) => row.crewTypeID);
  assert.deepEqual(ids(), ["venture_crew"]);
  config.industrialHirelingGasSitesEnabled = true;
  assert.deepEqual(ids(), ["venture_crew", "gas_venture_crew", "gas_barge_crew"]);
});
