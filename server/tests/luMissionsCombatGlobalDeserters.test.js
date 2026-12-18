"use strict";

// Deserters = 5 faction groups (go1q 66, owner 5 Dec 2026, Q-DES = A): block 3 adds the Caldari,
// Minmatar and Gallente navy-deserter groups and the outlaws/renegades (300 new IDs,
// 910500001-910503535); the block-2 key "deserters" is re-pointed to the Amarr Navy only (its 75 IDs
// keep their meaning). 510 -> 810 missions, 1,680 -> 1,980 registered combat missions.
// Design: internal-docs/go1q-62-deserters-design-20261205.md sections 5-6.
//
// Rows R1-R5 bite on the base e36cdeb2c (9 groups / 510 planned / 1,680 registered, no block-3 parse,
// no catalog rows for the four groups, one mixed deserter group, no group loot). R6 is the
// non-regression guard: every one of the 510 shipped block-2 IDs keeps its exact pin, green on the
// base tree too.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };

const contentIds = require("../src/_secondary/luMissions/contentIds");
const plan = require("../src/_secondary/luMissions/combatGlobalPlan");
const content = require("../src/_secondary/luMissions/content");

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const catalog = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global.json"), "utf8"));
const lootData = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global-loot.json"), "utf8"));

const GROUP_KEYS = contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS;
const NEW_GROUP_KEYS = contentIds.COMBAT_GLOBAL2_GROUP_KEYS;
const EMPIRE_FACTION_OF = Object.freeze({ deserters: 500003, caldari_deserters: 500001,
  minmatar_deserters: 500002, gallente_deserters: 500004 });
// On the base tree contentIds has no block-3 keys (undefined): keep the file loadable so R6 can run
// and stay green there, while R4/R5 still fail on the base catalog/loot (mixed group, 25 tables).
const DESERTER_GROUPS = Object.freeze(["deserters", ...(NEW_GROUP_KEYS || [])]);

// R6 pin: sha256 over "contentID|pin" of the 510 block-2 rows shipped on e36cdeb2c (this branch's base),
// with pin = [base, job, groupKey, level, target object, itemTypeID]. Recorded before the build from the
// base catalog; any old ID that disappears or changes any of those fields diverges.
const OLD_ID_PIN_SHA256 = "ad4044b0b8a19015d76dac2382082bf4c023238af12f3039df98128c1e3567fd";
const oldPinKey = (row) => JSON.stringify([row.base, row.job, row.groupKey, row.level, row.target || null,
  row.itemTypeID || 0]);

// Variety batch (12 Dec 2026): every group also runs later bases, appended after its original five (plan GROUP_BASE_INDEXES).
// The original rows are the ones on a group's first five bases; the later ones are new IDs.
const isOriginalRow = (row) => plan.GROUP_BASE_INDEXES[row.groupKey].indexOf(Math.floor(row.design / 3)) < 5;
const basesOf = (groupKey) => plan.GROUP_BASE_INDEXES[groupKey].length;

// ---- R1: the plan and the registration ---------------------------------------------------------------

test("R1: thirteen group keys, 1,392 planned (810 original), 3,042 registered combat missions", () => {
  assert.deepEqual([...GROUP_KEYS], ["mordu", "mercs", "deserters", "eom", "clones", "incursion", "trig",
    "sleepers", "drifters", "caldari_deserters", "minmatar_deserters", "gallente_deserters", "renegades"]);
  assert.deepEqual([...NEW_GROUP_KEYS], ["caldari_deserters", "minmatar_deserters", "gallente_deserters",
    "renegades"], "block 3 keeps its designed group order");
  assert.equal(GROUP_KEYS.length, 13);
  assert.equal(plan.plannedMissions().length, 1392);
  assert.equal(catalog.missions.length, 1392);
  assert.equal(catalog.missions.filter(isOriginalRow).length, 810, "the original 810 are still there");

  const registered = [];
  const result = content.registerContent({
    missionAuthority: { registerExternalMissions: (shells) => { registered.push(...shells);
      return { accepted: shells.map((shell) => shell.missionID), refused: [] }; } },
    templateRegistry: { setSource() {}, setLog() {} },
  });
  assert.equal(result.counts.combat, 1650, "block 1 keeps its 1,170 original missions and adds 480");
  assert.equal(result.counts.combatGlobal, 1392);
  assert.equal(result.counts.combat + result.counts.combatGlobal, 3042);
  const ids = new Set(catalog.missions.map((row) => row.contentID));
  assert.equal(registered.filter((shell) => ids.has(shell.missionID)).length, 1392,
    "every catalog mission registered");
  assert.deepEqual(content.bootCounts(), { combat: 1650, combatGlobal: 1392,
    mining: content.bootCounts().mining, stationCourier: content.bootCounts().stationCourier, retired: 0 });
});

// ---- R2: block-3 IDs -----------------------------------------------------------------------------------

test("R2: block-3 round-trip 910500001 <-> template; the block-3 edges refuse design 66 / group 4 / level 0", () => {
  assert.equal(contentIds.COMBAT_GLOBAL2_BASE, 910500000);
  assert.deepEqual(contentIds.parseContentID(910500001),
    { kind: "combatGlobal", design: 0, groupKey: "caldari_deserters", level: 1 });
  assert.equal(contentIds.templateIDForContent(910500001), "lu-missions:gen:combatg:0:caldari_deserters:1");
  assert.equal(contentIds.contentIDForTemplate("lu-missions:gen:combatg:0:caldari_deserters:1"), 910500001);

  for (const groupKey of NEW_GROUP_KEYS) {
    for (const design of [0, 15, 17, 27, 35]) {
      for (const level of [1, 2, 3, 4, 5]) {
        const ids = { design, groupKey, level };
        const contentID = contentIds.combatGlobalContentID(ids);
        assert.deepEqual(contentIds.parseContentID(contentID), { kind: "combatGlobal", design, groupKey, level });
        assert.equal(contentIds.contentIDForTemplate(contentIds.combatGlobalTemplateID(ids)), contentID);
        assert.equal(contentIds.templateIDForContent(contentID), contentIds.combatGlobalTemplateID(ids));
      }
    }
  }
  // Exactly the designed 450 block-3 IDs (300 original + 150 variety), inside 910500001-910506235.
  const plannedBlock3 = plan.plannedMissions().filter((row) => row.contentID > contentIds.COMBAT_GLOBAL2_BASE)
    .map((row) => row.contentID);
  assert.equal(plannedBlock3.length, 450);
  assert.equal(Math.min(...plannedBlock3), 910500001);
  assert.equal(Math.max(...plannedBlock3), 910506235);

  for (const id of [contentIds.COMBAT_GLOBAL2_BASE + 66 * 100 + 1, contentIds.COMBAT_GLOBAL2_BASE + 4 * 10 + 1,
    contentIds.COMBAT_GLOBAL2_BASE]) {
    assert.equal(contentIds.parseContentID(id), null, `${id} is outside the block-3 plan`);
  }
  assert.throws(() => contentIds.combatGlobalContentID({ design: 0, groupKey: "amarr_deserters", level: 1 }), RangeError);
  assert.equal(contentIds.parseContentID(910400001).groupKey, "mordu", "block 2 still parses as block 2");
});

// ---- R3: the catalog rows ------------------------------------------------------------------------------

test("R3: the four new groups have 3 rows per base at each of L1-5 (5 original bases + the variety ones); the Amarr group keeps its 75 original block-2 rows", () => {
  for (const groupKey of NEW_GROUP_KEYS) {
    const rows = catalog.missions.filter((row) => row.groupKey === groupKey);
    assert.equal(rows.filter(isOriginalRow).length, 75, `${groupKey}: 5 original bases x 3 jobs x L1-5`);
    assert.equal(rows.length, basesOf(groupKey) * 15, `${groupKey}: ${basesOf(groupKey)} bases x 3 jobs x L1-5`);
    for (let level = 1; level <= 5; level += 1) {
      const atLevel = rows.filter((row) => row.level === level);
      assert.equal(atLevel.length, basesOf(groupKey) * 3, `${groupKey} L${level}: ${basesOf(groupKey)} bases x 3 jobs`);
      assert.equal(new Set(atLevel.map((row) => row.design)).size, basesOf(groupKey) * 3, `${groupKey} L${level}: distinct designs`);
      assert.ok(atLevel.every((row) => row.contentID >= 910500001 && row.contentID <= 910506235),
        `${groupKey} L${level}: block-3 IDs only`);
    }
  }
  const amarr = catalog.missions.filter((row) => row.groupKey === "deserters");
  assert.equal(amarr.filter(isOriginalRow).length, 75, "the Amarr group keeps its 75 original block-2 IDs");
  assert.equal(amarr.length, basesOf("deserters") * 15);
  assert.ok(amarr.every((row) => row.contentID > contentIds.COMBAT_GLOBAL_BASE &&
    row.contentID < contentIds.COMBAT_GLOBAL2_BASE), "the Amarr IDs never moved to block 3");
  const built = new Set(catalog.missions.map((row) => row.contentID));
  for (const planned of plan.plannedMissions()) assert.ok(built.has(planned.contentID), `${planned.contentID} built`);
});

// ---- R4: faction purity ---------------------------------------------------------------------------------

test("R4: every deserter site ship is its group's own stock faction; renegades are outlaw/renegade/deserter hulls only",
  needsReference, () => {
    const npcData = require("../src/space/npc/npcData");
    require("../src/_secondary/missionLoot").ensureRowSource();
    require("../src/_secondary/luMissions/globalLoot").ensureRowSource();
    for (const groupKey of DESERTER_GROUPS) {
      const rows = catalog.missions.filter((row) => row.groupKey === groupKey);
      assert.ok(rows.length > 0, `${groupKey} has missions`);
      for (const row of rows) {
        const site = catalog.sites[row.site];
        assert.ok(site && Array.isArray(site.waves), `${row.contentID}: site waves`);
        for (const wave of site.waves) {
          for (const [profileID] of wave.ships) {
            const prefix = `lu_global_${groupKey}_`;
            assert.ok(profileID.startsWith(prefix), `${row.contentID}: ${profileID} is a ${groupKey} profile`);
            const stock = npcData.getNpcProfile(profileID.slice(prefix.length));
            assert.ok(stock, `${profileID}: the stock profile resolves`);
            if (groupKey === "renegades") {
              assert.match(stock.name, /outlaw|renegade|deserter/i, `${stock.name} is an outlaw/renegade/deserter`);
              assert.doesNotMatch(stock.name, /concord|mordus/i, `${stock.name} is never a CONCORD/Mordus hull`);
            } else {
              assert.equal(Number(stock.factionID), EMPIRE_FACTION_OF[groupKey],
                `${stock.name} is the ${groupKey} stock faction`);
            }
          }
        }
      }
    }
  });

// ---- R5: guaranteed loot ---------------------------------------------------------------------------------

test("R5: every new group's rats sit on emptyChance-0 tables that roll at least one entry", needsReference, () => {
  const npcData = require("../src/space/npc/npcData");
  const { rollNpcLootEntries } = require("../src/space/npc/npcLoot");
  assert.equal(require("../src/_secondary/luMissions/globalLoot").ensureRowSource(), true,
    "the mission loot rows register");
  const tables = new Map(lootData.tables.map((table) => [table.lootTableID, table]));
  for (const groupKey of NEW_GROUP_KEYS) {
    const own = lootData.tables.filter((table) => String(table.lootTableID).startsWith(`lu_global_${groupKey}_`));
    assert.equal(own.length, 3, `${groupKey}: small, medium and large tables`);
    let ships = 0;
    for (const row of catalog.missions.filter((mission) => mission.groupKey === groupKey)) {
      const site = catalog.sites[row.site];
      for (const wave of site.waves) {
        for (const [profileID] of wave.ships) {
          const profile = npcData.getNpcProfile(profileID);
          assert.ok(profile, `${profileID} resolves`);
          const table = npcData.getNpcLootTable(profile.lootTableID);
          assert.ok(table, `${profileID} -> ${profile.lootTableID} exists`);
          assert.ok(tables.has(profile.lootTableID), `${profile.lootTableID} is committed`);
          assert.equal(Number(table.emptyChance), 0, `${profile.lootTableID} can never be empty`);
          assert.ok(Number(table.minEntries) >= 1, `${profile.lootTableID}: at least one entry`);
          assert.ok(Array.isArray(table.selectors) && table.selectors.length > 0, `${profile.lootTableID}: real selectors`);
          const rolled = rollNpcLootEntries(table, { source: { seed: `${groupKey}:${profileID}` } });
          assert.ok(rolled.length >= 1, `${profileID}: ${profile.lootTableID} rolled ${rolled.length} entries`);
          ships += 1;
        }
      }
    }
    assert.ok(ships > 0, `${groupKey} sites spawn rats`);
  }
  assert.equal(lootData.tables.length, 37, "25 block-2 tables + 4 groups x 3 sizes");
  // 151 since the frigate cap (12 Dec 2026): five frigate hulls are no longer fielded.
  assert.equal(Object.keys(lootData.profiles).length, 151, "the rebuilt mission-only profile count");
});

// ---- R6: old IDs (non-regression guard, green on the base tree too) -------------------------------------

test("R6 old-ID guard: all 510 shipped block-2 IDs keep their exact pin", needsReference, () => {
  const oldRows = catalog.missions.filter((row) => row.contentID > contentIds.COMBAT_GLOBAL_BASE &&
    row.contentID < contentIds.COMBAT_GLOBAL_BASE + contentIds.COMBAT_GLOBAL_MAX_DESIGNS * 100 && isOriginalRow(row));
  assert.equal(oldRows.length, 510);
  const lines = oldRows.slice().sort((a, b) => a.contentID - b.contentID)
    .map((row) => `${row.contentID}|${oldPinKey(row)}`);
  assert.equal(crypto.createHash("sha256").update(lines.join("\n")).digest("hex"), OLD_ID_PIN_SHA256,
    "the 510 block-2 IDs keep their base/job/group/level/target/item pin");
  // The builder's own pin guard: a fresh build of the same plan changes no committed row's ID pin.
  const builder = require("../../tools/lu-mission-builder/buildCombatGlobal");
  const { createReferences } = require("../../tools/lu-mission-builder/references");
  const built = builder.buildCombatGlobal({ references: createReferences() });
  assert.deepEqual(builder.pinnedChanges(catalog, built.catalog), [], "a fresh build would move no old ID");
});
