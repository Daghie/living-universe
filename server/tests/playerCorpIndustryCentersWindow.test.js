"use strict";

require("./helpers/testEnv")();

// Operation centers step 11c: the job lines name the station away from the HQ, and each center
// counts the work done there (planningRuntime summarizeBoard / addCenterWork, jobBoardView).

const test = require("node:test");
const assert = require("node:assert/strict");

const { addCenterWork, summarizeBoard } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { describeJobBoard } = require("../src/_secondary/playerCorporations/jobs/jobBoardView");

const HQ = 60000001;
const FAR = 60000002;
const names = { [HQ]: "Home", [FAR]: "Far Base" };
const awayName = (stationID) => (Number(stationID) > 0 && Number(stationID) !== HQ ? names[stationID] : null);
const typeName = () => "Plate";

function job(key, status, stationID) {
  return { key, nodeKey: "1/0", goalID: 1, goalName: "Goal", source: "project", kind: "manufacture", typeID: 5, runs: 1, status, ...(stationID ? { stationID } : {}) };
}

const board = {
  jobs: [job("a", "ready", HQ), job("b", "ready", FAR), job("c", "waiting"), job("d", "ready", FAR)],
  claimed: [{ key: "e", nodeKey: "1/1", kind: "manufacture", typeID: 5, runs: 1, memberID: 3, stationID: FAR }],
};

test("job lines carry the station only away from the HQ", () => {
  const view = summarizeBoard(board, typeName, () => "Ann", awayName);
  assert.equal(view.lines[0].station, "Far Base");
  assert.equal(view.lines[0].member, "Ann");
  const open = view.lines.slice(1);
  assert.deepEqual(open.map((line) => line.station), [undefined, "Far Base", "Far Base", undefined]);
  assert.ok(!("station" in open[0]));
  // Without the helper (no hubs) nothing carries one.
  assert.ok(summarizeBoard(board, typeName).lines.every((line) => !("station" in line)));
  const paged = describeJobBoard({ board, typeName, awayName });
  const lines = paged.groups.flatMap((group) => group.lines);
  assert.deepEqual(lines.map((line) => line.station), [undefined, "Far Base", "Far Base", undefined, "Far Base"]);
  assert.ok(describeJobBoard({ board, typeName }).groups.every((group) => group.lines.every((line) => !("station" in line))));
});

test("centers carry work counts from the board and the claims", () => {
  const centers = { list: [
    { key: "hq", stationID: HQ, isHQ: true, roles: ["manufacturing"] },
    { key: String(FAR), stationID: FAR, isHQ: false, roles: ["research", "trade"] },
    { key: "9", stationID: 9, isHQ: false, roles: [] },
  ] };
  const claims = [
    { key: "x", kind: "manufacture", stage: "installed", stationID: FAR },
    { key: "y", kind: "research-me", stage: "installed", stationID: FAR },
    { key: "z", kind: "copy", stage: "installed" },
    { key: "w", kind: "manufacture", stage: "claimed", stationID: FAR },
  ];
  addCenterWork(centers, board, claims, HQ);
  assert.deepEqual(centers.list[0].work, { batches: 2, building: 0, researching: 1, selling: 0 });
  assert.deepEqual(centers.list[1].work, { batches: 3, building: 1, researching: 1, selling: 1 });
  assert.deepEqual(centers.list[2].work, { batches: 0, building: 0, researching: 0, selling: 0 });
  addCenterWork(null, board, claims, HQ);
});
