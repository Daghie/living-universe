"use strict";

// b31 missions K4 + K2a (R17 K4, coord decision COORD-DECISION-b31-missions-R17-20261123.md C1): an LU combat mission
// accepted BEFORE b31 survives the b31 install. Three cold processes on ONE scratch store (child-process pattern of
// luMissionSampleRestartWorld.test.js), all on this tree's code:
//   boot 1 = the pre-b31 world: the INSTALLED b30.3 combat catalog (c7dbbab39, the 450 v1 missions; vendored fixture) is registered, an L2
//            CLEAR job on a 2+ room site is accepted, its site loses the b31 wave copy (pre-b31 sites had none), wave 1
//            dies, the pilot enters the LAST room and kills part of it; saved.
//   boot 2 = b31: the site runtime sync starts first (bootstrap order), then the re-seed: the old site is purged and
//            re-created from wave 1 with the copy, an INFO line says so, no ship/wreck of the old instance is left in
//            space (K2a; runtime API only, no store reads); the pilot fights the new site without talking to the agent,
//            turns in and is paid the OLD offer (58,500 ISK + bonus), not the b31 table.
//   boot 3 = b31 again: the re-seed resets nothing.
// RED: on 83cab30d7 (re-seed purged but did not re-create) the site is gone and the mission cannot be finished.

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const path = require("node:path");
const reference = require("./helpers/referenceData");
const world = reference.linkWorldData();
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
// The installed b30.3 combat catalog (R18 / coord: c7dbbab39, the 450 v1 missions owners' worlds were written with), vendored
// as tests/fixtures/luMissionsCombat-b303-c7dbbab39.json so the row never skips and never reads git objects (order 33: the
// repo's .git lives on the game drive). Made once with
//   git show c7dbbab39:server/src/_secondary/luMissions/generated/combat.json > tests/fixtures/luMissionsCombat-b303-c7dbbab39.json
// K4_OLD_CATALOG may point at another copy of the same file. A skip is NOT evidence (rule 28).
const OLD_CATALOG = process.env.K4_OLD_CATALOG || path.join(__dirname, "fixtures", "luMissionsCombat-b303-c7dbbab39.json");
const skip = !OLD_CATALOG || !fs.existsSync(OLD_CATALOG)
  ? `K4 NOT RUN: old catalog missing (${OLD_CATALOG}; fixture or K4_OLD_CATALOG, installed b30.3 c7dbbab39) - a skip is NOT evidence`
  : world.available
  ? reference.requireTables(["dungeonAuthority", "agentAuthority", "missionAuthority", "npcProfiles", "npcLootTables"]) || false
  : world.reason;
const test = require("node:test");
const assert = require("node:assert/strict");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

const SRC = path.resolve(__dirname, "../src");
const CHAR = 140019901;

function run(catalogFile, input, body) {
  const source = SRC;
  const script = `(async () => {
    const assert = require("node:assert/strict"), path = require("node:path"), fs = require("node:fs");
    const source = ${JSON.stringify(source)};
    const req = (rel) => require(path.join(source, rel));
    const IN = ${JSON.stringify(input || {})};
    const db = req("gameStore");
    const character = req("services/character/characterState");
    const agentAuthority = req("services/agent/agentAuthority");
    const missionAuthority = req("services/agent/missionAuthority");
    const runtime = req("services/agent/agentMissionRuntime");
    const dungeonRuntime = req("services/dungeon/dungeonRuntime");
    const siteService = req("services/dungeon/dungeonUniverseSiteService");
    const { destroyCombatEntity } = req("space/runtime/combatDestruction");
    const space = req("space/runtime");
    const content = req("_secondary/luMissions/content");
    const templateRegistry = req("_secondary/luMissions/templateRegistry");
    const { createLuMissionFramework } = req("_secondary/luMissions/framework");
    const { createCombatMissions } = req("_secondary/luMissions/combatMissions");
    const contentIds = req("_secondary/luMissions/contentIds");
    const CATALOG_FILE = ${JSON.stringify(catalogFile)};
    const CATALOG = JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8"));
    const generated = path.join(source, "_secondary/luMissions/generated");
    content.registerContent({ missionAuthority, templateRegistry,
      readCatalog: (file) => JSON.parse(fs.readFileSync(file === "combat.json" ? CATALOG_FILE : path.join(generated, file), "utf8")) });
    siteService.startRuntimeSync(); // bootstrap order: the site runtime sync (instance-removed listener) runs before the re-seed
    const CHAR = ${CHAR};
    const findAgent = () => {
      const securityBands = req("space/securityBands");
      const pirates = req("space/npc/pirateFactionPolicy");
      return agentAuthority.listAgents().find((row) => row.level === 2 && row.missionKind === "encounter" &&
        row.isInSpace !== true && row.stationID > 0 && missionAuthority.isOrdinarySecurityAgent(row) &&
        securityBands.getSecurityBand(row.solarSystemID) === "highsec" &&
        pirates.resolvePirateFactionKeyForSystem(row.solarSystemID) === "guristas");
    };
    const install = (contentID, agent) => {
      const framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
      framework.addGenerator(createCombatMissions({
        catalog: { ...CATALOG, missions: CATALOG.missions.filter((m) => m.contentID === contentID) },
        agentIndex: { get: () => ({ band: "highsec", level: 2, pirateKey: "guristas", solarSystemID: agent.solarSystemID }) },
        isOrdinarySecurityAgent: () => true,
        securityOf: () => 0.9,
        settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4 }),
      }));
      framework.install();
      return framework;
    };
    const waveIDs = (instanceID, key) => {
      const instance = dungeonRuntime.getInstance(instanceID);
      const state = instance && instance.spawnState && instance.spawnState.encounterStatesByKey &&
        instance.spawnState.encounterStatesByKey[key];
      return state && Array.isArray(state.spawnedEntityIDs) ? state.spawnedEntityIDs.map(Number) : [];
    };
    const scene = (systemID) => space.ensureScene(systemID);
    const live = (systemID, ids) => ids.map((id) => scene(systemID).getEntityByID(id)).filter(Boolean);
    let clock = Date.now();
    const kill = (systemID, entities) => {
      for (const entity of entities) destroyCombatEntity(scene(systemID), entity, { attackerCharacterID: CHAR, reason: "test" });
      siteService.tickSceneSiteBehaviors(scene(systemID), { nowMs: clock += 1000 });
    };
    const save = () => { const flushed = db.flushAllSync(); assert.notEqual(flushed && flushed.success, false, JSON.stringify(flushed)); };
    const out = (value) => console.log("OUT=" + JSON.stringify(value));
    ${body}
    siteService.stopRuntimeSync();
    process.exit(0);
  })().catch((error) => { console.error(error); process.exit(1); });`;
  const result = spawnSync(process.execPath, ["-e", script], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  const line = String(result.stdout).split(/\r?\n/).find((row) => row.startsWith("OUT="));
  return line ? JSON.parse(line.slice(4)) : null;
}

test("K4 stuck case across a real restart: pre-b31 accept -> b31 boot re-seeds + re-creates -> clear, turn in, OLD pay; 2nd boot resets nothing", { skip }, (t) => {
  const CURRENT = path.join(SRC, "_secondary/luMissions/generated/combat.json");
  const before = run(OLD_CATALOG, {}, `
    const agent = findAgent();
    assert.ok(agent, "an L2 high-sec Security agent in a Guristas system");
    const row = CATALOG.missions.find((m) => m.job === "clear" && m.level === 2 && m.factionKey === "guristas" &&
      CATALOG.sites[m.site].rooms.length >= 2);
    assert.ok(row, "an L2 clear job on a 2+ room site in the OLD catalog");
    install(row.contentID, agent);
    character.writeCharacterRecord(CHAR, { characterID: CHAR, characterName: "K4 pilot", corporationID: 1000009,
      homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
      solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [] });
    runtime.doAgentAction(CHAR, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    runtime.doAgentAction(CHAR, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    const record = runtime.getMissionRecord(CHAR, agent.agentID);
    assert.equal(record && record.contentID, row.contentID);
    // a pre-b31 site had no wave copy: drop the one this tree writes at birth (runtime API, the seeded pre-b31 state)
    dungeonRuntime.mergeSpawnState(record.dungeonInstanceID, { populationHints: null });
    const instance = dungeonRuntime.getInstance(record.dungeonInstanceID);
    const systemID = Number(instance.solarSystemID) || agent.solarSystemID;
    assert.equal(siteService.ensureSiteContentsMaterialized(scene(systemID), instance, { spawnEncounters: true, broadcast: false }).success, true);
    const site = templateRegistry.getTemplate(contentIds.templateIDForContent(row.contentID));
    const encounters = site.populationHints.encounters;
    kill(systemID, live(systemID, waveIDs(instance.instanceID, encounters[0].key)));
    const lastRoom = CATALOG.sites[row.site].rooms.at(-1).key;
    siteService.triggerSiteEncounter(scene(systemID), dungeonRuntime.getInstance(instance.instanceID), "on_room_active", { roomKey: lastRoom, broadcast: false });
    const inLast = encounters.find((e) => e.roomKey === lastRoom && e.trigger === "on_room_active");
    const lastShips = live(systemID, waveIDs(instance.instanceID, inLast.key));
    assert.ok(lastShips.length > 0, "the last room's wave is in space");
    kill(systemID, lastShips.slice(0, 1));
    const copy = Boolean(dungeonRuntime.getInstance(instance.instanceID).spawnState.populationHints);
    save();
    out({ contentID: row.contentID, agentID: agent.agentID, systemID, oldInstanceID: instance.instanceID, siteKey: instance.siteKey,
      isk: record.rewards.isk, bonus: record.rewards.bonusIsk, oldShape: encounters.map((e) => e.trigger), copy });
  `);
  t.diagnostic(`boot 1 (installed b30.3 catalog): ${JSON.stringify(before)}`);
  assert.equal(before.copy, false, "a pre-b31 site has no wave copy");

  const after = run(CURRENT, before, `
    const agent = agentAuthority.getAgentByID(IN.agentID);
    install(IN.contentID, agent);
    const logged = [];
    let counts = null;
    try {
      counts = req("_secondary/luMissions/combatReseed").reseedPreSnapshotCombatSites({ dungeonRuntime, missionRuntime: runtime,
        log: { info: (line) => logged.push(line), warn: (line) => logged.push("WARN " + line) } });
    } catch (error) { logged.push("NO RESEED " + error.message); }
    const oldGone = !dungeonRuntime.getInstance(IN.oldInstanceID);
    const reborn = dungeonRuntime.findInstanceBySiteKey(IN.siteKey, { activeOnly: true, full: true });
    if (!reborn) { out({ counts, logged, oldGone, reborn: null }); siteService.stopRuntimeSync(); process.exit(0); }
    const all = (systemID) => [...(scene(systemID).dynamicEntities ? scene(systemID).dynamicEntities.values() : []),
      ...(scene(systemID).staticEntities || [])];
    const orphans = all(IN.systemID).filter((e) => e && Number(e.dungeonSiteInstanceID) === Number(IN.oldInstanceID)).length;
    const record0 = runtime.getMissionRecord(CHAR, IN.agentID);
    const recordFollows = record0 && Number(record0.dungeonInstanceID) === Number(reborn.instanceID);
    // the pilot warps to the bookmark without talking to the agent: the site in space is materialized and fought
    assert.equal(siteService.ensureSiteContentsMaterialized(scene(IN.systemID), dungeonRuntime.getInstance(reborn.instanceID),
      { spawnEncounters: true, broadcast: false }).success, true);
    const site = templateRegistry.getTemplate(contentIds.templateIDForContent(IN.contentID));
    const encounters = site.populationHints.encounters;
    const seen = [];
    for (let i = 0; i < encounters.length; i += 1) {
      const enc = encounters[i];
      if (!waveIDs(reborn.instanceID, enc.key).length) {
        if (enc.trigger === "on_room_active") {
          siteService.triggerSiteEncounter(scene(IN.systemID), dungeonRuntime.getInstance(reborn.instanceID), "on_room_active", { roomKey: enc.roomKey, broadcast: false });
        } else if (enc.trigger === "timer") {
          siteService.tickSceneSiteBehaviors(scene(IN.systemID), { nowMs: clock += (enc.delaySeconds + 5) * 1000 });
        } else {
          siteService.tickSceneSiteBehaviors(scene(IN.systemID), { nowMs: clock += 1000 });
        }
      }
      const ships = live(IN.systemID, waveIDs(reborn.instanceID, enc.key));
      seen.push(enc.key + ":" + enc.trigger + ":" + ships.length);
      kill(IN.systemID, ships);
    }
    for (const enc of encounters) kill(IN.systemID, live(IN.systemID, waveIDs(reborn.instanceID, enc.key)));
    const synced = runtime.syncMissionRecordForDungeonInstance(reborn.instanceID, { characterID: CHAR, agentID: IN.agentID }) ||
      runtime.getMissionRecord(CHAR, IN.agentID);
    const done = synced.objectiveCompleted === true;
    const balance0 = Number(character.getCharacterRecord(CHAR).balance || 0);
    const completed = await runtime.completeMission(CHAR, agent);
    let gained = 0;
    for (let tries = 0; tries < 50 && gained === 0; tries += 1) {
      gained = Number(character.getCharacterRecord(CHAR).balance || 0) - balance0;
      if (gained === 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    save();
    out({ counts, logged, oldGone, rebornID: reborn.instanceID, copy: Boolean(reborn.spawnState.populationHints), orphans,
      recordInstance: record0 && record0.dungeonInstanceID, recordFollows, newShape: encounters.map((e) => e.trigger), seen, done,
      completed: completed && completed.success, completeError: completed && completed.errorMsg, gained, newTableIsk: CATALOG.pay[2].isk });
  `);
  t.diagnostic(`boot 2 (b31): ${JSON.stringify(after)}`);
  assert.ok(after.reborn !== null, `the mission still has a site after the b31 boot (${JSON.stringify(after.logged)})`);
  assert.deepEqual(after.counts, { checked: 1, purged: 1, recreated: 1, kept: 0 }, "one pre-b31 site reset and re-created");
  assert.ok(after.logged.some((line) => /combat re-seed \(b31\): 1 pre-b31 live combat sites reset to wave 1 \(1 re-created\)/.test(line)),
    "the INFO re-seed line");
  assert.equal(after.logged.filter((line) => line.startsWith("WARN")).length, 0);
  assert.equal(after.oldGone, true, "the old instance is gone");
  assert.equal(after.copy, true, "the re-created site carries the wave copy");
  assert.equal(after.orphans, 0, "K2a: no ship or wreck of the old instance is left in space");
  assert.equal(after.recordFollows, true, "the accepted mission record points at the rebuilt site");
  assert.equal(after.done, true, "the re-created site can be cleared: objective done");
  assert.equal(after.completed, true, `turn-in accepted (${after.completeError || ""})`);
  assert.equal(after.gained, before.isk + before.bonus, "paid the OLD offer (ISK + bonus in time), not the b31 table");

  const third = run(CURRENT, before, `
    const counts = req("_secondary/luMissions/combatReseed").reseedPreSnapshotCombatSites({ dungeonRuntime, missionRuntime: runtime });
    out({ counts });
  `);
  t.diagnostic(`boot 3 (b31): ${JSON.stringify(third)}`);
  assert.equal(third.counts.purged, 0, "a second b31 boot resets nothing");
});
