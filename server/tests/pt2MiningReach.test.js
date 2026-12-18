"use strict";

require("./helpers/testEnv")();

// Playtest-2 item 8: a corp mining op sends its squad to belts and ore anomalies in nearby
// systems, chosen in the op window. Rows are RED on the base (53c432656) and green with the change:
// R1 a waiting op's picker lists the sites of its own and nearby systems (belts + ore anomalies),
//    nearest first, and not systems beyond the op's jump range
// R2 the squad order to a belt in another system flies there over the gates and moves the op
// R3 the same order to an ore anomaly seeds the site first, flies there and moves the op
// R4 invalid targets are refused with a reason: unknown site, unreachable system, a site that
//    cannot be seeded, an anomaly that is gone
// R5 the window picker sends the system with the site; the server reads it (source rows)
// R6 an op mining an anomaly on site plans that site off grid (and not a belt); a gone anomaly plans nothing

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { createOps, UNDOCK_MS, JUMP_MS, WARP_MS } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createIdleMining } = require("../src/_secondary/playerCorporations/playerCorpIdleMining");
const { createOreAnomalySites } = require("../src/_secondary/playerCorporations/mining/oreAnomalySites");

const CORP = 98000001;
const CEO = 140000001;
const HOME = 30000142;
const MID = 30000143;
const NEAR = 30000144;
const FAR = 30000150;
const ISLAND = 30000199;
const HOME_BELT = 40008001;
const NEAR_BELT = 40009001;
const FAR_BELT = 40010001;
const ISLAND_BELT = 40019001;
const NEAR_ANOMALY = 700001;
const VENTURE = 32880;
const request = { corporationID: CORP, requestedByCharacterID: CEO };

// HOME - MID - NEAR - x - x - x - FAR (6 jumps from HOME); ISLAND has no gates.
const GRAPH = { [HOME]: [MID], [MID]: [HOME, NEAR], [NEAR]: [MID, 30000145], 30000145: [NEAR, 30000146],
  30000146: [30000145, 30000147], 30000147: [30000146, 30000148], 30000148: [30000147, FAR], [FAR]: [30000148] };
const MID2 = 30000145;
const MID2_BELT = 40009501;
const HOME_STATION = 60003760;
const BELTS = { [HOME]: HOME_BELT, [NEAR]: NEAR_BELT, [MID2]: MID2_BELT, [FAR]: FAR_BELT, [ISLAND]: ISLAND_BELT };
const ANOMALY_POSITION = { x: 1000, y: 2000, z: 3000 };

// A corp flights fake whose anchors resolve like livingMissionTravel.getAnchor: the static scene (station, belts),
// or the point the flight carries (capsuleerDestination). An ore anomaly's beacon is in neither otherwise.
function fakeFlights() {
  const movers = new Map();
  const calls = { assign: [], divert: [] };
  const staticAnchors = new Set([HOME_STATION, HOME_BELT, NEAR_BELT, MID2_BELT]);
  const mover = (id) => {
    if (!movers.has(id)) movers.set(id, { characterID: id, currentSystemID: HOME, stationID: HOME_STATION, missionJourney: null });
    return movers.get(id);
  };
  const go = (kind, id, request) => {
    const destination = kind === "divert" ? request : request.destination;
    calls[kind].push(destination);
    const carried = mover(id).capsuleerDestination;
    const resolves = staticAnchors.has(Number(destination.anchorID)) ||
      (carried && Number(carried.anchorID) === Number(destination.anchorID) && carried.position);
    if (!resolves) return { success: false, errorMsg: "JOURNEY_ROUTE_UNAVAILABLE" };
    mover(id).missionJourney = { destination };
    return { success: true };
  };
  return {
    calls, mover,
    get: (id) => movers.get(id) || null,
    ensure: (member) => mover(member.characterID),
    claimOp: () => ({ success: true }),
    saveFlight: (id, patch) => { Object.assign(mover(id), patch); return { success: true }; },
    assign: (id, request) => go("assign", id, request),
    divert: (id, _owner, destination) => go("divert", id, destination),
    timing: () => ({ etaMs: 120000 }),
  };
}

function harness(options = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  for (const id of [2129000001, 2129000002]) {
    memberRows.set(id, { characterID: id, corporationID: CORP, careerRole: "miner", state: "active", homeSystemID: HOME,
      homeStationID: 60003760, activeHullID: `${id}-1`, hangar: [{ hullID: `${id}-1`, typeID: VENTURE, name: "Venture" }],
      pilot: { characterName: `Member ${id}` } });
  }
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
  };
  const ladders = { getLadder: () => [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }], listCareers: () => ["miner"] };
  const members = { listMembers: () => [...memberRows.values()], getMember: (id) => memberRows.get(id) || null, isMember: (c, id) => memberRows.has(Number(id)),
    getMemberActor: () => ({ pilotSkills: [] }), publishMember: () => {} };
  const simulation = { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) };
  const anomalies = { [NEAR]: options.noAnomaly ? [] : [{ siteID: NEAR_ANOMALY, site: { anchor: { itemID: NEAR_ANOMALY, itemName: "Hidden Ore Cache", position: ANOMALY_POSITION }, ...(options.anomalySite || {}) } }] };
  const seeded = [];
  const ops = createOps({
    store, members, ladders, simulation,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    home: { dropToHangar: () => ({ success: true, data: { officeID: 1, flagID: 1 } }), releaseReceipt: () => {} },
    idleMining: { plan: () => ({ success: false }), commit: () => ({ success: true, data: { ore: [] } }) },
    ...(options.flights ? { corpFlights: options.flights, flightsEnabled: () => true, stagingStationOf: () => HOME_STATION } : {}),
    neighbours: (id) => GRAPH[id] || [],
    belts: options.belts || ((id) => (BELTS[id] ? [{ itemID: BELTS[id], itemName: `Belt ${id}` }] : [])),
    systemName: (id) => `Sys${id}`,
    typeName: (id) => ({ 1230: "Veldspar", 1228: "Scordite", 18: "Plagioclase", 20: "Kernite" })[id] || null,
    ...(options.noOreAnomalies ? {} : { oreAnomalies: {
      list: (id) => anomalies[id] || [],
      seed: (id, site) => { seeded.push(`${id}:${site.anchor.itemID}`); return options.seedFails ? false : true; },
    } }),
    typeVolume: () => 0.1, oreValue: () => 20,
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  return { ops, seeded, anomalies, memberRows, advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); }, now: () => nowMs };
}

function waitingOp(h, extra = {}) {
  const op = h.ops.create({ ...request, stagingSystemID: HOME, waitAtHome: true, ...extra }).data.op;
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
  return op;
}
const order = (h, op, extra) => h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", ...extra });
const described = (h, op) => h.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops.find((entry) => entry.opID === op.opID);

test("R1 the picker lists belts and ore anomalies here and in systems within the op's range, nearest first", () => {
  const h = harness();
  const op = waitingOp(h);
  const sites = described(h, op).staging.sites;
  assert.deepEqual(sites.map((site) => [site.systemID, site.id, site.kind, site.jumps]),
    [[HOME, HOME_BELT, "belt", 0], [NEAR, NEAR_BELT, "belt", 2], [NEAR, NEAR_ANOMALY, "anomaly", 2], [MID2, MID2_BELT, "belt", 3]]);
  assert.equal(sites[2].name, "Hidden Ore Cache");
  assert.equal(sites[1].systemName, `Sys${NEAR}`);
  assert.ok(!sites.some((site) => site.systemID === FAR || site.systemID === ISLAND), "beyond the op's 5 jumps, or no gate path");

});

test("R2 a belt in another system: the squad flies there over the gates and the op moves", () => {
  const h = harness();
  const op = waitingOp(h);
  const sent = order(h, op, { beltID: NEAR_BELT, solarSystemID: NEAR });
  assert.equal(sent.success, true, sent.errorMsg);
  const current = h.ops.getOp(CORP, op.opID);
  assert.deepEqual([current.staging.solarSystemID, current.staging.beltID], [NEAR, NEAR_BELT]);
  const miners = Object.values(current.attendees).filter((entry) => entry.slot === "miner");
  assert.ok(miners.length > 0 && miners.every((entry) => entry.state === "travelling" && entry.jumps === 2));
  assert.ok(miners.every((entry) => entry.arrivesAtMs === h.now() + UNDOCK_MS + 2 * JUMP_MS + WARP_MS));
  assert.deepEqual(miners[0].trip.legs.filter((leg) => leg.kind === "jump").map((leg) => leg.toSystemID), [MID, NEAR]);
});

test("R3 an ore anomaly: seeded first, then the squad flies there and the op moves", () => {
  const h = harness();
  const op = waitingOp(h);
  const sent = order(h, op, { beltID: NEAR_ANOMALY, solarSystemID: NEAR });
  assert.equal(sent.success, true, sent.errorMsg);
  assert.deepEqual(h.seeded, [`${NEAR}:${NEAR_ANOMALY}`]);
  const current = h.ops.getOp(CORP, op.opID);
  assert.deepEqual([current.staging.solarSystemID, current.staging.beltID], [NEAR, NEAR_ANOMALY]);
  assert.equal(current.squads.miner.order.beltID, NEAR_ANOMALY);
  assert.ok(Object.values(current.attendees).some((entry) => entry.state === "travelling"));
});

test("R4 invalid targets are refused with a reason and change nothing", () => {
  const h = harness();
  const op = waitingOp(h);
  assert.equal(order(h, op, { beltID: 999, solarSystemID: NEAR }).errorMsg, "PLAYER_CORP_OP_STAGING_INVALID", "unknown site");
  assert.equal(order(h, op, { beltID: ISLAND_BELT, solarSystemID: ISLAND }).errorMsg, "PLAYER_CORP_OP_OUT_OF_RANGE", "no gate path");
  h.anomalies[NEAR] = []; // the anomaly despawned after the picker was drawn
  assert.equal(order(h, op, { beltID: NEAR_ANOMALY, solarSystemID: NEAR }).errorMsg, "PLAYER_CORP_OP_STAGING_INVALID", "site gone");
  const failing = harness({ seedFails: true });
  const op2 = waitingOp(failing);
  assert.equal(order(failing, op2, { beltID: NEAR_ANOMALY, solarSystemID: NEAR }).errorMsg, "PLAYER_CORP_OP_SITE_UNAVAILABLE", "seed refused");
  assert.equal(failing.ops.getOp(CORP, op2.opID).staging.beltID, null, "nothing moved");
  const { PLAYER_CORP_OP_SITE_UNAVAILABLE } = require("../src/_secondary/playerCorporations/playerCorpOpsCommand").OP_ERRORS || {};
  if (PLAYER_CORP_OP_SITE_UNAVAILABLE !== undefined) assert.match(PLAYER_CORP_OP_SITE_UNAVAILABLE, /ore site/);
  assert.match(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpsCommand.js"), "utf8"),
    /PLAYER_CORP_OP_SITE_UNAVAILABLE: "That ore site is gone/, "the refusal has words");
});

// Playtest 15 Dec item 4: the Belt dropdown showed an ID for an ore anomaly. The dungeon service names a site with no
// name of its own "Ore Site <number>"; the picker words it by its ore instead, and never shows a number.
function anomalyNameOf(anomalySite) {
  const h = harness({ anomalySite });
  const op = waitingOp(h);
  return described(h, op).staging.sites.find((site) => site.kind === "anomaly").name;
}

test("pt3-4 an anomaly with its own name keeps it", () => {
  assert.equal(anomalyNameOf({}), "Hidden Ore Cache");
});

test("pt3-4 an anomaly labelled 'Ore Site <number>' or a bare number is named by its ore, never by the number", () => {
  const rocks = [{ miningYieldTypeID: 1230 }, { miningYieldTypeID: 1228 }, { miningYieldTypeID: 1230 }];
  for (const label of ["Ore Site 12345", "Ore Site 987654321", "Ore Site #4410", "31000123", "  ", ""]) {
    const name = anomalyNameOf({ anchor: { itemID: 77, itemName: label, slimName: label }, rocks });
    assert.equal(name, "Veldspar, Scordite ore anomaly", `label '${label}'`);
    assert.ok(!/\d/.test(name), `no number in '${name}'`);
  }
});

test("pt3-4 an unnamed anomaly with no readable ore is still never a number", () => {
  assert.equal(anomalyNameOf({ anchor: { itemID: 77, itemName: "Ore Site 12345" }, rocks: [] }), "Ore anomaly");
  assert.equal(anomalyNameOf({ anchor: { itemID: 77, itemName: "Ore Site 12345" }, rocks: [{ miningYieldTypeID: 999999 }] }), "Ore anomaly");
});

// The window side (client render probe): the Belt picker draws the names the server sends, and a site that still
// arrives with an ID-like label (an older server, a belt with no name) is worded by its kind, never by its number.
function beltPickers(staging, corpWindow = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py")) {
  const probe = path.join(__dirname, "helpers", "playerCorp", "corp_belt_probe.py");
  const mock = path.join(__dirname, "helpers", "playerCorp", "mock_getcorp_squad_eta.json");
  const run = spawnSync("python3", ["-I", probe, "--corp", mock, "--corp-window", corpWindow, "--staging", JSON.stringify(staging)], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.deepEqual(report.problems, []);
  // Every picker opens with the client-only 'Pick a belt' placeholder (playtest item 22); the reach rows are what follows it.
  for (const picker of report.pickers) assert.equal(picker[0], "Pick a belt", "the picker's first entry is the placeholder: " + JSON.stringify(picker));
  return report.pickers.map((picker) => picker.slice(1));
}

test("pt3-4 the Belt picker shows the anomaly's name and never its number (client render probe)", () => {
  const pickers = beltPickers({ sites: [
    { id: 5, name: "Hidden Ore Cache", kind: "anomaly", systemID: 2, systemName: "Obe" },
    { id: 6, name: "Veldspar ore anomaly", kind: "anomaly", systemID: 2, systemName: "Obe" },
    { id: 7, name: "Ore Site 12345", kind: "anomaly", systemID: 3, systemName: "Jita" },
    { id: 8, name: "40001", kind: "belt", systemID: 3, systemName: "Jita" },
    { id: 9, name: "Asteroid Belt 1", kind: "belt", systemID: 3, systemName: "Jita" },
  ] });
  assert.deepEqual(pickers, [["Obe: Hidden Ore Cache (ore site)", "Obe: Veldspar ore anomaly (ore site)",
    "Jita: Ore anomaly (ore site)", "Jita: Asteroid belt", "Jita: Asteroid Belt 1"]]);
  assert.ok(!JSON.stringify(pickers).match(/\d{3,}/), "no ID in any option");
});

test("pt3-4 the plain belt list (no sites) never shows a belt's number either", () => {
  const pickers = beltPickers({ belts: [{ id: 40001, name: "40001" }, { id: 40002, name: "Obe I - Asteroid Belt 1" }] });
  assert.deepEqual(pickers, [["Asteroid belt", "Obe I - Asteroid Belt 1"]]);
});

test("R4b without the anomaly layer the picker lists belts only and an anomaly id is refused", () => {
  const h = harness({ noOreAnomalies: true });
  const op = waitingOp(h);
  assert.deepEqual(described(h, op).staging.sites.map((site) => site.kind), ["belt", "belt", "belt"]);
  assert.equal(order(h, op, { beltID: NEAR_ANOMALY, solarSystemID: NEAR }).errorMsg, "PLAYER_CORP_OP_STAGING_INVALID");
});

test("R5 the window picker sends the site's system with its id; the command bridge forwards it", () => {
  const client = fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py"), "utf8");
  assert.match(client, /'solarSystemID': int\(sites\[number\]\.get\('systemID'\) or 0\)/);
  assert.match(client, /' \(ore site\)' if site\.get\('kind'\) == 'anomaly'/);
  const service = fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luCommand", "luCommandService.js"), "utf8");
  assert.match(service, /"beltID", "solarSystemID"\]\)\);\n        spendOrder\(characterID\);/);
  assert.match(service, /\{ solarSystemID: toPositiveInt\(request\.solarSystemID, 0\) \}/);
});

// ---- R6: off-grid mining on an anomaly site ----
const SYSTEM = 1;
const SITE = 700;
function idleWorld({ listed = true, beltOre = false } = {}) {
  const rows = { [SYSTEM]: beltOre ? { 6000: { entityID: 6000, beltID: 11, yieldKind: "ore", yieldTypeID: 1230, unitVolume: 0.1, remainingQuantity: 9000 } } : {} };
  const planned = { seeded: [], listed: [] };
  const site = { anchor: { itemID: SITE, signalTrackerAnomalySite: true, signalTrackerAnomalySiteFamily: "ore", signalTrackerSiteTemplateID: "dungeon:test:ore-anomaly" },
    instanceID: 1, defendersPresent: false, rocks: [{ itemID: 5000, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, miningRemainingQuantity: 9000, remainingQuantity: 9000 }] };
  const oreAnomalies = createOreAnomalySites({
    listSites: () => (listed ? [site] : []),
    seedSite: (systemID, s) => { planned.seeded.push(s.anchor.itemID); rows[systemID]["5000"] = { entityID: 5000, beltID: SITE, yieldKind: "ore", yieldTypeID: 1230, unitVolume: 0.1, remainingQuantity: 9000 }; },
    percent: () => 0,
    isHomeBackup: () => false,
  });
  const idle = createIdleMining({
    offGrid: {
      buildOffGridYieldSnapshots: () => [{ miningAmountM3: 100 }],
      runOffGridMiningCycles: ({ mineables }) => ({ cyclesRun: 1, stopReason: "elapsed", allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230, unitVolume: 0.1 }] }),
      listOffGridMineables: ({ beltID }) => { planned.listed.push(beltID); return Object.values(rows[SYSTEM]).filter((row) => row.beltID === beltID && row.remainingQuantity > 0); },
    },
    miningState: { readPersistedSystemEntities: (id) => rows[id] || {}, ensurePersistedAsteroidBaselines: () => ({ success: true, data: { seededCount: 0 } }),
      applyPersistedMiningBatch: () => ({ success: true, data: { results: [] } }) },
    belts: () => [{ itemID: 11 }], neighbours: () => [], getScene: () => null, skillMap: () => new Map(), holdCapacityM3: () => 5000, oreAnomalies,
  });
  return { idle, planned };
}
const idleRequest = (extra = {}) => ({ homeSystemID: SYSTEM, shipTypeID: 32880, modules: [{ typeID: 483, quantity: 1 }], windowMs: 3_600_000,
  nowMs: 1_000_000, spread: 0, random: () => 0.5, jumpRange: 0, onSite: true, preferBeltID: SITE, ...extra });

test("R6 an op on an ore anomaly mines that site off grid; a gone site falls back to the belt of that system, not the site", () => {
  const world = idleWorld();
  const result = world.idle.plan(idleRequest());
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual([result.data.systemID, result.data.beltID, result.data.siteID], [SYSTEM, SITE, SITE]);
  assert.deepEqual(world.planned.seeded, [SITE]);
  const gone = idleWorld({ listed: false }).idle.plan(idleRequest());
  assert.notEqual(gone.data && gone.data.beltID, SITE);
  assert.equal(gone.success, false, "no anomaly, and the belt is not the site: nothing to mine here");
});

// ---- Round 2 (FINAL pt2-D): F1 flight carries the anomaly's position, F2 squad stands the rocks up, F3 range ----
test("R7 the order's range is the op's jump range from where it was first sent from: a short reach refuses, a chain cannot walk away", () => {
  const short = harness();
  const op = waitingOp(short, { jumpRange: 1 });
  assert.equal(order(short, op, { beltID: NEAR_BELT, solarSystemID: NEAR }).errorMsg, "PLAYER_CORP_OP_OUT_OF_RANGE", "2 jumps with a range of 1");
  assert.equal(order(short, op, { beltID: HOME_BELT, solarSystemID: HOME }).success, true, "its own system is always in reach");
  const chain = harness();
  const op2 = waitingOp(chain, { jumpRange: 2 });
  assert.equal(order(chain, op2, { beltID: NEAR_BELT, solarSystemID: NEAR }).success, true, "2 jumps, inside the range of 2");
  assert.equal(order(chain, op2, { beltID: MID2_BELT, solarSystemID: MID2 }).errorMsg, "PLAYER_CORP_OP_OUT_OF_RANGE",
    "one hop from NEAR but 3 from where the op started");
  assert.deepEqual(described(chain, op2).staging.sites === undefined, true, "the picker is gone once the squad is sent");
});

test("R8 a corp flight to an ore anomaly carries the site's position, so its anchor resolves in an unloaded system", () => {
  const flights = fakeFlights();
  const h = harness({ flights });
  const op = waitingOp(h);
  const sent = order(h, op, { beltID: NEAR_ANOMALY, solarSystemID: NEAR });
  assert.equal(sent.success, true, sent.errorMsg);
  h.advance(1000);
  const attendees = Object.values(h.ops.getOp(CORP, op.opID).attendees).filter((entry) => entry.flightRally);
  assert.ok(attendees.length > 0, "the flight draft is on");
  for (const attendee of attendees) {
    assert.equal(attendee.rallyError, undefined, `no stuck rally: ${attendee.rallyError}`);
    assert.deepEqual(attendee.rallyDestination, { systemID: NEAR, anchorID: NEAR_ANOMALY, position: ANOMALY_POSITION });
    assert.deepEqual(flights.mover(attendee.characterID).capsuleerDestination,
      { systemID: NEAR, anchorID: NEAR_ANOMALY, position: ANOMALY_POSITION });
  }
  assert.ok(flights.calls.assign.concat(flights.calls.divert).some((destination) => destination.anchorID === NEAR_ANOMALY));
  // A belt needs no carried point: it is in the static scene.
  const belt = harness({ flights: fakeFlights() });
  const beltOp = waitingOp(belt);
  assert.equal(order(belt, beltOp, { beltID: NEAR_BELT, solarSystemID: NEAR }).success, true);
  assert.equal(Object.values(belt.ops.getOp(CORP, beltOp.opID).attendees).every((entry) => !entry.rallyDestination || entry.rallyDestination.position === undefined), true);
});

test("R9 a live squad at an ore anomaly stands the site's rocks up before it spawns, and waits when it cannot", () => {
  const { createOpSquads } = require("../src/_secondary/playerCorporations/playerCorpOpSquads");
  const ANOM = 700001;
  const entities = new Map([[ANOM, { itemID: ANOM, kind: "anomaly", position: { x: 0, y: 0, z: 0 } }]]);
  const scene = { systemID: NEAR, sessions: new Map([[1, {}]]), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  const spawns = [];
  const materialized = [];
  let standable = false;
  let clockMs = 1_000_000;
  const op = { opID: `${CORP}-1`, corporationID: CORP, status: "running", staging: { solarSystemID: NEAR, beltID: ANOM },
    squads: { miner: { squadID: "miner", order: { kind: "mine", beltID: ANOM } } },
    attendees: { 2129000001: { characterID: 2129000001, name: "Miner", shipTypeID: VENTURE, state: "staged", squadID: "miner" } } };
  const squads = createOpSquads({
    ladders: { isAvailable: () => true, listHullDoctrines: () => [{ doctrine: { doctrineID: "venture_v1", shipTypeID: VENTURE, hullName: "Venture", role: "miner", modules: [], charges: [] }, careerRole: "miner" }] },
    miningOps: { spawnManagedIndustrialMiningCrew: (_scene, options) => { spawns.push(options); return { success: true, data: { fleetRecord: { fleetID: 5 }, memberBindings: options.roster.map((member) => ({ memberID: member.memberID, entityID: 9_000_001, role: member.role })) } }; } },
    getScene: (systemID) => (systemID === NEAR ? scene : null),
    registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    oreSite: { materialize: (_scene, systemID, siteID) => { materialized.push([systemID, siteID]); return standable; } },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: CEO }),
    setRepeating: () => ({ fake: true }), clearRepeating: () => {}, now: () => clockMs,
  });
  squads.attach({ listCalledOps: () => [JSON.parse(JSON.stringify(op))], creditLiveOre: () => ({ success: true }), markLost: () => ({ success: true }) });
  squads.poll();
  assert.deepEqual(materialized, [[NEAR, ANOM]], "the site is stood up first");
  assert.equal(spawns.length, 0, "no rocks, no spawn");
  standable = true;
  squads.poll();
  assert.equal(spawns.length, 0, "the failed try waits out its retry");
  clockMs += 10 * 60 * 1000;
  squads.poll();
  assert.equal(spawns.length, 1, "after the retry the rocks stand and the squad spawns");
  assert.equal(spawns[0].targetShipID, ANOM);
});

// ---- Item 18 B: the picker offers where the CEO stands; a cap per system, not one global cap ----
test("item18 R4 sites of the CEO's current system are listed though nearer systems hold more than 40 sites", () => {
  const many = (base, count) => Array.from({ length: count }, (_, index) => ({ itemID: base + index, itemName: `B${base + index}` }));
  const belts = (id) => (id === HOME ? many(41000000, 60) : id === MID ? many(42000000, 60) : id === NEAR ? many(43000000, 3) : []);
  const h = harness({ belts });
  const op = waitingOp(h);
  const view = (ceoSystemID) => h.ops.describe({ corporationID: CORP, characterID: CEO, ceoSystemID }).data.ops.find((entry) => entry.opID === op.opID);
  const sites = view(NEAR).staging.sites;
  assert.deepEqual(sites.filter((site) => site.systemID === NEAR).map((site) => site.id), [43000000, 43000001, 43000002, NEAR_ANOMALY],
    "the CEO's own system is offered");
  assert.equal(sites.filter((site) => site.systemID === HOME).length, 60, "the staging system is never capped (round 2)");
  assert.ok(sites.filter((site) => site.systemID === MID).length <= 8, "a cap per other system");
  const order = [...new Set(sites.map((site) => site.systemID))];
  assert.deepEqual(order.slice(0, 2), [HOME, NEAR], "staging first, then where the CEO is, then nearest first");
});

// Item 18 C: the site the CEO chose is gone: nothing is mined, never another belt's ore.
test("item18 R5 an op ordered to a gone ore anomaly plans nothing, though a belt of the system holds ore", () => {
  const live = idleWorld({ beltOre: true }).idle.plan(idleRequest({ preferBeltID: 11 }));
  assert.equal(live.success, true, "guard: the same system's belt is mined when the belt IS the order");
  assert.equal(live.data.beltID, 11);
  const world = idleWorld({ listed: false, beltOre: true });
  const gone = world.idle.plan(idleRequest());
  assert.equal(gone.success, false);
  assert.equal(gone.errorMsg, "SITE_GONE");
  assert.ok(!world.planned.listed.includes(11), "the belt's rocks were never even looked at");
});

test("item18 Mining op HERE: needSite stages at that system and refuses one with no belt or anomaly", () => {
  const h = harness();
  const here = h.ops.create({ ...request, stagingSystemID: HOME, waitAtHome: true, needSite: true });
  assert.equal(here.success, true, here.errorMsg);
  assert.equal(here.data.op.staging.solarSystemID, HOME);
  const empty = h.ops.create({ ...request, stagingSystemID: MID, waitAtHome: true, needSite: true });
  assert.equal(empty.success, false);
  assert.equal(empty.errorMsg, "PLAYER_CORP_OP_NO_SITE_HERE");
  assert.equal(h.ops.create({ ...request, stagingSystemID: MID, waitAtHome: true }).success, true, "without needSite the old rule stands");
});
