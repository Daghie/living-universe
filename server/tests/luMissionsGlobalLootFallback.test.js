"use strict";

// 101 MW-7: a missing/unreadable combat-global-loot.json used to cache `data = null` for the process life, and every
// global mission site named a lu_global_<group>_<stock> profile that then did not exist: no rats until restart.
// Now the sites fall back to the stock profile (no guaranteed loot, but the rats spawn) and the boot says so once.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skipNoRef = reference.available ? false : (reference.reason || "no reference data");

const globalLoot = require("../src/_secondary/luMissions/globalLoot");
const combatGlobalCatalog = require("../src/_secondary/luMissions/combatGlobalCatalog");

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const catalog = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global.json"), "utf8"));

function spawnProfiles(template) {
  const out = [];
  const walk = (node) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") {
      if (typeof node.profileID === "string" && node.entityKind === "npc") out.push(node);
      Object.values(node).forEach(walk);
    }
  };
  walk(template);
  return out;
}

function withUnreadableLootFile(fn) {
  const realRead = fs.readFileSync;
  fs.readFileSync = function patched(file, ...rest) {
    if (String(file).endsWith("combat-global-loot.json")) throw Object.assign(new Error("ENOENT (test)"), { code: "ENOENT" });
    return realRead.call(this, file, ...rest);
  };
  globalLoot._testing.reset();
  try { return fn(); } finally { fs.readFileSync = realRead; globalLoot._testing.reset(); }
}

test("MW7-a loot file readable: every site rat names its group's lu_global_ profile (unchanged)", () => {
  globalLoot._testing.reset();
  const row = catalog.missions.find((mission) => mission.groupKey === "caldari_deserters");
  const source = combatGlobalCatalog.contentKind().templateSource(catalog);
  const template = source({ design: row.design, groupKey: row.groupKey, level: row.level });
  const npcs = spawnProfiles(template);
  assert.ok(npcs.length > 0);
  for (const npc of npcs) assert.ok(npc.profileID.startsWith("lu_global_caldari_deserters_"), npc.profileID);
});

test("MW7-b loot file unreadable: the rats still spawn, as their stock profiles; the failure is not cached as 'no rats'", () => {
  withUnreadableLootFile(() => {
    assert.equal(globalLoot.ensureRowSource(), false, "no rows to register");
    for (const groupKey of ["mordu", "caldari_deserters", "renegades"]) {
      const row = catalog.missions.find((mission) => mission.groupKey === groupKey);
      const source = combatGlobalCatalog.contentKind().templateSource(catalog);
      const template = source({ design: row.design, groupKey: row.groupKey, level: row.level });
      const npcs = spawnProfiles(template);
      assert.ok(npcs.length > 0, `${groupKey}: the site still has rats`);
      for (const npc of npcs) {
        assert.equal(npc.profileID.startsWith("lu_global_"), false, `${npc.profileID} must be the stock profile`);
        assert.equal(npc.spawnQuery, npc.profileID);
      }
    }
  });
});

test("MW7-b2 loot file unreadable: every fallback rat names a profile the stock NPC catalogue resolves (else they still do not spawn)", { skip: skipNoRef }, () => {
  const npcData = require("../src/space/npc/npcData");
  withUnreadableLootFile(() => {
    const source = combatGlobalCatalog.contentKind().templateSource(catalog);
    for (const groupKey of ["mordu", "caldari_deserters", "renegades"]) {
      const row = catalog.missions.find((mission) => mission.groupKey === groupKey);
      const npcs = spawnProfiles(source({ design: row.design, groupKey: row.groupKey, level: row.level }));
      assert.ok(npcs.length > 0, `${groupKey}: rats`);
      for (const npc of npcs) assert.ok(npcData.getNpcProfile(npc.profileID), `${groupKey}: ${npc.profileID} must resolve`);
    }
  });
});

test("MW7-c the boot says so once, in plain words: rats spawn without the guaranteed loot", () => {
  withUnreadableLootFile(() => {
    const log = require("../src/utils/logger");
    const warns = [];
    const realWarn = log.warn;
    log.warn = (line) => { warns.push(String(line)); };
    try {
      const result = require("../src/_secondary/luMissionsGlobalLoot/server").exec();
      assert.equal(result.registered, false);
    } finally { log.warn = realWarn; }
    assert.equal(warns.length, 1);
    assert.match(warns[0], /rats still spawn/u);
    assert.doesNotMatch(warns[0], /no rats to spawn/u);
  });
});
