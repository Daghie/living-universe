"use strict";

// LU mission sample: an accepted combat mission survives a REAL process restart through the real
// direct-persistence store (Test Orch, 9 Nov). Rows (Test Orch 2548482f ruling on M10):
//   M10a - the site is re-found exactly once. A picket still alive at the save had transient hulls,
//          which a restart loses; stock rehydrateMissingEncounterStates (dungeonUniverseSiteService)
//          resets that wave and it is re-created exactly ONCE: same deterministic IDs, one spawn (spawnCount 3 hulls),
//          three live hulls -- never six, never zero.
//   M10b - a picket killed before the save stays cleared after the restart: no hulls come back,
//          the wave state stays cleared, and only the post behind the gate is left to fight.
// Child-process pattern of npcRestockSqliteRestart.test.js. World lane: the site needs a real scene.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData");
const world = reference.linkWorldData();
const skip = world.available
  ? reference.requireTables(["dungeonAuthority", "agentAuthority", "missionAuthority", "npcProfiles"]) || false
  : world.reason;
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

const SOURCE = path.resolve(__dirname, "../src");

// One cold process against the shared scratch store. `body` runs with the helpers below in scope and
// may print one JSON line prefixed "OUT=" for the test to compare across the restart.
function run(characterID, body) {
  const script = `(async () => {
    const assert = require("node:assert/strict"), path = require("node:path");
    const source = ${JSON.stringify(SOURCE)};
    const req = (rel) => require(path.join(source, rel));
    const db = req("gameStore");
    const character = req("services/character/characterState");
    const agentAuthority = req("services/agent/agentAuthority");
    const missionAuthority = req("services/agent/missionAuthority");
    const runtime = req("services/agent/agentMissionRuntime");
    const dungeonRuntime = req("services/dungeon/dungeonRuntime");
    const siteService = req("services/dungeon/dungeonUniverseSiteService");
    const { destroyCombatEntity } = req("space/runtime/combatDestruction");
    const registry = req("_secondary/luMissionSample/luMissionSampleRegistry");
    const space = req("space/runtime");
    registry.register({ agentAuthority, missionAuthority });
    siteService.startRuntimeSync();
    const CHAR = ${Number(characterID)}, AGENT = 3990001, SYSTEM = 30001363;
    const waveState = (instanceID, key) => {
      const instance = dungeonRuntime.getInstance(instanceID);
      const state = instance && instance.spawnState && instance.spawnState.encounterStatesByKey &&
        instance.spawnState.encounterStatesByKey[key];
      return state || {};
    };
    const waveIDs = (instanceID, key) => {
      const ids = waveState(instanceID, key).spawnedEntityIDs;
      return Array.isArray(ids) ? ids.map(Number) : [];
    };
    const missionInstances = () => dungeonRuntime.listInstancesByTemplate("lu-missions:sample-combat-1")
      .map((row) => dungeonRuntime.getInstance(row.instanceID))
      .filter((instance) => instance && Number(instance.metadata && instance.metadata.missionCharacterID) === CHAR);
    const scene = () => space.ensureScene(SYSTEM);
    const materialize = (instanceID) => siteService.ensureSiteContentsMaterialized(scene(),
      dungeonRuntime.getInstance(instanceID), { spawnEncounters: true, broadcast: false });
    const live = (ids) => ids.map((id) => scene().getEntityByID(id)).filter(Boolean);
    const kill = (ids) => {
      for (const entity of live(ids)) destroyCombatEntity(scene(), entity, { attackerCharacterID: CHAR, reason: "test" });
      siteService.tickSceneSiteBehaviors(scene(), { nowMs: Date.now() });
    };
    const siteHulls = (instanceID) => [...(scene().dynamicEntities ? scene().dynamicEntities.values() : [])]
      .filter((entity) => entity && entity.kind !== "wreck" && Number(entity.dungeonSiteInstanceID) === Number(instanceID))
      .length;
    const sync = (instanceID) => runtime.syncMissionRecordForDungeonInstance(instanceID, { characterID: CHAR, agentID: AGENT }) ||
      runtime.getMissionRecord(CHAR, AGENT);
    const acceptFresh = () => {
      character.writeCharacterRecord(CHAR, { characterID: CHAR, characterName: "Restart pilot " + CHAR, corporationID: 1000009,
        homeStationID: 60003925, cloneStationID: 60003925, stationID: 60003925, solarSystemID: SYSTEM,
        balance: 0, implants: [], boosters: [] });
      runtime.doAgentAction(CHAR, AGENT, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
      runtime.doAgentAction(CHAR, AGENT, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
      const mission = runtime.getMissionRecord(CHAR, AGENT);
      assert.equal(mission.runtimeStatus, "accepted");
      return mission;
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

test("M10a restart: the accepted mission re-finds one instance; a live picket is re-created exactly once", { skip }, (t) => {
  const before = run(140000801, `
    const mission = acceptFresh();
    assert.equal(materialize(mission.dungeonInstanceID).success, true);
    assert.equal(waveIDs(mission.dungeonInstanceID, "wave_01").length, 3);
    assert.equal(missionInstances().length, 1);
    save();
    out({ instanceID: mission.dungeonInstanceID, ids: waveIDs(mission.dungeonInstanceID, "wave_01"),
      spawnedAtMs: waveState(mission.dungeonInstanceID, "wave_01").spawnedAtMs });
  `);
  const after = run(140000801, `
    const mission = runtime.getMissionRecord(CHAR, AGENT);
    assert.equal(mission.runtimeStatus, "accepted", "the accepted mission survived the restart");
    assert.equal(mission.contentID, 910000001);
    assert.equal(mission.dungeonTemplateID, "lu-missions:sample-combat-1");
    const synced = sync(mission.dungeonInstanceID);
    assert.equal(missionInstances().length, 1, "exactly one private instance after the restart");
    materialize(synced.dungeonInstanceID);
    materialize(synced.dungeonInstanceID);
    const ids = waveIDs(synced.dungeonInstanceID, "wave_01");
    const state = waveState(synced.dungeonInstanceID, "wave_01");
    out({ instanceID: synced.dungeonInstanceID, ids, spawnedAtMs: state.spawnedAtMs, spawnCount: state.spawnCount,
      rehydratedAtMs: state.lastRehydratedAtMs || 0, live: live(ids).length,
      instanceHulls: siteHulls(synced.dungeonInstanceID),
      post: waveIDs(synced.dungeonInstanceID, "wave_02").length });
  `);
  t.diagnostic(`before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
  assert.equal(after.instanceID, before.instanceID, "the same instance is re-found");
  assert.deepEqual(after.ids, before.ids, "the same three picket IDs (deterministic), no extra hulls");
  assert.ok(after.rehydratedAtMs > 0, "the lost transient picket was reset by the stock rehydrate path");
  assert.ok(after.spawnedAtMs >= before.spawnedAtMs);
  assert.equal(after.spawnCount, 3, "one spawn of three hulls recorded");
  assert.equal(after.instanceHulls, 3, "exactly three hulls of this site in the scene after two materialize calls");
  assert.equal(after.live, 3, "three live picket hulls after the restart: not six, not zero");
  assert.equal(after.post, 0, "the post is still behind the gate");
});

test("M10b restart: a picket killed before the save stays cleared; only the post remains", { skip }, (t) => {
  const before = run(140000802, `
    const mission = acceptFresh();
    assert.equal(materialize(mission.dungeonInstanceID).success, true);
    const ids = waveIDs(mission.dungeonInstanceID, "wave_01");
    assert.equal(ids.length, 3);
    kill(ids);
    assert.equal(live(ids).length, 0);
    assert.equal(sync(mission.dungeonInstanceID).objectiveCompleted, false, "the post is still to do");
    const state = waveState(mission.dungeonInstanceID, "wave_01");
    save();
    out({ ids, remaining: (state.remainingEntityIDs || []).length, completedAtMs: state.completedAtMs || 0 });
  `);
  const after = run(140000802, `
    const mission = runtime.getMissionRecord(CHAR, AGENT);
    assert.equal(mission.runtimeStatus, "accepted");
    const synced = sync(mission.dungeonInstanceID);
    materialize(synced.dungeonInstanceID);
    const state = waveState(synced.dungeonInstanceID, "wave_01");
    const ids = waveIDs(synced.dungeonInstanceID, "wave_01");
    const livePicket = live(ids).length;
    const remaining = (state.remainingEntityIDs || []).length;
    const completedAtMs = state.completedAtMs || 0;
    // Gate: the post spawns; killing it alone finishes the mission, because the picket stays cleared.
    siteService.triggerSiteEncounter(scene(), dungeonRuntime.getInstance(synced.dungeonInstanceID), "on_room_active",
      { roomKey: "room:lu-post", broadcast: false });
    const post = waveIDs(synced.dungeonInstanceID, "wave_02");
    kill(post);
    out({ ids, livePicket, remaining, completedAtMs, post: post.length,
      done: sync(synced.dungeonInstanceID).objectiveCompleted === true });
  `);
  t.diagnostic(`before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
  assert.deepEqual(after.ids, before.ids, "no new picket was spawned");
  assert.equal(after.livePicket, 0, "no picket hulls come back after the restart");
  assert.equal(after.remaining, 0, "the wave state stays cleared");
  assert.equal(after.completedAtMs, before.completedAtMs, "the cleared time is the persisted one");
  assert.equal(after.post, 3, "the gate still opens the post");
  assert.equal(after.done, true, "killing the post alone completes: the cleared picket counts as cleared");
});
