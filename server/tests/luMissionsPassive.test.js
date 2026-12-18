"use strict";

// LU missions passive-until-close (DIAG-missions-20261128 option B; design r3
// go1q-10-mpassive-design-r3-20261202.md). Every LU combat NPC spawns with `luPassive` (inert, bounty
// kept) and its group ordinal; a player inside WAKE_RANGE_M of a group - or a hit on its ship or on the
// objective structure it guards - wakes that group only. No world, no server: the committed catalog and
// an injected fake scene/controllers.
//
// R1-R4b are RED on the base (passiveWake absent, catalog fields absent, npcService hook absent): the
// module require fails first. R5 (world-lane gridcheck flights L1-L5) is the TO's run.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const contentIds = require("../src/_secondary/luMissions/contentIds");
const combatCatalog = require("../src/_secondary/luMissions/combatCatalog");
const { WAKE_RANGE_M, ARM_OVERRIDES, tickSite, wakeEncounter } = require("../src/_secondary/luMissions/passiveWake");

const CATALOG_PATH = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json");
const NPC_SERVICE_PATH = path.join(__dirname, "..", "src", "space", "npc", "npcService.js");
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const templateOf = combatCatalog.contentKind().templateSource(catalog);

const LU_HINTS = 1_650;
const LU_NPC_ENTRIES = 32_320; // 16 Dec 2026 Blood Pit screen group (owner 16 Dec 12:56 "#772 Blood Pit = (1) add a small frigate/cruiser screen group"); was 32,264 // // 32,257 before the 16 Dec 2026 pull request 772 rebuild of combat.json with the builder (owner: "(b) rebuild the combat mission data with the builder (one source of truth)");  34,809 before the frigate cap; 24,847 before the 12 Dec 2026 variety designs
const LU_ROOMS = 3_865; // 2,868 before the 12 Dec 2026 variety designs
const LU_PLANS = 7_446; // 16 Dec 2026 Blood Pit screen group (owner 16 Dec 12:56 "#772 Blood Pit = (1) add a small frigate/cruiser screen group"); was 7,445 // // 6,119 before waveLimits.js split waves; 4,308 before the 12 Dec 2026 variety designs

function eachTemplate(visit) {
  let templates = 0;
  for (const row of catalog.missions) {
    templates += 1;
    visit(templateOf(contentIds.parseTemplateID(row.templateID)), row);
  }
  return templates;
}

function groupCountOf(shipCount) {
  if (shipCount > 16) return 3;
  if (shipCount > 8) return 2;
  return 1;
}

function groupSizesOf(shipCount, groupCount) {
  const base = Math.floor(shipCount / groupCount);
  const extra = shipCount % groupCount;
  return Array.from({ length: groupCount }, (_, index) => base + (index < extra ? 1 : 0));
}

// ---- R1: catalog carries luPassive + a group index per ship, never the stock passive ----------------

test("R1 catalog: every LU combat NPC entry is luPassive (never stock passive) with its group index", () => {
  let templates = 0;
  let plans = 0;
  let entries = 0;
  let rooms = 0;
  const templateIDs = new Set();
  for (const row of catalog.missions) {
    templates += 1;
    templateIDs.add(row.templateID);
    const template = templateOf(contentIds.parseTemplateID(row.templateID));
    assert.equal(template.source, "lu_missions_gen", `${row.templateID} source`);
    rooms += template.siteSceneProfile.roomProfiles.length;
    for (const plan of template.populationHints.encounters) {
      plans += 1;
      const npcs = plan.spawnEntries.filter((entry) => entry.entityKind === "npc");
      assert.ok(npcs.length > 0, `${row.templateID} ${plan.key} has NPC entries`);
      const groupCount = groupCountOf(npcs.length);
      const want = groupSizesOf(npcs.length, groupCount).flatMap((size, index) => new Array(size).fill(index));
      assert.deepEqual(npcs.map((entry) => entry.groupIndex), want,
        `${row.templateID} ${plan.key}: group indexes 0..${groupCount - 1} in ring order`);
      for (const entry of npcs) {
        entries += 1;
        assert.equal(entry.luPassive, true, `${row.templateID} ${entry.key} luPassive`);
        // The stock flag is what careerLessonRuntime.isPassiveSiteNpc reads (bounty 0): never set it.
        assert.notEqual(entry.passive, true, `${row.templateID} ${entry.key} must not carry stock passive`);
        assert.ok(Number.isInteger(entry.groupIndex), `${row.templateID} ${entry.key} groupIndex integer`);
        assert.ok(entry.groupIndex >= 0 && entry.groupIndex < groupCount, `${row.templateID} ${entry.key} groupIndex range`);
      }
      for (const entry of plan.spawnEntries) {
        if (entry.entityKind !== "killableStructure") continue;
        assert.equal(entry.luPassive, undefined, `${row.templateID} structure is not a passive NPC`);
        assert.equal(entry.groupIndex, undefined, `${row.templateID} structure carries no group index`);
      }
    }
  }
  // Pinned counts (a 0-template build must not pass).
  assert.equal(templates, LU_HINTS);
  assert.equal(templateIDs.size, LU_HINTS);
  assert.equal(plans, LU_PLANS);
  assert.equal(entries, LU_NPC_ENTRIES);
  assert.equal(rooms, LU_ROOMS);
});

// ---- R2: the 20 km wake radius is below every room's nearest ship at warp-in -----------------------

test("R2 placement: every room's nearest NPC stands beyond WAKE_RANGE_M", () => {
  assert.ok(WAKE_RANGE_M >= 15_000 && WAKE_RANGE_M <= 25_000, `WAKE_RANGE_M ${WAKE_RANGE_M} within the owner's 15-25 km`);
  let templates = 0;
  let rooms = 0;
  let entries = 0;
  let minRoom = Infinity;
  for (const row of catalog.missions) {
    templates += 1;
    const template = templateOf(contentIds.parseTemplateID(row.templateID));
    const minByRoom = new Map();
    for (const plan of template.populationHints.encounters) {
      for (const entry of plan.spawnEntries) {
        if (entry.entityKind !== "npc") continue;
        entries += 1;
        const offset = entry.positionOffset;
        const distance = Math.hypot(offset.x, offset.y, offset.z);
        const known = minByRoom.get(plan.roomKey);
        if (known === undefined || distance < known) minByRoom.set(plan.roomKey, distance);
      }
    }
    for (const [roomKey, distance] of minByRoom) {
      rooms += 1;
      assert.ok(distance > WAKE_RANGE_M,
        `${row.templateID} ${roomKey}: nearest ship ${Math.round(distance)} m is inside the ${WAKE_RANGE_M} m wake radius`);
      if (distance < minRoom) minRoom = distance;
    }
  }
  assert.equal(templates, LU_HINTS);
  assert.equal(entries, LU_NPC_ENTRIES);
  assert.equal(rooms, LU_ROOMS);
  // Measured floor on e52ba6170 is 32,018 m; a catalog that moves a ship much closer must be re-measured.
  assert.ok(minRoom <= 35_000, `measured floor ${Math.round(minRoom)} m`);
});

// ---- shared fake world for R3/R4 -------------------------------------------------------------------

const GROUP_0 = [101, 102, 103];
const GROUP_1 = [104, 105, 106];
const ALL_SHIPS = [...GROUP_0, ...GROUP_1];

function fixture() {
  const controllers = new Map();
  for (const entityID of ALL_SHIPS) {
    // The base profile is the aggressive pirate posture; the spawn-time override is what makes it passive.
    controllers.set(entityID, {
      behaviorProfile: { autoAggro: true, autoActivateWeapons: true },
      behaviorOverrides: { autoAggro: false, autoActivateWeapons: false, returnToHomeWhenIdle: false },
    });
  }
  const behaviorCalls = [];
  const aggressionNotes = [];
  const api = {
    getControllerByEntityID: (entityID) => controllers.get(entityID) || null,
    normalizeBehaviorOverrides: (overrides) => (overrides && typeof overrides === "object" ? { ...overrides } : {}),
    setBehaviorOverrides: (entityID, overrides) => {
      behaviorCalls.push({ entityID, overrides: { ...overrides } });
      if (controllers.has(entityID)) controllers.set(entityID, { ...controllers.get(entityID), behaviorOverrides: { ...overrides } });
      return { success: true };
    },
    noteIncomingAggression: (entityID, attackerEntityID, now, options) => {
      aggressionNotes.push({ entityID, attackerEntityID, now, options: { ...(options || {}) } });
      return { success: true };
    },
  };
  const instance = {
    instanceID: 9_001,
    templateID: "lu-missions:gen:combat:0:guristas:1",
    spawnState: {
      encounterStatesByKey: {
        wave_01: {
          armedAtMs: 1,
          spawnedAtMs: 5,
          spawnedEntityIDs: ALL_SHIPS,
          spawnedGroupByEntityID: { 101: 0, 102: 0, 103: 0, 104: 1, 105: 1, 106: 1 },
        },
      },
    },
  };
  const plan = {
    key: "wave_01",
    roomKey: "room:1",
    spawnEntries: ALL_SHIPS.map((entityID, index) => ({
      key: `wave_01_npc_0${index + 1}`,
      entityKind: "npc",
      luPassive: true,
      groupIndex: entityID <= 103 ? 0 : 1,
    })),
  };
  const positions = {
    101: { x: 15_000, y: 0, z: 0 },
    102: { x: 0, y: 0, z: 15_000 },
    103: { x: 14_000, y: 0, z: 1_000 },
    104: { x: 40_000, y: 0, z: 0 },
    105: { x: 45_000, y: 0, z: 0 },
    106: { x: 40_000, y: 0, z: 5_000 },
  };
  const dynamicEntities = new Map();
  dynamicEntities.set(900, { itemID: 900, kind: "ship", charID: 1, position: { x: 0, y: 0, z: 0 } });
  for (const entityID of ALL_SHIPS) {
    dynamicEntities.set(entityID, { itemID: entityID, kind: "npc", position: positions[entityID] });
  }
  const scene = { dynamicEntities };
  const template = { templateID: instance.templateID, source: "lu_missions_gen", populationHints: { encounters: [plan] } };
  const hints = template.populationHints;
  return { api, behaviorCalls, aggressionNotes, instance, plan, scene, template, hints };
}

const armedIDs = (behaviorCalls) => behaviorCalls.map((call) => call.entityID);

// ---- R3: the site pass wakes the near group only ---------------------------------------------------

test("R3 presence: a player 15 km from group 0 wakes 101-103 only; 104-106 stay passive", () => {
  const { api, behaviorCalls, aggressionNotes, instance, scene, template, hints } = fixture();
  const armed = tickSite(scene, instance, template, hints, 1_234, api);
  assert.equal(armed, 3);
  assert.deepEqual(armedIDs(behaviorCalls), GROUP_0);
  for (const call of behaviorCalls) {
    assert.deepEqual(call.overrides, { ...ARM_OVERRIDES }, "the woken group takes the aggressive override set");
  }
  assert.deepEqual(aggressionNotes, [], "a presence wake records no attacker");
  // A second pass re-arms nobody (already aggressive).
  assert.equal(tickSite(scene, instance, template, hints, 2_234, api), 0);
  assert.deepEqual(armedIDs(behaviorCalls), GROUP_0);
});

test("R3 presence: nothing wakes beyond the radius, before the plan spawned, or for a non-LU template", () => {
  {
    const { api, behaviorCalls, instance, scene, template, hints } = fixture();
    scene.dynamicEntities.delete(900); // no player ship in the scene
    assert.equal(tickSite(scene, instance, template, hints, 1_000, api), 0);
    assert.deepEqual(behaviorCalls, []);
  }
  {
    const { api, behaviorCalls, instance, scene, template, hints } = fixture();
    scene.dynamicEntities.set(900, { itemID: 900, kind: "ship", charID: 1, position: { x: 70_000, y: 0, z: 0 } });
    assert.equal(tickSite(scene, instance, template, hints, 1_000, api), 0); // 40+ km from every ship
    assert.deepEqual(behaviorCalls, []);
  }
  {
    const { api, behaviorCalls, instance, scene, template, hints } = fixture();
    instance.spawnState.encounterStatesByKey.wave_01.spawnedAtMs = 0; // a later wave with no snapshot
    assert.equal(tickSite(scene, instance, template, hints, 1_000, api), 0);
    assert.deepEqual(behaviorCalls, []);
  }
  {
    const { api, behaviorCalls, instance, scene, template, hints } = fixture();
    const stockTemplate = { ...template, source: "evejs.caldari-cosmos" };
    assert.equal(tickSite(scene, instance, stockTemplate, hints, 1_000, api), 0);
    assert.deepEqual(behaviorCalls, []);
  }
});

// ---- R4: a hit wakes the hit ship's group (and the structure wakes its guards), once --------------

test("R4 hit: hitting 104 from far away wakes 104-106 only, once, with the attacker noted", () => {
  const { api, behaviorCalls, aggressionNotes, instance } = fixture();
  const deps = { ...api, getInstanceReadOnly: (instanceID) => (instanceID === instance.instanceID ? instance : null) };
  const target = { kind: "npc", itemID: 104, dungeonSiteInstanceID: 9_001, dungeonEncounterKey: "instance:9001:wave_01" };
  const attacker = { itemID: 777, ownerID: 55 };
  assert.equal(wakeEncounter(target, attacker, 4_321, deps), 3);
  assert.deepEqual(armedIDs(behaviorCalls), GROUP_1);
  assert.equal(aggressionNotes.length, 3);
  for (const note of aggressionNotes) {
    assert.equal(note.attackerEntityID, 777);
    assert.equal(note.now, 4_321);
    assert.deepEqual(note.options, { attackerOwnerID: 55 });
  }
  // Idempotent: the group is already aggressive, so a second hit arms nobody.
  assert.equal(wakeEncounter(target, attacker, 4_500, deps), 0);
  assert.deepEqual(armedIDs(behaviorCalls), GROUP_1);
});

test("R4 hit: the objective structure wakes its guard group; an unknown/ungrouped target wakes nobody", () => {
  {
    const { api, behaviorCalls, instance } = fixture();
    const deps = { ...api, getInstanceReadOnly: (instanceID) => (instanceID === instance.instanceID ? instance : null) };
    const structure = {
      kind: "siteKillableStructure",
      itemID: 500,
      dungeonSiteInstanceID: 9_001,
      dungeonEncounterKey: "wave_01", // structures store the plan key alone
    };
    assert.equal(wakeEncounter(structure, { itemID: 777, ownerID: 55 }, 4_321, deps), 3);
    assert.deepEqual(armedIDs(behaviorCalls), GROUP_0);
  }
  {
    const { api, behaviorCalls, instance } = fixture();
    const deps = { ...api, getInstanceReadOnly: (instanceID) => (instanceID === instance.instanceID ? instance : null) };
    const ungrouped = { kind: "npc", itemID: 999, dungeonSiteInstanceID: 9_001, dungeonEncounterKey: "instance:9001:wave_01" };
    assert.equal(wakeEncounter(ungrouped, { itemID: 777 }, 4_321, deps), 0);
    assert.deepEqual(behaviorCalls, []);
  }
  {
    const { api, behaviorCalls, instance } = fixture();
    const deps = { ...api, getInstanceReadOnly: (instanceID) => (instanceID === instance.instanceID ? instance : null) };
    const target = { kind: "npc", itemID: 104, dungeonSiteInstanceID: 9_001, dungeonEncounterKey: "instance:9001:wave_01" };
    assert.equal(wakeEncounter(target, { itemID: 777 }, 4_321, deps), 3);
    // A different instance's key does not match this instance.
    const foreign = { kind: "npc", itemID: 101, dungeonSiteInstanceID: 9_002, dungeonEncounterKey: "instance:9002:wave_01" };
    const before = behaviorCalls.length;
    assert.equal(wakeEncounter(foreign, { itemID: 777 }, 4_321, deps), 0);
    assert.equal(behaviorCalls.length, before);
  }
  for (const templateID of ["lu-missions:gen:mining:0:1", "evejs.stock:caldari:1"]) {
    const { api, behaviorCalls, instance } = fixture();
    instance.templateID = templateID;
    const deps = { ...api, getInstanceReadOnly: (instanceID) => (instanceID === instance.instanceID ? instance : null) };
    const target = { kind: "npc", itemID: 104, dungeonSiteInstanceID: 9_001, dungeonEncounterKey: "instance:9001:wave_01" };
    assert.equal(wakeEncounter(target, { itemID: 777 }, 4_321, deps), 0, `${templateID} is not an LU combat site`);
    assert.deepEqual(behaviorCalls, []);
  }
});

// ---- R4b: the npcService hook sits after the entity guard and before the note early return ---------

test("R4b npcService: the passiveWake call precedes the noteResult early return", () => {
  const source = fs.readFileSync(NPC_SERVICE_PATH, "utf8");
  const callIndex = source.indexOf("_secondary/luMissions/passiveWake");
  const guardIndex = source.indexOf("if (!targetEntityID || !attackerEntityID)");
  const earlyReturnIndex = source.indexOf("if (!noteResult.success)");
  assert.ok(callIndex >= 0, "npcService calls luMissions/passiveWake");
  assert.ok(guardIndex >= 0, "the entity guard is present");
  assert.ok(earlyReturnIndex >= 0, "the noteResult early return is present");
  assert.ok(callIndex > guardIndex, "the wake call comes after the entity guard");
  assert.ok(callIndex < earlyReturnIndex, "the wake call comes before noteIncomingAggression can early-return");
});
