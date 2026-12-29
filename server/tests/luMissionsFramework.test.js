"use strict";

// b26 P2: the LU missions framework on the two stock seams (offer provider, lifecycle listener).
// Design: internal-docs/reviewers/missions/DESIGN-b26-missions-P2-P3-20261117.md section 2.

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") &&
    reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agent/mission reference tables absent",
};

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");
const random = require("../src/common/random");
const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
const shells = require("../src/_secondary/luMissions/shells");

const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
const TRITANIUM = 34;
const SHELL_ID = shells.SHELL_IDS.SHORTAGE_DELIVERY;
let nextCharacterID = 140000951;

function stockAgents() {
  return agentAuthority.listAgentsAsBuilt().filter((agent) =>
    agent.missionKind === "courier" && agent.level === 1 && agent.isInSpace !== true &&
    agent.stationID > 0 && agent.agentID < 3990000);
}

function newCharacter(agent) {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `LU missions ${characterID}`, corporationID: 1000009,
    homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
    solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

// Stock 261223.2 draws a Distribution offer at random. The draw is the same in every request here, so another stock
// mission can only come from a pool or a pick that LU changed.
function request(characterID, agentID) {
  const restore = random.overrideRandomSource(() => 0.5);
  try {
    runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  } finally {
    restore();
  }
  return runtime.getMissionRecord(characterID, agentID);
}

// A generator that claims one agent and offers 500 Tritanium for 10,000 ISK + 1,000 bonus.
function fakeGenerator(agentID, { answer = "offer", events = [] } = {}) {
  return {
    kind: "test",
    shells: [shells.SHORTAGE_DELIVERY_SHELL],
    claims: (agent) => agent.agentID === agentID,
    offer: () => {
      if (answer === "throw") throw new Error("generator fault");
      if (answer === "null") return null;
      if (answer === "unavailable") return "unavailable";
      return shells.fillTradeShell(shells.SHORTAGE_DELIVERY_SHELL,
        { typeID: TRITANIUM, quantity: 500, iskReward: 10000, bonusIsk: 1000 });
    },
    onEvent: (event) => {
      if (answer === "throw-events") throw new Error("listener fault");
      events.push(event);
    },
  };
}

function withFramework(generator, body) {
  const framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority });
  framework.addGenerator(generator);
  framework.install();
  return Promise.resolve().then(() => body(framework)).finally(() => framework.uninstall());
}

test("P2-1 offer seam: a claimed agent offers the generated LU mission (fetch, cargo, ISK from the generator)", needsReference, async () => {
  const [agent] = stockAgents();
  await withFramework(fakeGenerator(agent.agentID), () => {
    const record = request(newCharacter(agent), agent.agentID);
    assert.equal(record.contentID, SHELL_ID);
    assert.equal(record.objectiveMode, "fetch");
    assert.deepEqual([record.cargo.typeID, record.cargo.quantity], [TRITANIUM, 500]);
    assert.equal(record.dropoffLocation.locationID, agent.stationID, "deliver to the agent's own station");
    assert.deepEqual([record.rewards.isk, record.rewards.bonusIsk], [10000, 1000]);
    assert.equal(record.missionTitle, "LU - Freelance job: Station Supply Shortage");
  });
});

test("P2-2 offer seam: provider null leaves the stock pick unchanged; unavailable offers nothing", needsReference, async () => {
  const [agent] = stockAgents();
  const stockContentID = request(newCharacter(agent), agent.agentID).contentID;
  assert.ok(!missionAuthority.isLuExternalMissionID(stockContentID));
  await withFramework(fakeGenerator(agent.agentID, { answer: "null" }), () => {
    assert.equal(request(newCharacter(agent), agent.agentID).contentID, stockContentID);
  });
  await withFramework(fakeGenerator(agent.agentID, { answer: "unavailable" }), () => {
    assert.equal(request(newCharacter(agent), agent.agentID), null);
  });
  await withFramework(fakeGenerator(agent.agentID, { answer: "throw" }), (framework) => {
    assert.equal(request(newCharacter(agent), agent.agentID).contentID, stockContentID, "a generator fault falls back to stock");
    assert.equal(framework.stats().offerFaults, 1);
  });
});

test("P2-3 an unclaimed agent is untouched while the framework is installed", needsReference, async () => {
  const [agent, other] = stockAgents();
  const stockContentID = request(newCharacter(other), other.agentID).contentID;
  await withFramework(fakeGenerator(agent.agentID), () => {
    assert.equal(request(newCharacter(other), other.agentID).contentID, stockContentID);
  });
});

test("P2-4 listener seam: offered, accepted and completed reach the generator with no session online; the delivery pays once", needsReference, async () => {
  const [agent] = stockAgents();
  const events = [];
  await withFramework(fakeGenerator(agent.agentID, { events }), async () => {
    const characterID = newCharacter(agent);
    request(characterID, agent.agentID);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID).runtimeStatus, "accepted");
    const early = await runtime.completeMission(characterID, agent);
    assert.equal(early.success, false, "nothing delivered: not complete");
    assert.equal(itemStore.grantItemsToOwnerLocation(characterID, agent.stationID, HANGAR,
      [{ itemType: TRITANIUM, quantity: 500 }]).success, true);
    const before = Number(character.getCharacterRecord(characterID).balance || 0);
    const done = await runtime.completeMission(characterID, agent);
    assert.equal(done.success, true, JSON.stringify(done));
    assert.equal(Number(character.getCharacterRecord(characterID).balance || 0) - before, 11000);
    assert.equal(itemStore.listContainerItems(characterID, agent.stationID, HANGAR)
      .filter((item) => Number(item.typeID) === TRITANIUM).length, 0, "the delivery is consumed");
    // Lifecycle order; stock also sends "modified" when the objective state changes.
    assert.deepEqual(events.filter((row) => row.characterID === characterID && row.event !== runtime.AGENT_MISSION_MODIFIED)
      .map((row) => row.event),
      [runtime.AGENT_MISSION_OFFERED, runtime.AGENT_MISSION_ACCEPTED, runtime.AGENT_MISSION_COMPLETED]);
  });
});

test("P2-5 a listener fault never breaks the stock mission", needsReference, async () => {
  const [agent] = stockAgents();
  await withFramework(fakeGenerator(agent.agentID, { answer: "throw-events" }), (framework) => {
    const characterID = newCharacter(agent);
    request(characterID, agent.agentID);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID).runtimeStatus, "accepted");
    assert.ok(framework.stats().eventFaults >= 2);
  });
});

test("P2-6 uninstall removes both hooks and the shells; shells of another LU source survive", needsReference, async () => {
  const [agent] = stockAgents();
  const stockContentID = request(newCharacter(agent), agent.agentID).contentID;
  const other = { ...shells.SHORTAGE_DELIVERY_SHELL, missionID: 910100999 };
  missionAuthority.registerExternalMissions([other], {}, "test-other");
  try {
    await withFramework(fakeGenerator(agent.agentID), () => {
      assert.ok(missionAuthority.getMissionByID(SHELL_ID));
      assert.ok(missionAuthority.getMissionByID(910100999), "a second source keeps its record");
    });
    assert.equal(missionAuthority.getMissionByID(SHELL_ID), null);
    assert.ok(missionAuthority.getMissionByID(910100999));
    assert.equal(request(newCharacter(agent), agent.agentID).contentID, stockContentID);
  } finally {
    missionAuthority.registerExternalMissions([], {}, "test-other");
  }
});

test("P2-7 the service: switch off installs nothing; on installs the framework, off again removes it", needsReference, () => {
  const config = require("../src/config");
  const service = require("../src/_secondary/luMissions/server");
  const luMissions = require("../src/_secondary/luMissions");
  const saved = config.luMissionsFrameworkEnabled;
  const calls = [];
  const original = runtime.setExternalMissionHooks;
  runtime.setExternalMissionHooks = (hooks) => { calls.push(Object.keys(hooks || {}).sort().join(",")); original(hooks); };
  try {
    config.luMissionsFrameworkEnabled = false;
    assert.equal(service.enabled, false, "default off");
    assert.equal(service.exec(), null);
    assert.equal(luMissions.shared(), null);
    assert.deepEqual(calls, [], "off: the stock seams are never touched");
    config.luMissionsFrameworkEnabled = true;
    const framework = service.exec();
    assert.ok(framework && luMissions.shared() === framework);
    assert.deepEqual(calls, ["listener,offerProvider"]);
    assert.equal(framework.stats().installed, true);
    service.stop();
    assert.equal(luMissions.shared(), null);
    assert.deepEqual(calls, ["listener,offerProvider", ""]);
  } finally {
    runtime.setExternalMissionHooks = original;
    config.luMissionsFrameworkEnabled = saved;
    service.stop();
  }
});
