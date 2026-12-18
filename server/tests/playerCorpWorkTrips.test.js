"use strict";

require("./helpers/testEnv")();

// Work trips: travel into skill range (work queue phase 2, P2-1b). A batch or
// a delivery nobody is in range of is done by a member who flies only as far
// as its skill needs (playerCorporations/jobs/workRange nearestInRange), does the work on
// arrival, and flies home, held (ledger kind "travel") the whole time.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createIndustryWorker, TRIP_COST } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { createWorkRange } = require("../src/_secondary/playerCorporations/jobs/workRange");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { tripHoldListener } = require("../src/_secondary/playerCorporations/members/workHolds");
const { createWorkTrips } = require("../src/_secondary/playerCorporations/members/workTrips");
const { createMemberShips } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../src/_secondary/playerCorporations/jobs/couriers");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;
const PILOT = 90000001;
const OTHER = 90000002;
const SKILL = 3380;
const SCM = 24268;
const MARKETING = 16598;
const MASS_PRODUCTION = 3387;
const T0 = 1_000_000_000;

// A line of 20 systems (system n is |n - m| jumps from system m), one
// station in each: station 60000000 + n.
const stationIn = (system) => 60000000 + system;
const systemOfStation = (stationID) => (stationID > 60000000 && stationID <= 60000020 ? stationID - 60000000 : 0);
const lineRange = () => createWorkRange({
  jumps: (from, to) => Math.abs(from - to),
  systemOf: systemOfStation,
  regionOf: () => 10000001,
  systemsWithin: (systemID, radius) => {
    const out = [];
    for (let n = 1; n <= 20; n += 1) if (n !== systemID && Math.abs(n - systemID) <= radius) out.push({ systemID: n, jumps: Math.abs(n - systemID) });
    return out;
  },
  stationsInSystem: (systemID) => (systemID >= 1 && systemID <= 20 ? [{ stationID: stationIn(systemID) }] : []),
});
const S1 = stationIn(1);
const HUB = stationIn(16);

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      const prefix = `${path}/`;
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(prefix)) data[key.slice(prefix.length)] = JSON.parse(JSON.stringify(value));
      return rows[path] !== undefined ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: true, data };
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

function fakeIndustry() {
  const state = { jobs: {}, blueprintJob: {}, nextJobID: 900, installs: [], delivers: [], clockReady: false };
  return {
    state,
    resolveFacilityLocations: (facilityID, ownerID) => [115, 116, 117, 118].map((flagID) => ({ itemID: 500, flagID, ownerID })),
    getBlueprintState: (itemID) => (state.blueprintJob[itemID] ? { jobID: state.blueprintJob[itemID] } : { jobID: null }),
    getJobByID: (jobID) => {
      const job = state.jobs[jobID];
      if (!job) return null;
      return { ...job, status: job.status === 1 && state.clockReady ? 3 : job.status };
    },
    installIndustryJob: async (session, request) => {
      state.installs.push({ session, request });
      const jobID = state.nextJobID++;
      state.jobs[jobID] = { jobID, installerID: session.characterID, status: 1, blueprintID: request.blueprintID };
      state.blueprintJob[request.blueprintID] = jobID;
      return { success: true, data: { jobID } };
    },
    deliverIndustryJob: async (session, jobID) => {
      state.delivers.push({ jobID, stationID: session.stationID });
      state.jobs[jobID].status = 101;
      delete state.blueprintJob[state.jobs[jobID].blueprintID];
      return { success: true };
    },
  };
}

// Members as rows the ships module keeps: { [characterID]: { base, skills } }.
// shared (repo, rows, industry, clock, base) is passed back in for a restart.
function world({ members, jobStationID = HUB, jobCount = 1, shared = null, trips = true } = {}) {
  const repo = shared ? shared.repo : memRepo();
  const rows = shared ? shared.rows : new Map(Object.entries(members).map(([id, spec]) => [Number(id), {
    characterID: Number(id), corporationID: CORP, careerRole: "industrialist", state: "active", actorNumber: 0,
    homeStationID: spec.base, homeSystemID: systemOfStation(spec.base), hangar: [], skills: { [SKILL]: 5, ...spec.skills },
  }]));
  const jobCountOf = shared ? shared.jobCount : jobCount;
  const jobStationOf = shared ? shared.jobStationID : jobStationID;
  const base = shared ? shared.base : new Map(Object.entries(members).map(([id, spec]) => [Number(id), spec.base]));
  const industry = shared ? shared.industry : fakeIndustry();
  const clock = shared ? shared.clock : { t: T0 };
  const holds = shared ? shared.holds : [];
  const now = () => clock.t;
  // The simulation's side of the trip holds (P2-2): what cut the idle window.
  const simulation = {
    beginHold: (memberID, ref, atMs, kind) => { holds.push(["begin", memberID, ref, atMs, kind]); return { success: true }; },
    endHold: (memberID, ref) => { holds.push(["end", memberID, ref, clock.t]); return { success: true }; },
  };
  const ledger = createMemberLedger({ repo, now, ...tripHoldListener(() => simulation) });
  const reservations = createReservations({ repo, ledger, now });
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: S1 } : null);
  const divisions = createDivisions({ getCorporationRecord });
  // Batches g1/600#0, g1/600#1, ... on blueprints 801, 802, ...
  const jobs = Array.from({ length: jobCountOf }, (_, index) => ({
    key: `g1/600#${index}`, nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, name: "Testhull", runs: 1,
    blueprint: { itemID: 801 + index, typeID: 1600, isCopy: false, me: 0, te: 0 }, inputs: [{ typeID: 34, quantity: 1000 }],
    skills: [{ typeID: SKILL, level: 1 }], status: "ready", stationID: jobStationOf,
  }));
  const buildBoard = () => {
    const taken = (job) => reservations.list(CORP).some((entry) => entry.key === job.key) ||
      industry.state.installs.some((install) => install.request.blueprintID === job.blueprint.itemID);
    return { jobs: jobs.filter((job) => !taken(job)), claimed: [], blueprints: [] };
  };
  const planning = {
    refresh() {},
    getBoard: buildBoard,
    claimJob({ corporationID, jobKey, memberID, heldBy, standAt }) {
      return reservations.claim({ corporationID, job: { key: jobKey }, memberID, board: buildBoard(), heldBy, standAt });
    },
  };
  const ships = createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => {
        rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
        return { success: true };
      },
      listMembers: ({ corporationID }) => [...rows.values()].filter((row) => row.corporationID === corporationID).map((row) => JSON.parse(JSON.stringify(row))),
    },
    ladders: { getLadder: () => [], listCareers: () => ["industrialist"] },
    training: { requirementsMet: () => true, itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: { resolve: () => ({ corporationID: CORP, stationID: S1, solarSystemID: 1 }) },
    baseOf: (row) => ({ stationID: base.get(row.characterID), solarSystemID: systemOfStation(base.get(row.characterID)) }),
    ledger,
    projectSkills: (row) => row.skills || {},
    publish: () => {},
    DeadlineQueue,
    setTimer: () => null,
    clearTimer: () => {},
    now,
    log: { info: () => {}, warn: () => {} },
  });
  // As the member service does at boot: every member's flight is waited on.
  for (const entry of rows.values()) ships.track(entry);
  const workRange = lineRange();
  const workTrips = trips ? createWorkTrips({
    repo, ledger, now,
    startMove: (characterID, target, options) => ships.startMove(characterID, target, options),
    whereIs: (characterID) => {
      const row = rows.get(characterID);
      return row ? { docked: !(row.movement && row.movement.kind), stationID: row.homeStationID } : null;
    },
    jumpsBetween: workRange.jumpsBetween,
    systemOf: systemOfStation,
  }) : null;
  const readMembers = () => [...rows.values()].map((row) => ({
    memberID: row.characterID, name: `Ind ${row.characterID}`, career: row.careerRole, skills: row.skills,
    docked: !(row.movement && row.movement.kind), homeStationID: row.homeStationID,
  }));
  const worker = createIndustryWorker({
    planning,
    reservations,
    ledger,
    divisions,
    standIn: {
      available: true,
      rolesFor: () => 7n,
      sessionFor: (characterID, options) => ({ success: true, data: { session: { characterID, corporationID: CORP, stationID: options.stationID }, station: {} } }),
    },
    readMembers,
    producers: workTrips ? [workTrips] : [],
    baseStationOf: (corporationID, member) => base.get(member.memberID) || 0,
    hqStationOf: () => S1,
    workRange,
    ...(workTrips ? { workTrips } : {}),
    staticData: { getType: (typeID) => (typeID === 600 ? { typeID: 600, name: "Testhull", categoryID: 6 } : null), getBlueprintForProduct: () => null },
    industry: () => industry,
    blueprintDefinition: () => null,
    facility: () => ({ activities: { 1: {} } }),
    now,
  });
  // Lands every member whose flight is due at the clock.
  const land = (atMs) => {
    clock.t = atMs;
    ships.processDue(atMs);
  };
  const row = (id) => rows.get(id);
  const trip = (id) => repo.rows[`/workTrips/${CORP}/${id}`] || null;
  const state = { repo, rows, base, industry, clock, holds, jobCount: jobCountOf, jobStationID: jobStationOf };
  return { worker, ships, ledger, reservations, workTrips, industry, repo, rows, base, clock, holds, land, row, trip, state, jobs, restart: () => world({ shared: state, trips }) };
}

const arrival = (w, id) => Number(w.row(id).movement.arrivesAtMs);

test("a member out of range with Supply Chain Management 2 flies only to a station within 10 jumps, installs there, flies home, held the whole time", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs.length, 0, "nothing installed from 15 jumps away");
  // Range 10 from the hub (system 16) begins at system 6: 5 jumps from the base, not 15.
  const out = w.row(PILOT).movement;
  assert.equal(out.toStationID, stationIn(6));
  assert.equal(out.trip, "travel:batch:g1/600#0");
  assert.equal(out.arrivesAtMs - T0, TRIP_BASE_MS + 5 * TRIP_PER_JUMP_MS, "timed by jumps");
  assert.equal(w.row(PILOT).workTrip.leg, "out");
  assert.deepEqual(w.row(PILOT).workTrip.base, { stationID: S1, solarSystemID: 1 });
  assert.equal(w.ledger.holder(CORP, PILOT).kind, "travel");
  assert.equal(w.trip(PILOT).stage, "out");
  const order = w.worker.queue.describe(CORP).orders.find((entry) => entry.orderID === "batch:g1/600#0");
  assert.equal(order.state, "assigned");

  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs.length, 1);
  const { session, request } = w.industry.state.installs[0];
  assert.equal(session.stationID, stationIn(6), "it stands where it stopped");
  assert.equal(request.facilityID, HUB, "the facility is the batch's station");
  assert.equal(w.trip(PILOT).stage, "home");
  assert.equal(w.row(PILOT).movement.toStationID, S1, "flying home");
  assert.equal(w.ledger.holder(CORP, PILOT).ref, "travel:batch:g1/600#0", "held on the way home");
  assert.equal(w.reservations.list(CORP)[0].stage, "installed");

  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.trip(PILOT), null);
  assert.equal(w.ledger.holder(CORP, PILOT), null, "free once home");
  assert.equal(w.row(PILOT).homeStationID, S1);
  assert.equal(w.row(PILOT).workTrip, undefined);
  await w.worker.tick(CORP);
  assert.equal(w.worker.queue.describe(CORP).orders.filter((entry) => entry.orderID === "batch:g1/600#0").length, 0, "the order closed");
  assert.equal(w.industry.state.installs.length, 1);
});

test("with range 0 the member flies to the job's own station", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: {} } }, jobStationID: stationIn(6) });
  await w.worker.tick(CORP);
  assert.equal(w.row(PILOT).movement.toStationID, stationIn(6));
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs[0].session.stationID, stationIn(6));
});

test("a member in range always beats a trip", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } }, [OTHER]: { base: stationIn(10), skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs.length, 1);
  assert.equal(w.industry.state.installs[0].session.characterID, OTHER, "6 jumps in range beats a trip");
  assert.equal(w.industry.state.installs[0].session.stationID, stationIn(10), "from its base");
  assert.equal(w.row(PILOT).movement ?? null, null);
  assert.equal(w.ledger.holder(CORP, PILOT), null);
  assert.ok(TRIP_COST > 25, "a trip costs more than any range");
});

test("without work trips, work out of range still waits with its reason", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } }, trips: false });
  await w.worker.tick(CORP);
  assert.equal(w.row(PILOT).movement ?? null, null);
  const order = w.worker.queue.describe(CORP).orders.find((entry) => entry.orderID === "batch:g1/600#0");
  assert.equal(order.blockedBy, "no free industrialist is within Supply Chain Management range of its station");
});

test("restart on the way out: the install runs once, on arrival", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.equal(r.industry.state.installs.length, 0, "not before it lands");
  r.land(arrival(r, PILOT));
  await r.worker.tick(CORP);
  await r.worker.tick(CORP);
  assert.equal(r.industry.state.installs.length, 1);
  assert.equal(r.industry.state.installs[0].session.stationID, stationIn(6));
});

test("restart while working: a claim the trip saved is installed once, from where it stood", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  w.land(arrival(w, PILOT));
  // The process stopped in "working", after the claim was saved and before the install.
  w.repo.rows[`/workTrips/${CORP}/${PILOT}`] = { ...w.trip(PILOT), stage: "working" };
  const ref = w.trip(PILOT).ref;
  assert.equal(w.reservations.claim({ corporationID: CORP, job: { key: "g1/600#0" }, memberID: PILOT,
    board: { jobs: [{ key: "g1/600#0", status: "ready", inputs: [], stationID: HUB, blueprint: { itemID: 801, typeID: 1600 } }] }, heldBy: ref, standAt: stationIn(6) }).success, true);
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.equal(r.industry.state.installs.length, 1, "installed once");
  assert.equal(r.industry.state.installs[0].session.stationID, stationIn(6));
  assert.equal(r.trip(PILOT).stage, "home");
  r.land(arrival(r, PILOT));
  await r.worker.tick(CORP);
  assert.equal(r.trip(PILOT), null);
  assert.equal(r.industry.state.installs.length, 1);
});

test("restart while working before the claim: the action runs again (keyed) and installs once", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  w.land(arrival(w, PILOT));
  w.repo.rows[`/workTrips/${CORP}/${PILOT}`] = { ...w.trip(PILOT), stage: "working" };
  const r = w.restart();
  await r.worker.tick(CORP);
  await r.worker.tick(CORP);
  assert.equal(r.industry.state.installs.length, 1);
  assert.equal(r.trip(PILOT).stage, "home");
});

test("restart on the way home: nothing is done again, and the trip ends at home", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.trip(PILOT).stage, "home");
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.equal(r.ledger.holder(CORP, PILOT).kind, "travel", "still held after the restart");
  r.land(arrival(r, PILOT));
  await r.worker.tick(CORP);
  assert.equal(r.trip(PILOT), null);
  assert.equal(r.ledger.holder(CORP, PILOT), null);
  assert.equal(r.industry.state.installs.length, 1);
});

test("restart between saving the trip and setting off: the member sets off on the next pass", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  // As if the move was never saved: docked at its base, the trip saved "out".
  const { movement, workTrip, ...docked } = w.row(PILOT);
  assert.ok(movement && workTrip);
  w.rows.set(PILOT, docked);
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.equal(r.row(PILOT).movement.toStationID, stationIn(6));
  assert.equal(r.industry.state.installs.length, 0);
});

test("the idle window is cut at the trip's start and resumes when the member is home (P2-2)", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  assert.deepEqual(w.holds, [["begin", PILOT, "travel:batch:g1/600#0", T0, "travel"]]);
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.holds.length, 1, "no window between out and home");
  const homeAt = arrival(w, PILOT);
  w.land(homeAt);
  await w.worker.tick(CORP);
  assert.deepEqual(w.holds[1], ["end", PILOT, "travel:batch:g1/600#0", homeAt]);
});

test("a delivery nobody is in range of is done by a work trip", async () => {
  const w = world({ members: { [PILOT]: { base: HUB, skills: {} } } });
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs[0].session.stationID, HUB, "installed at the hub");
  // The installer moves 15 jumps away, with no Supply Chain Management; the job ends.
  w.base.set(PILOT, S1);
  w.rows.set(PILOT, { ...w.row(PILOT), homeStationID: S1, homeSystemID: 1 });
  w.industry.state.clockReady = true;
  await w.worker.tick(CORP);
  assert.deepEqual(w.industry.state.delivers, []);
  assert.equal(w.row(PILOT).movement.toStationID, HUB, "range 0: to the job's station");
  assert.equal(w.ledger.holder(CORP, PILOT).ref, "travel:deliver:g1/600#0");
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.deepEqual(w.industry.state.delivers, [{ jobID: 900, stationID: HUB }]);
  assert.deepEqual(w.reservations.list(CORP), []);
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.ledger.holder(CORP, PILOT), null);
  assert.equal(w.row(PILOT).homeStationID, S1);
});

// ---- nearestInRange's region rule (trader corrections C1) ----
// The hub H (system 100, region 1); X 3 jumps from H across a region border
// (region 2), Y 4 jumps from H in H's region. The trader's base B is 12 jumps
// from X, 13 from Y and 15 from H.
test("nearestInRange: a station 3 jumps away across a region border is not offered to a trader with Marketing 3; one 4 jumps away in the hub's region is", () => {
  const [H, X, Y, B] = [60000100, 60000103, 60000104, 60000200];
  const SYSTEM = { [H]: 100, [X]: 103, [Y]: 104, [B]: 200 };
  const REGION = { 100: 10000001, 103: 10000002, 104: 10000001, 200: 10000003 };
  const JUMPS = { "200:100": 15, "200:103": 12, "200:104": 13, "100:103": 3, "100:104": 4, "103:104": 1 };
  const range = createWorkRange({
    systemOf: (stationID) => SYSTEM[stationID] || 0,
    regionOf: (stationID) => REGION[SYSTEM[stationID]] || 0,
    jumps: (from, to) => JUMPS[`${from}:${to}`] ?? JUMPS[`${to}:${from}`] ?? NaN,
    systemsWithin: (systemID, radius) => (systemID === 100 ? [{ systemID: 103, jumps: 3 }, { systemID: 104, jumps: 4 }].filter((entry) => entry.jumps <= radius) : []),
    stationsInSystem: (systemID) => Object.keys(SYSTEM).map(Number).filter((stationID) => SYSTEM[stationID] === systemID),
  });
  const trader = { skills: { [MARKETING]: 3 }, baseStationID: B };
  assert.deepEqual(range.nearestInRange(trader, "sell", H), { stationID: Y, jumps: 13 });
  // Industry has no region rule unless asked: X is nearer.
  const builder = { skills: { [SCM]: 1 }, baseStationID: B };
  assert.deepEqual(range.nearestInRange(builder, 1, H), { stationID: X, jumps: 12 });
  assert.deepEqual(range.nearestInRange(builder, 1, H, { sameRegion: true }), { stationID: Y, jumps: 13 });
  // Marketing 0 sells only at the station itself; in range already: the base.
  assert.deepEqual(range.nearestInRange({ skills: {}, baseStationID: B }, "sell", H), { stationID: H, jumps: 15 });
  assert.deepEqual(range.nearestInRange({ skills: { [MARKETING]: 3 }, baseStationID: Y }, "sell", H), { stationID: Y, jumps: 0 });
  // No route: nowhere.
  assert.equal(range.nearestInRange({ skills: {}, baseStationID: 60000999 }, 1, H), null);
});

test("startMove: one trip at a time; a relocation or placement change does not turn a member on a trip around", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  const ref = w.row(PILOT).workTrip.ref;
  assert.equal(w.ships.startMove(PILOT, { stationID: stationIn(3), solarSystemID: 3 }, { trip: { ref: "travel:other" } }).errorMsg, "PLAYER_CORP_MEMBER_ON_TRIP");
  assert.equal(w.ships.startMove(PILOT, { stationID: stationIn(3), solarSystemID: 3 }).errorMsg, "PLAYER_CORP_MEMBER_ON_TRIP");
  // The same leg again changes nothing.
  const before = w.row(PILOT);
  assert.equal(w.ships.startMove(PILOT, { stationID: stationIn(6), solarSystemID: 6 }, { trip: { ref } }).success, true);
  assert.deepEqual(w.row(PILOT), before);
  // Its base moves meanwhile (a relocation pass): it still flies the trip.
  w.base.set(PILOT, stationIn(2));
  const followed = w.ships.followHome(w.row(PILOT), CORP, w.clock.t);
  assert.equal(followed.movement.toStationID, stationIn(6));
  w.land(arrival(w, PILOT));
  assert.equal(w.row(PILOT).homeStationID, stationIn(6), "landed at the stop, not sent on");
  assert.equal(w.ships.followHome(w.row(PILOT), CORP, w.clock.t).movement ?? null, null);
});

test("a plain startMove (no trip) moves a docked member in the given time", () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: {} } } });
  const moved = w.ships.startMove(PILOT, { stationID: stationIn(4), solarSystemID: 4 }, { durationMs: 60_000 });
  assert.equal(moved.success, true);
  assert.equal(w.row(PILOT).movement.arrivesAtMs, T0 + 60_000);
  assert.equal(w.row(PILOT).workTrip, undefined);
  assert.equal(w.ships.startMove(PILOT, { stationID: stationIn(5), solarSystemID: 5 }).errorMsg, "PLAYER_CORP_MEMBER_TRAVELLING");
});

// ---- review fixes ----

test("a member in range that took other work this pass is waited for, not replaced by a trip", async () => {
  // OTHER (6 jumps, in range, two job slots) takes the first batch; the second waits a pass for it.
  const w = world({ jobCount: 2, members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } }, [OTHER]: { base: stationIn(10), skills: { [SCM]: 2, [MASS_PRODUCTION]: 1 } } } });
  await w.worker.tick(CORP);
  assert.deepEqual(w.industry.state.installs.map((entry) => entry.session.characterID), [OTHER]);
  assert.equal(w.row(PILOT).movement ?? null, null, "no trip while a member in range is only busy");
  assert.equal(w.ledger.holder(CORP, PILOT), null);
  const waiting = w.worker.queue.describe(CORP).orders.find((entry) => entry.state === "open");
  assert.equal(waiting.blockedBy, "the member who fits it without travelling took other work this pass");
  await w.worker.tick(CORP);
  assert.deepEqual(w.industry.state.installs.map((entry) => entry.session.characterID), [OTHER, OTHER], "the next pass it does that too");
  assert.equal(w.row(PILOT).movement ?? null, null);
});

test("an installer of another career is not sent on a delivery trip", async () => {
  const w = world({ members: { [PILOT]: { base: HUB, skills: {} } } });
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs.length, 1);
  // It changed career and lives 15 jumps away now; the job ends.
  w.base.set(PILOT, S1);
  w.rows.set(PILOT, { ...w.row(PILOT), careerRole: "miner", homeStationID: S1, homeSystemID: 1 });
  w.industry.state.clockReady = true;
  await w.worker.tick(CORP);
  assert.equal(w.row(PILOT).movement ?? null, null);
  assert.equal(w.ledger.holder(CORP, PILOT), null);
  assert.deepEqual(w.industry.state.delivers, []);
});

test("a trip whose stop is where the member already is ends with no marker left on its row", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: {} } } });
  const started = w.workTrips.start(CORP, { memberID: PILOT }, {
    toStationID: S1, ref: "travel:test", label: "test", then: { action: "industry", payload: { kind: "deliver", key: "none" } },
  });
  assert.equal(started.success, true);
  assert.equal(w.row(PILOT).workTrip.leg, "out");
  await w.workTrips.tick(CORP);
  assert.equal(w.trip(PILOT), null);
  assert.equal(w.ledger.holder(CORP, PILOT), null);
  assert.equal(w.row(PILOT).workTrip, undefined, "nothing steers it to the stop any more");
  // A new trip is not refused as "already on a trip".
  assert.equal(w.workTrips.start(CORP, { memberID: PILOT }, {
    toStationID: stationIn(4), ref: "travel:next", then: { action: "industry", payload: { kind: "deliver", key: "none" } },
  }).success, true);
});

test("set off again from another station, the trip still flies home to the base it began at", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  // Its pod landed at station 3 on the way out, with the trip's marker still on its row.
  w.rows.set(PILOT, { ...w.row(PILOT), movement: null, homeStationID: stationIn(3), homeSystemID: 3 });
  await w.worker.tick(CORP);
  assert.equal(w.row(PILOT).movement.toStationID, stationIn(6), "off to the stop again");
  assert.deepEqual(w.row(PILOT).workTrip.base, { stationID: S1, solarSystemID: 1 }, "the base is still where it began");
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs.length, 1);
  assert.equal(w.row(PILOT).movement.toStationID, S1, "home to that base");
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.trip(PILOT), null);
  assert.equal(w.ledger.holder(CORP, PILOT), null);
  assert.equal(w.row(PILOT).homeStationID, S1);
});

test("an install whose record was not saved keeps the member at the stop, held, until the pass records it", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  w.land(arrival(w, PILOT));
  // The write that records the install fails once.
  const write = w.repo.write;
  let failed = 0;
  w.repo.write = (table, path, value) => {
    if (!failed && path.startsWith("/reservations/") && value && value.stage === "installed") {
      failed += 1;
      return { success: false, errorMsg: "DISK" };
    }
    return write(table, path, value);
  };
  await w.worker.tick(CORP);
  assert.equal(failed, 1);
  assert.equal(w.industry.state.installs.length, 1);
  assert.equal(w.trip(PILOT).stage, "working", "it stays at the stop");
  assert.equal(w.row(PILOT).movement ?? null, null);
  assert.equal(w.ledger.holder(CORP, PILOT).ref, "travel:batch:g1/600#0", "still held");
  await w.worker.tick(CORP);
  assert.equal(w.reservations.list(CORP)[0].stage, "installed");
  assert.equal(w.industry.state.installs.length, 1, "installed once");
  assert.equal(w.trip(PILOT).stage, "home");
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.trip(PILOT), null);
  assert.equal(w.ledger.holder(CORP, PILOT), null);
});

test("a batch that moved to another station while its member flew is not claimed on arrival: the trip ends", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  assert.equal(w.row(PILOT).movement.toStationID, stationIn(6));
  // The board chose another station for the batch meanwhile.
  w.jobs[0].stationID = S1;
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs.length, 0, "nothing installed out of the new station's range");
  assert.deepEqual(w.reservations.list(CORP), []);
  assert.equal(w.trip(PILOT).stage, "home", "the member flies home");
});

test("a board that names no station for the batch (no hubs this pass) is no move: the trip installs", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  await w.worker.tick(CORP);
  // The hub's stock could not be read this pass: the board lists the batch with no station.
  delete w.jobs[0].stationID;
  w.land(arrival(w, PILOT));
  await w.worker.tick(CORP);
  assert.equal(w.industry.state.installs.length, 1);
});

// ---- Item 87 fixR14: a ship loss also takes the member row's own work-trip mark ----
function r14Ship(w) {
  const r = w.rows.get(PILOT);
  w.rows.set(PILOT, { ...r, hangar: [{ hullID: "h1", typeID: 602, name: "Venture", source: "purchased" }], activeHullID: "h1" });
}

test("R14 L1b: a member that loses its ship on a work trip (trip abandoned by the release) goes home, can be moved, and is no longer 'on a trip'", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  r14Ship(w);
  await w.worker.tick(CORP);
  assert.equal(w.row(PILOT).workTrip.leg, "out", "on the way out");
  assert.equal(w.ships.recordLoss(JSON.parse(JSON.stringify(w.row(PILOT))), { key: "r14-loss" }).success, true);
  assert.equal(w.row(PILOT).workTrip, undefined, "the loss itself takes the trip mark off the row");
  assert.equal(w.workTrips.abandon(CORP, PILOT, "its ship was lost").data.abandoned, true);
  // the batch is installed by someone else meanwhile: nothing re-dispatches this member's old trip
  w.industry.state.installs.push({ session: { characterID: 1 }, request: { blueprintID: 801 } });
  for (let i = 0; i < 6; i += 1) {
    if (w.row(PILOT).movement) w.land(arrival(w, PILOT));
    await w.worker.tick(CORP);
  }
  const r = w.row(PILOT);
  assert.equal(r.workTrip, undefined, "no work-trip marker left on the member row");
  assert.equal(r.homeStationID, S1, "the pod is at its base, not at the old trip stop");
  assert.equal(r.movement || null, null, "docked");
  const plain = w.ships.startMove(PILOT, { stationID: stationIn(2), solarSystemID: 2 }, { durationMs: 60_000 });
  assert.equal(plain.success, true, `a plain move is not refused: ${plain && plain.errorMsg}`);
});

test("R14 sweep: recordLoss on a travelling member leaves no task mark on the row (workTrip, shipOrder, movement.trip/relocate); a lost ship with a pickup marker keeps only the marker the landing clears", async () => {
  const w = world({ members: { [PILOT]: { base: S1, skills: { [SCM]: 2 } } } });
  r14Ship(w);
  await w.worker.tick(CORP);
  assert.ok(w.row(PILOT).workTrip && w.row(PILOT).movement.trip, "on a trip: marker + movement.trip");
  w.rows.set(PILOT, { ...w.row(PILOT), shipOrder: { kind: "refit", hullID: "h1" } });
  assert.equal(w.ships.recordLoss(JSON.parse(JSON.stringify(w.row(PILOT))), { key: "r14-sweep" }).success, true);
  const r = w.row(PILOT);
  assert.equal(r.workTrip, undefined, "work trip mark cleared");
  assert.equal(r.shipOrder, null, "ship order cleared");
  assert.equal(r.movement.kind, "podded");
  assert.equal(r.movement.trip, undefined, "movement.trip replaced");
  assert.equal(r.movement.relocate, undefined, "movement.relocate replaced");
  assert.equal(r.pickup, undefined, "no pickup marker was set, none appears");
});
