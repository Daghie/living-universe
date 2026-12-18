"use strict";

// b31 (R17 C1, COORD-DECISION-b31-missions-R17-20261123.md): LU combat mission sites keep their own copy of their
// waves from birth (dungeonRuntime.createInstance), and pre-b31 live sites (no copy, objective not done) are purged once
// at boot so the mission runtime rebuilds them from wave 1 on the refreshed catalog (combatReseed.js).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("missionAuthority") && reference.linked.includes("dungeonAuthority")
    ? false
    : reference.reason || "mission/dungeon reference tables absent",
};
const { reseedPreSnapshotCombatSites } = require("../src/_secondary/luMissions/combatReseed");

function fakeRuntime(instances) {
  const byID = new Map(instances.map((instance) => [instance.instanceID, instance]));
  const purged = [];
  return {
    purged,
    listInstancesByLifecycle: (state) => [...byID.values()].filter((instance) => instance.lifecycleState === state)
      .map(({ instanceID, templateID }) => ({ instanceID, templateID })),
    getInstance: (id) => byID.get(id) || null,
    purgeInstance: (id) => { purged.push(id); byID.delete(id); },
    add: (instance) => byID.set(instance.instanceID, instance),
  };
}

test("re-seed: purges only live pre-b31 LU combat mission sites with the objective open; a second boot purges nothing", () => {
  const combat = "lu-missions:gen:combat:0:guristas:2";
  const owner = { missionRuntime: true };
  const runtime = fakeRuntime([
    { instanceID: 1, templateID: combat, lifecycleState: "active", runtimeFlags: owner, spawnState: {},
      metadata: { missionCharacterID: 9001, missionAgentID: 3001 } },
    { instanceID: 2, templateID: combat, lifecycleState: "active", runtimeFlags: { missionRuntime: true },
      spawnState: { populationHints: { encounters: [] } } },
    { instanceID: 3, templateID: combat, lifecycleState: "active", runtimeFlags: { missionRuntime: true }, spawnState: {},
      objectiveSatisfiedAtMs: 5 },
    { instanceID: 4, templateID: "lu-missions:gen:mining:1", lifecycleState: "active", runtimeFlags: { missionRuntime: true }, spawnState: {} },
    { instanceID: 5, templateID: "stock-dungeon-123", lifecycleState: "active", runtimeFlags: { missionRuntime: true }, spawnState: {} },
    { instanceID: 6, templateID: combat, lifecycleState: "active", runtimeFlags: {}, spawnState: {} },
  ]);
  const logged = [];
  const log = { info: (line) => logged.push(line), warn: (line) => logged.push(line) };
  const rebuilt = [];
  const missionRuntime = { rebuildAcceptedMissionSite: (characterID, agentID) => {
    rebuilt.push([characterID, agentID]);
    runtime.add({ instanceID: 99, templateID: combat, lifecycleState: "active", runtimeFlags: owner,
      spawnState: { populationHints: { encounters: [] } } });
    return { success: true };
  } };
  assert.deepEqual(reseedPreSnapshotCombatSites({ dungeonRuntime: runtime, missionRuntime, log }), { checked: 3, purged: 1, recreated: 1, kept: 2 });
  assert.deepEqual(runtime.purged, [1], "only the pre-b31 site whose objective is open");
  assert.match(logged[0], /1 pre-b31 live combat sites reset to wave 1 \(1 re-created\), 2 kept/);
  assert.deepEqual(rebuilt, [[9001, 3001]], "rebuilt through the mission runtime for the site's owner and agent");
  assert.deepEqual(reseedPreSnapshotCombatSites({ dungeonRuntime: runtime, missionRuntime, log }), { checked: 3, purged: 0, recreated: 0, kept: 3 },
    "the re-created site carries the copy: a second boot resets nothing");
});

test("snapshot: a new LU combat mission site carries its own copy of the waves; a non-mission instance does not", needsReference, () => {
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
  const content = require("../src/_secondary/luMissions/content");
  const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json"), "utf8"));
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
  const made = [];
  try {
    const row = catalog.missions.find((m) => m.level === 2 && m.job === "clear");
    const base = { templateID: row.templateID, solarSystemID: 30000142, position: { x: 1, y: 2, z: 3 }, lifecycleState: "active",
      siteKind: "mission", siteOrigin: "agentMission", instanceScope: "private" };
    const mission = dungeonRuntime.createInstance({ ...base, siteKey: "test:b31-snapshot:1", runtimeFlags: { missionRuntime: true } });
    made.push(mission.instanceID);
    const hints = dungeonRuntime.getInstance(mission.instanceID).spawnState.populationHints;
    assert.ok(hints && Array.isArray(hints.encounters) && hints.encounters.length > 0, "snapshot of the waves");
    assert.equal(hints.encounters.length, catalog.sites[row.site].waves.length);
    // R18: the stored copy is exactly the template path's full result (a raw template clone would miss the derived hints)
    const template = require("../src/services/dungeon/dungeonAuthority").getTemplateByID(row.templateID);
    assert.deepEqual(hints, require("../src/services/dungeon/dungeonUniverseSiteService").buildMissionPopulationHintsSnapshot(template));
    const plain = dungeonRuntime.createInstance({ ...base, siteKey: "test:b31-snapshot:2", runtimeFlags: {} });
    made.push(plain.instanceID);
    assert.equal(dungeonRuntime.getInstance(plain.instanceID).spawnState.populationHints, undefined);
  } finally {
    for (const id of made) dungeonRuntime.purgeInstance(id);
    missionAuthority.registerExternalMissions([], {}, "luMissions");
    templateRegistry._testing.reset();
  }
});

// R17 K1: the snapshot path (spawnState.populationHints) skips the template path's derived-mission-hints merge; the site
// a pilot meets must be the same either way (waves, props, completion, fetch) for every base and level.
test("K1 parity: resolved population hints are the same with and without the wave snapshot (one row per base x level)", needsReference, () => {
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
  const service = require("../src/services/dungeon/dungeonUniverseSiteService");
  const siteService = service._testing;
  const content = require("../src/_secondary/luMissions/content");
  const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json"), "utf8"));
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
  try {
    const seen = new Set();
    let compared = 0;
    for (const row of catalog.missions) {
      const key = `${row.base}:${row.level}:${row.job}`;
      if (seen.has(key) || row.factionKey !== "guristas") continue;
      seen.add(key);
      const template = dungeonAuthority.getTemplateByID(row.templateID);
      const base = { instanceID: 1, templateID: row.templateID, metadata: { missionRuntime: true }, runtimeFlags: { missionRuntime: true } };
      const fromTemplate = siteService.resolvePopulationHints({ ...base, spawnState: {} }, template);
      // the copy exactly as dungeonRuntime.createInstance writes it (template path's result incl. the derived mission hints:
      // roomCount, encounter, objectiveMarkers - a raw template copy lost those, R17 K1)
      const snapshot = service.buildMissionPopulationHintsSnapshot(template);
      const fromCopy = siteService.resolvePopulationHints({ ...base, spawnState: { populationHints: snapshot } }, template);
      assert.deepEqual(fromCopy, fromTemplate, `${row.templateID}`);
      compared += 1;
    }
    assert.equal(compared, 18 * 5 * 3, "13 original bases plus the 5 variety bases that run for Guristas (12 Dec 2026)");
  } finally {
    missionAuthority.registerExternalMissions([], {}, "luMissions");
    templateRegistry._testing.reset();
  }
});

// R17 K3: the re-seed on the REAL dungeonRuntime (no fake): a pre-b31 site (no copy) is purged, a b31 site is kept,
// no WARN, and a second pass purges nothing.
test("K3 re-seed on the real dungeonRuntime: pre-b31 site purged, b31 site kept, no WARN, second pass purges nothing", needsReference, () => {
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
  const content = require("../src/_secondary/luMissions/content");
  const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json"), "utf8"));
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
  const made = [];
  try {
    const row = catalog.missions.find((m) => m.level === 3 && m.job === "clear");
    const base = { templateID: row.templateID, solarSystemID: 30000142, position: { x: 1, y: 2, z: 3 }, lifecycleState: "active",
      siteKind: "mission", siteOrigin: "agentMission", instanceScope: "private", runtimeFlags: { missionRuntime: true } };
    // pre-b31: born without a copy (what every site accepted before the install looks like)
    const old = dungeonRuntime.createInstance({ ...base, siteKey: "test:b31-k3:old", spawnState: { populationHints: null },
      metadata: { missionCharacterID: 9100, missionAgentID: 3100 } });
    const fresh = dungeonRuntime.createInstance({ ...base, siteKey: "test:b31-k3:new" });
    made.push(fresh.instanceID);
    const warnings = [];
    const log = { info: () => {}, warn: (line) => warnings.push(line) };
    const calls = [];
    const missionRuntime = { rebuildAcceptedMissionSite: (characterID, agentID) => {
      calls.push([characterID, agentID]);
      return { success: Boolean(dungeonRuntime.createInstance({ ...base, siteKey: "test:b31-k3:old",
        metadata: { missionCharacterID: characterID, missionAgentID: agentID } })) };
    } };
    const first = reseedPreSnapshotCombatSites({ dungeonRuntime, missionRuntime, log });
    assert.equal(first.purged, 1);
    assert.equal(first.recreated, 1);
    assert.deepEqual(calls, [[9100, 3100]], "the mission runtime rebuilds it for the site's owner");
    assert.ok(!dungeonRuntime.getInstance(old.instanceID), "pre-b31 site purged");
    const reborn = dungeonRuntime.findInstanceBySiteKey("test:b31-k3:old", { activeOnly: true, full: true });
    assert.ok(reborn && reborn.instanceID !== old.instanceID, "re-created under the same site key");
    made.push(reborn.instanceID);
    assert.ok(reborn.spawnState.populationHints && reborn.spawnState.populationHints.encounters.length > 0, "the re-created site has the copy");
    assert.ok(dungeonRuntime.getInstance(fresh.instanceID), "b31 site kept");
    assert.deepEqual(warnings, []);
    assert.equal(reseedPreSnapshotCombatSites({ dungeonRuntime, missionRuntime, log }).purged, 0, "second pass purges nothing");
  } finally {
    for (const id of made) if (dungeonRuntime.getInstance(id)) dungeonRuntime.purgeInstance(id);
    missionAuthority.registerExternalMissions([], {}, "luMissions");
    templateRegistry._testing.reset();
  }
});
