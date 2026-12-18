"use strict";

require("./helpers/testEnv")();

// Reprocessing trips on the work queue (reprocessing plan R-2). Ore at the
// central refining station is reprocessed for every waiting batch it makes
// ready by the member whose eve.js quote wastes least, whatever its career:
// it flies there on a work trip, reprocesses standing there, and flies home.
// A member based at the station does it in place.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { createWorkRange } = require("../src/_secondary/playerCorporations/jobs/workRange");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { createReprocessForJobs } = require("../src/_secondary/playerCorporations/jobs/reprocessForJobs");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { tripHoldListener } = require("../src/_secondary/playerCorporations/members/workHolds");
const { createWorkTrips } = require("../src/_secondary/playerCorporations/members/workTrips");
const { createMemberShips } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;
const IND = 90000001; // industrialist, Reprocessing 0
const MINER = 90000002; // miner, Reprocessing V
const COMBAT = 90000003; // combat pilot, Reprocessing IV
const LOCAL = 90000004; // based at the refining station
const T0 = 1_000_000_000;

const REPROCESSING = 3385;
const EFFICIENCY = 3389;
const VELD_PROCESSING = 12180;
const VELDSPAR = 1230;
const TRIT = 34;
const TRIT_PRICE = 5;
const INDUSTRY = 115;

// A line of 10 systems, one station in each (station 60000000 + n).
const stationIn = (system) => 60000000 + system;
const systemOfStation = (stationID) => (stationID > 60000000 && stationID <= 60000010 ? stationID - 60000000 : 0);
const HQ = stationIn(1);
const REF = stationIn(4); // the refining station, 3 jumps from the HQ
const officeOf = (stationID) => stationID - 60000000 + 7000;

const skillsAt = (level) => (level ? { [REPROCESSING]: level, [EFFICIENCY]: level, [VELD_PROCESSING]: level } : {});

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

// eve.js's yield rule (reprocessingRuntime) at a 0.5 station: 3%, 2%, 2% a level.
function yieldOf(skills) {
  const level = (id) => Number(skills[id]) || 0;
  return 0.5 * (1 + 0.03 * level(REPROCESSING)) * (1 + 0.02 * level(EFFICIENCY)) * (1 + 0.02 * level(VELD_PROCESSING));
}

const DEFAULT_MEMBERS = {
  [IND]: { base: HQ, career: "industrialist", skills: {} },
  [MINER]: { base: HQ, career: "miner", skills: skillsAt(5) },
  [COMBAT]: { base: HQ, career: "combat", skills: skillsAt(4) },
};

// Ore: Veldspar stacks of 500 (5 portions of 400 Trit) at the refining
// station. With 2,700 Trit short, Reprocessing V covers it with 2 stacks;
// IV and 0 need 3.
// hubs: the refining stations (the first named "Refinery"). cachedBoard: the
// board is planned again only on refresh(), as the planner's is.
function world({ members = DEFAULT_MEMBERS, shortBy = [2700], stacks = 4, tax = null, shared = null, hubs = [REF], cachedBoard = false, forSale = null } = {}) {
  const repo = shared ? shared.repo : memRepo();
  const rows = shared ? shared.rows : new Map(Object.entries(members).map(([id, spec]) => [Number(id), {
    characterID: Number(id), corporationID: CORP, careerRole: spec.career, state: "active", actorNumber: 0,
    homeStationID: spec.base, homeSystemID: systemOfStation(spec.base), hangar: [], skills: { ...spec.skills },
  }]));
  const base = shared ? shared.base : new Map(Object.entries(members).map(([id, spec]) => [Number(id), spec.base]));
  const clock = shared ? shared.clock : { t: T0 };
  const holds = shared ? shared.holds : [];
  const items = shared ? shared.items : {};
  const needs = shared ? shared.needs : shortBy;
  if (!shared) {
    for (let n = 0; n < stacks; n += 1) {
      items[21 + n] = { itemID: 21 + n, typeID: VELDSPAR, categoryID: 25, quantity: 500, ownerID: CORP, locationID: officeOf(REF), flagID: INDUSTRY };
    }
  }
  const calls = shared ? shared.calls : { quotes: [], reprocess: [] };
  const service = shared ? shared.service : { offline: false };
  const now = () => clock.t;
  const simulation = {
    beginHold: (memberID, ref, atMs, kind) => { holds.push(["begin", memberID, ref, atMs, kind]); return { success: true }; },
    endHold: (memberID, ref) => { holds.push(["end", memberID, ref, clock.t]); return { success: true }; },
  };
  const ledger = createMemberLedger({ repo, now, ...tripHoldListener(() => simulation) });
  const reservations = createReservations({ repo, ledger, now });
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: HQ } : null);
  const divisions = createDivisions({ getCorporationRecord });

  // eve.js's reprocessing, quoting with the session's member's skills.
  const skillsOf = (characterID) => (rows.get(characterID) || {}).skills || {};
  const quoteOf = (session, item) => {
    const portions = Math.floor(item.quantity / 100);
    const base = portions * 400;
    const client = Math.floor(base * yieldOf(skillsOf(session.characterID)));
    return {
      itemID: item.itemID, portions,
      recoverables: [{ typeID: TRIT, client, unrecoverable: base - client }],
      totalISKCost: Math.round(client * TRIT_PRICE * 0.05 * 100) / 100,
    };
  };
  const reprocessing = {
    buildReprocessingQuotesForItems: (session, itemIDs) => {
      calls.quotes.push({ characterID: session.characterID, stationID: session.stationID });
      if (service.offline) return { success: false, errorMsg: "REPROCESSING_OFFLINE" };
      return { success: true, data: { quotesByItemID: new Map(itemIDs.filter((id) => items[id]).map((id) => [id, quoteOf(session, items[id])])) } };
    },
    reprocessItems: async (session, options) => {
      if (service.offline) return { success: false, errorMsg: "REPROCESSING_OFFLINE" };
      if (service.failWith) return { success: false, errorMsg: service.failWith };
      calls.reprocess.push({ characterID: session.characterID, stationID: session.stationID, itemIDs: [...options.itemIDs] });
      let id = 100;
      for (const itemID of options.itemIDs) {
        const quote = quoteOf(session, items[itemID]);
        delete items[itemID];
        while (items[id]) id += 1;
        items[id] = { itemID: id, typeID: TRIT, categoryID: 4, quantity: quote.recoverables[0].client, ownerID: CORP, locationID: options.fromLocationID, flagID: INDUSTRY };
      }
      return { success: true, data: { processedItemIDs: options.itemIDs } };
    },
  };
  const reprocessor = createReprocessForJobs({
    reprocessing: () => reprocessing,
    listItems: (ownerID, locationID, flagID) => Object.values(items).filter((item) => item.locationID === locationID && item.flagID === flagID),
    findItem: (itemID) => items[itemID] || null,
    isMineral: (typeID) => typeID === TRIT,
    adjustedPrice: (typeID) => (typeID === TRIT ? TRIT_PRICE : 0),
    ...(tax ? { tax } : {}),
    ...(forSale ? { forSale: (corporationID, stacks) => forSale(stacks) } : {}),
    repo,
    now,
  });

  // Batches waiting for Trit, met in order from the refining station's Trit.
  // A batch made ready needs a skill nobody has, so nobody installs it here.
  const buildBoard = () => {
    const offices = new Set(hubs.map(officeOf));
    let trit = Object.values(items).filter((item) => item.typeID === TRIT && offices.has(item.locationID)).reduce((sum, item) => sum + item.quantity, 0);
    const jobs = needs.map((short, index) => {
      const met = trit >= short;
      if (met) trit -= short;
      return {
        key: `g1/600#${index}`, nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, name: "Testhull", runs: 1,
        blueprint: { itemID: 801 + index, typeID: 1600 }, inputs: [{ typeID: TRIT, quantity: short }], stationID: HQ,
        skills: [{ typeID: 99999, level: 5 }], status: met ? "ready" : "waiting", reason: met ? null : "inputs short",
        waitingFor: met ? [] : [{ typeID: TRIT, short }],
      };
    });
    return { jobs, claimed: [], blueprints: [] };
  };
  let board = cachedBoard ? buildBoard() : null;
  const planning = {
    refresh() {
      if (cachedBoard) board = buildBoard();
    },
    getBoard: () => (cachedBoard ? board : buildBoard()),
    claimJob: () => ({ success: false, errorMsg: "NOT_IN_TEST" }),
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
    ladders: { getLadder: () => [], listCareers: () => ["industrialist", "miner", "combat"] },
    training: { requirementsMet: () => true, itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: { resolve: () => ({ corporationID: CORP, stationID: HQ, solarSystemID: 1 }) },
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
  for (const entry of rows.values()) ships.track(entry);
  const workRange = createWorkRange({ jumps: (from, to) => Math.abs(from - to), systemOf: systemOfStation, regionOf: () => 10000001 });
  const workTrips = createWorkTrips({
    repo, ledger, now,
    startMove: (characterID, target, options) => ships.startMove(characterID, target, options),
    whereIs: (characterID) => {
      const row = rows.get(characterID);
      return row ? { docked: !(row.movement && row.movement.kind), stationID: row.homeStationID } : null;
    },
    jumpsBetween: workRange.jumpsBetween,
    systemOf: systemOfStation,
  });
  const readMembers = () => [...rows.values()].map((row) => ({
    memberID: row.characterID, name: `Member ${row.characterID}`, career: row.careerRole, skills: row.skills,
    docked: !(row.movement && row.movement.kind), homeStationID: row.homeStationID,
  }));
  const queue = createWorkQueue({ repo, ledger, members: readMembers, now });
  const sessions = [];
  const worker = createIndustryWorker({
    planning,
    reservations,
    ledger,
    queue,
    divisions,
    standIn: {
      available: true,
      rolesFor: () => 7n,
      sessionFor: (characterID, options) => {
        sessions.push({ characterID, stationID: options.stationID });
        return { success: true, data: { session: { characterID, corporationID: CORP, stationID: options.stationID }, station: {} } };
      },
    },
    readMembers,
    producers: [workTrips],
    baseStationOf: (corporationID, member) => base.get(member.memberID) || 0,
    hqStationOf: () => HQ,
    refiningHubs: () => hubs.map((stationID, index) => ({ stationID, stationName: index ? `Refinery ${index + 1}` : "Refinery", isHQ: false })),
    workRange,
    workTrips,
    reprocessor,
    staticData: { getType: (typeID) => ({ typeID, name: `Type ${typeID}`, categoryID: 17 }), getBlueprintForProduct: () => null },
    industry: () => ({
      resolveFacilityLocations: (facilityID, ownerID) => [{ itemID: officeOf(facilityID), flagID: INDUSTRY, ownerID }],
      getBlueprintState: () => ({ jobID: null }),
      getJobByID: () => null,
    }),
    blueprintDefinition: () => null,
    facility: () => ({ activities: { 1: {} } }),
    now,
    log: { warn: () => {}, info: () => {} },
  });
  const land = (atMs) => {
    clock.t = atMs;
    ships.processDue(atMs);
  };
  const row = (id) => rows.get(id);
  const trip = (id) => repo.rows[`/workTrips/${CORP}/${id}`] || null;
  const order = () => queue.describe(CORP).orders.find((entry) => entry.orderID === `reprocess:${REF}`) || null;
  const state = { repo, rows, base, clock, holds, items, needs, calls, service };
  return {
    worker, ledger, queue, reprocessor, items, calls, service, sessions, repo, rows, clock, holds, land, row, trip, order, state,
    restart: () => world({ members, tax, hubs, cachedBoard, forSale, shared: state }),
  };
}

const arrival = (w, id) => Number(w.row(id).movement.arrivesAtMs);
const trit = (w) => Object.values(w.items).filter((item) => item.typeID === TRIT).reduce((sum, item) => sum + item.quantity, 0);

test("of three free members the one with Reprocessing V takes it, whatever its career, and uses fewer stacks", async () => {
  const w = world();
  await w.worker.tick(CORP);
  assert.equal(w.order().state, "assigned");
  assert.equal(w.order().memberID, MINER, "the miner wastes least");
  assert.equal(w.ledger.holder(CORP, MINER).kind, "travel");
  assert.equal(w.row(MINER).movement.toStationID, REF, "it flies to the refining station");
  assert.deepEqual(w.calls.reprocess, [], "nothing reprocessed before it is there");
  assert.equal(w.row(IND).movement ?? null, null);
  assert.equal(w.row(COMBAT).movement ?? null, null);

  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1);
  const [run] = w.calls.reprocess;
  assert.deepEqual([run.characterID, run.stationID], [MINER, REF], "reprocessed by the miner, standing at the station");
  assert.equal(run.itemIDs.length, 2, "two stacks at Reprocessing V (three at IV or 0)");
  assert.ok(trit(w) >= 2700);
  assert.equal(w.trip(MINER).stage, "home");
  assert.equal(w.row(MINER).movement.toStationID, HQ, "flying home");
  assert.equal(w.ledger.holder(CORP, MINER).kind, "travel", "held on the way home");
  assert.equal(w.reprocessor.pending(CORP), null);

  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.trip(MINER), null);
  assert.equal(w.ledger.holder(CORP, MINER), null, "free once home");
  assert.equal(w.order(), null, "the order closed; the batch is ready, nothing more to reprocess");
  assert.equal(w.calls.reprocess.length, 1);
});

test("waste, not career, ranks members: the quote's unrecovered value plus tax", async () => {
  const w = world();
  await w.worker.tick(CORP);
  // Every member was quoted for the station (only to quote: nobody else moved).
  const quoted = new Set(w.calls.quotes.map((entry) => entry.characterID));
  for (const id of [IND, MINER, COMBAT]) assert.equal(quoted.has(id), true, `member ${id} quoted`);
  assert.equal(w.calls.quotes.every((entry) => entry.stationID === REF), true);
});

test("the best member busy: the best free one takes it now", async () => {
  const w = world();
  assert.equal(w.ledger.claim(CORP, MINER, { kind: "haul", ref: "haul:x" }).success, true);
  await w.worker.tick(CORP);
  assert.equal(w.order().memberID, COMBAT, "Reprocessing IV is next");
  w.land(arrival(w, COMBAT));
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess[0].characterID, COMBAT);
  assert.equal(w.calls.reprocess[0].itemIDs.length, 3);
});

test("one order covers every waiting batch the ore makes ready: one trip, one run", async () => {
  const w = world({ shortBy: [1300, 1300], stacks: 5 });
  await w.worker.tick(CORP);
  const orders = w.queue.describe(CORP).orders.filter((entry) => entry.type === "reprocess");
  assert.equal(orders.length, 1);
  assert.equal(orders[0].reason, "ore at Refinery for 2 waiting batches");
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1, "one run for both batches");
  assert.ok(trit(w) >= 2600);
});

test("a member based at the refining station reprocesses there with no travel and no idle-window cut", async () => {
  const w = world({ members: { [LOCAL]: { base: REF, career: "combat", skills: {} } } });
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1);
  assert.deepEqual([w.calls.reprocess[0].characterID, w.calls.reprocess[0].stationID], [LOCAL, REF]);
  assert.equal(w.row(LOCAL).movement ?? null, null, "no trip");
  assert.equal(w.ledger.holder(CORP, LOCAL), null, "let go at once");
  assert.deepEqual(w.holds, [], "instant work does not cut the idle window");
  assert.equal(w.reprocessor.pending(CORP), null);
  await w.worker.tick(CORP);
  assert.equal(w.order(), null);
});

test("a cheaper member away beats an in-place one: waste first, travel only breaks ties", async () => {
  const w = world({ members: { [LOCAL]: { base: REF, career: "combat", skills: {} }, [MINER]: { base: HQ, career: "miner", skills: skillsAt(5) } } });
  await w.worker.tick(CORP);
  assert.equal(w.order().memberID, MINER);
  assert.equal(w.calls.reprocess.length, 0);
  // Equal skills: the one already there.
  const tie = world({ members: { [LOCAL]: { base: REF, career: "combat", skills: {} }, [IND]: { base: HQ, career: "industrialist", skills: {} } } });
  await tie.worker.tick(CORP);
  assert.equal(tie.calls.reprocess[0].characterID, LOCAL);
});

test("the trip cuts the member's idle window at its start and resumes it on landing home", async () => {
  const w = world();
  await w.worker.tick(CORP);
  const ref = `travel:reprocess:${REF}`;
  assert.deepEqual(w.holds, [["begin", MINER, ref, T0, "travel"]]);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.holds.length, 1, "no window while at the station");
  const homeAt = arrival(w, MINER);
  w.land(homeAt);
  await w.worker.tick(CORP);
  assert.deepEqual(w.holds[1], ["end", MINER, ref, homeAt]);
});

test("ore gone on arrival: nothing reprocessed, the member flies home, and the next order says why", async () => {
  const w = world();
  await w.worker.tick(CORP);
  for (const id of Object.keys(w.items)) delete w.items[id];
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.deepEqual(w.calls.reprocess, []);
  assert.equal(w.trip(MINER).stage, "home");
  assert.match(w.trip(MINER).result.errorMsg, /no longer covers a waiting batch/);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.ledger.holder(CORP, MINER), null);
  assert.equal(w.order(), null, "no ore: no order");
  assert.ok(w.worker.recentFailures(CORP).some((entry) => /no longer covers/.test(entry.reason)));
  // Ore comes back: the new order's reason tells what the last trip found.
  w.items[40] = { itemID: 40, typeID: VELDSPAR, categoryID: 25, quantity: 5000, ownerID: CORP, locationID: officeOf(REF), flagID: INDUSTRY };
  w.ledger.claim(CORP, MINER, { kind: "haul", ref: "haul:y" });
  w.ledger.claim(CORP, IND, { kind: "haul", ref: "haul:z" });
  w.ledger.claim(CORP, COMBAT, { kind: "haul", ref: "haul:w" });
  await w.worker.tick(CORP);
  assert.match(w.order().reason, /^ore at Refinery for 1 waiting batch; last time: the ore at Refinery no longer covers a waiting batch/);
});

test("an offline reprocessing service on arrival: nothing reprocessed, no intent kept, the member flies home", async () => {
  const w = world();
  await w.worker.tick(CORP);
  w.service.offline = true;
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.deepEqual(w.calls.reprocess, []);
  assert.equal(w.reprocessor.pending(CORP), null);
  assert.equal(w.trip(MINER).stage, "home");
  assert.match(w.trip(MINER).result.errorMsg, /REPROCESSING_OFFLINE/);
});

test("an offline service mid-run (intent saved): the intent is dropped and the member flies home", async () => {
  const w = world();
  await w.worker.tick(CORP);
  w.land(arrival(w, MINER));
  // A restart cut the run off after the intent was saved; then the service went off.
  const tripRef = `travel:reprocess:${REF}`;
  w.repo.rows[`/workTrips/${CORP}/${MINER}`] = { ...w.trip(MINER), stage: "working" };
  w.repo.rows[`/reprocessing/${CORP}`] = { forJob: "g1/600#0", memberID: MINER, itemIDs: [21, 22], locationID: officeOf(REF), stationID: REF, tripRef, startedAtMs: T0 };
  w.service.offline = true;
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.deepEqual(r.calls.reprocess, []);
  assert.equal(r.reprocessor.pending(CORP), null);
  assert.equal(r.trip(MINER).stage, "home");
});

test("restart on the way out: the same member reprocesses once, on arrival", async () => {
  const w = world();
  await w.worker.tick(CORP);
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.deepEqual(r.calls.reprocess, [], "not before it lands");
  assert.equal(r.ledger.holder(CORP, MINER).kind, "travel");
  r.land(arrival(r, MINER));
  await r.worker.tick(CORP);
  await r.worker.tick(CORP);
  assert.equal(r.calls.reprocess.length, 1);
  assert.equal(r.calls.reprocess[0].characterID, MINER);
});

test("restart while working with the intent saved: the run resumes for the same member, once", async () => {
  const w = world();
  await w.worker.tick(CORP);
  w.land(arrival(w, MINER));
  const tripRef = `travel:reprocess:${REF}`;
  w.repo.rows[`/workTrips/${CORP}/${MINER}`] = { ...w.trip(MINER), stage: "working" };
  w.repo.rows[`/reprocessing/${CORP}`] = { forJob: "g1/600#0", memberID: MINER, itemIDs: [21, 22], locationID: officeOf(REF), stationID: REF, tripRef, startedAtMs: T0 };
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.equal(r.calls.reprocess.length, 1);
  assert.deepEqual([r.calls.reprocess[0].characterID, r.calls.reprocess[0].stationID, r.calls.reprocess[0].itemIDs], [MINER, REF, [21, 22]]);
  assert.equal(r.reprocessor.pending(CORP), null);
  assert.equal(r.trip(MINER).stage, "home");
  await r.worker.tick(CORP);
  assert.equal(r.calls.reprocess.length, 1, "not run twice");
});

test("restart on the way home: nothing is reprocessed again, and the trip ends at home", async () => {
  const w = world();
  await w.worker.tick(CORP);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.trip(MINER).stage, "home");
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.equal(r.ledger.holder(CORP, MINER).kind, "travel", "still held");
  r.land(arrival(r, MINER));
  await r.worker.tick(CORP);
  assert.equal(r.trip(MINER), null);
  assert.equal(r.ledger.holder(CORP, MINER), null);
  assert.equal(r.calls.reprocess.length, 1);
});

test("a trip's intent with its trip gone is dropped, so new orders are listed again", async () => {
  const w = world();
  w.repo.rows[`/reprocessing/${CORP}`] = { forJob: "x", memberID: MINER, itemIDs: [21], locationID: officeOf(REF), stationID: REF, tripRef: "travel:gone", startedAtMs: T0 };
  await w.worker.tick(CORP);
  assert.equal(w.reprocessor.pending(CORP), null);
  await w.worker.tick(CORP);
  assert.ok(w.order(), "listed again");
});

test("the corp wallet cannot pay the tax: the member waits at the station, retried each pass, and flies home after 30 minutes", async () => {
  const tax = {
    funded: [],
    fund: async (request) => (tax.short ? { success: false, errorMsg: "INSUFFICIENT_FUNDS" } : (tax.funded.push(request), { success: true })),
    reverse: async () => ({ success: true }),
    short: true,
  };
  const w = world({ tax });
  await w.worker.tick(CORP);
  const at = arrival(w, MINER);
  w.land(at);
  await w.worker.tick(CORP);
  assert.deepEqual(w.calls.reprocess, []);
  assert.equal(w.trip(MINER).stage, "working", "waits at the station");
  assert.equal(w.row(MINER).homeStationID, REF);
  assert.equal(w.ledger.holder(CORP, MINER).kind, "travel");
  w.clock.t = at + 29 * 60 * 1000;
  await w.worker.tick(CORP);
  assert.equal(w.trip(MINER).stage, "working");
  w.clock.t = at + 31 * 60 * 1000;
  await w.worker.tick(CORP);
  assert.equal(w.trip(MINER).stage, "home", "gave up and flies home");
  assert.match(w.trip(MINER).result.errorMsg, /corp wallet cannot pay the reprocessing tax/);
  assert.deepEqual(w.calls.reprocess, []);
});

test("the corp wallet pays again before the 30 minutes: reprocessed, the tax funded once", async () => {
  const tax = {
    funded: [],
    fund: async (request) => (tax.short ? { success: false, errorMsg: "INSUFFICIENT_FUNDS" } : (tax.funded.push(request), { success: true })),
    reverse: async () => ({ success: true }),
    short: true,
  };
  const w = world({ tax });
  await w.worker.tick(CORP);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  tax.short = false;
  w.clock.t += 5 * 60 * 1000;
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1);
  assert.equal(tax.funded.length, 1);
  assert.equal(tax.funded[0].memberID, MINER);
  assert.equal(w.trip(MINER).stage, "home");
});

test("no order when no batch waits for minerals only", async () => {
  const none = world({ shortBy: [] });
  await none.worker.tick(CORP);
  assert.equal(none.order(), null);
});

test("nothing new is listed while a trip's reprocessing run is saved", async () => {
  const w = world();
  await w.worker.tick(CORP);
  // The miner's run saved (as on arrival, cut off by a restart), its order closed.
  const tripRef = `travel:reprocess:${REF}`;
  w.repo.rows[`/reprocessing/${CORP}`] = { forJob: "g1/600#0", memberID: MINER, itemIDs: [21, 22], locationID: officeOf(REF), stationID: REF, tripRef, startedAtMs: T0 };
  const r = w.restart();
  for (const key of Object.keys(r.repo.rows)) if (key.startsWith(`/workQueue/${CORP}/`)) delete r.repo.rows[key];
  await r.worker.tick(CORP);
  assert.equal(r.order(), null, "no order while the run is saved");
  assert.notEqual(r.reprocessor.pending(CORP), null, "kept for its trip");
  assert.deepEqual(r.calls.reprocess, [], "resumed only on arrival");
});

test("an in-place run cut off by a restart resumes at the station and lets its member go", async () => {
  const w = world({ members: { [LOCAL]: { base: REF, career: "combat", skills: {} } } });
  const holdRef = `reprocess:${REF}`;
  w.repo.rows[`/reprocessing/${CORP}`] = { forJob: "g1/600#0", memberID: LOCAL, itemIDs: [21, 22, 23], locationID: officeOf(REF), stationID: REF, holdRef, startedAtMs: T0 };
  assert.equal(w.ledger.claim(CORP, LOCAL, { kind: "reprocess", ref: holdRef }).success, true);
  const r = w.restart();
  r.ledger.reconcile(CORP);
  assert.equal(r.ledger.holder(CORP, LOCAL).ref, holdRef, "the reprocessing source reports the hold");
  await r.worker.tick(CORP);
  assert.equal(r.calls.reprocess.length, 1);
  assert.deepEqual([r.calls.reprocess[0].characterID, r.calls.reprocess[0].stationID, r.calls.reprocess[0].itemIDs], [LOCAL, REF, [21, 22, 23]]);
  assert.equal(r.reprocessor.pending(CORP), null);
  assert.equal(r.ledger.holder(CORP, LOCAL), null, "let go once done");
});

// ---- review fixes ----

const LOCAL2 = 90000005; // based at the second refining station
const REF2 = stationIn(6);

test("plan quotes as reprocessItems does: a randomized-output stack's average yield never counts as covering a batch", () => {
  const RANDOM_ORE = 1231;
  const items = {
    31: { itemID: 31, typeID: RANDOM_ORE, categoryID: 25, quantity: 5000, ownerID: CORP, locationID: 7004, flagID: INDUSTRY },
  };
  const asked = [];
  const reprocessing = {
    // eve.js quotes a randomized-output type's recoverables (an average of
    // random draws) only when asked to; reprocessItems never asks.
    buildReprocessingQuotesForItems: (session, itemIDs, options = {}) => {
      asked.push(options);
      const recoverables = options.includeRecoverablesFromRandomizedOutputs === true ? [{ typeID: TRIT, client: 10000, unrecoverable: 0 }] : [];
      return { success: true, data: { quotesByItemID: new Map(itemIDs.map((id) => [id, { itemID: id, portions: 50, recoverables, totalISKCost: 100 }])) } };
    },
    reprocessItems: async () => ({ success: false, errorMsg: "NOT_IN_TEST" }),
  };
  const reprocessor = createReprocessForJobs({
    reprocessing: () => reprocessing,
    listItems: () => Object.values(items),
    findItem: (itemID) => items[itemID] || null,
    isMineral: (typeID) => typeID === TRIT,
  });
  const jobs = [{
    key: "g1/600#0", status: "waiting", reason: "inputs short", blueprint: { itemID: 801 }, waitingFor: [{ typeID: TRIT, short: 2700 }],
  }];
  const planned = reprocessor.plan({ corporationID: CORP, session: { characterID: MINER }, jobs, location: { inventoryLocationID: 7004, flagID: INDUSTRY } });
  assert.equal(planned, null, "the random stack covers nothing for sure");
  assert.equal(asked.every((options) => options.includeRecoverablesFromRandomizedOutputs !== true), true);
});

test("two refining stations with a member based at each: the second in-place run in the same pass sees the minerals already made", async () => {
  const w = world({
    members: { [LOCAL]: { base: REF, career: "combat", skills: {} }, [LOCAL2]: { base: REF2, career: "combat", skills: {} } },
    hubs: [REF, REF2],
    cachedBoard: true,
  });
  for (let n = 0; n < 4; n += 1) {
    w.items[41 + n] = { itemID: 41 + n, typeID: VELDSPAR, categoryID: 25, quantity: 500, ownerID: CORP, locationID: officeOf(REF2), flagID: INDUSTRY };
  }
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1, "one run makes the batch ready; the other station's ore is left alone");
  assert.equal(w.reprocessor.pending(CORP), null);
  assert.equal(w.ledger.holder(CORP, LOCAL), null);
  assert.equal(w.ledger.holder(CORP, LOCAL2), null);
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1);
});

test("an in-place run that fails after the tax was funded is dropped at once: tax taken back, member let go", async () => {
  const tax = {
    funded: [],
    reversed: [],
    fund: async (request) => (tax.funded.push(request), { success: true }),
    reverse: async (request) => (tax.reversed.push(request), { success: true }),
  };
  const w = world({ members: { [LOCAL]: { base: REF, career: "combat", skills: {} } }, tax });
  w.service.failWith = "ITEM_IS_LOCKED";
  await w.worker.tick(CORP);
  assert.equal(tax.funded.length, 1);
  assert.equal(w.reprocessor.pending(CORP), null, "not kept to be retried every pass");
  assert.equal(tax.reversed.length, 1, "the funded tax is taken back");
  assert.equal(tax.reversed[0].key, tax.funded[0].key);
  assert.equal(w.ledger.holder(CORP, LOCAL), null, "the member is let go");
  assert.ok(w.worker.recentFailures(CORP).some((entry) => /ITEM_IS_LOCKED/.test(entry.reason)));
  // Not retried straight away: no fund-and-take-back every pass.
  await w.worker.tick(CORP);
  assert.equal(tax.funded.length, 1);
  assert.match(w.order().blockedBy || "", /failed lately/);
  w.service.failWith = null;
  w.clock.t += 11 * 60 * 1000;
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1, "tried again after the pause");
  assert.equal(w.ledger.holder(CORP, LOCAL), null);
});

test("an in-place run waiting on the corp wallet is let go after 30 minutes, as a trip's member is", async () => {
  const tax = {
    mode: "unknown",
    fund: async () => (tax.mode === "unknown" ? { success: false, errorMsg: "TIMEOUT", corpMayBeDebited: true } : { success: false, errorMsg: "INSUFFICIENT_FUNDS" }),
    reverse: async () => ({ success: true }),
  };
  const w = world({ members: { [LOCAL]: { base: REF, career: "combat", skills: {} } }, tax });
  const t0 = w.clock.t;
  await w.worker.tick(CORP);
  assert.notEqual(w.reprocessor.pending(CORP), null, "kept: the corp may have paid under its key");
  assert.equal(w.ledger.holder(CORP, LOCAL).kind, "reprocess");
  w.clock.t = t0 + 29 * 60 * 1000;
  await w.worker.tick(CORP);
  assert.equal(w.ledger.holder(CORP, LOCAL).kind, "reprocess", "still waiting");
  // The unknown funding turns out a clean refusal; the corp still cannot pay.
  tax.mode = "refused";
  w.clock.t = t0 + 31 * 60 * 1000;
  await w.worker.tick(CORP);
  assert.equal(w.reprocessor.pending(CORP), null);
  assert.equal(w.ledger.holder(CORP, LOCAL), null, "let go");
  assert.deepEqual(w.calls.reprocess, []);
  assert.ok(w.worker.recentFailures(CORP).some((entry) => /waited 30 minutes/.test(entry.reason)));
});

test("a trip that failed at the station is not followed by another straight away", async () => {
  const w = world();
  await w.worker.tick(CORP);
  const ore = { ...w.items };
  for (const id of Object.keys(w.items)) delete w.items[id];
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.trip(MINER), null);
  Object.assign(w.items, ore);
  await w.worker.tick(CORP);
  assert.equal(w.order().state, "open", "nobody sent out again at once");
  assert.match(w.order().blockedBy || "", /failed lately/);
  w.clock.t += 11 * 60 * 1000;
  await w.worker.tick(CORP);
  assert.equal(w.order().state, "assigned");
  assert.equal(w.order().memberID, MINER);
});

// ---- moon ore for sale (regional sales S-5) ----

const MOON_ORE = 9000001;
// Surplus moon ore stands for the stacks surplusSales names for sale.
const moonStacks = (stacks) => stacks.filter((item) => item.typeID === MOON_ORE).map((item) => item.itemID);

function moonWorld(options = {}) {
  const w = world({ shortBy: [], stacks: 3, forSale: moonStacks, ...options });
  // Stack 21 is moon ore, 22 and 23 ordinary ore the plans do not need.
  w.items[21].typeID = MOON_ORE;
  return w;
}

test("moon ore for sale is reprocessed with no batch waiting; ordinary ore is left alone", async () => {
  const w = moonWorld();
  await w.worker.tick(CORP);
  assert.equal(w.order().state, "assigned");
  assert.match(w.order().reason, /^1 moon ore stack at Refinery for the minerals it holds, to sell/);
  assert.equal(w.order().memberID, MINER);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1);
  assert.deepEqual(w.calls.reprocess[0].itemIDs, [21], "only the moon ore stack");
  assert.equal(w.items[21], undefined, "the ore is gone");
  assert.equal(w.items[22].typeID, VELDSPAR, "ordinary ore untouched");
  assert.ok(trit(w) > 0, "the minerals land in the Industry division");
  assert.equal(w.reprocessor.pending(CORP), null);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  await w.worker.tick(CORP);
  assert.equal(w.order(), null, "nothing left to reprocess");
  assert.equal(w.calls.reprocess.length, 1);
});

test("moon ore no longer for sale on arrival (the floor paid meanwhile): nothing to do, no failure text, no pause", async () => {
  const sale = { on: true };
  const w = moonWorld({ forSale: (stacks) => (sale.on ? moonStacks(stacks) : []) });
  await w.worker.tick(CORP);
  assert.equal(w.order().state, "assigned");
  sale.on = false; // the corp's floor sale paid its gap: no moon ore is to be sold now
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.deepEqual(w.calls.reprocess, []);
  assert.equal(w.trip(MINER).stage, "home");
  assert.equal(w.trip(MINER).result.success, true, "not a failed trip");
  assert.equal(w.worker.recentFailures(CORP).some((entry) => /no longer covers|nothing left/.test(entry.reason)), false);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.order(), null, "nothing to reprocess: no order");
  // Below the floor again: a new order is taken at once, with no "failed lately" pause.
  sale.on = true;
  await w.worker.tick(CORP);
  assert.equal(w.order().state, "assigned");
  assert.doesNotMatch(w.order().reason, /last time/);
});

test("no moon ore for sale and no batch waiting: no order", async () => {
  const w = moonWorld({ forSale: () => [] });
  await w.worker.tick(CORP);
  assert.equal(w.order(), null);
  assert.deepEqual(w.calls.reprocess, []);
});

test("moon ore for sale and a waiting batch share one run", async () => {
  const w = moonWorld({ shortBy: [1300] });
  await w.worker.tick(CORP);
  assert.match(w.order().reason, /^ore at Refinery for 1 waiting batch and 1 moon ore stack/);
  w.land(arrival(w, MINER));
  await w.worker.tick(CORP);
  assert.equal(w.calls.reprocess.length, 1);
  assert.equal(w.calls.reprocess[0].itemIDs.includes(21), true);
});

test("moon ore for sale is not reprocessed twice across a restart", async () => {
  const w = moonWorld();
  await w.worker.tick(CORP);
  w.land(arrival(w, MINER));
  const tripRef = `travel:reprocess:${REF}`;
  w.repo.rows[`/workTrips/${CORP}/${MINER}`] = { ...w.trip(MINER), stage: "working" };
  // A restart cut the run off after its intent was saved.
  w.repo.rows[`/reprocessing/${CORP}`] = { forJob: "moon ore for sale", memberID: MINER, itemIDs: [21], locationID: officeOf(REF), stationID: REF, tripRef, startedAtMs: T0 };
  const r = w.restart();
  await r.worker.tick(CORP);
  assert.equal(r.calls.reprocess.length, 1);
  assert.deepEqual(r.calls.reprocess[0].itemIDs, [21]);
  assert.equal(r.reprocessor.pending(CORP), null);
  await r.worker.tick(CORP);
  await r.worker.tick(CORP);
  assert.equal(r.calls.reprocess.length, 1, "not run twice");
  // A restart after the run: the ore is gone, so nothing is offered again.
  const again = r.restart();
  await again.worker.tick(CORP);
  assert.equal(again.calls.reprocess.length, 1);
  assert.deepEqual(again.reprocessor.saleOre(CORP, { inventoryLocationID: officeOf(REF), flagID: INDUSTRY }), []);
});

test("moon ore that eve.js's quote says gives nothing (under one portion) gets no order, so no trip fails into a cooldown", async () => {
  const w = moonWorld();
  w.items[21].quantity = 50; // under the 100-unit portion: the quote has no portions
  await w.worker.tick(CORP);
  assert.equal(w.order(), null);
  assert.deepEqual(w.calls.reprocess, []);
  assert.deepEqual(w.reprocessor.saleOre(CORP, { inventoryLocationID: officeOf(REF), flagID: INDUSTRY }, { characterID: MINER, stationID: REF }), []);
  assert.equal(w.reprocessor.saleOre(CORP, { inventoryLocationID: officeOf(REF), flagID: INDUSTRY }).length, 1, "without a session the stack is still named");
});
