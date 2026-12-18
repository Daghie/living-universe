"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { buildPlan } = require("../src/_secondary/playerCorporations/planner");
const { deriveBoard, batchSizes, MAX_BATCHES_PER_NODE } = require("../src/_secondary/playerCorporations/jobs/jobBoard");
const { createReservations, encodeKey } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions, createdAtMsOf, normaliseLayout, DEFAULT_LAYOUT, TRADE_SINCE_PATH } = require("../src/_secondary/playerCorporations/jobs/divisions");

// A tiny item world (fake typeIDs), as in planner.test.js:
//   minerals 34 Trit, 35 Pye, 36 Mex
//   500 Hull Plate <- 1500: 100 Trit, 50 Pye
//   600 Testhull   <- 1600: 4 Hull Plate, 1000 Trit, 10 Mex
//   900 Test Ammo  <- 1900: 100 per run; 30 Trit, 10 Pye
const NAMES = { 34: "Trit", 35: "Pye", 36: "Mex", 500: "Hull Plate", 600: "Testhull", 900: "Test Ammo" };
const MINERALS = new Set([34, 35, 36]);
const RECIPES = {
  500: { bp: 1500, per: 1, mats: [[34, 100], [35, 50]] },
  600: { bp: 1600, per: 1, mats: [[500, 4], [34, 1000], [36, 10]] },
  900: { bp: 1900, per: 100, mats: [[34, 30], [35, 10]] },
};
const SKILL_INDUSTRY = 3380;
const staticData = Object.freeze({
  getBlueprintForProduct(typeID) {
    const recipe = RECIPES[typeID];
    if (!recipe) return null;
    return {
      blueprintTypeID: recipe.bp,
      activities: {
        manufacturing: {
          time: 600,
          materials: recipe.mats.map(([id, quantity]) => ({ typeID: id, quantity })),
          products: [{ typeID, quantity: recipe.per }],
          skills: [{ typeID: SKILL_INDUSTRY, level: 1 }],
        },
      },
    };
  },
  getType: (typeID) => (NAMES[typeID] ? { typeID, name: NAMES[typeID], groupID: 1, categoryID: 1 } : null),
  isMineral: (typeID) => MINERALS.has(typeID),
  isInventedBlueprint: () => false,
  outOfScopeReason: () => null,
});
const MEMBERS = [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL_INDUSTRY]: 5 } }];

function bp(itemID, typeID, { copy = false, runs = -1, me = 0, inJob = false } = {}) {
  return { itemID, typeID, isCopy: copy, runs, materialEfficiency: me, timeEfficiency: 0, inJob };
}

// The plan the planner would make, then the board from it.
function board({ goal, onHand = {}, blueprints, reservations = [], goalID = 7 }) {
  const result = buildPlan({ goal: { goalID, ...goal }, stock: { items: onHand, blueprints }, members: MEMBERS, staticData });
  return deriveBoard({
    plans: [{ goalID, goalName: "Goal", source: "project", tree: result.tree, bill: result.bill }],
    staticData,
    onHand,
    blueprints,
    reservations,
  });
}

function memRepo() {
  const data = {};
  const parts = (path) => path.split("/").filter(Boolean);
  return {
    data,
    read(table, path) {
      let node = data[table];
      for (const part of parts(path)) node = node && typeof node === "object" ? node[part] : undefined;
      return node === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" } : { success: true, data: node };
    },
    write(table, path, value) {
      data[table] = data[table] || {};
      let node = data[table];
      const keys = parts(path);
      for (const part of keys.slice(0, -1)) node = node[part] = node[part] || {};
      node[keys[keys.length - 1]] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, path) {
      let node = data[table];
      const keys = parts(path);
      for (const part of keys.slice(0, -1)) node = node && node[part];
      if (node) delete node[keys[keys.length - 1]];
      return { success: true };
    },
  };
}

test("batch sizes: at most ten equal batches, the last one smaller", () => {
  assert.equal(MAX_BATCHES_PER_NODE, 10);
  assert.deepEqual(batchSizes(0), []);
  assert.deepEqual(batchSizes(3), [1, 1, 1]);
  assert.deepEqual(batchSizes(10), Array(10).fill(1));
  assert.deepEqual(batchSizes(100), Array(10).fill(10));
  assert.deepEqual(batchSizes(25), [3, 3, 3, 3, 3, 3, 3, 3, 1]);
});

test("components are listed before the hull; inputs are taken in listing order", () => {
  const blueprints = [bp(801, 1500), bp(802, 1600)];
  // Not enough Trit for everything: the board still lists every batch.
  const out = board({
    goal: { kind: "manufacture", typeID: 600, quantity: 2 },
    onHand: { 34: 1800, 35: 400, 36: 20 },
    blueprints,
  });
  const plates = out.jobs.filter((job) => job.typeID === 500);
  const hulls = out.jobs.filter((job) => job.typeID === 600);
  assert.equal(plates.length, 8);
  assert.ok(out.jobs.indexOf(plates[7]) < out.jobs.indexOf(hulls[0]), "deeper first");
  assert.equal(plates[0].key, "7/600.500#0");
  assert.deepEqual(plates[0].inputs, [{ typeID: 34, quantity: 100 }, { typeID: 35, quantity: 50 }]);
  // One BPO: only the first plate batch gets it, the rest wait for a blueprint.
  assert.equal(plates[0].status, "ready");
  assert.deepEqual(plates[0].blueprint, { itemID: 801, typeID: 1500, isCopy: false, me: 0, te: 0 });
  assert.equal(plates[1].status, "waiting");
  assert.equal(plates[1].reason, "blueprint busy or out of runs");
  // The hull needs 4 plates the corp does not have yet.
  assert.equal(hulls[0].status, "waiting");
  assert.deepEqual(hulls[0].waitingFor, [{ typeID: 500, short: 4 }]);
  assert.equal(hulls[0].reason, "inputs short");
  // 2 x 1000 Trit for hulls + 8 x 100 for plates = 2800, 1800 on hand.
  assert.deepEqual(out.minerals, [{ typeID: 34, name: "Trit", short: 1000 }]);
});

test("BPC runs are shared between batches; no blueprint says so", () => {
  const copies = board({
    goal: { kind: "deliver", typeID: 900, quantity: 300 },
    onHand: { 34: 1000, 35: 1000 },
    blueprints: [bp(901, 1900, { copy: true, runs: 2 })],
  });
  // Built from copies only: batched copy by copy, one job per copy at a time.
  assert.deepEqual(copies.jobs.map((job) => [job.runs, job.status]), [[2, "ready"], [1, "waiting"]]);
  const none = board({ goal: { kind: "deliver", typeID: 900, quantity: 100 }, onHand: { 34: 1000, 35: 1000 }, blueprints: [] });
  assert.equal(none.jobs[0].reason, "no blueprint");
  const busy = board({
    goal: { kind: "deliver", typeID: 900, quantity: 100 },
    onHand: { 34: 1000, 35: 1000 },
    blueprints: [bp(901, 1900, { inJob: true })],
  });
  assert.equal(busy.jobs[0].reason, "blueprint busy or out of runs");
});

test("reservations take their inputs and blueprint, and stand in for their batches", () => {
  const blueprints = [bp(801, 1500), bp(803, 1500)];
  const goal = { kind: "manufacture", typeID: 500, quantity: 3 };
  const onHand = { 34: 300, 35: 150 };
  const before = board({ goal, onHand, blueprints });
  assert.deepEqual(before.jobs.map((job) => job.status), ["ready", "ready", "waiting"]);
  const reservation = { key: "7/500#0", nodeKey: "7/500", items: { 34: 100, 35: 50 }, blueprintItemID: 801, runs: 1, memberID: 1 };
  const after = board({ goal, onHand, blueprints, reservations: [reservation] });
  assert.deepEqual(after.claimed, [{ key: "7/500#0", nodeKey: "7/500", kind: "manufacture", typeID: null, runs: 1, memberID: 1 }]);
  assert.deepEqual(after.jobs.map((job) => [job.key, job.status, job.blueprint && job.blueprint.itemID]),
    [["7/500#1", "ready", 803], ["7/500#2", "waiting", null]]);
});

test("the board is pure: same input, same output", () => {
  const input = { goal: { kind: "manufacture", typeID: 600, quantity: 1 }, onHand: { 34: 5000, 35: 500, 36: 50 }, blueprints: [bp(801, 1500), bp(802, 1600)] };
  assert.deepEqual(board(input), board(input));
});

test("claim takes a ready batch once, one batch per member, and survives a restart", () => {
  const repo = memRepo();
  const reservations = createReservations({ repo, now: () => 1000 });
  const out = board({ goal: { kind: "manufacture", typeID: 500, quantity: 2 }, onHand: { 34: 200, 35: 100 }, blueprints: [bp(801, 1500), bp(803, 1500)] });
  const [first, second] = out.jobs;
  const claimed = reservations.claim({ corporationID: 98000001, job: first, memberID: 11, board: out });
  assert.equal(claimed.success, true);
  assert.deepEqual(claimed.data.items, { 34: 100, 35: 50 });
  assert.equal(claimed.data.blueprintItemID, 801);
  assert.equal(claimed.data.stage, "claimed");
  assert.equal(reservations.claim({ corporationID: 98000001, job: first, memberID: 12, board: out }).errorMsg, "JOB_ALREADY_CLAIMED");
  assert.equal(reservations.claim({ corporationID: 98000001, job: second, memberID: 11, board: out }).errorMsg, "MEMBER_HAS_JOB");
  // The ledger's real reason: a member on a courier is not told it has an industry job.
  assert.equal(reservations.ledger.claim(98000001, 13, { kind: "courier", ref: "courier:1" }).success, true);
  const onCourier = reservations.claim({ corporationID: 98000001, job: second, memberID: 13, board: out });
  assert.equal(onCourier.errorMsg, "MEMBER_BUSY");
  assert.equal(onCourier.holder.kind, "courier");
  assert.match(onCourier.detail, /courier/);
  assert.equal(reservations.reserve({ corporationID: 98000001, entry: { key: "sale/9" }, memberID: 13 }).errorMsg, "MEMBER_BUSY");
  assert.equal(reservations.claim({ corporationID: 98000001, job: { key: "nope" }, memberID: 12, board: out }).errorMsg, "JOB_NOT_READY");
  assert.equal(reservations.claim({ corporationID: 98000001, job: first }).errorMsg, "JOB_CLAIM_INVALID");
  // Saved under the encoded key (dots would be path separators).
  assert.ok(repo.data.playerCorpPlanning.reservations["98000001"][encodeKey("7/500#0")]);
  // A fresh instance reads it back.
  const reloaded = createReservations({ repo });
  assert.equal(reloaded.heldBy(98000001, 11).key, "7/500#0");
  assert.equal(reloaded.update(98000001, "7/500#0", { stage: "installing", jobID: 5 }).data.stage, "installing");
  assert.equal(reloaded.release(98000001, "7/500#0").data.released, true);
  assert.equal(reloaded.release(98000001, "7/500#0").data.released, false);
  assert.deepEqual(createReservations({ repo }).list(98000001), []);
});

test("a claim the table refuses is not taken", () => {
  const repo = { ...memRepo(), write: () => ({ success: false, errorMsg: "DISK" }) };
  const reservations = createReservations({ repo });
  const out = board({ goal: { kind: "manufacture", typeID: 500, quantity: 1 }, onHand: { 34: 100, 35: 50 }, blueprints: [bp(801, 1500)] });
  const result = reservations.claim({ corporationID: 98000001, job: out.jobs[0], memberID: 11, board: out });
  assert.equal(result.errorMsg, "JOB_CLAIM_NOT_SAVED");
  assert.deepEqual(reservations.list(98000001), []);
});

test("division layout: default, CEO-only change, validated, persisted", () => {
  const repo = memRepo();
  // Created at the first start with the trade role (the mark at 5 ms): division 5.
  const corps = { 98000001: { corporationID: 98000001, ceoID: 90000001, createdAt: 5 } };
  const divisions = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo, now: () => 5 });
  assert.deepEqual({ ...divisions.layoutOf(98000001) }, DEFAULT_LAYOUT);
  assert.equal(divisions.flagFor(98000001, "industry"), 115);
  assert.equal(divisions.flagFor(98000001, "consumables"), 118);
  assert.throws(() => divisions.flagFor(98000001, "loot"));
  assert.equal(divisions.setLayout({ corporationID: 98000001, characterID: 2, layout: { industry: 5 } }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(divisions.setLayout({ corporationID: 1, characterID: 90000001, layout: {} }).errorMsg, "PLAYER_CORP_NOT_FOUND");
  assert.equal(divisions.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { industry: 2 } }).success, true, "owner order 57: Industry may share Blueprints' division");
  assert.equal(divisions.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { industry: 8 } }).errorMsg, "PLAYER_CORP_DIVISIONS_INVALID");
  const set = divisions.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { industry: 7 } });
  assert.deepEqual(set.data.layout, { industry: 7, blueprints: 2, assets: 3, consumables: 4, trade: 5 });
  assert.equal(divisions.flagFor(98000001, "trade"), 119);
  assert.equal(divisions.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { trade: 7 } }).data.warnings.join(), "INDUSTRY_SHARED_STOCK,TRADE_SHARED", "order 57: a shared division is allowed and warned about");
  assert.equal(divisions.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { trade: 6 } }).data.layout.trade, 6);
  assert.equal(divisions.flagFor(98000001, "industry"), 121);
  const reloaded = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo });
  assert.equal(reloaded.flagFor(98000001, "industry"), 121);
  assert.equal(normaliseLayout(null), null);
});

test("division layout: a layout saved before the trade role has it off; the CEO turns it on and off", () => {
  const corps = { 98000001: { corporationID: 98000001, ceoID: 90000001 } };
  const stored = (layout) => {
    const repo = memRepo();
    repo.write("playerCorpPlanning", "/divisions/98000001", { layout });
    return createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo });
  };
  const old = stored({ industry: 1, blueprints: 2, assets: 3, consumables: 4 });
  assert.equal(old.layoutOf(98000001).trade, 0);
  assert.equal(old.flagFor(98000001, "trade"), 0, "off: no trade flag");
  assert.deepEqual(old.flagsOf(98000001), [115, 116, 117, 118]);
  // A stored trade role is kept.
  assert.equal(stored({ industry: 1, blueprints: 2, assets: 3, consumables: 4, trade: 7 }).layoutOf(98000001).trade, 7);
  // Only the CEO picks one; it may share another role's division (order 57) and is warned.
  assert.equal(old.setLayout({ corporationID: 98000001, characterID: 90000002, layout: { trade: 5 } }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(old.flagFor(98000001, "trade"), 0);
  assert.equal(old.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { trade: 3 } }).data.warnings.join(), "TRADE_SHARED");
  assert.equal(old.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { trade: 5 } }).success, true);
  assert.equal(old.flagFor(98000001, "trade"), 119);
  // And off again.
  assert.equal(old.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { trade: 0 } }).data.layout.trade, 0);
  assert.equal(old.flagFor(98000001, "trade"), 0);
});

// A FILETIME (100 ns since 1601), as corporationState writes createdAt.
const fileTimeOf = (ms) => (BigInt(ms) * 10000n + 116444736000000000n).toString();

test("division layout: with no saved layout, a corp created before the first start with the trade role has it off, saved; one created after gets division 5", () => {
  const MARK = 1_800_000_000_000;
  const repo = memRepo();
  const corps = {
    // Real players only, no NPC member, never saved a layout: there before.
    98000001: { corporationID: 98000001, ceoID: 90000001, createdAt: fileTimeOf(MARK - 86_400_000) },
    // Its record says it was created a minute after now (a skewed clock, a copied world).
    98000003: { corporationID: 98000003, ceoID: 90000003, createdAt: fileTimeOf(MARK + 60_000) },
    // No creation time on record: off.
    98000004: { corporationID: 98000004, ceoID: 90000004 },
    // Created after the mark, read once the clock is past it.
    98000005: { corporationID: 98000005, ceoID: 90000005, createdAt: fileTimeOf(MARK + 60_000) },
  };
  const make = (nowMs) => createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo, now: () => nowMs });
  const stored = (corpID) => repo.read("playerCorpPlanning", `/divisions/${corpID}`);
  const first = make(MARK);
  assert.equal(first.flagFor(98000001, "trade"), 0, "created before: off, whoever its members are");
  assert.deepEqual(repo.read("playerCorpPlanning", TRADE_SINCE_PATH).data, { atMs: MARK }, "the mark, written once");
  assert.equal(stored(98000001).data.layout.trade, 0, "the decision is saved: only the CEO turns it on");
  assert.equal(first.flagFor(98000003, "trade"), 0, "created later than now: not known, off");
  assert.equal(stored(98000003).data.layout.trade, 0, "and saved so");
  assert.equal(first.flagFor(98000004, "trade"), 0, "creation time unknown: off");
  assert.equal(stored(98000004).data.layout.trade, 0);
  // After a restart, with the clock past the skewed creation: still off, by its saved layout.
  const later = make(MARK + 3_600_000);
  assert.equal(later.flagFor(98000003, "trade"), 0, "never switched on by itself");
  assert.equal(later.flagFor(98000001, "trade"), 0);
  assert.equal(later.flagFor(98000005, "trade"), 119, "created after the mark: division 5");
  assert.equal(stored(98000005).success, false, "nothing written for it");
  assert.deepEqual(repo.read("playerCorpPlanning", TRADE_SINCE_PATH).data, { atMs: MARK });
  // The CEO of the old corp picks one: on.
  assert.equal(later.setLayout({ corporationID: 98000001, characterID: 90000001, layout: { trade: 6 } }).success, true);
  assert.equal(make(MARK + 7_200_000).flagFor(98000001, "trade"), 120);
});

test("division layout: an off decision the store refuses to save stays off, not cached, and is saved on a later read", () => {
  const MARK = 1_800_000_000_000;
  const repo = memRepo();
  repo.write("playerCorpPlanning", TRADE_SINCE_PATH, { atMs: MARK });
  const corps = { 98000001: { corporationID: 98000001, ceoID: 90000001, createdAt: fileTimeOf(MARK - 1000) } };
  const write = repo.write;
  let refuse = true;
  let tries = 0;
  repo.write = (table, pathArg, value) => {
    if (pathArg === "/divisions/98000001") tries += 1;
    return refuse && pathArg === "/divisions/98000001" ? { success: false, errorMsg: "WRITE_ERROR" } : write(table, pathArg, value);
  };
  const divisions = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo, now: () => MARK + 1000 });
  assert.equal(divisions.flagFor(98000001, "trade"), 0);
  assert.equal(divisions.flagFor(98000001, "trade"), 0, "still off");
  assert.equal(tries, 2, "not cached: asked again");
  refuse = false;
  assert.equal(divisions.flagFor(98000001, "trade"), 0);
  assert.equal(repo.read("playerCorpPlanning", "/divisions/98000001").data.layout.trade, 0, "saved now");
  divisions.flagFor(98000001, "trade");
  assert.equal(tries, 3, "cached once saved");
});

test("division layout: an off decision is saved only over a row that is exactly absent, never over TABLE_NOT_FOUND or a row that is there", () => {
  const MARK = 1_800_000_000_000;
  const corps = { 98000001: { corporationID: 98000001, ceoID: 90000001, createdAt: fileTimeOf(MARK - 1000) } };
  // The table could not be opened (gameStore answers TABLE_NOT_FOUND when its cache fails).
  const closed = memRepo();
  closed.write("playerCorpPlanning", TRADE_SINCE_PATH, { atMs: MARK });
  const closedRead = closed.read;
  let tableMissing = true;
  closed.read = (table, pathArg) => (tableMissing && pathArg === "/divisions/98000001" ? { success: false, errorMsg: "TABLE_NOT_FOUND", data: null } : closedRead(table, pathArg));
  let writes = 0;
  const closedWrite = closed.write;
  closed.write = (...args) => { if (args[1] === "/divisions/98000001") writes += 1; return closedWrite(...args); };
  const a = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo: closed, now: () => MARK + 1000 });
  assert.equal(a.flagFor(98000001, "trade"), 0);
  assert.equal(writes, 0, "nothing written while the table answers TABLE_NOT_FOUND");
  // The CEO's layout was there all along: once the table reads, it is the answer (not cached before).
  closedWrite("playerCorpPlanning", "/divisions/98000001", { layout: { industry: 1, blueprints: 2, assets: 3, consumables: 4, trade: 6 } });
  tableMissing = false;
  assert.equal(a.flagFor(98000001, "trade"), 120);
  assert.equal(writes, 0);

  // A row that is there but not a valid layout (a division outside 1-7; sharing one is allowed since order 57): off, never written over.
  const bad = memRepo();
  bad.write("playerCorpPlanning", TRADE_SINCE_PATH, { atMs: MARK });
  const invalid = { layout: { industry: 1, blueprints: 2, assets: 9, consumables: 4, trade: 6 } };
  bad.write("playerCorpPlanning", "/divisions/98000001", invalid);
  const warnings = [];
  const b = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo: bad, now: () => MARK + 1000, log: { warn: (line) => warnings.push(line) } });
  assert.equal(b.flagFor(98000001, "trade"), 0);
  assert.deepEqual(bad.read("playerCorpPlanning", "/divisions/98000001").data, invalid, "the stored row is kept as it is");
  assert.match(warnings[0], /is not valid; trade off/);
  // Not cached: a valid layout written later (the CEO's) is read.
  bad.write("playerCorpPlanning", "/divisions/98000001", { layout: { industry: 1, blueprints: 2, assets: 3, consumables: 4, trade: 7 } });
  assert.equal(b.flagFor(98000001, "trade"), 121);
});

test("division layout: a mark or layout that cannot be read is trade off, not cached, and decided once it reads", () => {
  const MARK = 1_800_000_000_000;
  const repo = memRepo();
  repo.write("playerCorpPlanning", TRADE_SINCE_PATH, { atMs: MARK });
  const corps = { 98000003: { corporationID: 98000003, ceoID: 90000003, createdAt: fileTimeOf(MARK + 60_000) } };
  const read = repo.read;
  let failing = new Set([TRADE_SINCE_PATH]);
  repo.read = (table, pathArg) => (failing.has(pathArg) ? { success: false, errorMsg: "READ_ERROR" } : read(table, pathArg));
  const divisions = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo, now: () => MARK + 120_000 });
  assert.equal(divisions.flagFor(98000003, "trade"), 0, "the mark unreadable: off");
  assert.deepEqual(read("playerCorpPlanning", TRADE_SINCE_PATH).data, { atMs: MARK }, "an unreadable mark is never written over");
  failing = new Set();
  assert.equal(divisions.flagFor(98000003, "trade"), 119, "not cached: decided once it reads");
  // A saved layout that cannot be read (not missing): off, then its own answer.
  repo.write("playerCorpPlanning", "/divisions/98000005", { layout: { industry: 1, blueprints: 2, assets: 3, consumables: 4, trade: 7 } });
  corps[98000005] = { corporationID: 98000005, ceoID: 90000005, createdAt: fileTimeOf(MARK + 60_000) };
  failing = new Set(["/divisions/98000005"]);
  assert.equal(divisions.flagFor(98000005, "trade"), 0);
  failing = new Set();
  assert.equal(divisions.flagFor(98000005, "trade"), 121);
  // A refusal that names no error is not "missing" either: off, then decided.
  const bare = memRepo();
  bare.write("playerCorpPlanning", TRADE_SINCE_PATH, { atMs: MARK });
  const bareRead = bare.read;
  let silent = true;
  bare.read = (table, pathArg) => (silent ? { success: false } : bareRead(table, pathArg));
  const quiet = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo: bare, now: () => MARK + 120_000 });
  assert.equal(quiet.flagFor(98000003, "trade"), 0, "{ success: false } with no error: unreadable");
  assert.deepEqual(bareRead("playerCorpPlanning", TRADE_SINCE_PATH).data, { atMs: MARK }, "the mark is not written over");
  silent = false;
  assert.equal(quiet.flagFor(98000003, "trade"), 119);
  // A mark that cannot be written leaves every corp off and is tried again.
  const empty = memRepo();
  const write = empty.write;
  let refuse = true;
  empty.write = (...args) => (refuse && args[1] === TRADE_SINCE_PATH ? { success: false, errorMsg: "WRITE_ERROR" } : write(...args));
  // A corp created at the moment the mark finally lands.
  corps[98000006] = { corporationID: 98000006, ceoID: 90000006, createdAt: fileTimeOf(MARK + 120_000) };
  const fresh = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo: empty, now: () => MARK + 120_000 });
  assert.equal(fresh.flagFor(98000006, "trade"), 0);
  refuse = false;
  assert.equal(fresh.flagFor(98000006, "trade"), 119, "the mark written on the next read");
  assert.equal(fresh.flagFor(98000003, "trade"), 0, "created before that mark: off");
});

test("division layout: the creation time is the corp record's own, as corporationState writes it", () => {
  // corporationState's createCorporation stamps createdAt with filetimeNowString().
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "services", "corporation", "corporationState.js"), "utf8");
  assert.match(source, /createdAt: filetimeNowString\(\)/);
  assert.match(source, /function filetimeNowString\(\) \{\s*return currentFileTime\(\)\.toString\(\);/);
  const ms = 1_800_000_123_456;
  assert.equal(createdAtMsOf({ createdAt: fileTimeOf(ms) }), ms);
  assert.equal(createdAtMsOf({ createDate: fileTimeOf(ms) }), ms, "createDate when createdAt is absent");
  assert.equal(createdAtMsOf({ createdAt: ms }), ms, "ms already");
  for (const record of [null, {}, { createdAt: "0" }, { createdAt: "not a time" }]) assert.ok(Number.isNaN(createdAtMsOf(record)));
});

// Step 3: invention and copy nodes (as the planner makes them) become jobs.
function inventionPlan({ attempts = 3, decryptor = null } = {}) {
  const copy = {
    typeID: 1700, name: "T1 BP", needed: attempts, inStock: 0, short: attempts, runs: 1, activity: "copy",
    productTypeID: 700, licensedRuns: attempts, skills: [{ typeID: SKILL_INDUSTRY, level: 1 }],
    blueprint: { typeID: 1700, itemID: 41, isCopy: false, me: 0, te: 0 }, children: [], blockers: [],
  };
  const invention = {
    typeID: 1710, name: "T2 BP", needed: 1, inStock: 0, short: 1, runs: attempts, activity: "invention",
    productTypeID: 710, chance: 0.36, runsPerCopy: 10, decryptor, materials: [{ typeID: 20, quantity: 2 }],
    skills: [{ typeID: 11000, level: 1 }], blueprint: { typeID: 1700, itemID: null, isCopy: true, me: 0, te: 0 },
    children: [copy], blockers: [],
  };
  return { goalID: 9, goalName: "T2", source: "project", tree: {
    typeID: 710, name: "T2 item", needed: 1, inStock: 0, short: 1, runs: 0, children: [invention], blockers: [],
    blueprint: { typeID: 1710, itemID: null, isCopy: true, me: 2, te: 4 },
  }, bill: [] };
}

test("invention: the copy job comes from the BPO; invention waits for a T1 copy", () => {
  const result = deriveBoard({ plans: [inventionPlan()], staticData, onHand: { 20: 100 }, blueprints: [bp(41, 1700)] });
  const copy = result.jobs.find((job) => job.kind === "copy");
  assert.deepEqual([copy.activityID, copy.typeID, copy.runs, copy.licensedRuns, copy.status, copy.blueprint.itemID], [5, 700, 1, 3, "ready", 41]);
  const invention = result.jobs.filter((job) => job.kind === "invention");
  assert.equal(invention.length, 1);
  assert.deepEqual([invention[0].activityID, invention[0].typeID, invention[0].productTypeID, invention[0].runs, invention[0].status, invention[0].reason],
    [8, 710, 1710, 3, "waiting", "no blueprint copy"]);
});

test("invention: one job per T1 copy, the decryptor only when stock covers the batch", () => {
  const blueprints = [bp(41, 1700, { inJob: true }), bp(51, 1700, { copy: true, runs: 2 }), bp(52, 1700, { copy: true, runs: 1 })];
  const result = deriveBoard({ plans: [inventionPlan({ decryptor: 30 })], staticData, onHand: { 20: 100, 30: 2 }, blueprints });
  const invention = result.jobs.filter((job) => job.kind === "invention");
  assert.deepEqual(invention.map((job) => [job.runs, job.blueprint.itemID, job.status, job.decryptorTypeID || null]),
    [[2, 51, "ready", 30], [1, 52, "ready", null]]);
  assert.deepEqual(invention[0].inputs, [{ typeID: 20, quantity: 4 }, { typeID: 30, quantity: 2 }]);
  // The BPO is in a job: the copy job says so and waits.
  assert.equal(result.jobs.find((job) => job.kind === "copy").reason, "blueprint busy");
});

// ---- builds from copies (industry blueprints plan, decision 2) ----

// The same world with copying known: max runs per copy 10 (50 for the ammo).
const copyStatic = Object.freeze({
  ...staticData,
  getBlueprintForProduct(typeID) {
    const definition = staticData.getBlueprintForProduct(typeID);
    if (!definition) return null;
    return { ...definition, maxProductionLimit: typeID === 900 ? 50 : 10,
      activities: { ...definition.activities, copying: { time: 60, skills: [{ typeID: SKILL_INDUSTRY, level: 1 }] } } };
  },
});

function copyBoard({ goal, onHand = {}, blueprints, reservations = [], copyable = [1500, 1600, 1900], minBatchRuns = 0, goalID = 7 }) {
  const result = buildPlan({ goal: { goalID, ...goal }, stock: { items: onHand, blueprints }, members: MEMBERS, staticData: copyStatic,
    options: { canCopy: (typeID) => copyable.includes(typeID) } });
  return deriveBoard({
    plans: [{ goalID, goalName: "Goal", source: "stockpile", tree: result.tree, bill: result.bill, ...(minBatchRuns ? { minBatchRuns } : {}) }],
    staticData: copyStatic,
    onHand,
    blueprints,
    reservations,
    copyable,
  });
}

test("builds from copies: with no copy the batches wait and one copy job from the BPO makes a copy per batch plus a spare", () => {
  const out = copyBoard({ goal: { kind: "manufacture", typeID: 600, quantity: 2 }, onHand: { 500: 8, 34: 2000, 36: 20 }, blueprints: [bp(802, 1600)] });
  const hulls = out.jobs.filter((job) => job.kind === "manufacture");
  assert.deepEqual(hulls.map((job) => [job.runs, job.status, job.reason]), [[1, "waiting", "waiting for a copy"], [1, "waiting", "waiting for a copy"]]);
  const copy = out.jobs.find((job) => job.kind === "copy");
  assert.deepEqual([copy.nodeKey, copy.activityID, copy.typeID, copy.runs, copy.licensedRuns, copy.status, copy.blueprint.itemID, copy.goalID],
    ["copies/1600", 5, 600, 3, 1, "ready", 802, 7]);
  assert.deepEqual(copy.copyFor, { batchRuns: 1, perRun: 1, maxRuns: 10 });
  assert.deepEqual(copy.skills, [{ typeID: SKILL_INDUSTRY, level: 1 }]);
  assert.deepEqual(out.copyable, [1500, 1600, 1900]);
});

test("builds from copies: a copy with the runs builds, the BPO stays free, and covered batches order no copy", () => {
  const copies = [bp(803, 1600, { copy: true, runs: 1, me: 4 }), bp(804, 1600, { copy: true, runs: 1, me: 4 })];
  const out = copyBoard({ goal: { kind: "manufacture", typeID: 600, quantity: 2 }, onHand: { 500: 8, 34: 2000, 36: 20 },
    blueprints: [bp(802, 1600, { me: 10 }), ...copies] });
  assert.deepEqual(out.jobs.map((job) => [job.kind, job.status, job.blueprint && job.blueprint.itemID]),
    [["manufacture", "ready", 803], ["manufacture", "ready", 804]]);
  // Billed at the copy's ME 4, not the original's 10.
  assert.deepEqual(out.jobs[0].inputs, [{ typeID: 34, quantity: 960 }, { typeID: 36, quantity: 10 }, { typeID: 500, quantity: 4 }]);
  // Only the spare is missing: that is the filler's to make, not the board's.
  assert.equal(out.jobs.some((job) => job.kind === "copy"), false);
});

test("builds from copies: a claimed or running copy job stands in; copies on the way cover the batches", () => {
  const goal = { kind: "manufacture", typeID: 600, quantity: 2 };
  const onHand = { 500: 8, 34: 2000, 36: 20 };
  const claimed = copyBoard({ goal, onHand, blueprints: [bp(802, 1600)],
    reservations: [{ key: "copies/1600#0", nodeKey: "copies/1600", kind: "copy", blueprintItemID: 802, runs: 3, memberID: 1 }] });
  assert.equal(claimed.jobs.some((job) => job.kind === "copy"), false);
  const incoming = { itemID: 0, typeID: 1600, isCopy: true, runs: 1, materialEfficiency: 0, timeEfficiency: 0, inJob: false, incoming: true };
  const running = copyBoard({ goal, onHand, blueprints: [bp(802, 1600, { inJob: true }), incoming, { ...incoming }] });
  assert.deepEqual(running.jobs.map((job) => [job.kind, job.reason]), [["manufacture", "waiting for a copy"], ["manufacture", "waiting for a copy"]]);
});

test("builds from copies: a bulk stock goal batches by at least ten runs, and one long copy covers them all", () => {
  // 4,000 rounds at 100 a run: 40 runs, in batches of 10; a copy holds 50 runs.
  const out = copyBoard({ goal: { kind: "deliver", typeID: 900, quantity: 4000 }, onHand: { 34: 5000, 35: 5000 },
    blueprints: [bp(809, 1900)], minBatchRuns: 10 });
  const builds = out.jobs.filter((job) => job.kind === "manufacture");
  assert.deepEqual(builds.map((job) => job.runs), [10, 10, 10, 10]);
  const copy = out.jobs.find((job) => job.kind === "copy");
  assert.deepEqual([copy.runs, copy.licensedRuns], [1, 50], "one copy of the max runs: 40 for the batches, 10 left as the spare");
  assert.deepEqual(copy.copyFor, { batchRuns: 10, perRun: 100, maxRuns: 50 });
});

test("builds from copies: no batch is bigger than a copy can be", () => {
  // 100,000 rounds: 1,000 runs, which ten batches would cut into 100 each; a copy holds 50, so 20 batches of 50.
  const out = copyBoard({ goal: { kind: "deliver", typeID: 900, quantity: 100000 }, onHand: { 34: 50000, 35: 50000 }, blueprints: [bp(809, 1900)] });
  assert.deepEqual(out.jobs.filter((job) => job.kind === "manufacture").map((job) => job.runs), Array(20).fill(50));
  // 20 batches of 50: 20 copies wanted, a copy job makes at most five.
  assert.equal(out.jobs.find((job) => job.kind === "copy").runs, 5);
});

test("a type nobody can copy builds from its original, as before", () => {
  const out = copyBoard({ goal: { kind: "manufacture", typeID: 600, quantity: 1 }, onHand: { 500: 4, 34: 1000, 36: 10 },
    blueprints: [bp(802, 1600)], copyable: [] });
  assert.deepEqual(out.jobs.map((job) => [job.kind, job.status, job.blueprint.itemID]), [["manufacture", "ready", 802]]);
  assert.equal(out.copyable, undefined);
});

test("invention takes copies only: a free T1 original is no blueprint for an attempt", () => {
  const result = deriveBoard({ plans: [inventionPlan({ attempts: 2 })], staticData, onHand: { 20: 100 },
    blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 2 })] });
  const invention = result.jobs.find((job) => job.kind === "invention");
  assert.deepEqual([invention.status, invention.blueprint.itemID], ["ready", 51]);
});

test("copies go to invention first: a build of the same T1 type built from copies does not take the runs invention needs", () => {
  // 700 Test Blaster <- 1700, the T1 blueprint the T2 item is invented from.
  const blasterStatic = Object.freeze({ ...copyStatic, getBlueprintForProduct: (typeID) => (typeID === 700 ? {
    blueprintTypeID: 1700, maxProductionLimit: 10,
    activities: { manufacturing: { time: 60, materials: [{ typeID: 34, quantity: 10 }], products: [{ typeID: 700, quantity: 1 }], skills: [] },
      copying: { time: 60, skills: [] } } } : copyStatic.getBlueprintForProduct(typeID)) });
  const build = { goalID: 8, goalName: "Blasters", source: "project", bill: [], tree: {
    typeID: 700, name: "Test Blaster", needed: 1, inStock: 0, short: 1, runs: 1, children: [], blockers: [],
    blueprint: { typeID: 1700, itemID: null, isCopy: true, fromCopies: true, me: 0, te: 0 },
  } };
  const result = deriveBoard({ plans: [build, inventionPlan({ attempts: 2 })], staticData: blasterStatic, onHand: { 20: 100, 34: 100 },
    blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 2 })], copyable: [1700] });
  const blaster = result.jobs.find((job) => job.kind === "manufacture");
  assert.deepEqual([blaster.status, blaster.reason], ["waiting", "waiting for a copy"], "the build, listed first, leaves the copy to invention");
  const invention = result.jobs.find((job) => job.kind === "invention");
  assert.deepEqual([invention.status, invention.blueprint.itemID], ["ready", 51]);
  // The invention's 2 runs are not counted as copies the build has: a copy for it is ordered (the BPO is busy with the invention's own copy job).
  assert.ok(result.jobs.some((job) => job.nodeKey === "copies/1700"));
});

test("builds from copies: new copies can each take the largest batch, so the spare is a whole one", () => {
  // 25 plates: eight batches of 3 and one of 1. Eight 3-run copies take the eight; the 1-run batch waits.
  const copies = Array.from({ length: 8 }, (_, index) => bp(900 + index, 1500, { copy: true, runs: 3 }));
  const out = copyBoard({ goal: { kind: "manufacture", typeID: 500, quantity: 25 }, onHand: { 34: 5000, 35: 5000 }, blueprints: [bp(801, 1500), ...copies] });
  const copy = out.jobs.find((job) => job.kind === "copy");
  assert.deepEqual([copy.runs, copy.licensedRuns], [2, 3], "3-run copies: one for the batch and a whole spare, not 1-run copies every pass");
  assert.equal(copy.copyFor.batchRuns, 3);
});

test("builds from copies: more runs than fifty copies hold lists fifty batches a copy each can take", () => {
  // 600 plates at 10 runs a copy: 60 batches would be needed; 50 are listed, none over 10 runs.
  const out = copyBoard({ goal: { kind: "manufacture", typeID: 500, quantity: 600 }, onHand: { 34: 1e6, 35: 1e6 }, blueprints: [bp(801, 1500)] });
  const builds = out.jobs.filter((job) => job.kind === "manufacture");
  assert.equal(builds.length, 50);
  assert.ok(builds.every((job) => job.runs === 10));
  assert.equal(out.jobs.find((job) => job.kind === "copy").licensedRuns, 10);
});

test("builds from copies: the copy job copies the best-ME original, the one the planner bills", () => {
  const out = copyBoard({ goal: { kind: "manufacture", typeID: 600, quantity: 1 }, onHand: { 500: 8, 34: 2000, 36: 20 },
    blueprints: [bp(801, 1600, { me: 5 }), bp(802, 1600, { me: 10 })] });
  assert.equal(out.jobs.find((job) => job.kind === "copy").blueprint.itemID, 802);
  assert.deepEqual(out.jobs.find((job) => job.kind === "manufacture").inputs[0], { typeID: 34, quantity: 900 }, "billed at ME 10");
});

// The reviewer's two cases: a T1 type built from copies whose copies invention also needs.
const sharedStatic = Object.freeze({
  getBlueprintForProduct: (typeID) => (typeID === 700 ? { blueprintTypeID: 1700, maxProductionLimit: 10,
    activities: { manufacturing: { time: 60, materials: [{ typeID: 34, quantity: 1 }], products: [{ typeID: 700, quantity: 1 }], skills: [] },
      copying: { time: 60, skills: [] } } } : null),
  isMineral: (typeID) => typeID === 34,
  isInventedBlueprint: () => false,
});
function sharedPlans(buildRuns) {
  const build = { goalID: 8, goalName: "B", source: "stockpile", minBatchRuns: buildRuns, bill: [], tree: {
    typeID: 700, needed: buildRuns, inStock: 0, short: buildRuns, runs: buildRuns, children: [], blockers: [],
    blueprint: { typeID: 1700, itemID: null, isCopy: true, fromCopies: true, me: 0, te: 0 } } };
  const invention = { goalID: 9, goalName: "T2", source: "project", bill: [], tree: {
    typeID: 710, needed: 1, inStock: 0, short: 1, runs: 0, blockers: [], blueprint: { typeID: 1710, itemID: null, isCopy: true, me: 2, te: 4 },
    children: [{ typeID: 1710, needed: 1, inStock: 0, short: 1, runs: 3, activity: "invention", productTypeID: 710, materials: [{ typeID: 20, quantity: 2 }],
      skills: [], blueprint: { typeID: 1700, itemID: null, isCopy: true, me: 0, te: 0 }, children: [], blockers: [] }] } };
  return [build, invention];
}
const row = (out) => out.jobs.map((job) => [job.kind, job.status, job.reason, job.blueprint && job.blueprint.itemID]);

test("the copy runs invention holds sit on one copy for the whole corp: a build at another hub takes its own copy", () => {
  // Two research and manufacturing hubs, a 10-run copy at each; invention needs 3 runs and lacks datacores.
  const out = deriveBoard({ plans: sharedPlans(10), staticData: sharedStatic, copyable: [1700], manufacturing: [1, 2], research: [1, 2],
    stations: [
      { stationID: 1, onHand: { 34: 100 }, blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 10 })] },
      { stationID: 2, onHand: { 34: 100 }, blueprints: [bp(52, 1700, { copy: true, runs: 10 })] },
    ] });
  assert.deepEqual(row(out)[0], ["manufacture", "ready", null, 51], "its hold moves to the other hub's copy");
  assert.deepEqual(row(out)[1], ["invention", "waiting", "inputs short", 52]);
  assert.deepEqual(out.inventionHeld, { 52: 3 });
  assert.deepEqual(out.buildStations, [1, 2]);
  assert.deepEqual(out.copyStations, [1, 2]);
});

test("a build never takes the only copy invention holds runs on: it waits for a new copy, invention gets the copy", () => {
  // One 10-run copy; invention needs 3 runs and has its datacores; the 5-run build is listed first.
  const ready = deriveBoard({ plans: sharedPlans(5), staticData: sharedStatic, copyable: [1700], onHand: { 34: 100, 20: 100 },
    blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 10 })] });
  assert.deepEqual(row(ready), [["manufacture", "waiting", "waiting for a copy", null], ["invention", "ready", null, 51]]);
  // The invention lacks datacores: the copy stays held, and the build gets a copy of its own.
  const held = deriveBoard({ plans: sharedPlans(5), staticData: sharedStatic, copyable: [1700], onHand: { 34: 100 },
    blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 10 })] });
  assert.deepEqual(row(held).slice(0, 2), [["manufacture", "waiting", "waiting for a copy", null], ["invention", "waiting", "inputs short", 51]]);
  const copy = held.jobs.find((job) => job.nodeKey === "copies/1700");
  assert.deepEqual([copy.status, copy.blueprint.itemID], ["ready", 41]);
});

// ---- third review: holds where invention runs, best fit, batches sized by copies ----

const bulkShared = Object.freeze({
  getBlueprintForProduct: (typeID) => (typeID === 700 ? { blueprintTypeID: 1700, maxProductionLimit: 600,
    activities: { manufacturing: { time: 60, materials: [{ typeID: 34, quantity: 1 }], products: [{ typeID: 700, quantity: 100 }], skills: [] },
      copying: { time: 60, skills: [] } } } : null),
  isMineral: (typeID) => typeID === 34,
  isInventedBlueprint: () => false,
});
function bulkPlans(buildRuns, inventionRuns, minBatchRuns, buildFirst = true) {
  const [build, invention] = sharedPlans(buildRuns);
  build.minBatchRuns = minBatchRuns;
  invention.tree.children[0].runs = inventionRuns;
  if (!inventionRuns) return [build];
  return buildFirst ? [build, invention] : [invention, build];
}
const short = (out) => out.jobs.map((job) => [job.kind, job.runs, job.status, job.reason, job.blueprint && job.blueprint.itemID, job.stationID]);

test("invention's hold sits only on copies at a research hub, and invention takes the held copy", () => {
  // Station 1 researches and builds, station 2 only builds.
  const out = deriveBoard({ plans: bulkPlans(5, 3, 0), staticData: bulkShared, copyable: [1700], manufacturing: [1, 2], research: [1],
    stations: [
      { stationID: 1, onHand: { 34: 1000, 20: 100 }, blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 10 })] },
      { stationID: 2, onHand: { 34: 1000 }, blueprints: [bp(52, 1700, { copy: true, runs: 500 })] },
    ] });
  assert.deepEqual(short(out), [["manufacture", 5, "ready", null, 52, 2], ["invention", 3, "ready", null, 51, 1]]);
});

test("invention's hold goes on the smallest copy that covers it, so a long bulk copy stays the builds'", () => {
  const out = deriveBoard({ plans: bulkPlans(100, 10, 10, false), staticData: bulkShared, copyable: [1700], onHand: { 34: 100000 },
    blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 20 }), bp(52, 1700, { copy: true, runs: 564 })] });
  assert.deepEqual(out.inventionHeld, { 51: 10 });
  assert.deepEqual(short(out), [["invention", 10, "waiting", "inputs short", 51, undefined], ["manufacture", 100, "ready", null, 52, undefined]]);
});

test("a bulk build from copies is sized by its copy: one long copy, one batch of every run left", () => {
  const blueprints = [bp(41, 1700), bp(51, 1700, { copy: true, runs: 564 })];
  const out = deriveBoard({ plans: bulkPlans(100, 0, 10), staticData: bulkShared, copyable: [1700], onHand: { 34: 100000 }, blueprints });
  assert.deepEqual(short(out), [["manufacture", 100, "ready", null, 51, undefined]]);
  // The copy is in a job: the batch waits for it, and no new copy is ordered.
  const inUse = deriveBoard({ plans: bulkPlans(100, 0, 10), staticData: bulkShared, copyable: [1700], onHand: { 34: 100000 },
    blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 564, inJob: true })] });
  assert.deepEqual(short(inUse), [["manufacture", 100, "waiting", "waiting for a copy in use", null, undefined]]);
  // A claim on 30 of the runs stands in for them: the rest is one batch, on the next free key.
  const claimed = deriveBoard({ plans: bulkPlans(100, 0, 10), staticData: bulkShared, copyable: [1700], onHand: { 34: 100000 }, blueprints,
    reservations: [{ key: "8/700#0", nodeKey: "8/700", items: {}, blueprintItemID: 51, runs: 30, memberID: 1 }] });
  assert.deepEqual(claimed.jobs.map((job) => [job.key, job.runs, job.reason]), [["8/700#1", 70, "waiting for a copy in use"]]);
});

test("with hubs the copy job copies the best original, the one the planner bills", () => {
  const out = deriveBoard({ plans: bulkPlans(5, 0, 0), staticData: bulkShared, copyable: [1700], manufacturing: [1, 2], research: [1, 2],
    stations: [
      { stationID: 1, onHand: { 34: 1000 }, blueprints: [bp(41, 1700, { me: 5 })] },
      { stationID: 2, onHand: { 34: 1000 }, blueprints: [bp(42, 1700, { me: 10 })] },
    ] });
  const copy = out.jobs.find((job) => job.kind === "copy");
  assert.deepEqual([copy.blueprint.itemID, copy.stationID], [42, 2]);
});

test("a build of a type nobody copies does not take a copy invention holds runs on either", () => {
  // The original is in a job; one 10-run copy; invention needs 3 runs and lacks datacores; the build is listed first.
  const out = deriveBoard({ plans: bulkPlans(5, 3, 5), staticData: bulkShared, onHand: { 34: 1000 },
    blueprints: [bp(41, 1700, { inJob: true }), bp(51, 1700, { copy: true, runs: 10 })] });
  assert.deepEqual(short(out), [["manufacture", 5, "waiting", "blueprint busy or out of runs", null, undefined], ["invention", 3, "waiting", "inputs short", 51, undefined]]);
});

// ---- fourth review: kept stations, the 50-batch cap, claimed runs, eve.js's job length ----

// 700: bulk (100 a run, 600 a copy); 800: a ship (1 a run, 10 a copy).
const hubStatic = Object.freeze({
  getBlueprintForProduct: (typeID) => (typeID === 700 ? bulkShared.getBlueprintForProduct(700)
    : typeID === 800 ? { blueprintTypeID: 1800, maxProductionLimit: 10,
      activities: { manufacturing: { time: 60, materials: [{ typeID: 34, quantity: 10 }], products: [{ typeID: 800, quantity: 1 }], skills: [] },
        copying: { time: 60, skills: [] } } } : null),
  isMineral: (typeID) => typeID === 34,
  isInventedBlueprint: () => false,
});
function hubBuild(typeID, runs, minBatchRuns = 0) {
  return { goalID: 8, goalName: "B", source: "stockpile", minBatchRuns, bill: [], tree: {
    typeID, needed: runs, inStock: 0, short: runs, runs, children: [], blockers: [],
    blueprint: { typeID: typeID + 1000, itemID: null, isCopy: true, fromCopies: true, me: 0, te: 0 } } };
}
const twoHubs = { manufacturing: [1, 2], research: [1, 2] };
const where = (out) => out.jobs.map((job) => `${job.kind}:${job.runs}:${job.status}:${(job.blueprint && job.blueprint.itemID) || "-"}@${job.stationID}`);

test("a build from copies kept at a hub with only the original moves to the hub where its copy was made", () => {
  const base = { plans: [hubBuild(700, 100, 10)], staticData: hubStatic, copyable: [1700], ...twoHubs };
  const stations = (copies) => [
    { stationID: 1, onHand: { 34: 1000 }, blueprints: [bp(41, 1700, { me: 5 })] },
    { stationID: 2, onHand: { 34: 1000 }, blueprints: [bp(42, 1700, { me: 10 }), ...copies] }];
  const first = deriveBoard({ ...base, stations: stations([]) });
  assert.equal(first.jobs.find((job) => job.kind === "copy").stationID, 2, "the better original at hub 2 is copied");
  const next = deriveBoard({ ...base, choices: first.stations, stations: stations([bp(61, 1700, { copy: true, runs: 600, me: 10 })]) });
  assert.deepEqual(where(next), ["manufacture:100:ready:61@2"]);
});

test("ship batches kept beside an original in research move to the hub with the new copies", () => {
  const base = { plans: [hubBuild(800, 4)], staticData: hubStatic, copyable: [1800], ...twoHubs };
  const stations = (inJob, copies) => [
    { stationID: 1, onHand: { 34: 1000 }, blueprints: [bp(41, 1800, { me: 10, inJob })] },
    { stationID: 2, onHand: { 34: 1000 }, blueprints: [bp(42, 1800), ...copies] }];
  const first = deriveBoard({ ...base, stations: stations(true, []) });
  const copies = [61, 62, 63, 64, 65].map((itemID) => bp(itemID, 1800, { copy: true, runs: 1 }));
  const next = deriveBoard({ ...base, choices: first.stations, stations: stations(false, copies) });
  assert.deepEqual(where(next), ["manufacture:1:ready:61@2", "manufacture:1:ready:62@2", "manufacture:1:ready:63@2", "manufacture:1:ready:64@2"]);
});

test("a copy job is not kept at a station once a better original is free elsewhere", () => {
  const base = { plans: [hubBuild(700, 100, 10)], staticData: hubStatic, copyable: [1700], ...twoHubs };
  const stations = (inJob) => [
    { stationID: 1, onHand: { 34: 1000 }, blueprints: [bp(41, 1700, { me: 5 })] },
    { stationID: 2, onHand: { 34: 1000 }, blueprints: [bp(42, 1700, { me: 10, inJob })] }];
  const busy = deriveBoard({ ...base, stations: stations(true) });
  assert.equal(busy.jobs.find((job) => job.kind === "copy").stationID, 1, "the better original is busy: the other one");
  const free = deriveBoard({ ...base, choices: busy.stations, stations: stations(false) });
  assert.deepEqual([free.jobs.find((job) => job.kind === "copy").stationID, free.jobs.find((job) => job.kind === "copy").blueprint.itemID], [2, 42]);
});

test("a node built from copies never lists more than fifty batches", () => {
  const copies = Array.from({ length: 45 }, (_, index) => bp(100 + index, 1800, { copy: true, runs: 1 }));
  const out = deriveBoard({ plans: [hubBuild(800, 75)], staticData: hubStatic, copyable: [1800], onHand: { 34: 1e7 }, blueprints: [bp(41, 1800), ...copies] });
  assert.equal(out.jobs.filter((job) => job.kind === "manufacture").length, 50);
});

test("claimed runs are never listed again when a type stops (or starts) being built from copies", () => {
  const claim = { key: "8/700#0", nodeKey: "8/700", items: {}, blueprintItemID: 51, runs: 100, memberID: 1 };
  const blueprints = [bp(41, 1700), bp(51, 1700, { copy: true, runs: 564 })];
  for (const copyable of [[1700], []]) {
    const out = deriveBoard({ plans: [hubBuild(700, 100, 10)], staticData: hubStatic, copyable, onHand: { 34: 1e6 }, blueprints, reservations: [claim] });
    assert.equal(out.jobs.filter((job) => job.kind === "manufacture").length, 0, `copyable ${JSON.stringify(copyable)}`);
  }
  // Part claimed: the rest only, on the next free key.
  const part = deriveBoard({ plans: [hubBuild(700, 100, 10)], staticData: hubStatic, onHand: { 34: 1e6 }, blueprints,
    reservations: [{ ...claim, runs: 40 }] });
  assert.equal(part.jobs.reduce((sum, job) => sum + job.runs, 0), 60);
  assert.equal(part.jobs[0].key, "8/700#1");
});

test("no batch is longer than eve.js allows one job (its runs before the last within 30 days)", () => {
  // A day a run: a 40-run batch would be refused, 31 is the most.
  const slow = Object.freeze({ ...hubStatic, getBlueprintForProduct: (typeID) => {
    const definition = hubStatic.getBlueprintForProduct(typeID);
    return definition && { ...definition, activities: { ...definition.activities, manufacturing: { ...definition.activities.manufacturing, time: 86400 } } };
  } });
  const fromCopy = deriveBoard({ plans: [hubBuild(700, 40, 10)], staticData: slow, copyable: [1700], onHand: { 34: 1e6 },
    blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 600 })] });
  assert.ok(fromCopy.jobs.filter((job) => job.kind === "manufacture").every((job) => job.runs <= 31));
  const fromOriginal = deriveBoard({ plans: [hubBuild(700, 400, 0)], staticData: slow, onHand: { 34: 1e6 }, blueprints: [bp(41, 1700)] });
  assert.ok(fromOriginal.jobs.every((job) => job.runs <= 31));
});

test("a server that lengthens jobs (job speed 0.5) cuts batches to the 30 days at twice the base time", () => {
  // A day a run at base, two days at job speed 0.5: 16 runs at most (15 before the last).
  const slow = Object.freeze({ ...hubStatic, getBlueprintForProduct: (typeID) => {
    const definition = hubStatic.getBlueprintForProduct(typeID);
    return definition && { ...definition, activities: { ...definition.activities, manufacturing: { ...definition.activities.manufacturing, time: 86400 } } };
  } });
  const input = { plans: [hubBuild(700, 40, 10)], staticData: slow, copyable: [1700], onHand: { 34: 1e6 },
    blueprints: [bp(41, 1700), bp(51, 1700, { copy: true, runs: 600 })] };
  assert.equal(Math.max(...deriveBoard(input).jobs.map((job) => job.runs)), 31);
  assert.equal(Math.max(...deriveBoard({ ...input, jobTimeFactor: 2 }).jobs.map((job) => job.runs)), 16);
  // A faster server (factor under 1) is no reason for longer batches.
  assert.equal(Math.max(...deriveBoard({ ...input, jobTimeFactor: 0.5 }).jobs.map((job) => job.runs)), 31);
});

test("a type built from copies only (no original) is sized by its copies too, with the bulk minimum", () => {
  // The corp has only a copy, in a job: one batch waits for it, never fifty one-run batches.
  const busy = deriveBoard({ plans: [hubBuild(700, 100, 10)], staticData: hubStatic, onHand: { 34: 1e6 },
    blueprints: [bp(51, 1700, { copy: true, runs: 300, inJob: true })] });
  assert.deepEqual(busy.jobs.map((job) => [job.runs, job.status, job.reason]), [[100, "waiting", "waiting for a copy in use"]]);
  // A 30-run copy in a job: its batch, and the rest in batches of ten.
  const short = deriveBoard({ plans: [hubBuild(700, 100, 10)], staticData: hubStatic, onHand: { 34: 1e6 },
    blueprints: [bp(51, 1700, { copy: true, runs: 30, inJob: true })] });
  assert.deepEqual(short.jobs.map((job) => job.runs), [30, 10, 10, 10, 10, 10, 10, 10]);
  assert.equal(short.jobs[0].reason, "waiting for a copy in use");
  assert.ok(short.jobs.slice(1).every((job) => job.reason === "blueprint busy or out of runs"));
  // Free, it builds all its runs at once.
  const free = deriveBoard({ plans: [hubBuild(700, 100, 10)], staticData: hubStatic, onHand: { 34: 1e6 }, blueprints: [bp(51, 1700, { copy: true, runs: 300 })] });
  assert.deepEqual(free.jobs.map((job) => [job.runs, job.status, job.blueprint.itemID]), [[100, "ready", 51]]);
});

test("with no original, a copy's last runs still make one batch, under the bulk minimum too", () => {
  // A 5-run copy, 100 runs wanted: the copy builds its 5, the rest waits in batches of ten.
  const small = deriveBoard({ plans: [hubBuild(700, 100, 10)], staticData: hubStatic, onHand: { 34: 1e6 }, blueprints: [bp(51, 1700, { copy: true, runs: 5 })] });
  assert.deepEqual(small.jobs[0] && [small.jobs[0].runs, small.jobs[0].status, small.jobs[0].blueprint.itemID], [5, "ready", 51]);
  assert.equal(small.jobs.reduce((sum, job) => sum + job.runs, 0), 100);
  // A 50-run and a 5-run copy: both build.
  const two = deriveBoard({ plans: [hubBuild(700, 100, 10)], staticData: hubStatic, onHand: { 34: 1e6 },
    blueprints: [bp(51, 1700, { copy: true, runs: 50 }), bp(52, 1700, { copy: true, runs: 5 })] });
  assert.deepEqual(two.jobs.filter((job) => job.status === "ready").map((job) => [job.runs, job.blueprint.itemID]), [[50, 51], [5, 52]]);
});
