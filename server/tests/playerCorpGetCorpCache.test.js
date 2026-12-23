"use strict";
require("./helpers/isolatedGameStore");

// N1 follow-up F3 (15 Dec 2026): the Corp window's GetCorp poll cost 139 ms (p50) to 2031 ms (max) per call, 131
// calls, 346-350 KB each, rebuilt from scratch every time. Rows R5/R6: the second poll of an unchanged corp is
// served from a reply cache in well under 50 ms, and any change (table write, age cap, other caller) shows next poll.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const BaseService = require(path.join(__dirname, "..", "src", "services", "baseService"));
const { createLuCommandService } = require(path.join(__dirname, "..", "src", "_secondary", "luCommand", "luCommandService"));

const CORP = 98000001;
const CEO = 90000001;
const BUILD_MS = 120;

function spin(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* a big corp's describe */ }
}

function fixture() {
  const state = { calls: 0, members: ["Alpha"], stamp: 1, nowMs: 1_000_000, ops: [{ opID: "op1", status: "returning" }] };
  const corpService = {
    describeCorporation: ({ corporationID, characterID }) => {
      state.calls += 1;
      spin(BUILD_MS);
      return { success: true, data: { corporationID, isCEO: characterID === CEO, taxRate: 0.1, members: state.members.map((name) => ({ name })) } };
    },
  };
  const service = createLuCommandService({
    BaseService,
    worldData: {},
    command: {},
    contracts: { listForCharacter: () => ({ success: true, data: { contracts: [] } }) },
    crewCatalog: {},
    navigation: {},
    gates: { isEnabled: () => true },
    getConfig: () => ({}),
    structureLocation: {},
    grid: {},
    delivery: { acknowledge: () => ({ success: true }) },
    corp: { getService: () => corpService, getRecruitment: () => null, getPrograms: () => null,
      getOps: () => ({ describe: () => ({ success: true, data: { ops: state.ops.map((op) => ({ ...op })) } }) }) },
    corpReplyStamp: () => String(state.stamp),
    now: () => state.nowMs,
  });
  const poll = (characterID = CEO, corporationID = CORP) => {
    const started = performance.now();
    const answer = JSON.parse(service.Handle_GetCorp([], { characterID, corporationID }));
    return { answer, ms: performance.now() - started };
  };
  return { state, poll, service };
}

test("R5: the second GetCorp of an unchanged corp is served from the cache in under 50 ms", () => {
  const { state, poll } = fixture();
  const first = poll();
  assert.equal(first.answer.success, true);
  assert.equal(first.answer.corp.members.length, 1);
  assert.ok(first.ms >= BUILD_MS - 5, `first poll builds (${first.ms} ms)`);
  const second = poll();
  assert.ok(second.ms < 50, `second poll took ${second.ms} ms`);
  assert.deepEqual(second.answer, first.answer);
  assert.equal(state.calls, 1);
});

test("R6: a change (a table write, 5 s of age) shows on the next poll", () => {
  const { state, poll } = fixture();
  poll();
  state.members.push("Bravo");
  assert.equal(poll().answer.corp.members.length, 1, "still the cached reply while nothing changed (documents the cache)");
  state.stamp += 1;
  const afterWrite = poll();
  assert.equal(afterWrite.answer.corp.members.length, 2);
  assert.equal(state.calls, 2);
  state.members.push("Charlie");
  state.nowMs += 6_000;
  assert.equal(poll().answer.corp.members.length, 3, "an old reply is rebuilt");
  assert.equal(state.calls, 3);
});

test("R6b: another character or corporation never gets someone else's cached reply", () => {
  const { state, poll } = fixture();
  assert.equal(poll(CEO).answer.corp.isCEO, true);
  assert.equal(poll(90000002).answer.corp.isCEO, false);
  assert.equal(poll(CEO, 98000002).answer.corp.corporationID, 98000002);
  assert.equal(state.calls, 3);
});

test("R6c: a refusal is never cached (a corp that appears is shown at once)", () => {
  let known = false;
  const corpService = { describeCorporation: () => (known
    ? { success: true, data: { corporationID: CORP, isCEO: true, taxRate: 0, members: [] } }
    : { success: false, errorMsg: "PLAYER_CORP_REQUIRED" }) };
  const service = createLuCommandService({
    BaseService, worldData: {}, command: {}, contracts: { listForCharacter: () => ({ success: true, data: { contracts: [] } }) },
    crewCatalog: {}, navigation: {}, gates: { isEnabled: () => true }, getConfig: () => ({}), structureLocation: {}, grid: {},
    delivery: { acknowledge: () => ({ success: true }) },
    corp: { getService: () => corpService, getRecruitment: () => null, getOps: () => null, getPrograms: () => null },
    corpReplyStamp: () => "1", now: () => 1_000_000,
  });
  const poll = () => JSON.parse(service.Handle_GetCorp([], { characterID: CEO, corporationID: CORP }));
  assert.equal(poll().corp, null);
  known = true;
  assert.equal(poll().corp.corporationID, CORP);
});

test("R7: an op that closes shows closed on the very next poll, inside the 5 s window and with no table write", () => {
  const { state, poll } = fixture();
  assert.equal(poll().answer.corp.ops.ops[0].status, "returning");
  state.ops[0].status = "closed";
  state.nowMs += 1_000;
  const second = poll();
  assert.equal(second.answer.corp.ops.ops[0].status, "closed");
  assert.equal(state.calls, 1, "the roster part was still served from the cache");
  assert.ok(second.ms < 50, `${second.ms} ms`);
});

test("R7: a hangar/wallet table write changes the cache stamp, and the change shows on the next poll", () => {
  const { CORP_REPLY_TABLES, corpReplyStampOf } = require("../src/_secondary/luCommand/luCommandService");
  for (const table of ["items", "playerCorpHangarDrops", "corporationRuntime", "playerCorpMembers"]) {
    assert.ok(CORP_REPLY_TABLES.includes(table), `${table} is in the stamp tables`);
  }
  const generations = new Map(CORP_REPLY_TABLES.map((table) => [table, 1]));
  const stampNow = () => corpReplyStampOf((table) => generations.get(table));
  const hangar = { drops: 0 };
  const corpService = { describeCorporation: ({ corporationID }) => ({ success: true, data: { corporationID, isCEO: true, taxRate: 0, members: [], hangarDrops: hangar.drops } }) };
  const service = createLuCommandService({
    BaseService, worldData: {}, command: {}, contracts: { listForCharacter: () => ({ success: true, data: { contracts: [] } }) },
    crewCatalog: {}, navigation: {}, gates: { isEnabled: () => true }, getConfig: () => ({}), structureLocation: {}, grid: {},
    delivery: { acknowledge: () => ({ success: true }) },
    corp: { getService: () => corpService, getRecruitment: () => null, getOps: () => null, getPrograms: () => null },
    corpReplyStamp: stampNow, now: () => 1_000_000,
  });
  const poll = () => JSON.parse(service.Handle_GetCorp([], { characterID: CEO, corporationID: CORP })).corp.hangarDrops;
  assert.equal(poll(), 0);
  for (const table of ["items", "playerCorpHangarDrops", "corporationRuntime"]) {
    hangar.drops += 1;
    assert.equal(poll(), hangar.drops - 1, `unchanged tables: the cached reply (${table})`);
    generations.set(table, generations.get(table) + 1);
    assert.equal(poll(), hangar.drops, `a ${table} write shows on the next poll`);
  }
});

test("CMD-15: a client error line does not clear the GetCorp cache", () => {
  const { state, poll, service } = fixture();
  poll();
  const logged = JSON.parse(service.Handle_LogClientError([JSON.stringify({ window: "LU Corp", where: "draw", text: "boom" })],
    { characterID: CEO }));
  assert.equal(logged.success, true);
  poll();
  assert.equal(state.calls, 1);
});
