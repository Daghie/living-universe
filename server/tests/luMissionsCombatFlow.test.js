"use strict";

// Mission builder v1 (#565), combat, the whole stock flow on the real runtime (reference lane; no scene booted):
// a pilot opens a real ordinary Security agent, the LU generator offers an "LU - ..." combat mission of the
// agent's level, the pilot accepts, the private site is the generated template, the record keeps the stock
// median pay, the site objective is the dungeon runtime's own satisfied signal, a recover job needs its item
// at the agent's station, and the stock runtime pays. Plus: the record is never dropped as a "retired legacy
// encounter" (stock seam, docs/PORTING.md) and survives the restart reconcile while content is registered.
// Pattern: luMissionsMiningFlow.test.js (builder B).

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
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
const missionState = require("../src/services/agent/missionRuntimeState");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework, SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");
const { createCombatMissions } = require("../src/_secondary/luMissions/combatMissions");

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
const SECURITY = 0.9; // injected, so LP is exact
const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated",
  "combat.json"), "utf8"));
const rowByID = new Map(catalog.missions.map((row) => [row.contentID, row]));
let nextCharacterID = 140001101;
let framework = null;
let jobFilter = null; // null = every job; else only that job's rows are offered

function realAgent(level) {
  return agentAuthority.listAgentsAsBuilt().find((agent) => agent.missionKind === "encounter" && agent.level === level &&
    !agent.isInSpace && agent.stationID > 0 && missionAuthority.isOrdinarySecurityAgent(agent) &&
    agent.agentTypeID === 2); // a type 8 (COSMOS) agent gives no LU mission
}

function install() {
  if (framework) framework.uninstall();
  const offered = jobFilter ? { ...catalog, missions: catalog.missions.filter((row) => row.job === jobFilter) } : catalog;
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  framework.addGenerator(createCombatMissions({
    catalog: offered,
    agentIndex: { get: (agentID) => {
      const agent = agentAuthority.getAgentByID(agentID);
      return agent ? { band: agent.level === 5 ? "lowsec" : "highsec", level: agent.level, pirateKey: "guristas",
        solarSystemID: agent.solarSystemID } : null;
    } },
    isOrdinarySecurityAgent: (agent) => missionAuthority.isOrdinarySecurityAgent(agent),
    securityOf: () => SECURITY,
    settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4 }),
    getRecord: (characterID, agentID) => runtime.getMissionRecord(characterID, agentID),
  }));
  framework.install();
}

test.before(() => {
  if (needsReference.skip) return;
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
  install();
});
test.after(() => {
  if (framework) framework.uninstall();
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
});

function newPilot(agent) {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Combat ${characterID}`, corporationID: 1000009, homeStationID: agent.stationID,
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

function dockedSession(characterID, stationID) {
  const session = { characterID, stationid: stationID, socket: { destroyed: false }, sendNotification() {} };
  sessionRegistry.register(session);
  return session;
}

async function complete(characterID, agent, record, row) {
  const agentRecord = agentAuthority.getAgentByID(agent.agentID);
  const session = dockedSession(characterID, agent.stationID);
  try {
    assert.equal((await runtime.completeMission(characterID, agentRecord)).success, false, "site not done yet");
    dungeonRuntime.markInstanceObjectiveSatisfied(record.dungeonInstanceID, { reason: "test" });
    if (row.job === "recover") {
      assert.equal((await runtime.completeMission(characterID, agentRecord)).success, false, "the item is not back yet");
      const grant = itemStore.grantItemsToOwnerLocation(characterID, agent.stationID, HANGAR,
        [{ itemType: row.itemTypeID, quantity: 1 }]);
      assert.equal(grant.success, true);
    }
    const before = Number(character.getCharacterRecord(characterID).balance || 0);
    const done = await runtime.completeMission(characterID, agentRecord);
    assert.equal(done.success, true, JSON.stringify(done));
    const paid = Number(character.getCharacterRecord(characterID).balance || 0) - before;
    assert.equal(cents(paid), cents(netIsk(characterID, agentRecord, record.rewards.isk) +
      netIsk(characterID, agentRecord, record.rewards.bonusIsk)), "stock minted reward, bonus inside the time, net of stock's taxes");
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null, "mission finished");
  } finally {
    sessionRegistry.unregister(session);
  }
}

for (const level of [1, 2, 3, 4, 5]) {
  test(`L${level}: offer -> accept -> generated site -> stock median pay -> complete`, needsReference, async () => {
    jobFilter = null;
    install();
    const agent = realAgent(level);
    assert.ok(agent, `a real ordinary level ${level} Security agent`);
    const characterID = newPilot(agent);
    const record = acceptFrom(characterID, agent);
    const row = rowByID.get(record.contentID);
    assert.ok(row, `an LU combat mission was offered (content ${record.contentID})`);
    assert.equal(row.level, level);
    assert.equal(row.factionKey, "guristas");
    assert.equal(record.dungeonTemplateID, row.templateID, "the private site is the generated template");
    assert.equal(dungeonAuthority.getTemplateByID(record.dungeonTemplateID).siteFamily, "mission");
    assert.equal(dungeonRuntime.getInstance(record.dungeonInstanceID).templateID, row.templateID);
    const pay = catalog.pay[level];
    assert.equal(record.rewards.isk, Math.round(pay.isk));
    assert.equal(record.rewards.bonusIsk, Math.round(pay.bonusISK));
    assert.equal(record.rewards.loyaltyPoints, Math.round(pay.baseLP * (1.6288 - SECURITY)));
    await complete(characterID, agent, record, row);
  });
}

for (const job of ["destroy", "recover"]) {
  test(`${job} job: the stock flow completes through the site signal${job === "recover" ? " and the item hand-in" : ""}`,
    needsReference, async () => {
      jobFilter = job;
      install();
      const agent = realAgent(1);
      const characterID = newPilot(agent);
      const record = acceptFrom(characterID, agent);
      const row = rowByID.get(record.contentID);
      assert.equal(row.job, job);
      if (job === "recover") assert.equal(Number(record.cargo.typeID), row.itemTypeID);
      await complete(characterID, agent, record, row);
    });
}

test("never a retired legacy encounter; survives the restart reconcile with content registered, purged without", needsReference, () => {
  jobFilter = null;
  install();
  const agent = realAgent(1);
  const characterID = newPilot(agent);
  const record = acceptFrom(characterID, agent);
  const instanceID = record.dungeonInstanceID;
  const saved = missionState.getCharacterStateSnapshot(characterID).missionsByAgentID[String(agent.agentID)];
  assert.equal(saved && saved.contentID, record.contentID, "kept by missionRuntimeState (not 'retired')");
  framework.uninstall(); // LU switches off: content stays registered by luMissionsContent
  const kept = runtime.reconcileUnavailableContentPackMissions();
  assert.equal(kept.retired, 0, "nothing retired while the content resolves");
  assert.equal(runtime.getMissionRecord(characterID, agent.agentID).runtimeStatus, "accepted");
  assert.ok(dungeonRuntime.getInstance(instanceID), "the private site is still there");
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
  const purged = runtime.reconcileUnavailableContentPackMissions();
  assert.ok(purged.retired >= 1, "unregistered content is retired by the stock reconcile (why registration is always on)");
  assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null);
  content.registerContent({ missionAuthority, templateRegistry });
  install();
});

// Pre-read M2 (LU Monitor Server, 18 Nov): leaving a mission leaves nothing behind.
test("quit removes the private site; a declined offer never had one", needsReference, () => {
  jobFilter = null;
  install();
  const agent = realAgent(2);
  const quitter = newPilot(agent);
  const record = acceptFrom(quitter, agent);
  assert.ok(dungeonRuntime.getInstance(record.dungeonInstanceID));
  // The player's path: the agent window's Quit button (it also emits the 'quit' lifecycle event; quitMission alone does not).
  const quit = runtime.doAgentAction(quitter, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_QUIT);
  assert.equal(quit && quit.success, true, JSON.stringify(quit));
  assert.equal(dungeonRuntime.getInstance(record.dungeonInstanceID), null, "site purged on quit");
  const row = framework.stats().generators.combat;
  assert.equal(row.accepted, 1, "Monitor: accepted counted");
  assert.equal(row.quits, 1, "Monitor: quits counted (coordinator 18 Nov)");
  assert.equal(runtime.getMissionRecord(quitter, agent.agentID), null);
  const decliner = newPilot(agent);
  runtime.doAgentAction(decliner, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const offered = runtime.getMissionRecord(decliner, agent.agentID);
  assert.ok(rowByID.get(offered.contentID), "an LU offer");
  assert.ok(!(offered.dungeonInstanceID > 0), "no site before accept");
  runtime.doAgentAction(decliner, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_DECLINE);
  const after = runtime.getMissionRecord(decliner, agent.agentID);
  assert.ok(!after || after.runtimeStatus !== "accepted", "declined");
  assert.equal(dungeonRuntime.listInstancesByTemplate(offered.dungeonTemplateID || rowByID.get(offered.contentID).templateID)
    .filter((instance) => Number(instance.ownership && instance.ownership.characterID) === decliner).length, 0);
});

// Pre-read S4 / review change B: a combat catalog that faults at boot must not cost pilots their accepted missions.
test("a faulting combat catalog at boot: placeholders keep the accepted mission through the restart reconcile", needsReference, () => {
  jobFilter = null;
  install();
  const agent = realAgent(3);
  const characterID = newPilot(agent);
  const record = acceptFrom(characterID, agent);
  framework.uninstall();
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
  const result = content.registerContent({ missionAuthority, templateRegistry, log: { warn() {}, info() {}, error() {} },
    readCatalog: (file) => {
      if (file === "combat.json") throw new SyntaxError("Unexpected end of JSON input");
      return content.readCatalogFile(file);
    } });
  assert.ok(result.fallback.includes("combat"));
  const kept = runtime.reconcileUnavailableContentPackMissions();
  assert.equal(kept.retired, 0, "nothing retired: the placeholder content ID resolves");
  assert.equal(runtime.getMissionRecord(characterID, agent.agentID).runtimeStatus, "accepted");
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
  install();
});

// #572: right after Accept the agent answers with the LU mission's own accepted line; later visits while the
// mission runs show its in-progress line (stock order).
test("#572: Accept answers with the LU accepted line; a later visit shows the in-progress line", needsReference, () => {
  jobFilter = "clear";
  install();
  const agent = realAgent(1);
  const characterID = newPilot(agent);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const offered = runtime.getMissionRecord(characterID, agent.agentID);
  const shell = missionAuthority.getMissionByID(offered.contentID);
  const acceptedLine = shell.localizedMessages["messages.mission.accepted.agentsays"].text;
  const progressLine = shell.localizedMessages["messages.root.missioninprogress.agentsays"].text;
  assert.notEqual(acceptedLine, progressLine);
  const accepted = runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const saysAtAccept = JSON.stringify(accepted && accepted.data && accepted.data.agentSays);
  assert.ok(saysAtAccept.includes(acceptedLine), `after Accept: ${saysAtAccept.slice(0, 200)}`);
  const visit = runtime.doAgentAction(characterID, agent.agentID, null);
  const saysLater = JSON.stringify(visit && visit.data && visit.data.agentSays);
  assert.ok(saysLater.includes(progressLine), `later visit: ${saysLater.slice(0, 200)}`);
});

// #572 control (review b29 #3): a STOCK mission keeps the stock order: its Accept reply is the same line a later
// visit shows (both read the in-progress line first), and it is not an LU ID.
test("#572 control: a stock mission's Accept reply is unchanged (same line as a later visit)", needsReference, () => {
  if (framework) framework.uninstall();
  framework = null;
  const agent = realAgent(1);
  const characterID = newPilot(agent);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const offered = runtime.getMissionRecord(characterID, agent.agentID);
  assert.ok(offered, "the stock agent made an offer");
  assert.equal(missionAuthority.isLuExternalMissionID(offered.contentID), false, "a stock mission, not an LU one");
  const accepted = runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const saysAtAccept = accepted && accepted.data && accepted.data.agentSays;
  assert.ok(saysAtAccept, "the Accept reply carries agentSays");
  const visit = runtime.doAgentAction(characterID, agent.agentID, null);
  assert.deepEqual(saysAtAccept, visit && visit.data && visit.data.agentSays, "stock order: Accept reply == later visit line");
  install();
});
