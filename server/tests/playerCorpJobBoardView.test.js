"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { describeJobBoard, goalOfNodeKey } = require("../src/_secondary/playerCorporations/jobs/jobBoardView");
const { buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");
const { setActivePlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");

function job(goalID, goalName, source, name, status, extra = {}) {
  return { key: `${goalID}/0#${name}`, nodeKey: `${goalID}/0`, goalID, goalName, source, kind: "manufacture", typeID: 1, name, runs: 1, status, ...extra };
}

function sampleBoard() {
  const jobs = [
    job("ship:7", "Venture", "ship", "Venture", "ready"),
    job("ship:7", "Venture", "ship", "Miner I", "ready"),
    job("ship:7", "Venture", "ship", "Survey Scanner I", "waiting", { reason: "minerals short" }),
    job("ship:7", "Venture", "ship", "Mining Laser Upgrade I", "waiting"),
    job("ship:8", "Kryos", "ship", "Kryos", "waiting"),
    job(42, "Athanor for reactions", "project", "Structure Hangar Array", "waiting", { reason: "no blueprint" }),
    job("stock:648", "Spare Kryos", "stockpile", "Kryos", "ready"),
    job("ammo", "Ammo stock", "stockpile", "Scourge Light Missile", "ready"),
  ];
  for (let index = 0; index < 20; index += 1) jobs.push(job(42, "Athanor for reactions", "project", `Part ${index}`, "waiting"));
  const claimed = [
    { key: "42/3#0", nodeKey: "42/3", kind: "manufacture", typeID: 99, runs: 2, memberID: 5 },
    { key: "old/1#0", nodeKey: "gone/1", kind: "copy", typeID: 98, runs: 1, memberID: 6 },
  ];
  return { jobs, claimed };
}

const plans = {
  goals: [{ goalID: 42, name: "Athanor for reactions" }],
  shipOrders: [
    { goalID: "ship:7", memberName: "Anmon", typeName: "Venture" },
    { goalID: "ship:8", memberName: "Elsa", typeName: "Kryos" },
  ],
};
const typeName = (typeID) => ({ 99: "Structure Storage Bay", 98: "Rifter" })[typeID] || null;
const memberName = (memberID) => ({ 5: "Anmon", 6: "Elsa" })[memberID] || null;

test("the job board groups jobs by purpose: ships per member, goals, spare hulls, stockpile, taken", () => {
  const view = describeJobBoard({ board: sampleBoard(), plans, typeName, memberName, limit: 50 });
  assert.deepEqual(view.counts, { all: 30, ready: 4, waiting: 24, taken: 2 });
  assert.deepEqual(view.groups.map((group) => group.title), [
    "Ships for members", "Goal: Athanor for reactions", "Spare hulls", "Stockpile", "Taken",
  ]);
  const ships = view.groups[0].lines;
  assert.equal(ships.length, 2);
  assert.deepEqual(
    { name: ships[0].name, member: ships[0].member, jobs: ships[0].jobs, status: ships[0].status, kind: ships[0].kind },
    { name: "Venture + 3 modules", member: "Anmon", jobs: 4, status: "ready", kind: "ship" },
  );
  assert.equal(ships[0].parts[2].reason, "minerals short");
  assert.equal(ships[1].name, "Kryos");
  const goal = view.groups[1].lines;
  assert.equal(goal[goal.length - 1].status, "taken", "a claim sits under its goal when its node key names it");
  assert.equal(goal[goal.length - 1].member, "Anmon");
  assert.equal(goal[goal.length - 1].name, "Structure Storage Bay");
  assert.deepEqual(view.groups[4].lines, [{ key: "old/1#0", name: "Rifter blueprint, copying", runs: 1, status: "taken", member: "Elsa" }]);
  assert.equal(view.total, 2 + 22 + 1 + 1 + 1);
});

test("the job board pages 15 lines at a time and filters by status", () => {
  const first = describeJobBoard({ board: sampleBoard(), plans, typeName, memberName });
  assert.equal(first.limit, 15);
  assert.equal(first.offset, 0);
  assert.equal(first.groups.reduce((sum, group) => sum + group.lines.length, 0), 15);
  const second = describeJobBoard({ board: sampleBoard(), plans, typeName, memberName, offset: 15 });
  assert.equal(second.groups.reduce((sum, group) => sum + group.lines.length, 0), first.total - 15);
  assert.equal(second.groups[0].title, "Goal: Athanor for reactions", "a page starts with its group's title");
  const beyond = describeJobBoard({ board: sampleBoard(), plans, typeName, memberName, offset: 999 });
  assert.equal(beyond.offset, 15, "an offset past the end shows the last page");

  const ready = describeJobBoard({ board: sampleBoard(), plans, typeName, memberName, status: "ready" });
  assert.equal(ready.total, 3);
  assert.equal(ready.groups[0].lines[0].name, "Venture + 1 module", "a ship line counts only its matching parts");
  const taken = describeJobBoard({ board: sampleBoard(), plans, typeName, memberName, status: "taken" });
  assert.equal(taken.total, 2);
  const odd = describeJobBoard({ board: sampleBoard(), plans, typeName, memberName, status: "nonsense", limit: -4 });
  assert.equal(odd.counts.all, 30);
  assert.equal(odd.limit, 1);
  assert.deepEqual(describeJobBoard({ board: { jobs: [], claimed: [] } }).groups, []);
  const unset = describeJobBoard({ board: sampleBoard(), plans, typeName, memberName, limit: null, offset: null, status: null });
  assert.equal(unset.limit, 15, "a null limit (the bridge's missing payload) is the default page, not one line");
  assert.equal(unset.offset, 0);
  assert.equal(unset.counts.all, 30);
});

test("a claim's goal is the node key up to its first slash", () => {
  assert.equal(goalOfNodeKey("ship:7/0.2"), "ship:7");
  assert.equal(goalOfNodeKey("ammo"), "ammo");
  assert.equal(goalOfNodeKey(null), "");
});

test("calls.GetJobBoard reads the active planning and refuses cleanly", () => {
  const { calls } = buildCorpDependencies();
  setActivePlanning(null);
  assert.equal(calls.GetJobBoard({ corporationID: 1, payload: {} }).ok, false);
  const seen = [];
  setActivePlanning({
    describeJobBoard: (corporationID, options) => {
      seen.push([corporationID, options]);
      return corporationID === 1 ? { counts: {}, groups: [], total: 0 } : null;
    },
  });
  try {
    const reply = calls.GetJobBoard({ corporationID: 1, payload: { status: "ready", offset: 15, limit: 15 } });
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.data, { counts: {}, groups: [], total: 0 });
    assert.deepEqual(seen[0], [1, { status: "ready", offset: 15, limit: 15 }]);
    assert.match(calls.GetJobBoard({ corporationID: 2, payload: null }).message, /not built yet/);
  } finally {
    setActivePlanning(null);
  }
});
