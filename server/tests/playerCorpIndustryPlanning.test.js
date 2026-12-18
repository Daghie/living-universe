"use strict";

require("./helpers/testEnv")();

// Operation centers step 11a in the planner (playerCorporations/planner/planningRuntime): the
// plans count what the hubs hold, the board starts a batch from its own
// station's stock and keeps its station between refreshes, and the batches go
// to the deliveries. With no hub away from the HQ nothing changes.

const test = require("node:test");
const assert = require("node:assert/strict");

const { PLANNING_TABLE, createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { deliverItem } = require("./helpers/playerCorp/goalConfig");

const CORP = 98000001;
const CEO = 90000001;
const HQ = 60000001;
const HUB = 60000002;
const NAMES = { 34: "Trit", 35: "Pye", 500: "Hull Plate" };
const SKILL = 3380;
const staticData = Object.freeze({
  getBlueprintForProduct: (typeID) => (typeID === 500 ? {
    blueprintTypeID: 1500,
    activities: { manufacturing: { time: 100, materials: [{ typeID: 34, quantity: 100 }, { typeID: 35, quantity: 50 }], products: [{ typeID: 500, quantity: 1 }], skills: [{ typeID: SKILL, level: 1 }] } },
  } : null),
  getType: (typeID) => (NAMES[typeID] ? { typeID, name: NAMES[typeID], groupID: 1, categoryID: 1 } : null),
  isMineral: (typeID) => [34, 35].includes(typeID),
  isInventedBlueprint: () => false,
  outOfScopeReason: () => null,
});

function memoryRepo() {
  const tables = {};
  return {
    tables,
    read(table, path) {
      const value = (tables[table] || {})[path];
      return value === undefined ? { success: false } : { success: true, data: JSON.parse(JSON.stringify(value)) };
    },
    write(table, path, value) {
      (tables[table] = tables[table] || {})[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, path) {
      delete (tables[table] || {})[path];
      return { success: true };
    },
  };
}

const stockOf = (items, blueprints) => ({
  items: { ...items }, onHand: { ...items }, byFlag: { 117: { ...items } }, blueprints, stationID: 0, note: null,
});
const bpo = (itemID) => ({ itemID, typeID: 1500, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0, inJob: false });

function setup({ hubs = true, jobCost = null, hooked = hubs, research = [HQ], extra = {} } = {}) {
  const repo = memoryRepo();
  const state = {
    hq: { items: { 34: 0, 35: 0 }, blueprints: [] },
    hub: { items: { 34: 300, 35: 150 }, blueprints: [bpo(7)] },
    hubStations: hubs ? [HQ, HUB] : [HQ],
    syncs: [],
    reads: [],
    costs: [],
  };
  const reservations = createReservations({ repo, table: PLANNING_TABLE });
  const hubRows = (stations) => stations.map((stationID) => ({ stationID, isHQ: stationID === HQ }));
  const planning = createPlanning({
    listGoals: () => [{ goalID: "g1", name: "Plates", corporationID: CORP, state: 1, desiredProgress: 3, currentProgress: 0, contributionConfig: deliverItem([500]) }],
    corpStock: {
      read: (corpID, stationID) => {
        state.reads.push(stationID || 0);
        const source = stationID === HUB ? state.hub : state.hq;
        return { ...stockOf(source.items, source.blueprints.map((entry) => ({ ...entry }))), stationID: stationID || HQ };
      },
    },
    staticData,
    readMembers: () => [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } }],
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, corporationName: "Corp", ceoID: CEO, stationID: HQ } : null),
    divisions: { flagFor: () => 117, layoutOf: () => ({ industry: 117, blueprints: 116, assets: 115, consumables: 118 }) },
    reservations,
    industryHubs: hooked ? (corpID, role) => (role === "manufacturing" ? hubRows(state.hubStations) : hubRows(research)) : null,
    jobCost: jobCost ? (...args) => { state.costs.push(args); return jobCost(...args); } : null,
    deliveries: {
      begin: () => ({ off: "Deliveries are off", has: () => false }),
      sync: (corpID, options) => {
        state.syncs.push(options);
        return null;
      },
    },
    repo,
    table: PLANNING_TABLE,
    refreshMs: 60_000,
    ...extra,
  });
  return { planning, state, repo, reservations };
}

test("the plans count what a hub holds: nothing is built that sits there", () => {
  const { planning, state } = setup();
  const row = planning.refresh(CORP).goals[0];
  // 3 plates need 300 Trit and 150 Pye; the HQ has none, the hub has them.
  assert.equal(row.plan.tree.short, 3);
  assert.deepEqual(row.plan.bill.filter((line) => line.short > 0), [], "no mineral is short");
  assert.deepEqual(state.reads.sort(), [0, HUB], "the HQ and the hub were read");
  const flat = setup({ hubs: false });
  const none = flat.planning.refresh(CORP).goals[0];
  assert.ok(none.plan.bill.some((line) => line.typeID === 34 && line.short > 0), "with no hub away from the HQ the HQ stock alone counts");
  assert.deepEqual(flat.state.reads, [0], "only the HQ was read");
  // The hubs service is there but every hub is the HQ (the CEO set nothing): the same.
  const hq = setup({ hubs: false, hooked: true });
  const same = hq.planning.refresh(CORP).goals[0];
  assert.deepEqual(hq.state.reads, [0]);
  assert.deepEqual(same.plan.bill, none.plan.bill);
  assert.deepEqual(hq.state.syncs.at(-1).jobs, []);
  assert.ok(hq.planning.getBoard(CORP).jobs.every((job) => job.stationID === undefined));
});

test("a batch starts from its station's stock and blueprint, and keeps its station when the costs move", () => {
  const costs = { [HQ]: 100, [HUB]: 50 };
  const { planning, state, repo } = setup({ jobCost: (corpID, stationID) => costs[stationID] });
  state.hq = { items: { 34: 300, 35: 150 }, blueprints: [bpo(1)] };
  planning.refresh(CORP);
  const [first] = planning.getBoard(CORP).jobs;
  const before = planning.getBoard(CORP).jobs.map((job) => [job.key, job.stationID]);
  assert.equal(first.stationID, HUB, "the cheaper hub");
  assert.equal(before[1][1], HQ, "the hub's one blueprint is taken by the first batch: the next batch is built where a blueprint is free");
  assert.equal(first.status, "ready");
  assert.equal(first.blueprint.itemID, 7);
  assert.ok(state.costs.length > 0 && state.costs.every(([corpID, , blueprintTypeID, runs]) => corpID === CORP && blueprintTypeID === 1500 && runs > 0));
  const saved = repo.tables[PLANNING_TABLE][`/batchStations/${CORP}`];
  assert.deepEqual(saved.entries, planning.getBoard(CORP).jobs.map((job) => [job.key, job.stationID]).sort(), "saved as entries, never as paths");
  // The HQ gets cheaper: the batches stay at the hub.
  costs[HQ] = 1;
  planning.refresh(CORP);
  assert.deepEqual(planning.getBoard(CORP).jobs.map((job) => [job.key, job.stationID]), before);
  // A restart (a new runtime over the same table) reads the choice again, whatever the costs say now.
  const fresh = setup({ jobCost: () => 1 });
  fresh.state.hq = state.hq;
  for (const [path, value] of Object.entries(repo.tables[PLANNING_TABLE])) fresh.repo.write(PLANNING_TABLE, path, value);
  fresh.planning.refresh(CORP);
  assert.deepEqual(fresh.planning.getBoard(CORP).jobs.map((job) => [job.key, job.stationID]), before);
});

test("the board's blueprints say which office they sit in, and the deliveries are given the batches", () => {
  const { planning, state } = setup();
  state.hq = { items: {}, blueprints: [bpo(1)] };
  planning.refresh(CORP);
  const board = planning.getBoard(CORP);
  assert.deepEqual(board.blueprints.map((entry) => [entry.itemID, entry.stationID]).sort((a, b) => a[0] - b[0]), [[1, HQ], [7, HUB]]);
  assert.ok(state.syncs.at(-1).jobs.length > 0);
  assert.deepEqual(state.syncs.at(-1).jobs, board.jobs);
  // No hub away from the HQ: no batches go to the deliveries, and the board is as before.
  const flat = setup({ hubs: false });
  flat.state.hq = { items: { 34: 300, 35: 150 }, blueprints: [bpo(1)] };
  flat.planning.refresh(CORP);
  assert.deepEqual(flat.state.syncs.at(-1).jobs, []);
  assert.ok(flat.planning.getBoard(CORP).jobs.every((job) => job.stationID === undefined));
  assert.ok(flat.planning.getBoard(CORP).blueprints.every((entry) => entry.stationID === undefined));
});

test("a batch installed but not yet delivered keeps its key: the next batch never takes it, at any station", () => {
  const { planning, state, repo, reservations } = setup({ jobCost: (corpID, stationID) => (stationID === HQ ? 50 : 100) });
  state.hq = { items: { 34: 300, 35: 150 }, blueprints: [bpo(1)] };
  planning.refresh(CORP);
  const [first] = planning.getBoard(CORP).jobs;
  assert.equal(first.key, "g1/500#0");
  assert.equal(first.stationID, HQ);
  assert.equal(planning.claimJob({ corporationID: CORP, jobKey: first.key, memberID: 1 }).success, true);
  // Installed at the HQ: the claim holds no stock now, but keeps its key until it is released.
  assert.equal(reservations.update(CORP, first.key, { stage: "installed", jobID: 77 }).success, true);
  planning.refresh(CORP);
  const jobs = planning.getBoard(CORP).jobs;
  assert.ok(jobs.length > 0);
  assert.ok(jobs.every((job) => job.key !== first.key), `no listed batch reuses ${first.key}: ${jobs.map((job) => job.key)}`);
  assert.equal(new Set(jobs.map((job) => job.key)).size, jobs.length);
  const ready = jobs.find((job) => job.status === "ready" && job.stationID === HUB);
  assert.ok(ready, "a ready batch at the hub");
  // Its builder can claim it.
  const claimed = planning.claimJob({ corporationID: CORP, jobKey: ready.key, memberID: 2 });
  assert.equal(claimed.success, true, claimed.errorMsg);
  // The station choices hold only listed batches, never a claimed one's key.
  const saved = repo.tables[PLANNING_TABLE][`/batchStations/${CORP}`];
  const held = new Set(reservations.list(CORP).map((entry) => entry.key));
  assert.ok(saved.entries.every(([key]) => !held.has(key)));
});

// ---- industry blueprints plan: copies with hubs ----

const COPYING = { blueprintDefinition: () => ({ maxProductionLimit: 10, activities: { copying: { time: 60, skills: [{ typeID: SKILL, level: 1 }] } } }),
  stationOffers: () => true };
const plateCopy = (itemID, runs) => ({ itemID, typeID: 1500, isCopy: true, runs, materialEfficiency: 0, timeEfficiency: 0, inJob: false });

test("with hubs, a type builds from copies only where its original sits at a research hub that is a manufacturing hub too", () => {
  // The original sits at a manufacturing-only hub: its copies could never be made where the builds are. The original builds.
  const away = setup({ extra: COPYING });
  away.planning.refresh(CORP);
  const fallback = away.planning.getBoard(CORP);
  assert.equal(fallback.copyable, undefined);
  assert.deepEqual([fallback.jobs[0].kind, fallback.jobs[0].status, fallback.jobs[0].blueprint.itemID, fallback.jobs[0].stationID], ["manufacture", "ready", 7, HUB]);
  // The hub researches too: the batches wait for copies, made at the hub, where they build.
  const both = setup({ extra: COPYING, research: [HQ, HUB] });
  both.planning.refresh(CORP);
  const board = both.planning.getBoard(CORP);
  assert.deepEqual(board.copyable, [1500]);
  assert.ok(board.jobs.filter((job) => job.kind === "manufacture").every((job) => job.reason === "waiting for a copy"));
  const copy = board.jobs.find((job) => job.kind === "copy");
  assert.deepEqual([copy.status, copy.blueprint.itemID, copy.stationID], ["ready", 7, HUB]);
});

test("with hubs, copies at a station the builds cannot use do not count: a copy job is still ordered", () => {
  // Builds only at the hub; a 5-run copy sits at the HQ, a research hub that does not build.
  const { planning, state } = setup({ extra: COPYING, research: [HQ, HUB] });
  state.hubStations = [HUB];
  state.hq = { items: {}, blueprints: [plateCopy(9, 5)] };
  planning.refresh(CORP);
  const board = planning.getBoard(CORP);
  assert.ok(board.jobs.filter((job) => job.kind === "manufacture").every((job) => job.stationID === HUB && job.reason === "waiting for a copy"));
  assert.equal(board.jobs.find((job) => job.kind === "copy").stationID, HUB);
});

test("the plan bills at the original the board will copy: one a claim holds is passed over, as the board does", () => {
  const plate = (itemID, me) => ({ ...bpo(itemID), materialEfficiency: me });
  const { planning, state, reservations } = setup({ hubs: false, extra: COPYING });
  state.hq = { items: { 34: 1000, 35: 1000 }, blueprints: [plate(8, 10), plate(9, 5)] };
  const free = planning.refresh(CORP).goals[0].plan.tree.blueprint;
  assert.equal(free.me, 10);
  // The ME 10 original is claimed for research: the board copies the ME 5 one, and the plan bills ME 5.
  assert.equal(reservations.reserve({ corporationID: CORP, memberID: 1, entry: {
    key: "research-me/8", nodeKey: "research-me/8", kind: "research-me", activityID: 4, typeID: 500, runs: 1, blueprintItemID: 8, blueprintTypeID: 1500,
  } }).success, true);
  assert.equal(planning.refresh(CORP).goals[0].plan.tree.blueprint.me, 5);
  assert.equal(planning.getBoard(CORP).jobs.find((job) => job.kind === "copy").blueprint.itemID, 9);
});

test("a claim from a work trip is refused only for a batch the board moved, not on a board that names no station", () => {
  const flat = setup({ hubs: false });
  flat.state.hq = { items: { 34: 300, 35: 150 }, blueprints: [bpo(1)] };
  flat.planning.refresh(CORP);
  const key = flat.planning.getBoard(CORP).jobs[0].key;
  assert.equal(flat.planning.getBoard(CORP).jobs[0].stationID, undefined);
  assert.equal(flat.planning.claimJob({ corporationID: CORP, jobKey: key, memberID: 1, expectStationID: HUB }).success, true);
  const hubs = setup();
  hubs.planning.refresh(CORP);
  const job = hubs.planning.getBoard(CORP).jobs[0];
  assert.equal(job.stationID, HUB);
  assert.deepEqual(hubs.planning.claimJob({ corporationID: CORP, jobKey: job.key, memberID: 1, expectStationID: HQ }), { success: false, errorMsg: "JOB_MOVED" });
});

// The industry worker claims through claimJobAsync (LU Corp slices): a work
// trip's claim there is refused for a moved batch too, and nothing is held.
test("claimJobAsync refuses a work trip's claim for a batch the board moved, as claimJob does", async () => {
  const flat = setup({ hubs: false });
  flat.state.hq = { items: { 34: 300, 35: 150 }, blueprints: [bpo(1)] };
  flat.planning.refresh(CORP);
  const key = flat.planning.getBoard(CORP).jobs[0].key;
  assert.equal((await flat.planning.claimJobAsync({ corporationID: CORP, jobKey: key, memberID: 1, expectStationID: HUB })).success, true);
  const hubs = setup();
  hubs.planning.refresh(CORP);
  const job = hubs.planning.getBoard(CORP).jobs[0];
  assert.equal(job.stationID, HUB);
  assert.deepEqual(await hubs.planning.claimJobAsync({ corporationID: CORP, jobKey: job.key, memberID: 1, expectStationID: HQ }), { success: false, errorMsg: "JOB_MOVED" });
  assert.deepEqual(hubs.reservations.list(CORP), [], "no claim held for the moved batch");
});
