"use strict";

// Mission builder v1 (#565), mining, the whole stock flow on the real runtime: a pilot opens a real Mining
// agent, the LU generator offers an "LU - ..." mining mission, the pilot accepts, the private site template is
// the generated pocket (rocks == objective), the objective is done, the exact ore is handed in (short by one
// fails; ore in the ore hold counts) and the stock table pays. Reference lane (agents, missions, items); no
// scene is booted: the site objective is the dungeon runtime's own satisfied signal, as in the sample hand-in test.

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agent or mission reference table absent",
};

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");
const sessionRegistry = require("../src/services/chat/sessionRegistry");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework, SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");
const { createMiningMissions } = require("../src/_secondary/luMissions/miningMissions");
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");
const miningCatalog = require("../src/_secondary/luMissions/miningCatalog");

// Stock nets each ISK leg on its own (missionRewardSettlementState.lockRecipientTax): the agent's Safe Security share comes
// off first, then the pilot's corporation tax. The test pilot's NPC corporation withholds its rate (11% for 1000009 once
// `_local/sde` supplies the corporation rows; 0 without them) from a leg of 100,000 ISK or more. The expected pay is what
// stock nets, reward and bonus apart, so the check holds with and without the SDE.
const { computeAgentMissionSecurityTax } = require("../src/services/security/securityTax");
const { CORPORATION_TAX_CURRENCY, computeCorporationTax, resolveCorporationTaxProfile } =
  require("../src/services/corporation/corporationTax");
function netIsk(characterID, agentRecord, gross) {
  const afterSecurity = computeAgentMissionSecurityTax(agentRecord, gross).net;
  return computeCorporationTax(resolveCorporationTaxProfile(characterID), CORPORATION_TAX_CURRENCY.ISK, afterSecurity).net;
}
const cents = (value) => Math.round(Number(value) * 100);

const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
const catalog = miningCatalog.loadCatalog();
let nextCharacterID = 140000901;
let framework = null;

function realAgent(level) {
  return agentAuthority.listAgentsAsBuilt().find((agent) => agent.missionKind === "mining" && agent.level === level &&
    !agent.isInSpace && agent.stationID > 0);
}

test.before(() => {
  if (needsReference.skip) return;
  content.registerContent({ missionAuthority, templateRegistry });
  const index = createAgentIndex({ listAgents: () => agentAuthority.listAgentsAsBuilt(), securityBandOf: () => "highsec",
    pirateKeyOf: () => "guristas" });
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  framework.addGenerator(createMiningMissions({ catalog, agentIndex: index,
    settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100 }),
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
    characterID, characterName: `Miner ${characterID}`, corporationID: 1000009, homeStationID: agent.stationID,
    cloneStationID: agent.stationID, stationID: agent.stationID, solarSystemID: agent.solarSystemID,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function acceptFrom(characterID, agent) {
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const offered = runtime.getMissionRecord(characterID, agent.agentID);
  assert.ok(offered, "the agent made an offer");
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const record = runtime.getMissionRecord(characterID, agent.agentID);
  assert.equal(record.runtimeStatus, "accepted", JSON.stringify(record));
  return record;
}

function grant(characterID, locationID, flagID, typeID, amount) {
  const result = itemStore.grantItemsToOwnerLocation(characterID, locationID, flagID, [{ itemType: typeID, quantity: amount }]);
  assert.equal(result.success, true, JSON.stringify(result));
}

function held(characterID, locationID, flagID, typeID) {
  return itemStore.listContainerItems(characterID, locationID, flagID).filter((item) => Number(item.typeID) === typeID)
    .reduce((sum, item) => sum + Number(item.stacksize ?? item.quantity ?? 1), 0);
}

function dockedSession(characterID, stationID) {
  const session = { characterID, stationid: stationID, socket: { destroyed: false }, sendNotification() {} };
  sessionRegistry.register(session);
  return session;
}

for (const level of [1, 2, 3, 4]) {
  test(`L${level}: offer -> accept -> generated pocket -> exact ore hands in -> stock table pays`, needsReference, async () => {
    const agent = realAgent(level);
    assert.ok(agent, `a real level ${level} mining agent`);
    const characterID = newPilot(agent);
    const record = acceptFrom(characterID, agent);
    const row = catalog.rowByContentID.get(record.contentID);
    assert.ok(row, `an LU mining mission was offered (content ${record.contentID})`);
    assert.equal(row.level, level);
    assert.match(String(record.contentID), /^9103/);
    assert.equal(record.dungeonTemplateID, row.templateID, "the private site is the generated pocket");
    // The site the stock runtime keeps for this mission is the generated pocket, rocks == objective.
    const template = dungeonAuthority.getTemplateByID(record.dungeonTemplateID);
    assert.equal(template.populationHints.miningRocks.reduce((sum, rock) => sum + rock.quantity, 0), row.quantity);
    assert.ok(record.dungeonInstanceID > 0, "accept created the private site instance");
    const instance = dungeonRuntime.getInstance(record.dungeonInstanceID);
    assert.equal(instance.templateID, row.templateID);
    // Hand-in: the whole amount, exactly.
    dungeonRuntime.markInstanceObjectiveSatisfied(record.dungeonInstanceID);
    const agentRecord = agentAuthority.getAgentByID(agent.agentID);
    const session = dockedSession(characterID, agent.stationID);
    try {
      assert.equal((await runtime.completeMission(characterID, agentRecord)).success, false, "no ore yet");
      // The ore sits in the agent station's hangar (ore in the ship's holds is #401's own tests, on the sample agents).
      grant(characterID, agent.stationID, HANGAR, row.objectiveTypeID, row.quantity - 1);
      assert.equal((await runtime.completeMission(characterID, agentRecord)).success, false, "short by one is refused");
      grant(characterID, agent.stationID, HANGAR, row.objectiveTypeID, 1);
      const before = Number(character.getCharacterRecord(characterID).balance || 0);
      const done = await runtime.completeMission(characterID, agentRecord);
      assert.equal(done.success, true, JSON.stringify(done));
      const paid = Number(character.getCharacterRecord(characterID).balance || 0) - before;
      assert.equal(cents(paid), cents(netIsk(characterID, agentRecord, record.rewards.isk) +
        netIsk(characterID, agentRecord, record.rewards.bonusIsk)), "stock minted reward, bonus inside the time, net of stock's taxes");
      assert.ok(record.rewards.isk > 0 && record.rewards.loyaltyPoints > 0);
      assert.equal(held(characterID, agent.stationID, HANGAR, row.objectiveTypeID), 0, "ore consumed from the hangar");
      assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null, "mission finished");
    } finally {
      sessionRegistry.unregister(session);
    }
  });
}

// Design 12 B (1)/(2): the stock startup reconcile retires a held kill/mining mission when neither its content ID
// nor its site template resolves. The always-on content registration keeps both resolvable whatever the LU switches
// say, so an accepted LU mining mission and its private site survive every restart; without it the same record is purged.
test("restart reconcile: an accepted LU mining mission and its site survive with content registered; purged without it", needsReference, () => {
  const agent = realAgent(1);
  const characterID = newPilot(agent);
  const record = acceptFrom(characterID, agent);
  const instanceID = record.dungeonInstanceID;
  assert.ok(dungeonRuntime.getInstance(instanceID));
  // LU switches OFF (generators and framework gone): content stays registered by luMissionsContent.
  framework.uninstall();
  const kept = runtime.reconcileUnavailableContentPackMissions();
  assert.equal(kept.retired, 0, "nothing retired while the content resolves");
  assert.equal(runtime.getMissionRecord(characterID, agent.agentID).runtimeStatus, "accepted");
  assert.ok(dungeonRuntime.getInstance(instanceID), "the private site is still there");
  // Content NOT registered (the old per-switch behaviour): the next boot would delete it.
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
  const purged = runtime.reconcileUnavailableContentPackMissions();
  assert.equal(purged.retired >= 1, true, "unregistered content is retired by the stock reconcile (why registration is always on)");
  assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null);
  // leave things as the other cases found them
  content.registerContent({ missionAuthority, templateRegistry });
  framework.install();
});

// Review M2: quitting an accepted LU mining mission tears the private site down; declining an offer leaves no site.
test("quit removes the private site and the record; a declined offer never had a site", needsReference, async () => {
  const agent = realAgent(2);
  const instancesOf = (templateID) => dungeonRuntime.listInstancesByTemplate(templateID).length;
  // decline: an offer exists, nothing was created, the decline removes it
  const decliner = newPilot(agent);
  runtime.doAgentAction(decliner, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const offered = runtime.getMissionRecord(decliner, agent.agentID);
  assert.ok(offered && offered.runtimeStatus === "offered", "an offer");
  const row = catalog.rowByContentID.get(offered.contentID);
  assert.ok(row, "an LU mining offer");
  const before = instancesOf(row.templateID);
  assert.ok(!(offered.dungeonInstanceID > 0), "an offer has no site yet");
  runtime.doAgentAction(decliner, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_DECLINE);
  assert.equal(instancesOf(row.templateID), before, "declining created no site");
  assert.notEqual(runtime.getMissionRecord(decliner, agent.agentID)?.runtimeStatus, "accepted");
  // quit: the site exists after accept and is gone after the quit
  const quitter = newPilot(agent);
  const record = acceptFrom(quitter, agent);
  const quitRow = catalog.rowByContentID.get(record.contentID);
  const instanceID = record.dungeonInstanceID;
  assert.ok(dungeonRuntime.getInstance(instanceID), "accept created the site");
  // The player's Quit button: it also emits the 'quit' lifecycle event (quitMission alone does not).
  const quit = runtime.doAgentAction(quitter, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_QUIT);
  assert.equal(quit && quit.success, true, JSON.stringify(quit));
  assert.equal(dungeonRuntime.getInstance(instanceID), null, "quitting removed the private site");
  assert.equal(runtime.getMissionRecord(quitter, agent.agentID), null, "the record is gone");
  assert.ok(quitRow);
  // Review (coordinator 18 Nov): the generator counts its quits, so a quit-farm shows in the Monitor.
  assert.equal(framework.stats().generators.mining.quits, 1, "one LU quit counted");
  assert.ok(framework.stats().generators.mining.accepted >= 1);
});

// Coordinator 18 Nov: time-based expiry can't be reached in a 10/11 Dec run (7 days), so a fake clock proves it here:
// an accepted LU mining mission that runs out of time is closed by the stock expiry path, the private site is purged
// and the history says "expired"; it is not counted as a quit.
test("expiry (fake clock +8 days): the accepted mission closes, its site is purged, history 'expired', no quit counted", needsReference, () => {
  const agent = realAgent(1);
  const characterID = newPilot(agent);
  const record = acceptFrom(characterID, agent);
  const instanceID = record.dungeonInstanceID;
  assert.ok(dungeonRuntime.getInstance(instanceID));
  const quitsBefore = framework.stats().generators.mining.quits;
  test.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    test.mock.timers.tick(8 * 86400000);
    assert.equal(runtime._testing.runMissionExpiryTimer(characterID, agent.agentID), true, "the stock expiry path closed it");
  } finally {
    test.mock.timers.reset();
  }
  assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null, "the record is gone");
  assert.equal(dungeonRuntime.getInstance(instanceID), null, "the private site was purged");
  assert.equal(framework.stats().generators.mining.quits, quitsBefore, "an expiry is not a quit");
});
