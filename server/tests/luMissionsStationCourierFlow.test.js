"use strict";

// Mission builder v1 (#565), station courier, the whole stock flow on the real runtime: a pilot opens a real
// Distribution agent, the LU station courier offers "LU - Courier: ...", the cargo is created at accept in the
// agent's hangar, the stock runtime names the drop-off (another station), missing cargo is refused, delivery
// to the drop-off completes and the stock courier table pays. Reference lane; the same-faction and jump-band
// check of the destination needs the static universe: world lane (EVEJS_TEST_WORLD=1), no scene is booted.

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const world = referenceData.linkWorldData();
// The stock drop-off pick needs the static universe (stations, gates), so this whole file is world lane.
const needsReference = {
  skip: world.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false
    : world.reason || reference.reason || "agent or mission reference table absent",
};

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");
const sessionRegistry = require("../src/services/chat/sessionRegistry");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework, SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");
const { createStationCourier, THEMES, LEVEL_CAPS } = require("../src/_secondary/luMissions/stationCourier");
const freightCaps = require("../src/_secondary/luMissions/freightCourier").LEVEL_CAPS;
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");
const { createFreightCourier } = require("../src/_secondary/luMissions/freightCourier");

// Stock nets each ISK leg on its own (missionRewardSettlementState.lockRecipientTax): the agent's Safe Security share comes
// off first, then the pilot's corporation tax. The test pilot's NPC corporation withholds its rate (11% for 1000009 once
// `_local/sde` supplies the corporation rows; 0 without them) from a leg of 100,000 ISK or more, which the L4/L5 courier
// rewards are. The expected pay is what stock nets, reward and bonus apart (as luMissionsCombatFlow, 699cfa08d).
const { computeAgentMissionSecurityTax } = require("../src/services/security/securityTax");
const { CORPORATION_TAX_CURRENCY, computeCorporationTax, resolveCorporationTaxProfile } =
  require("../src/services/corporation/corporationTax");
function netIsk(characterID, agentRecord, gross) {
  const afterSecurity = computeAgentMissionSecurityTax(agentRecord, gross).net;
  return computeCorporationTax(resolveCorporationTaxProfile(characterID), CORPORATION_TAX_CURRENCY.ISK, afterSecurity).net;
}
const cents = (value) => Math.round(Number(value) * 100);

const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
let nextCharacterID = 140001001;
let framework = null;
let freight = null;
const freightRoutes = [];

function realAgent(level) {
  return agentAuthority.listAgentsAsBuilt().find((agent) => agent.missionKind === "courier" && agent.level === level &&
    !agent.isInSpace && agent.stationID > 0);
}

test.before(() => {
  if (needsReference.skip) return;
  content.registerContent({ missionAuthority, templateRegistry });
  const index = createAgentIndex({ listAgents: () => agentAuthority.listAgentsAsBuilt(), securityBandOf: () => "highsec",
    pirateKeyOf: () => "guristas" });
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  // Freight first, as in luMissions/server.js: an agent with a real route offers it, every other agent falls through.
  freight = createFreightCourier({
    economy: () => ({ listFreightRoutes: () => freightRoutes }),
    itemVolume: (typeID) => require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID).volume,
    stationSecurity: () => 1,
    settings: () => ({ enabled: true }),
  });
  framework.addGenerator(freight);
  framework.addGenerator(createStationCourier({ agentIndex: index,
    itemVolume: (typeID) => require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID).volume,
    settings: () => ({ enabled: true, sharePercent: 100 }),
    getRecord: (characterID, agentID) => runtime.getMissionRecord(characterID, agentID) }));
  framework.install();
});
test.after(() => {
  if (framework) framework.uninstall();
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
});

function newPilot(agent) {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Courier ${characterID}`, corporationID: 1000009, homeStationID: agent.stationID,
    cloneStationID: agent.stationID, stationID: agent.stationID, solarSystemID: agent.solarSystemID,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function held(characterID, locationID, typeID) {
  return itemStore.listContainerItems(characterID, locationID, HANGAR).filter((item) => Number(item.typeID) === typeID)
    .reduce((sum, item) => sum + Number(item.stacksize ?? item.quantity ?? 1), 0);
}

// Level 5: the static data has only type 8 courier agents there, which the client never lists (tqAgentRoster.json) and
// which give EveJS's own missions only (owner 23 Dec, point 3).
test("L5: no regular Distribution agent exists, and the type 8 ones give no LU mission", needsReference, () => {
  const { isListedByTranquility } = require("../src/services/agent/tqAgentRoster");
  const agents = agentAuthority.listAgentsAsBuilt().filter((agent) => agent.missionKind === "courier" && agent.level === 5);
  assert.ok(agents.length > 0);
  assert.deepEqual([...new Set(agents.map((agent) => agent.agentTypeID))], [8]);
  assert.deepEqual(agents.filter((agent) => isListedByTranquility(agent.agentID)), []);
  const agent = realAgent(5);
  const characterID = newPilot(agent);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const record = runtime.getMissionRecord(characterID, agent.agentID);
  assert.equal(Boolean(record && missionAuthority.isLuExternalMissionID(record.contentID)), false);
});

for (const level of [1, 2, 3, 4]) {
  test(`L${level}: station courier offer -> accept -> stock drop-off -> delivery completes -> stock courier table pays`, needsReference, async () => {
    const agent = realAgent(level);
    assert.ok(agent, `a real level ${level} Distribution agent`);
    const characterID = newPilot(agent);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    const record = runtime.getMissionRecord(characterID, agent.agentID);
    assert.equal(record.runtimeStatus, "accepted", JSON.stringify(record));
    const theme = THEMES.find((entry) => 910120000 + entry.index === record.contentID);
    assert.ok(theme, `an LU station courier theme was offered (content ${record.contentID})`);
    assert.equal(record.cargo.typeID, theme.typeID);
    const caps = LEVEL_CAPS[level];
    assert.ok(record.cargo.quantity >= 1 && record.cargo.quantity * theme.refPriceISK <= caps.cargoValueISK);
    const dropoffID = record.dropoffLocation.locationID;
    assert.ok(dropoffID > 0 && dropoffID !== agent.stationID, "the stock runtime named another station");
    assert.equal(held(characterID, agent.stationID, theme.typeID), record.cargo.quantity, "cargo created at accept in the pickup hangar");
    const worldData = require("../src/space/worldData");
    const station = worldData.getStationByID(dropoffID);
    assert.ok(station, "the drop-off is a real station");
    // Same faction as the agent (the stock pick prefers the employing faction's stations inside the jump band).
    const factionOfCorp = new Map(agentAuthority.listAgentsAsBuilt().map((row) => [row.corporationID, row.factionID]));
    assert.equal(factionOfCorp.get(station.corporationID || station.ownerID), agent.factionID, `L${level}: drop-off is a station of the agent's faction`);
    const agentRecord = agentAuthority.getAgentByID(agent.agentID);
    const early = await runtime.completeMission(characterID, agentRecord);
    assert.equal(early.success, false, "cargo not delivered: not complete");
    // Deliver: cargo into the drop-off hangar.
    for (const item of itemStore.listContainerItems(characterID, agent.stationID, HANGAR).filter((row) => Number(row.typeID) === theme.typeID)) {
      assert.equal(itemStore.moveItemToLocation(item.itemID, dropoffID, HANGAR).success, true);
    }
    const before = Number(character.getCharacterRecord(characterID).balance || 0);
    const done = await runtime.completeMission(characterID, agentRecord);
    assert.equal(done.success, true, JSON.stringify(done));
    const paid = Number(character.getCharacterRecord(characterID).balance || 0) - before;
    assert.equal(cents(paid), cents(netIsk(characterID, agentRecord, record.rewards.isk) +
      netIsk(characterID, agentRecord, record.rewards.bonusIsk)), `L${level}: the stock courier table pays, net of stock's taxes`);
    assert.ok(record.rewards.isk > 0);
    assert.equal(held(characterID, dropoffID, theme.typeID), 0, "cargo consumed");
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null);
  });
}

// b27 P4 on the real runtime with the builder's order (freight before station courier): the agent that has a route
// gives the route's destination and good; an agent without one still gets a station courier.
test("freight courier first: an agent at a route's source station is sent to that route's destination", needsReference, async () => {
  const worldData = require("../src/space/worldData");
  const agent = realAgent(3);
  const destination = agentAuthority.listAgentsAsBuilt().find((row) => row.factionID === agent.factionID &&
    row.stationID > 0 && row.stationID !== agent.stationID && worldData.getStationByID(row.stationID));
  freightRoutes.push({ sourceStationID: agent.stationID, destinationStationID: destination.stationID, factionID: agent.factionID,
    typeID: 34, quantity: 1000000, priceISK: 5 });
  await freight.sweep();
  const characterID = newPilot(agent);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const record = runtime.getMissionRecord(characterID, agent.agentID);
  assert.equal(record.runtimeStatus, "accepted", JSON.stringify(record));
  assert.equal(record.contentID, 910100002, "the freight courier shell");
  assert.equal(record.dropoffLocation.locationID, destination.stationID, "the route's destination, not the stock jump-band pick");
  assert.equal(record.cargo.typeID, 34);
  const caps = freightCaps[3];
  assert.ok(record.cargo.quantity > 0 && record.cargo.quantity * 5 <= caps.cargoValueISK);
  assert.ok(record.cargo.quantity * 0.01 <= caps.volumeM3);
  // Deliver and complete.
  for (const item of itemStore.listContainerItems(characterID, agent.stationID, HANGAR).filter((row) => Number(row.typeID) === 34)) {
    assert.equal(itemStore.moveItemToLocation(item.itemID, destination.stationID, HANGAR).success, true);
  }
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(agent.agentID));
  assert.equal(done.success, true, JSON.stringify(done));
  freightRoutes.length = 0;
  await freight.sweep();
});

// Review M1/M2: what happens to the free cargo when the pilot quits or declines. The hand-in only ever counts cargo
// at the drop-off, so a quit mission pays nothing; this row records whether the stock quit also removes the cargo.
test("decline leaves no cargo; quit pays nothing and the cargo state is as the stock courier's", needsReference, async (t) => {
  const agent = realAgent(2);
  const decliner = newPilot(agent);
  runtime.doAgentAction(decliner, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const offered = runtime.getMissionRecord(decliner, agent.agentID);
  assert.equal(offered.runtimeStatus, "offered");
  const theme = THEMES.find((entry) => 910120000 + entry.index === offered.contentID);
  assert.ok(theme, "an LU station courier offer");
  assert.equal(held(decliner, agent.stationID, theme.typeID), 0, "an offer creates no cargo");
  runtime.doAgentAction(decliner, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_DECLINE);
  assert.equal(held(decliner, agent.stationID, theme.typeID), 0, "declining leaves no cargo");

  const quitter = newPilot(agent);
  runtime.doAgentAction(quitter, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(quitter, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const record = runtime.getMissionRecord(quitter, agent.agentID);
  assert.equal(record.runtimeStatus, "accepted");
  const quitTheme = THEMES.find((entry) => 910120000 + entry.index === record.contentID);
  const given = held(quitter, agent.stationID, quitTheme.typeID);
  assert.equal(given, record.cargo.quantity);
  const balance = () => Number(character.getCharacterRecord(quitter).balance || 0);
  const before = balance();
  // The player's Quit button: it also emits the 'quit' lifecycle event (quitMission alone does not).
  const quit = runtime.doAgentAction(quitter, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_QUIT);
  assert.equal(quit && quit.success, true, JSON.stringify(quit));
  assert.equal(balance(), before, "quitting pays nothing");
  assert.equal(runtime.getMissionRecord(quitter, agent.agentID), null);
  // The value the pilot could sell stays under the stock courier pay of the level (cap table, ref price high).
  assert.ok(given * quitTheme.refPriceISK <= LEVEL_CAPS[agent.level].cargoValueISK);
  assert.equal(framework.stats().generators.stationCourier.quits, 1, "one LU quit counted (visible in the Monitor)");
  t.diagnostic(`stock quit leaves ${held(quitter, agent.stationID, quitTheme.typeID)} of ${given} x type ${quitTheme.typeID} in the hangar (cap ${LEVEL_CAPS[agent.level].cargoValueISK} ISK at ref price)`);
});

// Coordinator 18 Nov: expiry proven with a fake clock (a 1-day mission can't be waited for in a run).
test("expiry (fake clock +2 days): the accepted courier closes, history 'expired', not counted as a quit", needsReference, () => {
  const agent = realAgent(1);
  const characterID = newPilot(agent);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const record = runtime.getMissionRecord(characterID, agent.agentID);
  assert.equal(record.runtimeStatus, "accepted");
  assert.ok(THEMES.some((entry) => 910120000 + entry.index === record.contentID), "an LU courier");
  const quitsBefore = framework.stats().generators.stationCourier.quits;
  test.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    test.mock.timers.tick(2 * 86400000);
    assert.equal(runtime._testing.runMissionExpiryTimer(characterID, agent.agentID), true, "the stock expiry path closed it");
  } finally {
    test.mock.timers.reset();
  }
  assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null);
  assert.equal(framework.stats().generators.stationCourier.quits, quitsBefore, "an expiry is not a quit");
});
