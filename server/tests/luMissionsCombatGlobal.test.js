"use strict";

// +510 global combat missions (owner GO 2 Dec 2026): block 2, the combatGlobal catalog kind and the
// P1 skeleton. Design: internal-docs/11-missions-500-plan-20261202.md sections 3-6; ID plan
// server/src/_secondary/luMissions/combatGlobalPlan.js.
//
// Rows that bite (they fail on 6b2ffaa6c, which has no block-2 kind or catalog; and on e36cdeb2c the
// count is still block 2 only):
//   - count 1,980 (1,170 combat + 810 combatGlobal), the old 1,170 IDs unchanged;
//   - block-2 round-trip, placeholders for the whole plan, shells and templates of every row;
//   - every rat of every site has a loot table that can drop (a rat on the empty pending table fails);
//   - every reward is inside the level/difficulty band, and an off-band difficulty throws.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };

const contentIds = require("../src/_secondary/luMissions/contentIds");
const combatCatalog = require("../src/_secondary/luMissions/combatCatalog");
const combatGlobalCatalog = require("../src/_secondary/luMissions/combatGlobalCatalog");
const plan = require("../src/_secondary/luMissions/combatGlobalPlan");
const content = require("../src/_secondary/luMissions/content");

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const CATALOG_PATH = path.join(GENERATED, "combat-global.json");
const COMBAT_PATH = path.join(GENERATED, "combat.json");
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const combatCatalogData = JSON.parse(fs.readFileSync(COMBAT_PATH, "utf8"));
const kind = combatGlobalCatalog.contentKind();
const templateOf = kind.templateSource(catalog);

const GROUP_KEYS = contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS;
const SITE_CAPS = { npcsPerWave: 96, gates: 6, containers: 24, exactProps: 512 };
const byContentID = new Map(catalog.missions.map((row) => [row.contentID, row]));
const rowOf = (contentID) => byContentID.get(contentID);

// ---- IDs and count ---------------------------------------------------------------------------------------

// Variety batch (12 Dec 2026): the 810 original missions (each group's first five bases) plus the later bases each group
// also runs (combatGlobalPlan GROUP_BASE_INDEXES): 1392 in all.
const GLOBAL_TOTAL = 1392;
const BLOCK1_TOTAL = 1650;
test("1392 global missions: 13 groups x their levels x their base designs x 3 jobs (810 from the first five bases), blocks 2+3, 1:1 with templates", () => {
  assert.equal(catalog.missions.length, GLOBAL_TOTAL);
  assert.equal(catalog.missions.filter((row) => plan.GROUP_BASE_INDEXES[row.groupKey].indexOf(Math.floor(row.design / 3)) < 5).length, 810);
  assert.equal(Object.keys(catalog.sites).length, GLOBAL_TOTAL, "one site per mission (P1 skeleton)");
  assert.equal(Object.keys(catalog.text).length, GLOBAL_TOTAL, "one text per mission (per-group generated words)");
  const ids = new Set();
  for (const row of catalog.missions) {
    assert.ok(!ids.has(row.contentID), `duplicate ${row.contentID}`);
    ids.add(row.contentID);
    const parsed = contentIds.parseContentID(row.contentID);
    assert.deepEqual(parsed, { kind: "combatGlobal", design: row.design, groupKey: row.groupKey, level: row.level });
    assert.equal(contentIds.templateIDForContent(row.contentID), row.templateID);
    assert.equal(contentIds.contentIDForTemplate(row.templateID), row.contentID);
    assert.equal(row.design, Math.floor(row.design / 3) * 3 + ["clear", "destroy", "recover"].indexOf(row.job));
  }
  for (const groupKey of GROUP_KEYS) {
    const levels = plan.GROUP_LEVELS[groupKey];
    for (const level of levels) {
      const rows = catalog.missions.filter((row) => row.groupKey === groupKey && row.level === level);
      const wanted = plan.GROUP_BASE_INDEXES[groupKey].length * 3;
      assert.equal(rows.length, wanted, `${groupKey} L${level}: ${wanted / 3} bases x 3 jobs`);
      assert.equal(new Set(rows.map((row) => row.design)).size, wanted, `${groupKey} L${level}: distinct designs`);
    }
  }
  const total = GROUP_KEYS.reduce((sum, groupKey) => sum + plan.GROUP_LEVELS[groupKey].length * plan.GROUP_BASE_INDEXES[groupKey].length * 3, 0);
  assert.equal(total, GLOBAL_TOTAL);
});

test("count pin: 1,650 block-1 missions (the 1,170 original IDs unchanged) and 1,392 block-2+3 missions register (3,042 combat in total)", () => {
  assert.equal(combatCatalogData.missions.length, BLOCK1_TOTAL);
  assert.equal(combatCatalogData.missions.filter((row) => row.design < 39).length, 1170, "the original block 1 is untouched");
  for (const row of combatCatalogData.missions) {
    assert.equal(contentIds.parseContentID(row.contentID).kind, "combat", `old ID ${row.contentID} keeps its kind`);
    assert.ok(row.contentID < contentIds.COMBAT_GLOBAL_BASE, "no block-1 ID moved into block 2");
  }
  const registered = [];
  const result = content.registerContent({
    missionAuthority: { registerExternalMissions: (shells) => { registered.push(...shells); return { accepted: shells.map((shell) => shell.missionID), refused: [] }; } },
    templateRegistry: { setSource() {}, setLog() {} },
  });
  assert.equal(result.counts.combat, BLOCK1_TOTAL);
  assert.equal(result.counts.combatGlobal, GLOBAL_TOTAL);
  assert.equal(result.counts.combat + result.counts.combatGlobal, BLOCK1_TOTAL + GLOBAL_TOTAL);
  assert.equal(registered.filter((shell) => rowOf(shell.missionID)).length, GLOBAL_TOTAL);
  assert.deepEqual(content.bootCounts(), { combat: BLOCK1_TOTAL, combatGlobal: GLOBAL_TOTAL, mining: content.bootCounts().mining,
    stationCourier: content.bootCounts().stationCourier, retired: 0 });
});

test("block-2 round-trip: every planned ID parses, the block edges refuse design 66 / group 9 / level 0", () => {
  const planned = plan.plannedMissions();
  assert.equal(planned.length, GLOBAL_TOTAL);
  for (const row of planned) {
    assert.deepEqual(contentIds.parseContentID(row.contentID),
      { kind: "combatGlobal", design: row.design, groupKey: row.groupKey, level: row.level });
  }
  const bad = [contentIds.COMBAT_GLOBAL_BASE + 66 * 100 + 1, // design 66 (22 bases x 3 jobs = designs 0-65)
    contentIds.COMBAT_GLOBAL_BASE + 9 * 10 + 1, // group 9
    contentIds.COMBAT_GLOBAL_BASE + 0 * 100 + 0]; // level 0
  for (const id of bad) assert.equal(contentIds.parseContentID(id), null, `${id} is outside the plan`);
  assert.throws(() => contentIds.combatGlobalContentID({ design: 66, groupKey: "mordu", level: 1 }), RangeError);
  assert.throws(() => contentIds.combatGlobalContentID({ design: 0, groupKey: "unknown", level: 1 }), RangeError);
  assert.equal(contentIds.parseTemplateID("lu-missions:gen:combatg:0:mordu:1").groupKey, "mordu");
  assert.equal(contentIds.parseTemplateID("lu-missions:gen:combatg:0:unknown:1"), null);
});

// ---- shells and templates ---------------------------------------------------------------------------------

test("every shell: 'LU - ' title, kill mission on the group's pinned stock dungeon, words filled", () => {
  const shells = kind.shells(catalog);
  assert.equal(shells.length, GLOBAL_TOTAL);
  for (const shell of shells) {
    const row = rowOf(shell.missionID);
    assert.ok(row, `shell ${shell.missionID} has a row`);
    assert.match(shell.localizedName.text, /^LU - \S/);
    assert.equal(shell.missionKind, "encounter");
    assert.equal(shell.contentTemplate, "agent.missionTemplatizedContent_BasicKillMission");
    assert.equal(shell.missionTemplateID, row.templateID);
    assert.equal(shell.killMission.dungeonID, catalog.dungeons[`${row.factionKey}:${row.level}`]);
    assert.ok(shell.killMission.dungeonID > 0);
    if (row.job === "recover") {
      assert.equal(shell.killMission.objectiveTypeID, row.itemTypeID);
      assert.equal(shell.killMission.objectiveQuantity, 1);
    } else {
      assert.equal(shell.killMission.objectiveTypeID, undefined);
    }
    for (const line of Object.values(shell.localizedMessages)) {
      assert.ok(line.text.length > 10);
      assert.doesNotMatch(line.text, /[{}]/);
    }
    // P2: the shell carries the level x difficulty ISK, because the stock chain continuation offers the
    // registered shell with no generator to author rewards. LP is not a shell field (go1q 67d): the stock
    // runtime pays the level's base LP x system security x Division Connections for every part.
    assert.equal(shell.fixedLpRewardAlpha, 0, "no flat LP on the shell");
    assert.equal(shell.fixedLpRewardOmega, 0);
    assert.equal(shell.missionRewards.reward.rewardTypeID, 29);
    assert.ok(shell.missionRewards.reward.rewardQuantity >= 1);
    assert.ok(shell.missionRewards.bonusReward.rewardQuantity >= 1);
    assert.equal(shell.hasStandingRewards, false, "no CONCORD/standing rewards on the shell");
  }
});

test("dungeon resolution: every group/level uses a real pinned stock dungeon of its host faction, unchanged from block 1", () => {
  const used = new Set();
  for (const row of catalog.missions) used.add(`${row.factionKey}:${row.level}`);
  for (const key of used) {
    assert.ok(catalog.dungeons[key] > 0, `${key} has a dungeon`);
    assert.equal(catalog.dungeons[key], combatCatalogData.dungeons[key], `${key} is the stock block-1 dungeon`);
  }
  assert.equal(Object.keys(catalog.dungeons).length, used.size, "no unused dungeon rows");
});

test("every site template: mission family, caps, completion mode per job, every NPC owned by the host faction", () => {
  for (const row of catalog.missions) {
    const site = templateOf(contentIds.parseTemplateID(row.templateID));
    assert.ok(site, `no template ${row.templateID}`);
    assert.equal(site.templateID, row.templateID);
    assert.equal(site.siteFamily, "mission");
    assert.equal(site.difficulty, row.level);
    const hints = site.populationHints;
    const rooms = site.siteSceneProfile.roomProfiles.map((room) => room.roomKey);
    assert.equal(site.entryRoomKey, rooms[0]);
    assert.ok(site.siteSceneProfile.gateProfiles.length <= SITE_CAPS.gates);
    assert.equal(site.siteSceneProfile.gateProfiles.length, rooms.length - 1);
    assert.ok(site.siteSceneProfile.gateProfiles.every((gate) => gate.initialState === (row.job === "clear" ? "locked" : "unlocked")),
      `${row.templateID}: only a clear job locks its gates`);
    assert.ok(hints.environmentProps.length > 0, "real stock scenery in every site");
    assert.ok(hints.environmentProps.every((prop) => prop.exact === true && rooms.includes(prop.roomKey) && prop.typeID > 0));
    const keys = new Set();
    for (const encounter of hints.encounters) {
      assert.ok(rooms.includes(encounter.roomKey));
      assert.equal(encounter.amount, encounter.spawnEntries.length);
      assert.ok(encounter.amount <= SITE_CAPS.npcsPerWave);
      assert.ok(encounter.amount > 0, "every wave has a ship");
      assert.ok(encounter.spawnQuery, "every wave carries a spawnQuery");
      for (const entry of encounter.spawnEntries) {
        assert.ok(!keys.has(entry.key));
        keys.add(entry.key);
        if (entry.entityKind === "npc") {
          assert.ok(entry.profileID && entry.typeID > 0);
          assert.equal(entry.ownerID, contentIds.PIRATE_FACTION_IDS[row.factionKey]);
        }
      }
    }
    const structures = hints.encounters.flatMap((encounter) => encounter.spawnEntries)
      .filter((entry) => entry.entityKind === "killableStructure");
    if (row.job === "destroy") {
      assert.equal(structures.length, 1);
      assert.equal(structures[0].key, "lu-target");
      assert.equal(structures[0].typeID, row.target.typeID);
      assert.deepEqual(hints.completion, { mode: "objective_target_destroyed", objectiveTargets: [{ key: "lu-target" }] });
    } else {
      assert.equal(structures.length, 0);
    }
    if (row.job === "recover") {
      const fetch = hints.fetchObjective;
      assert.equal(fetch.mechanic, "container_on_trigger_kill");
      assert.equal(fetch.objectiveTypeID, row.itemTypeID);
      const trigger = hints.encounters.find((encounter) => encounter.key === fetch.triggerEncounterKey);
      assert.ok(trigger && trigger.spawnEntries.find((entry) => entry.key === fetch.triggerSpawnKey), "the trigger is a real spawn entry");
      assert.equal(hints.completion.objectiveMode, "dungeon_fetch");
    } else {
      assert.equal(hints.fetchObjective, undefined);
    }
    if (row.job === "clear") assert.equal(hints.completion.objectiveMode, "destroy_all_encounters");
  }
});

test("the plan and the builder agree: every design is a real base design and job", () => {
  const { DESIGNS, JOBS } = require("../../tools/lu-mission-builder/combatDesigns");
  for (const planned of plan.plannedMissions()) {
    assert.ok(DESIGNS[planned.baseIndex], `${planned.groupKey} base ${planned.baseIndex}`);
    assert.equal(planned.job, JOBS[Number(planned.design) % JOBS.length]);
    const row = rowOf(planned.contentID);
    assert.equal(row.base, DESIGNS[planned.baseIndex].key);
    assert.equal(row.job, planned.job);
  }
});

// ---- fallbacks -------------------------------------------------------------------------------------------

test("a missing or broken combat-global catalog registers one placeholder for every planned ID", () => {
  const shells = combatGlobalCatalog.placeholderShells();
  assert.equal(shells.length, GLOBAL_TOTAL);
  assert.deepEqual(new Set(shells.map((shell) => shell.missionID)), new Set(plan.plannedContentIDs()));
  assert.ok(shells.every((shell) => /^LU - /.test(shell.localizedName.text) && shell.killMission.dungeonID > 0));

  for (const readCatalog of [
    () => { const error = new Error("ENOENT: no such file"); error.code = "ENOENT"; throw error; },
    () => { throw new SyntaxError("Unexpected token in JSON"); },
  ]) {
    const registered = [];
    const result = content.registerContent({
      missionAuthority: { registerExternalMissions: (list) => { registered.push(...list); return { accepted: list.map((shell) => shell.missionID), refused: [] }; } },
      templateRegistry: { setSource() {}, setLog() {} },
      kinds: [combatGlobalCatalog.contentKind()],
      readCatalog,
      log: { warn() {}, info() {}, error() {} },
    });
    assert.equal(registered.length, GLOBAL_TOTAL);
    assert.deepEqual(result.fallback, ["combatGlobal"]);
  }
});

// ---- loot and rewards (both rows must fail when a rat has no loot or a reward is off band) ----------------

const EMPTY_TABLE_NAME = /pending_loot/;
function tableHasLoot(table) {
  if (!table) return false;
  const list = (value) => (Array.isArray(value) ? value.length > 0 : false);
  return list(table.selectors) || list(table.entries) || list(table.guaranteedEntries) || list(table.requiredDrops) ||
    Boolean(table.baseRuleID || table.baseLootTableID);
}

test("every rat of every site has a loot table that can drop (a rat on the empty pending table fails)", needsReference, () => {
  const npcData = require("../src/space/npc/npcData");
  require("../src/_secondary/missionLoot").ensureRowSource();
  // P2: the sites' rats are the group's own guaranteed-loot profiles (lu_global_<group>_<stock>).
  require("../src/_secondary/luMissions/globalLoot").ensureRowSource();
  const seen = new Map();
  let ships = 0;
  for (const [siteKey, site] of Object.entries(catalog.sites)) {
    assert.ok(site.waves.length > 0, `${siteKey} has waves`);
    for (const wave of site.waves) {
      for (const [profileID] of wave.ships) {
        ships += 1;
        if (seen.has(profileID)) continue;
        const profile = npcData.getNpcProfile(profileID);
        assert.ok(profile, `${siteKey}: profile ${profileID} resolves`);
        assert.ok(profile.lootTableID, `${siteKey}: ${profileID} (${profile.name}) names a loot table`);
        assert.doesNotMatch(profile.lootTableID, EMPTY_TABLE_NAME, `${siteKey}: ${profile.name} is not on the empty pending table`);
        const table = npcData.getNpcLootTable(profile.lootTableID);
        assert.ok(tableHasLoot(table), `${siteKey}: ${profile.name} -> ${profile.lootTableID} can drop loot`);
        seen.set(profileID, { name: profile.name, lootTableID: profile.lootTableID });
      }
    }
  }
  assert.ok(ships >= GLOBAL_TOTAL, `every mission carries at least one NPC (${ships})`);
  assert.ok(seen.size > 0);
});

test("every reward is inside its level band and scales with the site difficulty; an off-band difficulty throws", () => {
  assert.deepEqual(catalog.band, { min: 0.7, max: 1.3 });
  assert.deepEqual(catalog.reward, { mode: "level-pay-times-difficulty", difficultyMin: 0.7, difficultyMax: 1.3 });
  const pay = catalog.pay;
  for (let level = 2; level <= 5; level += 1) {
    assert.ok(pay[level].isk > pay[level - 1].isk, `L${level} pays more ISK than L${level - 1}`);
    assert.ok(pay[level].baseLP > pay[level - 1].baseLP, `L${level} pays more LP than L${level - 1}`);
  }
  for (const row of catalog.missions) {
    const site = catalog.sites[row.site];
    assert.ok(site.stats.ratio >= catalog.band.min && site.stats.ratio <= catalog.band.max,
      `${row.contentID}: difficulty ${site.stats.ratio} inside the band`);
    const reward = combatGlobalCatalog.rewardsFor(catalog, row.level, site.stats.ratio);
    const base = catalog.pay[row.level];
    for (const [name, value, basis] of [["isk", reward.isk, base.isk], ["bonusISK", reward.bonusISK, base.bonusISK]]) {
      assert.ok(value >= Math.floor(basis * catalog.band.min) - 1 && value <= Math.ceil(basis * catalog.band.max) + 1,
        `${row.contentID}: ${name} ${value} is ${basis} x ${site.stats.ratio}`);
      assert.ok(Number.isInteger(value) && value >= 1);
    }
    assert.equal(reward.baseLP, base.baseLP, "LP is the level's pay; ISK carries the difficulty");
    assert.ok(reward.isk >= 1 + 0);
  }
  assert.throws(() => combatGlobalCatalog.rewardsFor(catalog, 1, catalog.band.max + 0.01), RangeError);
  assert.throws(() => combatGlobalCatalog.rewardsFor(catalog, 1, catalog.band.min - 0.01), RangeError);
  const doubled = { ...catalog, pay: { ...catalog.pay, 1: { ...catalog.pay[1], isk: catalog.pay[1].isk * 2 } } };
  const row = catalog.missions.find((mission) => mission.level === 1);
  const site = catalog.sites[row.site];
  const mutated = combatGlobalCatalog.rewardsFor(doubled, 1, site.stats.ratio);
  assert.ok(mutated.isk > catalog.pay[1].isk * catalog.band.max, "a doubled level pay leaves the band: the row bites");
});
