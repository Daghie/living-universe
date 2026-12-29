"use strict";

// C25 (owner): an agent does not offer the same mission right after you did it, also not after a server restart.
// Rows R1-R11 of the C25 design. A "restart" is a NEW generator that only has what the save holds: the history
// rows (newest first), the last offered mission ID per agent and the mission sequence. Offers go through the real
// framework provider, so the third argument of the stock seam is part of what is tested.

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false : reference.reason || "agent or mission reference table absent",
};

const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
const { createCombatMissions, RECENT_KEEP, RECENT_BASES } = require("../src/_secondary/luMissions/combatMissions");
const { createCombatGlobalMissions, DESERTER_GROUPS, DESERTER_GROUP_BY_FACTION_ID } =
  require("../src/_secondary/luMissions/combatGlobalMissions");
const { createMiningMissions } = require("../src/_secondary/luMissions/miningMissions");
const { createStationCourier } = require("../src/_secondary/luMissions/stationCourier");
const courier = require("../src/_secondary/luMissions/courierJobs");
const { createFreightCourier } = require("../src/_secondary/luMissions/freightCourier");
const miningCatalog = require("../src/_secondary/luMissions/miningCatalog");

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const combatData = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat.json"), "utf8"));
const globalData = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global.json"), "utf8"));
const combatByID = new Map(combatData.missions.map((row) => [row.contentID, row]));
const globalByID = new Map(globalData.missions.map((row) => [row.contentID, row]));
const mining = miningCatalog.loadCatalog();

const NOW = 20410 * 86400000 + 5000;
const PILOT = 140000001;
const AGENT_ID = 201;
const ENTRY = { band: "highsec", level: 1, pirateKey: "guristas", droneShare: 0, factionID: 500001, solarSystemID: 1001 };
const agentRecord = { agentID: AGENT_ID, level: 1, missionKind: "encounter", isInSpace: false, solarSystemID: 1001,
  stationID: 60000001, factionID: 500001 };
const indexOf = (entry) => ({ get: () => ({ agentID: AGENT_ID, ...entry }) });

function providerOf(generator) {
  let hooks = null;
  const framework = createLuMissionFramework({
    missionRuntime: { setExternalMissionHooks: (value) => { hooks = value; } },
    missionAuthority: { registerExternalMissions: () => ({ accepted: [], refused: [] }) },
    registerShells: false, now: () => NOW,
  });
  framework.addGenerator(generator);
  framework.install();
  return (agent, past) => hooks.offerProvider(agent, PILOT, past);
}

const combat = () => createCombatMissions({ catalog: combatData, agentIndex: indexOf(ENTRY), isOrdinarySecurityAgent: () => true,
  securityOf: () => 0.9, clock: () => NOW,
  settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4 }) });
const global = () => createCombatGlobalMissions({ catalog: globalData, agentIndex: indexOf(ENTRY),
  isOrdinarySecurityAgent: () => true, clock: () => NOW,
  settings: () => ({ enabled: true, sharePercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4, menuSize: 16 }) });
const miner = (catalog = mining) => createMiningMissions({ catalog, agentIndex: indexOf({ kind: "mining", level: 1, band: "highsec" }),
  settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100 }), clock: () => NOW });
const station = () => createStationCourier({ agentIndex: indexOf({ kind: "courier", level: 1, band: "highsec" }),
  itemVolume: () => 0.5, settings: () => ({ enabled: true, sharePercent: 100 }), clock: () => NOW });
const jobs = (routes = null, level = 1) => courier.createCourierJobs({
  agentIndex: indexOf({ kind: "courier", level, band: "highsec", solarSystemID: 1 }), itemVolume: () => 0.5,
  settings: () => ({ sharePercent: 100 }), clock: () => NOW, routes });

// What the save holds: close() is what the stock runtime writes when an offer ends.
function save() {
  const state = { history: [], lastMissionID: undefined, sequence: 1 };
  return {
    past: () => ({ history: [...state.history], lastMissionID: state.lastMissionID, sequence: state.sequence }),
    close(contentID, runtimeStatus = "declined", agentID = AGENT_ID) {
      state.history.unshift({ agentID, contentID, runtimeStatus, missionSequence: state.sequence });
      state.history = state.history.slice(0, 128);
      state.lastMissionID = contentID;
      state.sequence += 1;
    },
  };
}

// `count` offers, each ended; a new generator for every offer when `restart`.
function run(make, count, { restart = true, agent = agentRecord } = {}) {
  const saved = save();
  let provider = providerOf(make());
  const offers = [];
  for (let i = 0; i < count; i += 1) {
    if (restart) provider = providerOf(make());
    const offer = provider(agent, saved.past());
    assert.ok(offer, `offer ${i}`);
    offers.push(offer.missionID);
    saved.close(offer.missionID);
  }
  return offers;
}
const inARow = (values) => values.filter((value, i) => i > 0 && value === values[i - 1]).length;

test("R1 restart: after a restart the agent does not offer the mission it just offered", () => {
  const offers = run(combat, 13);
  assert.equal(inARow(offers), 0, `same mission again: ${offers.join(" ")}`);
});

test("R2 last offers: none of the last 8 comes back across restarts, and the last layouts are avoided", () => {
  const offers = run(combat, 30);
  offers.forEach((id, i) => {
    assert.ok(!offers.slice(Math.max(0, i - RECENT_KEEP), i).includes(id), `offer ${i} ${id} repeats one of the last ${RECENT_KEEP}`);
    const bases = offers.slice(Math.max(0, i - RECENT_BASES), i).map((other) => combatByID.get(other).base);
    assert.ok(!bases.includes(combatByID.get(id).base), `offer ${i}: layout ${combatByID.get(id).base} is in ${bases}`);
  });
});

test("R3 declined, quit, expired and completed missions all count", () => {
  const first = providerOf(combat())(agentRecord).missionID; // the day's first offer
  for (const runtimeStatus of ["declined", "quit", "expired", "completed"]) {
    const history = [{ agentID: AGENT_ID, contentID: first, runtimeStatus }];
    const next = providerOf(combat())(agentRecord, { history, sequence: 0 }).missionID;
    assert.notEqual(next, first, runtimeStatus);
  }
});

test("R5 chains: a chain seen in the history counts once as its part 1; only part 1 is offered", () => {
  const headID = providerOf(global())(agentRecord).missionID;
  const chain = globalData.chains.find((entry) => entry.parts.includes(headID));
  assert.ok(chain, "the offered global mission starts a chain");
  for (const parts of [chain.parts, chain.parts.slice(1)]) {
    const history = [...parts].reverse().map((contentID) => ({ agentID: AGENT_ID, contentID, runtimeStatus: "completed" }));
    const next = providerOf(global())(agentRecord, { history, sequence: 0 }).missionID;
    assert.notEqual(next, headID, `history holds parts ${parts}`);
  }
  for (const id of run(global, 40)) assert.equal(globalByID.get(id).part, 1, `${id} is a part 1`);

  // Eight finished chains: each takes ONE of the remembered places, not one per part.
  const heads = run(global, RECENT_KEEP);
  const history = heads.flatMap((head) => [...globalData.chains.find((entry) => entry.parts.includes(head)).parts].reverse())
    .map((contentID) => ({ agentID: AGENT_ID, contentID, runtimeStatus: "completed" }));
  for (let sequence = 0; sequence < 20; sequence += 1) {
    const next = providerOf(global())(agentRecord, { history, sequence }).missionID;
    assert.ok(!heads.includes(next), `sequence ${sequence}: ${next} is one of the last ${RECENT_KEEP} chains`);
  }
});

test("R6 pool of one: the only mission is offered again, never nothing", () => {
  const id = mining.byLevel.get(1)[0];
  const one = { ...mining, byLevel: new Map([[1, [id]]]) };
  assert.deepEqual(run(() => miner(one), 5), [id, id, id, id, id]);
});

test("R8 history full of other agents: the last offered mission ID still counts", () => {
  const first = providerOf(combat())(agentRecord).missionID;
  const history = Array.from({ length: 128 }, (_, i) => ({ agentID: 9000 + i, contentID: 1, runtimeStatus: "completed" }));
  const next = providerOf(combat())(agentRecord, { history, lastMissionID: first, sequence: 0 }).missionID;
  assert.notEqual(next, first);
});

test("R9 mining and station courier: the whole pool, never the same twice in a row", () => {
  for (const [name, make, pool] of [["mining", miner, mining.byLevel.get(1).length], ["station courier", station, 10]]) {
    for (const restart of [false, true]) {
      const offers = run(make, 20, { restart });
      assert.equal(inARow(offers), 0, `${name} restart=${restart}: ${offers.join(" ")}`);
      assert.equal(new Set(offers.slice(0, 9)).size, 9, `${name} restart=${restart}: 9 different in 9`);
      assert.ok(new Set(offers).size > pool / 2, `${name} restart=${restart}: ${new Set(offers).size}/${pool} of the pool`);
    }
  }
});

const FAKE_ROUTES = {
  longHaul: () => ({ jumps: 20, throughLowsec: false, stationID: 60000002 }),
  blockadeRun: () => ({ jumps: 4, stationID: 60000003 }),
  headquartersRun: () => ({ jumps: 4, stationID: 60000004 }),
};

test("R10 courier jobs: another kind of job next, also after a restart", () => {
  for (const [routes, level] of [[null, 1], [FAKE_ROUTES, 1], [FAKE_ROUTES, 3], [{ ...FAKE_ROUTES, longHaul: () => null }, 3]]) {
    for (const restart of [false, true]) {
      const kinds = run(() => jobs(routes, level), 40, { restart }).map((id) => courier.jobOfContentID(id).key);
      assert.equal(inARow(kinds), 0, `level ${level} restart=${restart}: ${kinds.join(" ")}`);
    }
  }
});

async function freightOf(count) {
  const routes = Array.from({ length: count }, (_, i) => ({ sourceStationID: agentRecord.stationID,
    destinationStationID: 60001001 + i, factionID: agentRecord.factionID, typeID: 34, quantity: 1000, priceISK: 5 }));
  const freight = createFreightCourier({ economy: () => ({ listFreightRoutes: () => routes }), itemVolume: () => 0.01,
    stationSecurity: () => 0.9, settings: () => ({ enabled: true }) });
  await freight.sweep(NOW);
  return providerOf(freight);
}
const courierAgent = { ...agentRecord, missionKind: "courier" };

test("R10 freight: right after a restart the next offer takes another route, also with a mission elsewhere before", async () => {
  const saved = save();
  let provider = await freightOf(2);
  const first = provider(courierAgent, saved.past());
  saved.close(first.missionID);
  saved.close(1, "completed", AGENT_ID + 1); // one mission at another agent
  const second = provider(courierAgent, saved.past());
  saved.close(second.missionID);
  provider = await freightOf(2); // restart
  const third = provider(courierAgent, saved.past());
  assert.notEqual(third.luCourierDropoffStationID, second.luCourierDropoffStationID);
});

test("R10 freight: without a history there is still an offer", async () => {
  assert.ok((await freightOf(2))(courierAgent));
});

test("R10 freight: the next offer takes another route", async () => {
  const provider = await freightOf(3);
  const saved = save();
  const destinations = [];
  for (let i = 0; i < 6; i += 1) {
    const offer = provider(courierAgent, saved.past());
    destinations.push(offer.luCourierDropoffStationID);
    saved.close(offer.missionID);
  }
  assert.equal(inARow(destinations), 0, destinations.join(" "));
  assert.equal(new Set(destinations).size, 3);
});

test("R11 the rules before the pick still hold: level, pirate faction and own deserter group", () => {
  for (const id of run(combat, 100)) {
    assert.deepEqual([combatByID.get(id).level, combatByID.get(id).factionKey], [1, "guristas"], String(id));
  }
  const own = DESERTER_GROUP_BY_FACTION_ID[ENTRY.factionID];
  for (const id of run(global, 100)) {
    const row = globalByID.get(id);
    assert.equal(row.level, 1, String(id));
    if (DESERTER_GROUPS.has(row.groupKey)) assert.equal(row.groupKey, own, String(id));
  }
});

// ---- the stock seam (real agentMissionRuntime) -------------------------------------------------------------

test("R4 + R7 stock seam: the provider gets history, last ID and sequence; an open offer is not picked again", needsReference, () => {
  const character = require("../src/services/character/characterState");
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const runtime = require("../src/services/agent/agentMissionRuntime");
  const shells = require("../src/_secondary/luMissions/shells");
  const agent = agentAuthority.listAgentsAsBuilt().find((row) =>
    row.missionKind === "courier" && row.level === 1 && row.isInSpace !== true && row.stationID > 0 && row.agentID < 3990000);
  const characterID = 140000991;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: "LU offer memory", corporationID: 1000009, homeStationID: agent.stationID,
    cloneStationID: agent.stationID, stationID: agent.stationID, solarSystemID: agent.solarSystemID, balance: 0,
    implants: [], boosters: [],
  }).success, true);

  const seen = [];
  const framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority });
  framework.addGenerator({
    kind: "test", shells: [shells.SHORTAGE_DELIVERY_SHELL], claims: (row) => row.agentID === agent.agentID,
    offer: (_agent, _characterID, _nowMs, past) => {
      seen.push(past && { history: past.history.map((row) => [row.agentID, row.contentID, row.runtimeStatus]),
        lastMissionID: past.lastMissionID, sequence: past.sequence });
      return shells.fillTradeShell(shells.SHORTAGE_DELIVERY_SHELL, { typeID: 34, quantity: 500, iskReward: 10000, bonusIsk: 1000 });
    },
  });
  framework.install();
  try {
    const request = () => {
      runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
      return runtime.getMissionRecord(characterID, agent.agentID);
    };
    const first = request();
    assert.equal(request().missionSequence, first.missionSequence);
    assert.equal(seen.length, 1, "R4: the open offer is shown again without a new pick");
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_DECLINE);
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null, "declined");
    request();
    assert.deepEqual(seen[1], {
      history: [[agent.agentID, first.contentID, "declined"]],
      lastMissionID: first.contentID,
      sequence: first.missionSequence + 1,
    }, "R7");
  } finally {
    framework.uninstall();
  }
});
