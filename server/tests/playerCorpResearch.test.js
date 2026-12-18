"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createResearch } = require("../src/_secondary/playerCorporations/jobs/research");

const CORP = 98000001;
const HQ = { stationID: 60003760, solarSystemID: 30000142, officeLocationID: 264 };
const SCIENTIST = 2129000114;
const ROOKIE = 2129000109;
const EM = 11448;
const EM_CORE = 20417;
const NEAR = { agentID: 3014204, solarSystemID: 30000140, level: 1 };
const FAR = { agentID: 3011517, solarSystemID: 30000150, level: 1 };
const PICKY = { agentID: 3013455, solarSystemID: 30000139, level: 4 };

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => ({ success: true, data: rows[path] ? JSON.parse(JSON.stringify(rows[path])) : null }),
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
  };
}

// raw's research runtime as the worker uses it: projects per character,
// points accrued per day, datacores bought into the character's hangar.
function fakeRaw({ wallets }) {
  let nowMs = 0;
  const projects = new Map();
  const hangar = [];
  let nextItem = 1;
  const calls = { started: [], bought: [], transfers: [], sold: [] };
  const research = {
    getStartResearchRefusal: (charID, agent) => (agent.level > 1 ? "UI/Agents/Research/TooLowStandings" : null),
    listQualifyingFields: () => [11487, EM],
    getDatacoreTypeIDForField: (field) => (field === EM ? EM_CORE : null),
    listProjects: (charID) => (projects.get(charID) || []).map((project) => ({ ...project })),
    startResearch: (charID, agent, field) => {
      calls.started.push([charID, agent.agentID, field]);
      projects.set(charID, [{ agentID: agent.agentID, skillTypeID: field, startedAtMs: nowMs, remainderPoints: 0, pointsPerDay: 43.2, pendingPurchase: null }]);
      return { success: true, agentSaysLabel: "UI/Agents/Research/ResearchStarted" };
    },
    getAccruedPoints: (project) => project.remainderPoints + project.pointsPerDay * (nowMs - project.startedAtMs) / 86_400_000,
    buyDatacores: async (charID, agent, quantity, locationID) => {
      calls.bought.push([charID, agent.agentID, quantity, locationID]);
      const project = projects.get(charID)[0];
      const points = research.getAccruedPoints(project) - quantity * 100;
      Object.assign(project, { remainderPoints: points, startedAtMs: nowMs });
      wallets[charID] -= quantity * 10000;
      hangar.push({ itemID: nextItem++, typeID: EM_CORE, ownerID: charID, locationID, flagID: 4, quantity });
      return { success: true, quantity };
    },
  };
  return {
    research,
    hangar,
    calls,
    setNow: (value) => { nowMs = value; },
  };
}

function setup({ wallets = { [SCIENTIST]: 100000, [ROOKIE]: 1e6 }, keeps = {} } = {}) {
  const raw = fakeRaw({ wallets });
  const repo = memRepo();
  const corpHangar = [];
  const worker = createResearch({
    research: raw.research,
    agents: {
      listResearchAgents: () => [FAR, PICKY, NEAR],
      getAgentByID: (id) => [FAR, PICKY, NEAR].find((agent) => agent.agentID === id) || null,
    },
    jumps: (from, to) => ({ 30000140: 2, 30000150: 7, 30000139: 1 }[to]),
    readMembers: () => [
      { memberID: ROOKIE, career: "industrialist", skills: { 3402: 4 } },
      { memberID: SCIENTIST, career: "industrialist", skills: { 3402: 5, [EM]: 1 } },
      { memberID: 2129000107, career: "miner", skills: { 3402: 5 } },
    ],
    walletBalance: (id) => wallets[id] || 0,
    hqOf: () => HQ,
    industryFlag: () => 115,
    memberStacks: (memberID, stationID) => raw.hangar.filter((item) => item.ownerID === memberID && item.locationID === stationID),
    transferItem: ({ itemID, ownerID, locationID, flagID, quantity, key }) => {
      raw.calls.transfers.push(key);
      const index = raw.hangar.findIndex((item) => item.itemID === itemID);
      if (index < 0) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      const item = raw.hangar[index];
      if (quantity < item.quantity) item.quantity -= quantity; // raw splits the stack
      else raw.hangar.splice(index, 1);
      corpHangar.push({ ...item, ownerID, locationID, flagID, quantity });
      return { success: true };
    },
    sell: async (request) => { raw.calls.sold.push([request.typeID, request.quantity]); return 0; },
    listIndustryStacks: () => corpHangar,
    inventionKeeps: () => keeps,
    typeName: (id) => ({ [EM]: "Electromagnetic Physics", [EM_CORE]: "Datacore - Electromagnetic Physics" }[id] || `type ${id}`),
    agentName: (agent) => `agent ${agent.agentID}`,
    repo,
    table: "t",
  });
  return { raw, wallets, worker, corpHangar, repo };
}

test("an industrialist with Science V starts research with the nearest agent that accepts it", async () => {
  const { raw, worker } = setup();
  await worker.tick(CORP);
  assert.deepEqual(raw.calls.started, [[SCIENTIST, NEAR.agentID, EM]],
    "Science IV is not enough; the level 4 agent refuses; the field with a datacore");
  await worker.tick(CORP);
  assert.equal(raw.calls.started.length, 1, "one project");
  assert.deepEqual(raw.calls.bought, [], "no points yet");
});

test("100 points buy a datacore at the HQ, it goes into Industry and the trader is asked to sell it", async () => {
  const { raw, wallets, worker, corpHangar } = setup();
  await worker.tick(CORP);
  raw.setNow(5 * 86_400_000); // 216 points
  await worker.tick(CORP);
  assert.deepEqual(raw.calls.bought, [[SCIENTIST, NEAR.agentID, 2, HQ.stationID]]);
  assert.equal(wallets[SCIENTIST], 80000, "10,000 ISK each from the member's wallet");
  assert.deepEqual(corpHangar.map((item) => [item.typeID, item.ownerID, item.locationID, item.flagID, item.quantity]),
    [[EM_CORE, CORP, 264, 115, 2]]);
  assert.deepEqual(raw.calls.sold, [[EM_CORE, 2]]);
  // Nothing more to buy or hand in.
  await worker.tick(CORP);
  assert.equal(raw.calls.bought.length, 1);
  assert.equal(raw.calls.transfers.length, 1);
  assert.deepEqual(worker.describe(CORP, [SCIENTIST]).projects, [
    { memberID: SCIENTIST, field: "Electromagnetic Physics", agent: "agent 3014204", points: 16 },
  ]);
  assert.deepEqual(worker.describe(CORP).recent.map((line) => line.what), ["handed in", "started"]);
});

test("datacores the member already had stay its own; only bought ones are handed in", async () => {
  const { raw, worker, corpHangar } = setup();
  raw.hangar.push({ itemID: 900, typeID: EM_CORE, ownerID: SCIENTIST, locationID: HQ.stationID, flagID: 4, quantity: 2 });
  await worker.tick(CORP);
  assert.deepEqual(raw.calls.transfers, [], "nothing bought yet");
  raw.setNow(3 * 86_400_000); // 129.6 points: one datacore
  await worker.tick(CORP);
  assert.deepEqual(corpHangar.map((item) => item.quantity), [1]);
  assert.equal(raw.hangar.reduce((sum, item) => sum + item.quantity, 0), 2, "the member keeps the two it had");
  await worker.tick(CORP);
  assert.equal(raw.calls.transfers.length, 1);
});

test("the member's wallet limits what it buys", async () => {
  const { raw, worker } = setup({ wallets: { [SCIENTIST]: 15000 } });
  await worker.tick(CORP);
  raw.setNow(10 * 86_400_000); // 432 points
  await worker.tick(CORP);
  assert.deepEqual(raw.calls.bought.map((call) => call[2]), [1]);
});

test("datacores the corp's invention plans use stay in Industry; only the rest is sold", async () => {
  const kept = setup({ keeps: { [EM_CORE]: 5 } });
  await kept.worker.tick(CORP);
  kept.raw.setNow(5 * 86_400_000);
  await kept.worker.tick(CORP);
  assert.deepEqual(kept.corpHangar.map((item) => item.quantity), [2]);
  assert.deepEqual(kept.raw.calls.sold, [], "2 in Industry, 5 wanted: none sold");
  const partly = setup({ keeps: { [EM_CORE]: 1 } });
  await partly.worker.tick(CORP);
  partly.raw.setNow(5 * 86_400_000);
  await partly.worker.tick(CORP);
  assert.deepEqual(partly.raw.calls.sold, [[EM_CORE, 1]]);
});
