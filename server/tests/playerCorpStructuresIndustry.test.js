"use strict";

require("./helpers/testEnv")();

// Player structures S2: industry in structures. offersRole (playerCorporations/places), the
// hubs a structure leaves when its service goes offline, the notice, the
// worker's refusals and reprocessing.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createPlaces, offersRole } = require("../src/_secondary/playerCorporations/places");
const { industryHubs } = require("../src/_secondary/playerCorporations/centers/industryHubs");
const { createOperationCenters } = require("../src/_secondary/playerCorporations/centers/operationCenters");
const { deriveBoard } = require("../src/_secondary/playerCorporations/jobs/jobBoard");
const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");

const CORP = 98000001;
const HQ = 60000001;
const HUB = 60000002;
const STRUCT = 1030000000001;
const MFG = { 1: 1, 3: 1, 21: 1 };
const LAB = { 1: 1, 3: 1, 30: 1 };
const REPROC = { 1: 1, 3: 1, 4: 1 };

function structure(serviceStates, extra = {}) {
  return {
    structureID: STRUCT, typeID: 35826, name: "Acme - Raitaru", ownerCorpID: CORP, solarSystemID: 2, regionID: 10, state: 110,
    destroyedAt: null, unanchoring: false, serviceStates, ...extra,
  };
}

function placeOf(record) {
  return createPlaces({ worldData: { getStationByID: () => null, getStructureByID: (id) => (id === STRUCT ? record : null) } }).placeByID(STRUCT);
}

// ---- offersRole ----

test("offersRole: a station always offers a role; a structure needs the role's service online", () => {
  const station = { stationID: HQ, isStructure: false };
  for (const role of ["mining", "combat", "manufacturing", "research", "refining", "trade"]) {
    assert.equal(offersRole(station, role), true, `station ${role}`);
  }
  assert.equal(offersRole(null, "manufacturing"), false);
  const mfg = placeOf(structure(MFG));
  assert.deepEqual([offersRole(mfg, "manufacturing"), offersRole(mfg, "research"), offersRole(mfg, "refining")], [true, false, false]);
  const lab = placeOf(structure(LAB));
  assert.deepEqual([offersRole(lab, "manufacturing"), offersRole(lab, "research"), offersRole(lab, "refining")], [false, true, false]);
  const reproc = placeOf(structure(REPROC));
  assert.deepEqual([offersRole(reproc, "manufacturing"), offersRole(reproc, "research"), offersRole(reproc, "refining")], [false, false, true]);
  // Any module of the range counts; an offline one (2) does not.
  for (const id of [21, 22, 23, 24]) assert.equal(offersRole(placeOf(structure({ [id]: 1 })), "manufacturing"), true, `service ${id}`);
  for (const id of [30, 31, 32, 33, 34]) assert.equal(offersRole(placeOf(structure({ [id]: 1 })), "research"), true, `service ${id}`);
  assert.equal(offersRole(placeOf(structure({ 21: 2, 30: 2, 4: 2 })), "manufacturing"), false);
  assert.equal(offersRole(placeOf(structure({ 21: 2, 30: 2, 4: 2 })), "research"), false);
  assert.equal(offersRole(placeOf(structure({ 21: 2, 30: 2, 4: 2 })), "refining"), false);
});

test("offersRole: trade is false for a structure even with every service; mining and combat need none", () => {
  const all = placeOf(structure({ 1: 1, 3: 1, 4: 1, 5: 1, 21: 1, 30: 1 }));
  assert.equal(offersRole(all, "trade"), false);
  assert.equal(offersRole(all, "mining"), true);
  assert.equal(offersRole(all, "combat"), true);
});

test("offersRole: eve.js's facility payload decides manufacturing and research when the caller has one", () => {
  const offline = placeOf(structure({ 1: 1, 3: 1 }));
  assert.equal(offersRole(offline, "manufacturing", { activities: { 1: {} } }), true, "the payload lists manufacturing");
  assert.equal(offersRole(offline, "research", { activities: { 5: {} } }), true, "copying is research");
  assert.equal(offersRole(offline, "research", { activities: { 8: {} } }), true, "invention is research");
  const online = placeOf(structure({ ...MFG, 4: 1 }));
  assert.equal(offersRole(online, "manufacturing", { activities: { 4: {} } }), false, "the payload lacks manufacturing");
  assert.equal(offersRole(online, "manufacturing", null), true, "no payload: the services");
  assert.equal(offersRole(online, "refining", { activities: {} }), true, "refining reads the service, not the payload");
});

// ---- centers carry offers; hubs drop an offline structure ----

const STATIONS = {
  [HQ]: { stationID: HQ, stationName: "Jita IV - Moon 4", solarSystemID: 1 },
  [HUB]: { stationID: HUB, stationName: "Saisio VII - Moon 1", solarSystemID: 2 },
};

function world(initial = MFG) {
  const state = { record: structure({ ...initial }), rows: {}, offices: [{ officeID: 1, stationID: HQ }, { officeID: 2, stationID: HUB }, { officeID: 9, stationID: STRUCT }], writes: 0 };
  const places = createPlaces({
    worldData: {
      getStationByID: (id) => STATIONS[id] || null,
      getStructureByID: (id) => (id === STRUCT ? state.record : null),
    },
  });
  const repo = {
    read: (table, path) => ({ success: true, data: state.rows[path] }),
    write: (table, path, value) => {
      state.writes += 1;
      state.rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
  };
  const centers = createOperationCenters({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => state.offices,
    getStationByID: (id) => places.placeByID(id),
    getSolarSystem: (id) => ({ solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 }),
    repo,
  });
  const ceo = (extra) => ({ corporationID: CORP, characterID: 1, ...extra });
  return { state, centers, ceo, setServices: (states) => { state.record = structure({ ...states }); } };
}

test("centers: a structure center carries services and offers; a station center carries neither", () => {
  const w = world(MFG);
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["manufacturing", "research"] }));
  w.centers.set(w.ceo({ stationID: HUB, roles: ["manufacturing"] }));
  const list = w.centers.of(CORP).centers;
  const struct = list.find((center) => center.stationID === STRUCT);
  assert.deepEqual(struct.offers, { manufacturing: true, research: false, refining: false });
  assert.equal(struct.services.manufacturing, true);
  assert.equal(struct.services.laboratory, false);
  assert.deepEqual(struct.serviceOffline, ["research"], "a ticked role the structure does not offer");
  const station = list.find((center) => center.stationID === HUB);
  assert.equal(station.offers, undefined);
  assert.equal(station.serviceOffline, undefined);
  assert.equal(list.find((center) => center.isHQ).offers, undefined);
});

test("hubs: a structure whose service is offline is not a hub for the role; the HQ fallback is unchanged", () => {
  const w = world(MFG);
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["manufacturing", "research", "refining"] }));
  const ids = (role) => industryHubs(w.centers, CORP, role).map((hub) => hub.stationID);
  assert.deepEqual(ids("manufacturing"), [HQ, STRUCT]);
  assert.deepEqual(ids("research"), [HQ], "no lab: the HQ stays the hub");
  assert.deepEqual(ids("refining"), [HQ]);
  w.setServices({ 1: 1, 3: 1, 21: 2 });
  assert.deepEqual(ids("manufacturing"), [HQ], "service offline: dropped, the HQ stays");
  w.setServices(LAB);
  assert.deepEqual(ids("research"), [HQ, STRUCT]);
  // A station hub is never dropped; a trade role is not asked of a structure at all.
  w.centers.set(w.ceo({ stationID: HUB, roles: ["manufacturing"] }));
  assert.deepEqual(ids("manufacturing"), [HQ, HUB]);
  // With no HQ entry taking the role, only the structure had it: the HQ fallback.
  w.centers.set(w.ceo({ stationID: 0, roles: [] }));
  w.centers.set(w.ceo({ stationID: HUB, roles: [] }));
  w.setServices({ 1: 1, 3: 1 });
  assert.deepEqual(industryHubs(w.centers, CORP, "manufacturing").map((hub) => [hub.stationID, hub.isHQ]), [[HQ, true]]);
});

test("hubs: a center without offers (no structures, older records) is filtered as before", () => {
  const fake = { of: () => ({ centers: [
    { key: "hq", stationID: HQ, isHQ: true, roles: [] },
    { key: "x", stationID: STRUCT, isStructure: true, roles: ["manufacturing"] },
    { key: "y", stationID: HUB, isStructure: false, roles: ["manufacturing"] },
  ] }) };
  assert.deepEqual(industryHubs(fake, CORP, "manufacturing").map((hub) => hub.stationID), [HUB, STRUCT].sort((a, b) => a - b));
});

// ---- the notice ----

test("notice: one per (structure, role) when a service goes offline, kept while it is offline, cleared when it is back", () => {
  const w = world(MFG);
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["manufacturing", "refining"] }));
  assert.deepEqual(w.centers.serviceBlockers(CORP), [], "online: nothing");
  w.setServices({ ...MFG, ...{ 4: 1 } });
  assert.deepEqual(w.centers.serviceBlockers(CORP), [], "both online");
  w.setServices({ 1: 1, 3: 1, 4: 1, 21: 2 });
  const first = w.centers.serviceBlockers(CORP);
  assert.equal(first.length, 1);
  assert.equal(first[0].code, "CENTER_SERVICE_OFFLINE");
  assert.equal(first[0].name, "Acme - Raitaru");
  assert.equal(first[0].role, "manufacturing");
  assert.equal(first[0].typeID, STRUCT * 10 + 1);
  assert.equal(first[0].reason, "the manufacturing service is offline. Its jobs move to the HQ until it is back.");
  // The state is kept on the center's record, so a later read gives the same key.
  assert.deepEqual(w.centers.serviceBlockers(CORP).map((entry) => entry.typeID), [STRUCT * 10 + 1]);
  // The second role goes too: a second notice, the first still there.
  w.setServices({ 1: 1, 3: 1 });
  assert.deepEqual(w.centers.serviceBlockers(CORP).map((entry) => [entry.role, entry.reason.split(".")[0]]), [
    ["manufacturing", "the manufacturing service is offline"], ["refining", "the reprocessing service is offline"],
  ]);
  // Back: cleared.
  w.setServices({ ...MFG, 4: 1 });
  assert.deepEqual(w.centers.serviceBlockers(CORP), []);
  // Offline again: a new episode, the same key as before (mailed again as it cleared).
  w.setServices({ 1: 1, 3: 1, 4: 1 });
  assert.deepEqual(w.centers.serviceBlockers(CORP).map((entry) => entry.typeID), [STRUCT * 10 + 1]);
});

test("notice: names the next hub, and a structure never offline-from-the-start, a station or a lost center gives none", () => {
  const w = world(MFG);
  w.centers.set(w.ceo({ stationID: HUB, roles: ["manufacturing"] }));
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["manufacturing"] }));
  w.centers.set(w.ceo({ stationID: 0, roles: [] }));
  assert.deepEqual(w.centers.serviceBlockers(CORP), []);
  w.setServices({ 1: 1, 3: 1, 21: 2 });
  assert.match(w.centers.serviceBlockers(CORP)[0].reason, /Its jobs move to Saisio VII - Moon 1 until it is back\.$/);
  // A structure that never offered the role gives no notice.
  const never = world({ 1: 1, 3: 1 });
  never.centers.set(never.ceo({ stationID: STRUCT, roles: ["manufacturing"] }));
  assert.deepEqual(never.centers.serviceBlockers(CORP), []);
  assert.deepEqual(never.centers.of(CORP).centers.find((c) => c.stationID === STRUCT).serviceOffline, ["manufacturing"], "but the window shows it");
  // Taking the role off drops its state and its notice.
  w.centers.set(w.ceo({ stationID: STRUCT, roles: [] }));
  assert.deepEqual(w.centers.serviceBlockers(CORP), []);
  // A lost office: no service notice (CENTER_NO_OFFICE covers it).
  const lost = world(MFG);
  lost.centers.set(lost.ceo({ stationID: STRUCT, roles: ["manufacturing"] }));
  lost.centers.serviceBlockers(CORP);
  lost.state.offices = lost.state.offices.filter((office) => office.stationID !== STRUCT);
  lost.setServices({ 1: 1, 3: 1 });
  assert.deepEqual(lost.centers.serviceBlockers(CORP), []);
});

test("notice: the state is saved with the center; without structures nothing is written", () => {
  const w = world(MFG);
  w.centers.set(w.ceo({ stationID: HUB, roles: ["manufacturing"] }));
  const before = w.state.writes;
  w.centers.serviceBlockers(CORP);
  assert.equal(w.state.writes, before, "a station center writes nothing");
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["manufacturing"] }));
  w.centers.serviceBlockers(CORP);
  assert.deepEqual(w.state.rows[`/centers/${CORP}`].centers[String(STRUCT)].offered, ["manufacturing"]);
  // A fresh store reads the state back: the transition survives a restart.
  const places = createPlaces({ worldData: { getStationByID: (id) => STATIONS[id] || null, getStructureByID: () => structure({ 1: 1, 3: 1 }) } });
  const again = createOperationCenters({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => w.state.offices,
    getStationByID: (id) => places.placeByID(id),
    getSolarSystem: (id) => ({ solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 }),
    repo: { read: (table, path) => ({ success: true, data: w.state.rows[path] }), write: () => ({ success: true }) },
  });
  assert.deepEqual(again.serviceBlockers(CORP).map((entry) => entry.role), ["manufacturing"]);
});

test("notice: a refused write keeps the state in memory, so the notice still comes once", () => {
  const live = { states: MFG };
  const places = createPlaces({ worldData: { getStationByID: (id) => STATIONS[id] || null, getStructureByID: () => structure(live.states) } });
  let writable = true;
  const rows = {};
  const centers = createOperationCenters({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ, ceoID: 1 }),
    getCorporationOffices: () => [{ officeID: 1, stationID: HQ }, { officeID: 9, stationID: STRUCT }],
    getStationByID: (id) => places.placeByID(id),
    getSolarSystem: (id) => ({ solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 }),
    repo: { read: (table, path) => ({ success: true, data: rows[path] }), write: (table, path, data) => (writable ? ((rows[path] = data), { success: true }) : { success: false }) },
  });
  assert.equal(centers.set({ corporationID: CORP, characterID: 1, stationID: STRUCT, roles: ["manufacturing"] }).success, true);
  writable = false;
  assert.deepEqual(centers.serviceBlockers(CORP), []);
  live.states = { 1: 1, 3: 1, 21: 2 };
  assert.deepEqual(centers.serviceBlockers(CORP).map((entry) => entry.role), ["manufacturing"]);
  assert.deepEqual(centers.serviceBlockers(CORP).map((entry) => entry.role), ["manufacturing"], "kept while offline");
  live.states = MFG;
  assert.deepEqual(centers.serviceBlockers(CORP), [], "cleared when it is back");
});

// ---- batches re-chosen; installed jobs untouched ----

const PLATE = 500;
const PLATE_BP = 1500;
const TRIT = 34;
const staticData = {
  getBlueprintForProduct: (typeID) => (typeID === PLATE ? { blueprintTypeID: PLATE_BP, activities: { manufacturing: { materials: [{ typeID: TRIT, quantity: 100 }], skills: [] } } } : null),
  isMineral: () => false,
};
const plans = [{
  goalID: "g1", goalName: "Plates", source: "project", bill: [],
  tree: { typeID: PLATE, name: "Plate", runs: 1, blueprint: { typeID: PLATE_BP, isCopy: false, me: 0 }, children: [] },
}];
const bpo = (itemID) => ({ itemID, typeID: PLATE_BP, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0, inJob: false });
const at = (stationID, blueprints) => ({ stationID, onHand: { [TRIT]: 100 }, blueprints });

test("batches: one chosen at a structure is chosen again at the HQ once the structure is no longer a hub", () => {
  const stations = [at(HQ, [bpo(1)]), at(STRUCT, [bpo(2)])];
  const first = deriveBoard({ plans, staticData, stations, manufacturing: [HQ, STRUCT], research: [], cost: (id) => (id === STRUCT ? 100 : 200) });
  assert.equal(first.jobs[0].stationID, STRUCT);
  const key = first.jobs[0].key;
  // The structure's service went offline: industryHubs no longer lists it.
  const after = deriveBoard({ plans, staticData, stations: [stations[0]], manufacturing: [HQ], research: [], choices: first.stations, cost: () => 100 });
  assert.equal(after.jobs[0].stationID, HQ);
  assert.equal(after.stations[key], HQ);
  // Still a hub but the station's payload no longer offers manufacturing: re-chosen too.
  const offered = deriveBoard({ plans, staticData, stations, manufacturing: [HQ, STRUCT], research: [], choices: first.stations, cost: () => 100,
    offers: (id) => id !== STRUCT });
  assert.equal(offered.jobs[0].stationID, HQ);
});

test("batches: a claim already installed at the structure is left alone and keeps holding its station", () => {
  const stations = [at(HQ, [bpo(1)]), at(STRUCT, [bpo(2)])];
  const claim = { key: "g1/500#0", nodeKey: "g1/500", typeID: PLATE, runs: 1, blueprintItemID: 2, items: { [TRIT]: 100 }, memberID: 9, stationID: STRUCT, stage: "installed", jobID: 77 };
  const board = deriveBoard({ plans, staticData, stations: [stations[0]], manufacturing: [HQ], research: [], reservations: [], heldKeys: [claim.key] });
  assert.equal(board.jobs.some((job) => job.key === claim.key), false, "the held key is never listed again");
  // The worker keeps advancing it from its own station, whatever the hubs say.
  assert.equal(claim.stationID, STRUCT);
});

// ---- the worker: a refused install ----

const OFFICE = { [HQ]: 500, [STRUCT]: 600 };
const MEMBER = 2129000114;

function memRepo() {
  const rows = {};
  return {
    read: (table, path) => {
      const prefix = `${path}/`;
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(prefix)) data[key.slice(prefix.length)] = value;
      return rows[path] !== undefined ? { success: true, data: rows[path] } : { success: true, data };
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

function workerWorld({ refuse = "FACILITY_DENIED", jobs }) {
  const repo = memRepo();
  const reservations = createReservations({ repo });
  const divisions = createDivisions({ getCorporationRecord: () => ({ corporationID: CORP, ceoID: 1, stationID: HQ }) });
  const attempts = [];
  const clock = { at: 1_700_000_000_000 };
  const board = { jobs: jobs.map((job) => ({ ...job })), claimed: [], blueprints: [] };
  const planning = {
    refresh() {
      board.jobs = [
        ...board.jobs.filter((job) => !reservations.list(CORP).some((entry) => entry.key === job.key)),
        ...jobs.filter((job) => !board.jobs.some((other) => other.key === job.key) && !reservations.list(CORP).some((entry) => entry.key === job.key)),
      ];
    },
    getBoard: () => board,
    claimJob({ corporationID, jobKey, memberID }) {
      const claimed = reservations.claim({ corporationID, job: { key: jobKey }, memberID, board });
      if (claimed.success) board.jobs = board.jobs.filter((job) => job.key !== jobKey);
      return claimed;
    },
  };
  const industry = {
    resolveFacilityLocations: (facilityID, ownerID) => [115, 116, 117, 118].map((flagID) => ({ itemID: OFFICE[facilityID], flagID, ownerID })),
    getBlueprintState: () => ({ jobID: null }),
    getJobByID: () => null,
    installIndustryJob: async (session, request) => {
      attempts.push(request.facilityID);
      const error = new Error(refuse);
      error.errorMsg = refuse;
      throw error;
    },
  };
  const worker = createIndustryWorker({
    planning,
    reservations,
    divisions,
    standIn: {
      available: true,
      rolesFor: () => 7n,
      sessionFor: (characterID, options) => {
        const stationID = options.stationID || HQ;
        return { success: true, data: { session: { characterID, corporationID: CORP, stationID: null, structureID: stationID, solarsystemid2: 2 }, station: { stationID, isStructure: stationID === STRUCT } } };
      },
    },
    readMembers: () => [{ memberID: MEMBER, name: "Ind", career: "industrialist", skills: { 3380: 5 } }],
    staticData: { getType: (typeID) => ({ typeID, name: `Type ${typeID}`, categoryID: 17 }), getBlueprintForProduct: () => null },
    industry: () => industry,
    facility: () => ({ activities: { 1: {} } }),
    baseStationOf: () => STRUCT,
    hqStationOf: () => HQ,
    now: () => clock.at,
    log: { warn() {} },
  });
  return { worker, reservations, attempts, board, clock };
}

const batch = (key, itemID) => ({
  key, nodeKey: key.split("#")[0], goalID: "g", kind: "manufacture", typeID: PLATE, runs: 2, status: "ready", stationID: STRUCT,
  blueprint: { itemID, typeID: PLATE_BP, isCopy: false, me: 0, te: 0 }, inputs: [{ typeID: TRIT, quantity: 200 }], skills: [{ typeID: 3380, level: 1 }],
});

for (const code of ["FACILITY_DENIED", "MISSING_FACILITY"]) {
  test(`worker: an install answered ${code} releases the claim, notes it, and does not retry within the cooldown`, async () => {
    const w = workerWorld({ refuse: code, jobs: [batch("g/1#0", 801), batch("g/2#0", 802)] });
    await w.worker.tick(CORP);
    assert.deepEqual(w.attempts, [STRUCT], "one attempt");
    assert.deepEqual(w.reservations.list(CORP), [], "claim released");
    assert.match(w.worker.recentFailures(CORP)[0].reason, new RegExp(code));
    await w.worker.tick(CORP);
    await w.worker.tick(CORP);
    assert.deepEqual(w.attempts, [STRUCT], "no loop: nothing more is claimed at the refusing structure");
    // After the cooldown a claim is tried again.
    w.clock.at += 11 * 60 * 1000;
    await w.worker.tick(CORP);
    assert.equal(w.attempts.length >= 2, true);
  });
}

test("worker: another refusal is still only a released claim and a note (no station is marked)", async () => {
  const w = workerWorld({ refuse: "SOMETHING_ELSE", jobs: [batch("g/1#0", 801), batch("g/2#0", 802)] });
  await w.worker.tick(CORP);
  assert.equal(w.attempts.length, 1, "the failed batch is cooling down");
  await w.worker.tick(CORP);
  assert.equal(w.attempts.length, 2, "the other batch at the same station is tried");
});

// ---- the quote ----

test("quote: MISSING_FACILITY or FACILITY_DENIED is no quote, not an error", () => {
  const { quoteJobCost } = require("../src/_secondary/playerCorporations/wiring");
  for (const [index, code] of ["MISSING_FACILITY", "FACILITY_DENIED"].entries()) {
    const asked = [];
    const stationID = STRUCT + 5 + index;
    const cost = quoteJobCost({
      standIn: { available: true, rolesFor: () => 1n, sessionFor: (id, options) => { asked.push(options.stationID); return { success: true, data: { session: { solarsystemid2: 2 } } }; } },
      readMembers: () => [{ memberID: MEMBER, career: "industrialist" }],
      industry: () => ({ resolveFacilityLocations: () => [], quoteIndustryJob: () => { throw new Error(code); } }),
      divisions: { flagFor: () => 115 },
      walletLayout: { keyFor: () => 1003 },
      corporationID: CORP,
      stationID,
      blueprintTypeID: PLATE_BP,
      runs: 1,
      blueprintItemID: 801,
    });
    assert.equal(cost, null, code);
    assert.deepEqual(asked, [stationID], "asked of a stand-in docked at the structure");
  }
});

test("quote: a structure that answers is quoted from the structure's session", () => {
  const { quoteJobCost } = require("../src/_secondary/playerCorporations/wiring");
  const requests = [];
  const cost = quoteJobCost({
    standIn: { available: true, rolesFor: () => 1n, sessionFor: () => ({ success: true, data: { session: { solarsystemid2: 2 } } }) },
    readMembers: () => [{ memberID: MEMBER, career: "industrialist" }],
    industry: () => ({
      resolveFacilityLocations: () => [{ itemID: 600, flagID: 115, ownerID: CORP }],
      quoteIndustryJob: (session, request) => { requests.push(request); return { quote: { totalCost: 1234 } }; },
    }),
    divisions: { flagFor: () => 115 },
    walletLayout: { keyFor: (corporationID, role) => (role === "jobFees" ? 1003 : 1000) },
    corporationID: CORP,
    stationID: STRUCT,
    blueprintTypeID: PLATE_BP,
    runs: 3,
    blueprintItemID: 802,
  });
  assert.equal(cost, 1234);
  assert.equal(requests[0].facilityID, STRUCT);
  assert.deepEqual(requests[0].account, [CORP, 1003], "the quote is asked against the wallet the layout names for job fees");
});

test("quote: a failure is warned once per distinct message (no silent null, no spam), and still answers null", () => {
  const { quoteJobCost } = require("../src/_secondary/playerCorporations/wiring");
  const warned = [];
  const quote = (blueprintTypeID, message) => quoteJobCost({
    standIn: { available: true, rolesFor: () => 1n, sessionFor: () => ({ success: true, data: { session: { solarsystemid2: 2 } } }) },
    readMembers: () => [{ memberID: MEMBER, career: "industrialist" }],
    industry: () => ({ resolveFacilityLocations: () => [], quoteIndustryJob: () => { throw new Error(message); } }),
    divisions: { flagFor: () => 115 },
    walletLayout: { keyFor: () => 1000 },
    corporationID: CORP, stationID: STRUCT, blueprintTypeID, runs: 1, blueprintItemID: 803,
    warn: (line) => warned.push(line),
  });
  assert.equal(quote(9101, "walletLayout is not defined"), null);
  assert.equal(quote(9102, "walletLayout is not defined"), null, "the same message again is not warned again");
  assert.equal(quote(9103, "another failure"), null);
  assert.equal(warned.length, 2);
  assert.match(warned[0], /walletLayout is not defined/);
  assert.match(warned[1], /another failure/);
});

// ---- reprocessing ----

const { createReprocessForJobs } = require("../src/_secondary/playerCorporations/jobs/reprocessForJobs");

function reprocessWorld({ hubs, offline = [] }) {
  const repo = memRepo();
  const reservations = createReservations({ repo });
  const divisions = createDivisions({ getCorporationRecord: () => ({ corporationID: CORP, ceoID: 1, stationID: HQ }) });
  const items = {
    21: { itemID: 21, typeID: 1230, categoryID: 25, quantity: 1000, ownerID: CORP, locationID: OFFICE[STRUCT], flagID: 115 },
    22: { itemID: 22, typeID: 1230, categoryID: 25, quantity: 1000, ownerID: CORP, locationID: OFFICE[HQ], flagID: 115 },
  };
  const calls = [];
  const reprocessing = {
    buildReprocessingQuotesForItems: (session, itemIDs) => ({
      success: true,
      data: { quotesByItemID: new Map(itemIDs.map((id) => [id, { itemID: id, portions: 10, recoverables: [{ typeID: TRIT, client: 4000 }] }])) },
    }),
    reprocessItems: async (session, options) => {
      const station = session.structureID || session.stationID;
      calls.push({ station, itemIDs: options.itemIDs });
      if (offline.includes(station)) return { success: false, errorMsg: "REPROCESSING_OFFLINE" };
      for (const id of options.itemIDs) delete items[id];
      return { success: true, data: { processedItemIDs: options.itemIDs } };
    },
  };
  const reprocessor = createReprocessForJobs({
    reprocessing: () => reprocessing,
    listItems: (ownerID, locationID, flagID) => Object.values(items).filter((item) => item.locationID === locationID && item.flagID === flagID),
    findItem: (itemID) => items[itemID] || null,
    isMineral: (typeID) => typeID === TRIT,
    repo,
  });
  const board = { jobs: [{ key: "g1/600#0", status: "waiting", reason: "inputs short", blueprint: { itemID: 801 }, waitingFor: [{ typeID: TRIT, short: 1500 }] }], claimed: [], blueprints: [] };
  const worker = createIndustryWorker({
    planning: { refresh() {}, getBoard: () => board, claimJob: () => ({ success: false }) },
    reservations,
    divisions,
    standIn: {
      available: true,
      rolesFor: () => 7n,
      sessionFor: (characterID, options) => {
        const stationID = options.stationID || HQ;
        return { success: true, data: { session: { characterID, corporationID: CORP, stationID: stationID === STRUCT ? null : stationID, structureID: stationID === STRUCT ? STRUCT : null }, station: { stationID } } };
      },
    },
    readMembers: () => [{ memberID: MEMBER, name: "Ind", career: "industrialist", skills: {} }],
    staticData: { getType: (typeID) => ({ typeID, name: `Type ${typeID}`, categoryID: 17 }), getBlueprintForProduct: () => null },
    industry: () => ({ resolveFacilityLocations: (facilityID, ownerID) => [{ itemID: OFFICE[facilityID], flagID: 115, ownerID }], getBlueprintState: () => ({ jobID: null }), getJobByID: () => null }),
    facility: () => ({ activities: { 1: {} } }),
    hqStationOf: () => HQ,
    reprocessor,
    refiningHubs: () => hubs.map((id) => ({ stationID: id, isHQ: id === HQ })),
    log: { warn() {} },
  });
  return { worker, calls, reprocessor, items };
}

test("reprocessing: a structure with REPROCESSING offline is not a refining hub, so the HQ's ore is used", () => {
  const w = world({ 1: 1, 3: 1 });
  w.centers.set(w.ceo({ stationID: STRUCT, roles: ["refining"] }));
  assert.deepEqual(industryHubs(w.centers, CORP, "refining").map((hub) => hub.stationID), [HQ]);
  w.setServices(REPROC);
  assert.deepEqual(industryHubs(w.centers, CORP, "refining").map((hub) => hub.stationID), [HQ, STRUCT]);
});

test("reprocessing: the stand-in docks in a refining structure and reprocesses there", async () => {
  const w = reprocessWorld({ hubs: [STRUCT] });
  await w.worker.tick(CORP);
  assert.deepEqual(w.calls, [{ station: STRUCT, itemIDs: [21] }]);
});

test("reprocessing: a REPROCESSING_OFFLINE answer drops the intent and tries the next hub, with no retry loop", async () => {
  const w = reprocessWorld({ hubs: [STRUCT, HQ], offline: [STRUCT] });
  await w.worker.tick(CORP);
  assert.deepEqual(w.calls, [{ station: STRUCT, itemIDs: [21] }, { station: HQ, itemIDs: [22] }]);
  assert.equal(w.reprocessor.pending(CORP), null);
  // Only the structure, and offline: the intent is cleared, not kept for the next pass.
  const only = reprocessWorld({ hubs: [STRUCT], offline: [STRUCT] });
  await only.worker.tick(CORP);
  assert.equal(only.reprocessor.pending(CORP), null, "no saved intent to retry");
  // A saved intent at the structure that now refuses is dropped on resume.
  const resumed = reprocessWorld({ hubs: [STRUCT], offline: [STRUCT] });
  resumed.reprocessor.start({
    corporationID: CORP, memberID: MEMBER, session: { structureID: STRUCT }, job: { key: "g1/600#0" }, itemIDs: [21], location: { inventoryLocationID: OFFICE[STRUCT] }, stationID: STRUCT,
  }).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  const before = resumed.calls.length;
  await resumed.worker.tick(CORP);
  assert.equal(resumed.calls.length > before, true, "the resume was tried");
  assert.equal(resumed.reprocessor.pending(CORP), null, "and dropped, not kept for the next pass");
});

// ---- no structures: everything as before ----

test("without structures offers and the notice are absent and the hubs are the S1 ones", () => {
  const w = world(MFG);
  w.state.offices = w.state.offices.filter((office) => office.stationID !== STRUCT);
  w.centers.set(w.ceo({ stationID: HUB, roles: ["manufacturing", "research", "refining"] }));
  const list = w.centers.of(CORP).centers;
  assert.equal(list.every((center) => center.offers === undefined && center.services === undefined && center.serviceOffline === undefined), true);
  assert.deepEqual(industryHubs(w.centers, CORP, "research").map((hub) => hub.stationID), [HQ, HUB]);
  assert.deepEqual(w.centers.serviceBlockers(CORP), []);
});
