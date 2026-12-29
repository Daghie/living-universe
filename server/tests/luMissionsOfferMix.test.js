"use strict";

// Owner, 23 Dec 18:25 (points 3 + 6): a regular agent offers EveJS's own missions and LU's in ONE random mix, 50:50 by
// default, and gives nothing again that it gave this pilot lately, whichever side it came from and also after a server
// restart. Agents with a fixed order (career, epic arc, COSMOS, storyline, research, own list) keep EveJS's order.
// Offers are asked the way a player asks. "Restart" = new LU generators: everything else is read from the save.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false : reference.reason || "agent or mission reference table absent",
};

const config = require("../src/config");
const random = require("../src/common/random");
const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const seam = require("../src/_secondary/luMissions/stockSeam");
const picker = require("../src/_secondary/luMissions/picker");
const shells = require("../src/_secondary/luMissions/shells");
const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
const { getPart } = require("../src/config/securityMissionChains");

const WINDOW = 8;
const SOURCE = "test-offer-mix";
const LU_IDS = Array.from({ length: 12 }, (_, index) => 910100900 + index);

config.missionDeclinePenaltyEnabled = false; // hundreds of declines: standing stays out of the way

test.before(() => {
  if (needsReference.skip) return;
  const registered = missionAuthority.registerExternalMissions(
    LU_IDS.map((missionID) => ({ ...shells.SHORTAGE_DELIVERY_SHELL, missionID })), {}, SOURCE);
  assert.deepEqual(registered.refused, []);
});
test.after(() => missionAuthority.registerExternalMissions([], {}, SOURCE));

const isLu = (missionID) => LU_IDS.includes(missionID);
const luOffer = (missionID) => shells.fillTradeShell({ ...shells.SHORTAGE_DELIVERY_SHELL, missionID },
  { typeID: 34, quantity: 500, iskReward: 10000, bonusIsk: 1000 });

// An LU generator as the real ones: its own memory (picker.createOfferMemory), filled from the save after a restart.
function luGenerator(ids = LU_IDS) {
  const memory = picker.createOfferMemory({ keep: WINDOW });
  return {
    kind: "test", shells: [], claims: () => true,
    offer(agent, characterID, _nowMs, past) {
      const { n, recent } = memory.next(characterID, agent.agentID, past, (id) => (ids.includes(id) ? id : null));
      const missionID = picker.pickFromMenuAvoiding({ menu: ids, characterID, agentID: agent.agentID, day: 1, n, recent });
      memory.record(characterID, agent.agentID, missionID);
      return luOffer(missionID);
    },
  };
}
// An LU generator without a memory: supply missions, always the same one.
const onlyOne = (missionID) => ({ kind: `one-${missionID}`, shells: [], claims: () => true, offer: () => luOffer(missionID) });

let framework = null;
function start(...generators) {
  if (framework) framework.uninstall();
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  for (const generator of generators) framework.addGenerator(generator);
  framework.install();
}

function mixed({ seed = "mix", share = 50 }, body) {
  const before = config.luMissionsOfferSharePercent;
  const restore = random.overrideRandomSource(random.createRng(seed));
  config.luMissionsOfferSharePercent = share;
  try {
    return body();
  } finally {
    restore();
    config.luMissionsOfferSharePercent = before;
    if (framework) framework.uninstall();
    framework = null;
  }
}

function agentOf(missionKind, atLeast) {
  const agent = agentAuthority.listAgentsAsBuilt().find((row) => row.agentTypeID === 2 && row.missionKind === missionKind &&
    row.level === 1 && row.isInSpace !== true && row.stationID > 0 && row.agentID < 3990000 &&
    missionAuthority.listSelectableMissionIDsForAgent(row).length >= atLeast);
  assert.ok(agent, `a level 1 ${missionKind} agent with ${atLeast} missions of EveJS`);
  return agent;
}

let nextCharacterID = 140005101;
function newPilot(agent) {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Offer mix ${characterID}`, corporationID: 1000009,
    homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
    solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function offers(agent, count, { characterID = newPilot(agent), before = () => {} } = {}) {
  const list = [];
  for (let index = 0; index < count; index += 1) {
    before(index);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    const record = runtime.getMissionRecord(characterID, agent.agentID);
    assert.ok(record, `offer ${index}: the agent has a mission`);
    list.push(Number(record.contentID));
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_DECLINE);
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null, `offer ${index}: declined`);
  }
  return list;
}

function assertNoQuickRepeat(list, label = "", last = WINDOW) {
  list.forEach((id, index) => assert.ok(!list.slice(Math.max(0, index - last), index).includes(id),
    `${label} offer ${index}: ${id} is one of the last ${last} (${list.slice(Math.max(0, index - last), index)})`));
}

test("M1 200 offers of one agent, restarts in between: both kinds, 40-60 percent LU, nothing of the last 8 again", needsReference, () => {
  const agent = agentOf("courier", 20);
  mixed({ seed: "m1" }, () => {
    const list = offers(agent, 200, { before: (index) => { if (index % 25 === 0) start(luGenerator()); } });
    const lu = list.filter(isLu).length;
    assert.ok(lu >= 80 && lu <= 120, `${lu} of 200 are LU's`);
    assertNoQuickRepeat(list, "mix");
    // Each side for itself too: the last 8 of EveJS's own missions stay away, however many LU ones came between.
    assertNoQuickRepeat(list.filter((id) => !isLu(id)), "EveJS");
    const sides = list.map(isLu).join(" ");
    assert.ok(sides.includes("true true") && sides.includes("false false"), "drawn at random, not in turns");
  });
});

test("M2 two pilots at one agent get a different order", needsReference, () => {
  const agent = agentOf("courier", 20);
  mixed({ seed: "m2" }, () => {
    start(luGenerator());
    assert.notDeepEqual(offers(agent, 12), offers(agent, 12));
  });
});

test("M3 LU has nothing: EveJS offers every time, without quick repeats", needsReference, () => {
  const agent = agentOf("courier", 20);
  mixed({ seed: "m3" }, () => {
    start({ kind: "empty", shells: [], claims: () => true, offer: () => null });
    const list = offers(agent, 40);
    assert.deepEqual(list.filter(isLu), []);
    assertNoQuickRepeat(list);
  });
});

test("M4 EveJS has nothing for this agent: LU offers every time", needsReference, (t) => {
  const agent = agentOf("courier", 20);
  const control = mixed({ seed: "m4" }, () => { start(luGenerator()); return offers(agent, 30); });
  assert.ok(control.some((id) => !isLu(id)), "control: with this seed EveJS gets turns");
  t.mock.method(missionAuthority, "listSelectableMissionIDsForAgent", () => []);
  const list = mixed({ seed: "m4" }, () => { start(luGenerator()); return offers(agent, 30); });
  assert.deepEqual(list.filter((id) => !isLu(id)), []);
});

test("M5 share 0 = EveJS's missions only, share 100 = LU every time", needsReference, () => {
  const agent = agentOf("courier", 20);
  const none = mixed({ seed: "m5", share: 0 }, () => { start(luGenerator()); return offers(agent, 30); });
  assert.deepEqual(none.filter(isLu), []);
  assertNoQuickRepeat(none);
  const all = mixed({ seed: "m5", share: 100 }, () => { start(luGenerator()); return offers(agent, 30); });
  assert.deepEqual(all.filter((id) => !isLu(id)), []);
});

test("M6 an LU generator that knows one mission only does not repeat it: another generator, then EveJS, steps in", needsReference, () => {
  const agent = agentOf("courier", 20);
  mixed({ seed: "m6" }, () => {
    start(onlyOne(LU_IDS[0]));
    const alone = offers(agent, 60);
    assert.ok(alone.includes(LU_IDS[0]));
    assertNoQuickRepeat(alone, "one generator");
    start(onlyOne(LU_IDS[0]), luGenerator(LU_IDS.slice(1)));
    const two = offers(agent, 60);
    assertNoQuickRepeat(two, "two generators");
    assert.ok(two.filter((id) => isLu(id) && id !== LU_IDS[0]).length >= 10, "the second generator gets the turn");
  });
});

test("M7 a mining agent: at random, no quick repeats, never a later part of a chain, another order for another pilot", needsReference, (t) => {
  // The list is handed in, as in M8: EveJS's mining missions come from a content pack that a test run does not install.
  // The chain parts are the real rows of EveJS's chain table, so its own getPart reads them.
  const agent = { ...agentOf("mining", 0) };
  const chain = Object.values(require("../src/config/securityMissionChains.json").missionsByID)
    .filter((row) => row.contentTemplate === "agent.missionTemplatizedContent_BasicMiningMission");
  const rows = new Map([13509, 13518].map((id) => chain.find((row) => row.missionID === id)).map((row) => [row.missionID, {
    ...row, killMission: { dungeonID: row.dungeonID }, localizedName: { text: row.title },
  }]));
  t.mock.method(missionAuthority, "getMissionByID", (id) => rows.get(Number(id)) || null);
  const laterPart = (id) => getPart(missionAuthority.getMissionByID(id))?.part > 1;
  assert.deepEqual([...rows.keys()].filter(laterPart), [13509, 13518], "control: both are later parts");
  const pool = [13509, 13518, 1, 2, 3, 4, 5, 6];
  const draws = (count) => {
    const state = { history: [], lastOfferedMissionIDByAgentID: {} };
    return Array.from({ length: count }, () => {
      const open = seam.openStockMissions(agent, state)(pool);
      assert.equal(open.length, 1, "one mission is drawn here: stock would go through the list in order");
      state.history.unshift({ agentID: agent.agentID, contentID: open[0] });
      state.lastOfferedMissionIDByAgentID[agent.agentID] = open[0];
      return open[0];
    });
  };
  mixed({ seed: "m7" }, () => {
    const list = draws(60);
    assertNoQuickRepeat(list, "mining", 3); // 6 first parts: the last 3 stay away
    assert.deepEqual(list.filter(laterPart), []);
    assert.notDeepEqual(draws(12), list.slice(0, 12));
  });
});

test("M8 the list EveJS draws from: at most half stays away, the newest first; the save alone decides", needsReference, () => {
  const agent = { ...agentOf("courier", 20) };
  const row = (contentID, agentID = agent.agentID) => ({ agentID, contentID, runtimeStatus: "completed" });
  const left = (pool, history, lastMissionID) => {
    const open = seam.openStockMissions(agent,
      { history, lastOfferedMissionIDByAgentID: { [agent.agentID]: lastMissionID } })(pool);
    return pool.filter((id) => !open.includes(id));
  };
  const pool = Array.from({ length: 20 }, (_, index) => index + 1);
  const newestFirst = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((id) => row(id));
  assert.deepEqual(left(pool, newestFirst, 10), [3, 4, 5, 6, 7, 8, 9, 10], "the last 8");
  assert.deepEqual(left([1, 2, 3, 4], newestFirst.slice(7), 3), [2, 3], "a pool of 4: the newest 2");
  assert.deepEqual(left([1, 2], newestFirst.slice(8), 2), [2], "a pool of 2: the last one");
  assert.deepEqual(left([5], [row(5)], 5), [], "a pool of 1: again, never nothing");
  assert.deepEqual(left(pool, [row(7, 1)], undefined), [], "another agent's missions do not count");
  assert.deepEqual(left(pool, Array.from({ length: 128 }, () => row(1, 9)), 7), [7], "the row is gone, the last ID still counts");
  assert.deepEqual(left(pool, [row(910100900), row(4)], 910100900), [4], "LU missions in between do not use up the memory");
  assert.deepEqual(left(pool, undefined, undefined), [], "a save without the fields");
});

test("M9 agents with a fixed order keep EveJS's pick: no filter, no draw", needsReference, () => {
  const agents = agentAuthority.listAgentsAsBuilt();
  for (const agentTypeID of [12, 10, 8, 6, 7, 4]) {
    const agent = agents.find((row) => row.agentTypeID === agentTypeID);
    assert.ok(agent, `an agent of type ${agentTypeID}`);
    assert.equal(seam.openStockMissions(agent, { history: [] }), null, `type ${agentTypeID}`);
  }
  for (const agentTypeID of [2, 5, 9]) {
    assert.equal(typeof seam.openStockMissions(agents.find((row) => row.agentTypeID === agentTypeID), { history: [] }), "function",
      `type ${agentTypeID}`);
  }
});

test("M10 two numbers with one title count as one mission: not back to back, and one title alone is still offered", needsReference, (t) => {
  const agent = { ...agentOf("courier", 20) };
  const titles = new Map([[1, "A"], [2, "A"], [3, "B"], [4, "C"], [5, "D"], [6, "E"], [7, "A"]]);
  t.mock.method(missionAuthority, "getMissionByID",
    (id) => (titles.has(Number(id)) ? { missionID: Number(id), localizedName: { text: titles.get(Number(id)) } } : null));
  const open = (pool, given) => seam.openStockMissions(agent, {
    history: given.map((contentID) => ({ agentID: agent.agentID, contentID })),
    lastOfferedMissionIDByAgentID: { [agent.agentID]: given[0] },
  })(pool);
  assert.deepEqual(open([1, 2, 3, 4], [1]), [3, 4], "the other number of the same title stays away too");
  assert.deepEqual(open([1, 2, 3, 4, 5, 6], [2, 1, 3]), [4, 5, 6], "the newest 2 TITLES, not the newest 2 numbers");
  assert.deepEqual(open([1, 2, 7], [1]), [1, 2, 7], "a pool with one title: again, never nothing");
});

test("M11 a security agent mixes too: both kinds at share 50, 40-60 percent LU", needsReference, () => {
  // Red when the mix leaves security agents out (no LU offer there), or EveJS's missions never come.
  // 8 is the largest pool there is (LU decision, 24 Dec): the 1093 level 1 security agents have 3 to 8 missions of EveJS,
  // median 5, the same on 1.0.2.
  const agent = agentOf("encounter", 8);
  assert.ok(missionAuthority.isOrdinarySecurityAgent(agent), "control: an ordinary Security agent");
  mixed({ seed: "m11" }, () => {
    start(luGenerator());
    const list = offers(agent, 200);
    const lu = list.filter(isLu).length;
    assert.ok(lu >= 80 && lu <= 120, `${lu} of 200 are LU's`);
  });
});

test("M12 a security agent with only 3 missions of EveJS: still 40-60 percent LU, never the same twice in a row", needsReference, () => {
  // Red when the small pool pushes the share away from 50, or one of the 3 comes back at once.
  const agent = agentAuthority.listAgentsAsBuilt().find((row) => row.agentTypeID === 2 && row.missionKind === "encounter" &&
    row.level === 1 && row.isInSpace !== true && row.stationID > 0 && row.agentID < 3990000 &&
    missionAuthority.listSelectableMissionIDsForAgent(row).length === 3);
  assert.ok(agent, "control: an agent with exactly 3");
  assert.ok(missionAuthority.isOrdinarySecurityAgent(agent), "control: an ordinary Security agent");
  mixed({ seed: "m12" }, () => {
    start(luGenerator());
    const list = offers(agent, 200);
    const lu = list.filter(isLu).length;
    const repeats = list.filter((missionID, index) => index > 0 && missionID === list[index - 1]).length;
    assert.ok(lu >= 80 && lu <= 120, `${lu} of 200 are LU's`);
    assert.equal(repeats, 0, `${repeats} of 199 offers repeat the one before`);
    assert.equal(new Set(list.filter((missionID) => !isLu(missionID))).size, 3, "all 3 of EveJS come");
  });
});
