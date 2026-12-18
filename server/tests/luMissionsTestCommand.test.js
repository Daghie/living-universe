"use strict";

// TEST lever slash /lumission: refuses unless EVEJS_TEST_LU_MISSION_SHORTAGE is set; with it, drives one
// LU mission offer -> accept -> deliver -> complete for the calling pilot.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestCommand } = require("../src/_secondary/luMissions/testCommand");

function fakes() {
  const calls = [];
  let record = null;
  let balance = 0;
  const runtime = {
    AGENT_DIALOGUE_ACTION_TOKEN_REQUEST: "request", AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT: "accept",
    doAgentAction: (characterID, agentID, token, options = {}) => {
      calls.push(`${token}:${characterID}:${agentID}`);
      if (token === "request") record = { contentID: 910100001, runtimeStatus: "offered", objectiveMode: "fetch",
        cargo: { typeID: 34, quantity: 500 }, rewards: { isk: 2875, bonusIsk: 288, loyaltyPoints: 50 },
        dropoffLocation: { locationID: 60000004 } };
      // stock: a remote Accept of a cargo mission (courier/supply) returns the offer again, nothing changes
      if (token === "accept" && options.session && options.session.stationid === 60000004) record.runtimeStatus = "accepted";
    },
    getMissionRecord: () => record,
    completeMission: async () => { balance += 3163; record = null; return { success: true }; },
  };
  const granted = [];
  return {
    calls, granted, setBalance: (value) => { balance = value; },
    deps: {
      runtime,
      agents: { getAgentByID: (id) => (id === 3008416 ? { agentID: id, stationID: 60000004 } : null) },
      missionAuthority: { isLuExternalMissionID: (id) => id >= 910000000 && id <= 910999999 },
      itemStore: { ITEM_FLAGS: { HANGAR: 4 }, grantItemsToOwnerLocation: (...args) => { granted.push(args); return { success: true }; } },
      characters: { getCharacterRecord: () => ({ balance }) },
    },
  };
}

const session = { characterID: 7 };

test("refuses and touches nothing while the test lever is unset", async () => {
  const f = fakes();
  const command = createTestCommand({ ...f.deps, isLeverOn: () => false });
  assert.match(await command.run(session, "offer 3008416"), /test command/);
  assert.deepEqual(f.calls, []);
});

test("with the lever: offer, accept, deliver, complete for the calling pilot", async () => {
  const f = fakes();
  const command = createTestCommand({ ...f.deps, isLeverOn: () => true });
  assert.match(await command.run(session, "offer 3008416"), /content=910100001 status=offered .*cargo=500 x type 34/);
  assert.match(await command.run(session, "deliver 3008416"), /only an accepted LU mission/);
  assert.match(await command.run(session, "accept 3008416"), /status=accepted/);
  assert.match(await command.run(session, "deliver 3008416"), /500 x type 34 placed in your hangar at 60000004/);
  assert.deepEqual(f.granted.map((g) => [g[0], g[1], g[3][0].quantity]), [[7, 60000004, 500]]);
  assert.match(await command.run(session, "complete 3008416"), /done, reward=2875 bonus=288 lp=50, wallet \+3163 ISK/);
  assert.deepEqual(f.calls, ["request:7:3008416", "accept:7:3008416"]);
  assert.match(await command.run(session, "offer 1"), /Usage/);
});

test("accept stands in for the pilot at the agent: a session docked elsewhere still accepts a cargo mission", async () => {
  const f = fakes();
  const command = createTestCommand({ ...f.deps, isLeverOn: () => true });
  await command.run({ characterID: 7, stationid: 60003760 }, "offer 3008416");
  assert.match(await command.run({ characterID: 7, stationid: 60003760 }, "accept 3008416"), /status=accepted/);
});

test("complete waits for a wallet credit that lands after completion returns (live kit: 'wallet +0')", async () => {
  const f = fakes();
  f.deps.runtime.completeMission = async () => { setTimeout(() => { f.setBalance(107525); }, 150); return { success: true }; };
  const command = createTestCommand({ ...f.deps, isLeverOn: () => true });
  await command.run(session, "offer 3008416");
  assert.match(await command.run(session, "complete 3008416"), /wallet \+107525 ISK/);
});

test("the lever goes through testOnlyEnv: honoured in a source checkout, refused with a WARN in an install", () => {
  const testLever = require("../src/_secondary/luMissions/testLever");
  const warnings = [];
  const env = { EVEJS_TEST_LU_MISSION_SHORTAGE: "3008416:34:500" };
  const warn = (line) => warnings.push(line);
  assert.equal(testLever.readLever({ env: {}, exists: () => true, warn }), null, "unset");
  assert.equal(testLever.readLever({ env, exists: () => false, warn }), null, "player install: refused");
  assert.match(warnings.at(-1), /refused: test-only/);
  assert.deepEqual(testLever.readLever({ env, exists: () => true, warn }), { agentID: 3008416, typeID: 34, quantity: 500 });
  assert.equal(testLever.readLever({ env: { EVEJS_TEST_LU_MISSION_SHORTAGE: "3008416:34" }, exists: () => true, warn }), null, "malformed");
});
