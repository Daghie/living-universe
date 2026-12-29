"use strict";

// +510 global combat missions P2 (owner GO 2 Dec 2026): connected chains, guaranteed loot and the
// level x difficulty reward, all rows bite on the P1 head 252122eaa (no chains, no per-row reward, belt
// loot tables with an emptyChance).
//
//   - catalogue: 810 missions = 270 chains x 3, part N+1 only reachable by completing part N;
//   - the stock settlement offers the next part at the same agent (real runtime, real content, real site);
//   - progress survives a save -> persisted reload, a quit/decline closes the chain and never repeats a part;
//   - a missing/broken catalogue offers nothing (rules: internal-docs/24-chains-design-20261202.md s7 R1-R7);
//   - every rat of every mission family drops loot (guaranteed table, real roll);
//   - every ISK reward is the level pay x its site difficulty and is authored on the shell the continuation pays;
//   - every part's LP is the level base LP x system security x Division Connections (go1q 67d, the stock runtime
//     authors it for the offer and the continuation alike).

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false : reference.reason || "agent or mission reference table absent",
};

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const missionState = require("../src/services/agent/missionRuntimeState");
const itemStore = require("../src/services/inventory/itemStore");
const sessionRegistry = require("../src/services/chat/sessionRegistry");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const database = require("../src/gameStore");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework, SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");
const { createChainProgressRecorder } = require("../src/_secondary/luMissions/chainProgress");
const chains = require("../src/_secondary/luMissions/chains");
const combatGlobalCatalog = require("../src/_secondary/luMissions/combatGlobalCatalog");
const globalLoot = require("../src/_secondary/luMissions/globalLoot");
const contentIds = require("../src/_secondary/luMissions/contentIds");

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const catalog = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global.json"), "utf8"));
const lootData = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global-loot.json"), "utf8"));
const combatCatalogData = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat.json"), "utf8"));
const index = chains.createChainIndex(catalog);
const rowsByID = new Map(catalog.missions.map((row) => [row.contentID, row]));
const GROUP_KEYS = contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS;

// ---- chains: catalogue -------------------------------------------------------------------------------

test("R1 catalogue: 1392 missions = 464 chains x 3 (810 = 270 chains before the 12 Dec 2026 variety bases), every part but the last has exactly one next, no cycles", () => {
  assert.deepEqual(catalog.chains.length, 464);
  assert.equal(index.ok, true);
  assert.equal(index.byContentID.size, 1392);
  assert.equal(index.offerableContentIDs.length, 464, "only part 1s are offerable from a menu");
  const seen = new Set();
  for (const chain of catalog.chains) {
    assert.equal(chain.parts.length, 3, `${chain.key}: three parts`);
    assert.equal(rowsByID.get(chain.parts[0]).part, 1);
    assert.equal(rowsByID.get(chain.parts[1]).part, 2);
    assert.equal(rowsByID.get(chain.parts[2]).part, 3);
    assert.ok(chain.parts.every((id) => contentIds.parseContentID(id).kind === "combatGlobal"), chain.key);
    for (const id of chain.parts) {
      assert.ok(!seen.has(id), `${id} is in one chain only`);
      seen.add(id);
    }
    const entry = index.byContentID.get(chain.parts[0]);
    assert.equal(entry.nextContentID, chain.parts[1]);
    assert.equal(index.byContentID.get(chain.parts[1]).nextContentID, chain.parts[2]);
    assert.equal(index.byContentID.get(chain.parts[2]).nextContentID, null, "the last part has no next");
    assert.equal(chains.isContinuationOnly(chain.parts[0], index), false);
    assert.equal(chains.isContinuationOnly(chain.parts[1], index), true);
    assert.equal(chains.isContinuationOnly(chain.parts[2], index), true);
  }
  assert.equal(seen.size, 1392);
  // A chain that names a non-mission, or a row that disagrees with its chain, refuses the whole catalogue
  // (the hook must never point at a non-mission); no catalogue means no continuation.
  assert.throws(() => combatGlobalCatalog.indexCatalog({ ...catalog,
    chains: [{ key: "x", groupKey: "mordu", level: 1, parts: [catalog.chains[0].parts[0], 12345] }] }),
  /not a mission|disagrees/);
  assert.throws(() => combatGlobalCatalog.indexCatalog({ ...catalog,
    chains: [{ key: "x", groupKey: "mordu", level: 1, parts: [catalog.chains[0].parts[0], catalog.chains[0].parts[2]] }] }),
  /disagrees/);
  assert.equal(chains.createChainIndex({ chains: "nope", missions: [] }).ok, false);
  assert.equal(chains.continuationForMission(910400001, null, { ok: false }), null);
});

test("R3 non-chain LU and stock missions get null from the continuation hook (no regression)", () => {
  const agent = { agentID: 1, level: 1 };
  const blockOne = combatCatalogData.missions.find((row) => row.level === 1).contentID;
  assert.equal(chains.continuationForMission(blockOne, agent), null, "block-1 combat is not a chain");
  assert.equal(chains.continuationForMission(910300001, agent), null, "mining is not a chain");
  assert.equal(chains.continuationForMission(910400000, agent), null, "outside the plan");
  assert.equal(chains.continuationForMission(12345, agent), null, "a stock mission ID");
  assert.equal(missionAuthority.getChainContinuationMissionID(blockOne, agent), null,
    "the stock hook the runtime calls answers null for block 1");
  assert.equal(missionAuthority.getChainContinuationMissionID(910300001, agent), null);
});

// ---- chains: the stock settlement offers part N+1 at the same agent ------------------------------------

const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
const SECURITY = 0.9; // injected, so LP is exact
let nextCharacterID = 140002501;
let framework = null;
let offeredPart = null; // the content ID the test generator offers (a real catalogue part 1)

function realAgent(level) {
  return agentAuthority.listAgentsAsBuilt().find((agent) => agent.missionKind === "encounter" && agent.level === level &&
    !agent.isInSpace && agent.stationID > 0 && missionAuthority.isOrdinarySecurityAgent(agent));
}

// The product's first offer for the +510 missions is P6 (no combatGlobal generator yet). These rows use the
// real catalogue, the real shells, the real settlement and the real continuation seam; only the FIRST offer
// comes from this test generator, exactly the object the stock offer seam would hand the runtime.
function install() {
  if (framework) framework.uninstall();
  const shell = combatGlobalCatalog.contentKind().shells(catalog).find((row) => row.missionID === offeredPart);
  assert.ok(shell, `the offered part ${offeredPart} has a registered shell`);
  const testOffer = {
    kind: "testGlobalChain",
    claims: (agent) => Boolean(agent && agent.missionKind === "encounter" && agent.level === 1 && !agent.isInSpace),
    offer: () => JSON.parse(JSON.stringify(shell)),
    onEvent: () => {},
  };
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  framework.addGenerator(testOffer);
  framework.addGenerator(createChainProgressRecorder({ engine: { missionRuntimeState: missionState, gameStore: database } }));
  framework.install();
}

function newPilot(agent) {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Global chain ${characterID}`, corporationID: 1000009, homeStationID: agent.stationID,
    cloneStationID: agent.stationID, stationID: agent.stationID, solarSystemID: agent.solarSystemID,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function dockedSession(characterID, stationID) {
  const session = { characterID, stationid: stationID, socket: { destroyed: false }, sendNotification() {} };
  sessionRegistry.register(session);
  return session;
}

async function complete(characterID, agent, expectedRow) {
  const agentRecord = agentAuthority.getAgentByID(agent.agentID);
  const session = dockedSession(characterID, agent.stationID);
  try {
    assert.equal((await runtime.completeMission(characterID, agentRecord)).success, false, "site not done yet");
    const record = runtime.getMissionRecord(characterID, agent.agentID);
    dungeonRuntime.markInstanceObjectiveSatisfied(record.dungeonInstanceID, { reason: "test" });
    if (expectedRow.job === "recover") {
      assert.equal((await runtime.completeMission(characterID, agentRecord)).success, false, "the item is not back yet");
      const grant = itemStore.grantItemsToOwnerLocation(characterID, agent.stationID, HANGAR,
        [{ itemType: expectedRow.itemTypeID, quantity: 1 }]);
      assert.equal(grant.success, true);
    }
    const done = await runtime.completeMission(characterID, agentRecord);
    assert.equal(done.success, true, JSON.stringify(done));
  } finally {
    sessionRegistry.unregister(session);
  }
}

function progressOf(characterID, agentID) {
  const saved = missionState.getCharacterStateSnapshot(characterID)[chains.CHAIN_ROOT] || {};
  return saved[String(agentID)] ? chains.normalizeProgress(saved[String(agentID)]) : null;
}

test.before(() => {
  if (needsReference.skip) return;
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
});
test.after(() => {
  if (framework) framework.uninstall();
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
});

test("R2/R4/R5: parts 2 and 3 are offered by the stock settlement, saved progress survives a reload, a quit closes the chain",
  needsReference, async () => {
    offeredPart = catalog.chains[0].parts[0];
    const chain = catalog.chains[0];
    install();
    const agent = realAgent(1);
    assert.ok(agent, "a real ordinary level 1 Security agent");
    const characterID = newPilot(agent);
    const charBefore = character.getCharacterRecord(characterID).balance;

    // Part 1: the test generator's first offer is the real part-1 shell. Accept and complete it.
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    const offered1 = runtime.getMissionRecord(characterID, agent.agentID);
    assert.equal(offered1.contentID, chain.parts[0]);
    assert.equal(offered1.rewards.isk, rowsByID.get(chain.parts[0]).reward.isk,
      "part 1 pays the level x difficulty table too");
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID).runtimeStatus, "accepted");
    await complete(characterID, agent, rowsByID.get(chain.parts[0]));

    // The stock settlement offered part 2 at the same agent, with its level x difficulty reward.
    const offered2 = runtime.getMissionRecord(characterID, agent.agentID);
    assert.ok(offered2, "part 2 was offered by the stock continuation path");
    assert.equal(offered2.contentID, chain.parts[1], "the next part of the same chain");
    assert.equal(offered2.runtimeStatus, "offered");
    assert.equal(offered2.agentID, agent.agentID, "offered at the agent the pilot completed part 1 at");
    const row2 = rowsByID.get(chain.parts[1]);
    assert.equal(offered2.rewards.isk, row2.reward.isk, "part 2 pays the level x difficulty table");
    assert.equal(offered2.rewards.bonusIsk, row2.reward.bonusISK);
    assert.ok(offered2.rewards.loyaltyPoints >= 1);
    let progress = progressOf(characterID, agent.agentID);
    assert.ok(progress, "part 1 is saved as completed");
    assert.deepEqual(progress.completedMissionIDs, [chain.parts[0]], "part 1 is saved as completed");

    // Part 2 completes, part 3 is offered.
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID).runtimeStatus, "accepted");
    await complete(characterID, agent, row2);
    const offered3 = runtime.getMissionRecord(characterID, agent.agentID);
    assert.ok(offered3, "part 3 was offered by the stock continuation path");
    assert.equal(offered3.contentID, chain.parts[2]);
    progress = progressOf(characterID, agent.agentID);
    assert.deepEqual(progress.completedMissionIDs.slice().sort(), [chain.parts[0], chain.parts[1]].sort());

    // R4: the row is durable and a reload keeps the next part offerable, completed parts never repeat.
    assert.equal(database.flushTableSync("missionRuntimeState").success, true);
    const persisted = database.readPersisted("missionRuntimeState", "/");
    assert.equal(persisted.success, true, JSON.stringify(persisted));
    const savedRoot = persisted.data && persisted.data.charactersByID &&
      persisted.data.charactersByID[String(characterID)] &&
      persisted.data.charactersByID[String(characterID)][chains.CHAIN_ROOT];
    assert.ok(savedRoot && savedRoot[String(agent.agentID)], "the progress root is in the persisted mission state");
    const reconciled = chains.reconcileProgress(savedRoot, index);
    assert.equal(reconciled.changed, false);
    assert.equal(chains.firstUncompletedPart(chain.key, reconciled.root[String(agent.agentID)], index), chain.parts[2],
      "after a reload the first uncompleted part is part 3, never part 1 or 2");
    // A stale ID is dropped by reconcile; a missing catalogue keeps everything.
    const stale = { [String(agent.agentID)]: { ...reconciled.root[String(agent.agentID)],
      completedMissionIDs: [...reconciled.root[String(agent.agentID)].completedMissionIDs, 999999999] } };
    assert.equal(chains.reconcileProgress(stale, index).changed, true);
    assert.deepEqual(chains.reconcileProgress(stale, index).root[String(agent.agentID)].completedMissionIDs.sort(),
      [chain.parts[0], chain.parts[1]].sort());
    assert.equal(chains.reconcileProgress(stale, { ok: false }).changed, false, "a broken catalogue never drops progress");

    // R5: accept part 3 and quit it (the client's Quit button is on an accepted mission): the chain is
    // marked closed at this agent, completed parts stay completed.
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID).runtimeStatus, "accepted");
    const quit = runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_QUIT);
    assert.equal(quit && quit.success, true, JSON.stringify(quit));
    const afterQuit = progressOf(characterID, agent.agentID);
    assert.equal(afterQuit.closedStatus, "quit");
    assert.deepEqual(afterQuit.completedMissionIDs.slice().sort(), [chain.parts[0], chain.parts[1]].sort(),
      "a quit never erases completed parts");
    assert.equal(chains.firstUncompletedPart(chain.key, afterQuit, index), chain.parts[2],
      "the chain re-offers the first uncompleted part after a quit");
    assert.ok(Number(character.getCharacterRecord(characterID).balance) > charBefore, "the pilot was paid for parts 1 and 2");
  });

test("MW4 an accepted part that times out closes the chain; an offer that times out does not", needsReference, () => {
  offeredPart = catalog.chains[0].parts[0];
  install();
  const agent = realAgent(1);
  const expire = (characterID) => {
    assert.equal(missionState.mutateCharacterState(characterID, (state) => {
      state.missionsByAgentID[String(agent.agentID)].expiresAtFileTime = "116444736010000000";
      return true;
    }).success, true);
    runtime.getJournalDetails(characterID); // the stock runtime expires on a read of the journal, not on a raw record read
    assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null, "the stock runtime expired it");
  };
  const offeredOnly = newPilot(agent);
  runtime.doAgentAction(offeredOnly, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  expire(offeredOnly);
  assert.equal(progressOf(offeredOnly, agent.agentID), null, "an expired offer closes nothing");
  const accepted = newPilot(agent);
  runtime.doAgentAction(accepted, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(accepted, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(runtime.getMissionRecord(accepted, agent.agentID).runtimeStatus, "accepted");
  expire(accepted);
  assert.equal(progressOf(accepted, agent.agentID)?.closedStatus, "quit");
});

test("R5 decline: a declined offer closes the chain at that agent and keeps completed parts", () => {
  const chain = catalog.chains[0];
  const nowMs = 1750000000000;
  let progress = chains.recordProgress(null, { missionID: chain.parts[0], event: "completed", nowMs, index });
  assert.deepEqual(progress.completedMissionIDs, [chain.parts[0]]);
  assert.equal(progress.closedStatus, null);
  progress = chains.recordProgress(progress, { missionID: chain.parts[1], event: "declined", nowMs, index });
  assert.equal(progress.closedStatus, "declined");
  assert.deepEqual(progress.completedMissionIDs, [chain.parts[0]]);
  progress = chains.recordProgress(progress, { missionID: chain.parts[1], event: "offered", nowMs, index });
  assert.equal(progress.closedStatus, "declined", "an offer does not reopen or close anything");
  progress = chains.recordProgress(progress, { missionID: chain.parts[1], event: "completed", nowMs, index });
  assert.equal(progress.closedStatus, null, "a later completion clears the closed status");
  assert.deepEqual(progress.completedMissionIDs.sort(), [chain.parts[0], chain.parts[1]].sort());
  // The same mission completing twice never doubles the record.
  progress = chains.recordProgress(progress, { missionID: chain.parts[1], event: "completed", nowMs, index });
  assert.equal(progress.completedMissionIDs.length, 2);
  // A non-chain mission at the same agent changes nothing.
  const before = JSON.stringify(progress);
  assert.equal(JSON.stringify(chains.recordProgress(progress, { missionID: 12345, event: "completed", nowMs, index })), before);
});

test("R6 missing/broken combat-global.json: no continuation and no progress loss; the switch rolls chains back", () => {
  assert.equal(chains.createChainIndex(null).ok, false);
  assert.equal(chains.createChainIndex({ chains: [], missions: [] }).ok, false);
  assert.equal(chains.continuationForMission(catalog.chains[0].parts[0], null, { ok: false }), null);
  const held = { 77: { version: 1, completedMissionIDs: [catalog.chains[0].parts[0]], closedStatus: null,
    lastUpdatedAtMs: 1 } };
  assert.deepEqual(chains.reconcileProgress(held, { ok: false }).root, held);
  const previous = process.env[chains.SWITCH_ENV];
  process.env[chains.SWITCH_ENV] = "0";
  try {
    assert.equal(chains.chainsEnabled(), false);
    assert.equal(chains.continuationForMission(catalog.chains[0].parts[0], null), null,
      "the rollback switch stops the continuation");
  } finally {
    if (previous === undefined) delete process.env[chains.SWITCH_ENV];
    else process.env[chains.SWITCH_ENV] = previous;
  }
  assert.equal(chains.chainsEnabled(), true, "chains are on by default (owner order 50)");
});

// ---- save path: the additive upgrade on an existing schema-35 store -----------------------------------

test("S1 an existing schema-35 mission store gains the chain tables in place, keeps its rows, idempotent", () => {
  const Database = require("better-sqlite3");
  const { missionRuntimeSchema } = require("../src/gameStore/shared-schema/missionRuntimeSchema");
  const { applySharedSchemaUpgrades } = require("../src/gameStore/shared-schema/upgrades");
  const db = new Database(":memory:");
  try {
    db.exec(missionRuntimeSchema({ includeLuChains: false }));
    const objects = () => new Set(db.prepare("SELECT name FROM sqlite_schema").all().map((row) => row.name));
    assert.equal(objects().has("mission_lu_chain_progress"), false, "the old schema has no chain tables");
    const upgraded = applySharedSchemaUpgrades(db, Database);
    assert.equal(upgraded.luMissionChainProgressTables, true, "the in-place addition ran");
    assert.equal(objects().has("mission_lu_chain_progress"), true);
    assert.equal(objects().has("mission_lu_chain_entries"), true);
    const characters = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = 'mission_characters_legacy_rows'").get();
    assert.match(characters.sql, /luMissionChainProgressByAgentID/, "the character document projects the new root");
    assert.equal(applySharedSchemaUpgrades(db, Database).luMissionChainProgressTables, false, "a second boot is a no-op");
  } finally {
    db.close();
  }
});

// ---- loot: every rat of every mission family drops loot ------------------------------------------------

test("L1 every rat of every mission family drops loot: the family's own profile on a guaranteed table", needsReference, () => {
  const npcData = require("../src/space/npc/npcData");
  const { rollNpcLootEntries } = require("../src/space/npc/npcLoot");
  assert.equal(globalLoot.ensureRowSource(), true, "the mission loot rows register");
  const tablesByID = new Map(lootData.tables.map((table) => [table.lootTableID, table]));
  const seenProfiles = new Set();
  const seenTables = new Set();
  const perGroup = {};
  for (const groupKey of GROUP_KEYS) {
    for (const row of catalog.missions.filter((mission) => mission.groupKey === groupKey)) {
      const site = catalog.sites[row.site];
      for (const wave of site.waves) {
        for (const [profileID, typeID, name] of wave.ships) {
          assert.ok(profileID.startsWith(`${globalLoot.PROFILE_PREFIX}${groupKey}_`),
            `${profileID} is a ${groupKey} mission-only profile`);
          const stockProfile = npcData.getNpcProfile(profileID.slice(`${globalLoot.PROFILE_PREFIX}${groupKey}_`.length));
          assert.ok(stockProfile, `stock counterpart of ${profileID} exists`);
          const profile = npcData.getNpcProfile(profileID);
          assert.ok(profile, `${profileID} resolves`);
          assert.equal(Number(profile.shipTypeID), Number(typeID), `${profileID} keeps the stock hull`);
          // Deserter groups rename the navy hull ("Republic Fleet Rupture" -> "Republic Deserter Rupture") and
          // drop its empire faction (12 Dec 2026); every other group keeps the stock row's name and faction.
          const { deserterNameOf } = require("../../tools/lu-mission-builder/globalRosters");
          assert.equal(profile.name, deserterNameOf(groupKey, stockProfile.name), `${profileID} keeps the stock name (deserters renamed)`);
          if (groupKey.endsWith("deserters")) assert.equal(Number(profile.factionID), 0, `${profileID} has no empire faction`);
          else assert.equal(Number(profile.factionID), Number(stockProfile.factionID), `${profileID} keeps the stock faction`);
          const table = npcData.getNpcLootTable(profile.lootTableID);
          assert.ok(table, `${profileID} -> ${profile.lootTableID} exists`);
          assert.equal(Number(table.emptyChance), 0, `${profileID}: ${profile.lootTableID} can never be empty`);
          assert.ok(Number(table.minEntries) >= 1, "at least one entry");
          assert.ok(Array.isArray(table.selectors) && table.selectors.length > 0, "real selectors");
          assert.ok(tablesByID.has(profile.lootTableID), "the table is in the generated file");
          // The real roller, with a fixed seed: an empty wreck fails the guarantee end to end.
          const rolled = rollNpcLootEntries(table, { seed: `${groupKey}:${profileID}` });
          assert.ok(rolled.length >= 1, `${profileID}: ${profile.lootTableID} rolled ${rolled.length} entries`);
          seenProfiles.add(profileID);
          seenTables.add(profile.lootTableID);
          perGroup[groupKey] = (perGroup[groupKey] || 0) + 1;
        }
      }
    }
  }
  assert.equal(Object.keys(perGroup).length, 13, "all thirteen families");
  // P3 resized to plain frigates and P4 gave every group its own roster; the rebuild after the five
  // deserter groups (5 Dec 2026) uses 151 distinct mission-only hulls across the 810 sites. The floor
  // still bites on a catalog that loses a family's ships.
  assert.ok(seenProfiles.size >= 151, `mission-only profiles used (${seenProfiles.size})`);
  for (const groupKey of GROUP_KEYS) assert.ok(perGroup[groupKey] > 0, `${groupKey} sites spawn rats`);
});

// ---- rewards: level x difficulty, authored on the shell the continuation pays ---------------------------

test("W1 every mission's reward is its level pay x its site difficulty, in band, and climbs with difficulty", () => {
  let checked = 0;
  for (const row of catalog.missions) {
    const site = catalog.sites[row.site];
    const expected = combatGlobalCatalog.rewardsFor(catalog, row.level, site.stats.ratio);
    assert.ok(row.reward, `${row.contentID}: the catalogue authors a reward`);
    assert.deepEqual(row.reward, expected, `${row.contentID}: reward = level pay x difficulty`);
    assert.ok(row.reward.isk >= 1 && row.reward.bonusISK >= 1 && row.reward.bonusMinutes >= 1);
    assert.equal(row.reward.baseLP, catalog.pay[row.level].baseLP, "LP is the level's pay");
    assert.ok(site.stats.ratio >= catalog.band.min && site.stats.ratio <= catalog.band.max);
    checked += 1;
  }
  assert.equal(checked, 1392);
  // Same group-level, different site difficulty: the harder site pays more ISK. (The sites are the stock
  // block-1 sites, so two of the five bases of a group-level differ in ratio at some level.)
  let compared = 0;
  for (const groupKey of GROUP_KEYS) {
    for (const level of Object.keys(catalog.pay)) {
      const rows = catalog.missions.filter((row) => row.groupKey === groupKey && row.level === Number(level));
      for (const left of rows) for (const right of rows) {
        if (catalog.sites[left.site].stats.ratio <= catalog.sites[right.site].stats.ratio) continue;
        assert.ok(left.reward.isk > right.reward.isk, `${left.contentID} pays more than ${right.contentID}`);
        compared += 1;
      }
    }
  }
  assert.ok(compared > 0, "at least one same-level difficulty pair exists");
  // The level table itself climbs.
  for (let level = 2; level <= 5; level += 1) {
    assert.ok(catalog.pay[level].isk > catalog.pay[level - 1].isk);
    assert.ok(catalog.pay[level].baseLP > catalog.pay[level - 1].baseLP);
  }
});

test("W2 the registered shell carries the ISK reward (the stock continuation pays it), and every part of a chain does", () => {
  const shells = combatGlobalCatalog.contentKind().shells(catalog);
  assert.equal(shells.length, 1392);
  const byID = new Map(shells.map((shell) => [shell.missionID, shell]));
  for (const chain of catalog.chains) {
    const rewards = chain.parts.map((id) => byID.get(id).missionRewards);
    for (const [position, reward] of rewards.entries()) {
      assert.equal(reward.reward.rewardTypeID, 29);
      assert.equal(reward.reward.rewardQuantity, rowsByID.get(chain.parts[position]).reward.isk);
      assert.equal(reward.bonusReward.rewardQuantity, rowsByID.get(chain.parts[position]).reward.bonusISK);
    }
    assert.ok(new Set(rewards.map((reward) => reward.reward.rewardQuantity)).size >= 1);
  }
  // go1q 67d: LP is not a shell field. The stock runtime pays the level's base LP x system security x
  // Division Connections for every part (agentMissionRuntime LU seam -> luMissions/globalMissionPay.js),
  // so the shell must not carry a flat LP the runtime would pay unscaled.
  const row = rowsByID.get(catalog.chains[0].parts[2]);
  assert.equal(byID.get(row.contentID).fixedLpRewardAlpha, 0, "no flat LP on the shell");
  assert.equal(byID.get(row.contentID).fixedLpRewardOmega, 0);
  assert.equal(byID.get(row.contentID).missionRewards.reward.rewardQuantity, row.reward.isk);
});
