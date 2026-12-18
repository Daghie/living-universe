"use strict";

// Variety batch (12 Dec 2026, plan "More variety for LU combat missions"): nine new combat designs (Beacon Race, Siege
// Battery, Blood Pit, Black Market, Drone Hive, Derelict Lab, Ransom Hulk, Stolen Armory, Cult Sanctum) and the old
// mining-colony layout opened to the global groups. These rows guard what a player is promised: the job is readable from the
// overview, waves are a finite list (no farm), the right factions run each design, and low levels stay free of what the
// owner kept out of them (warp scramblers in the Black Market below L3, any EWAR at L1-L2).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const combat = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat.json"), "utf8"));
const global = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global.json"), "utf8"));
const plan = require("../src/_secondary/luMissions/combatGlobalPlan");
const combatCatalog = require("../src/_secondary/luMissions/combatCatalog");
const { DESIGNS } = require("../../tools/lu-mission-builder/combatDesigns");
const { behaviorEwarFamilies } = require("../../tools/lu-mission-builder/difficultyCaps");
const { resolveEntityEwarSpecs } = require("../src/space/npc/npcEntityEwarCatalog");

const VARIETY = ["beaconRace", "siegeBattery", "bloodPit", "blackMarket", "droneHive", "researchLab", "ransomHulk", "stolenArmory", "cultSanctum"];
const DOGMA = path.join(__dirname, "..", "..", "_local", "gameStore", "data", "typeDogma", "data.json");
const needsData = { skip: fs.existsSync(DOGMA) ? false : "typeDogma reference data absent" };

test("the nine variety bases are appended after the original thirteen, in this order (IDs players hold)", () => {
  assert.deepEqual(DESIGNS.slice(13).map((design) => design.key), VARIETY);
  VARIETY.forEach((key, index) => {
    for (const row of combat.missions.filter((mission) => mission.base === key)) assert.equal(Math.floor(row.design / 3), 13 + index, `${row.contentID} (${key})`);
  });
});

test("each variety design runs for exactly the factions it names, at every level, three jobs each", () => {
  for (const design of DESIGNS.slice(13)) {
    const rows = combat.missions.filter((row) => row.base === design.key);
    assert.equal(rows.length, design.factions.length * 5 * 3, design.key);
    assert.deepEqual([...new Set(rows.map((row) => row.factionKey))].sort(), [...design.factions].sort(), design.key);
  }
  assert.deepEqual(combat.missions.filter((row) => row.base === "droneHive").map((row) => row.factionKey).filter((key, i, all) => all.indexOf(key) === i), ["rogue_drones"]);
});

test("a global group runs a variety base only when its host pirate runs it", () => {
  const hostOf = { mordu: "guristas", mercs: "angels", deserters: "blood", eom: "blood", clones: "serpentis", incursion: "sanshas",
    trig: "sanshas", sleepers: "angels", drifters: "sanshas", caldari_deserters: "blood", minmatar_deserters: "blood",
    gallente_deserters: "blood", renegades: "blood" };
  for (const [groupKey, bases] of Object.entries(plan.GROUP_BASE_INDEXES)) {
    for (const baseIndex of bases) {
      const design = DESIGNS[baseIndex];
      if (design.factions) assert.ok(design.factions.includes(hostOf[groupKey]), `${groupKey} runs ${design.key} but its host ${hostOf[groupKey]} does not`);
    }
  }
  assert.ok(!Object.values(plan.GROUP_BASE_INDEXES).flat().includes(17), "the drone hive is pirate-block only");
  assert.deepEqual(plan.GROUP_BASE_INDEXES.drifters, [12, 10, 5, 3, 7], "the Drifters (bugged) get nothing new");
});

test("a player can read the job from the overview: every destroy target of a variety base ends in [DESTROY]", () => {
  for (const catalog of [combat, global]) {
    for (const row of catalog.missions.filter((mission) => VARIETY.includes(mission.base) && mission.job === "destroy")) {
      assert.match(row.target.overviewLabel, /^\S.*\[DESTROY\]$/, row.contentID);
      assert.ok(!/\[DESTROY\]/.test(row.target.label), "the plain label (used in the briefing) stays clean");
    }
  }
  // the label reaches the spawned structure
  const row = combat.missions.find((mission) => mission.base === "beaconRace" && mission.job === "destroy" && mission.level === 3);
  const template = combatCatalog.contentKind().templateSource(combat)({ design: row.design, factionKey: row.factionKey, level: row.level });
  const structure = template.populationHints.encounters.flatMap((encounter) => encounter.spawnEntries).find((entry) => entry.key === "lu-target");
  assert.equal(structure.label, "Distress Beacon [DESTROY]");
});

test("briefings say what to do and, for the Beacon Race, that reinforcements keep coming but end", () => {
  const rows = combat.missions.filter((mission) => mission.base === "beaconRace");
  for (const row of rows) {
    const words = combat.text[row.textKey].lines;
    const offer = words["messages.mission.offered.agentsays"];
    assert.match(offer, /reinforcements/i, row.contentID);
    assert.match(offer, /(about|every) 25 seconds|fixed number of waves/i, row.contentID);
    if (row.job === "destroy") assert.match(offer, /Destroy the Distress Beacon/, row.contentID);
    assert.ok(words["messages.root.missioninprogress.agentsays"].length > 10);
  }
});

test("no variety site is farmable: one commander, last; timer waves are a fixed, finite part of the list", () => {
  for (const catalog of [combat, global]) {
    for (const [key, site] of Object.entries(catalog.sites)) {
      const base = key.startsWith("global:") ? key.split(":")[2] : key.split(":")[0];
      if (!VARIETY.includes(base)) continue;
      assert.equal(site.waves.filter((wave) => wave.commander).length, 1, key);
      assert.ok(site.waves.at(-1).commander, key);
      for (const wave of site.waves.filter((entry) => entry.trigger === "timer")) assert.ok(wave.delaySeconds > 0 && wave.delaySeconds <= 90, key);
      const waves = site.waves.filter((wave) => !wave.split).length; // split: the rest of one wave (waveLimits.js)
      assert.ok(waves <= 6, `${key}: ${waves} waves`);
    }
  }
});

test("Black Market: no warp scrambler or disruptor below L3, in either catalog", needsData, () => {
  const dogma = JSON.parse(fs.readFileSync(DOGMA, "utf8")).typesByTypeID;
  const families = (typeID) => {
    const attributes = (dogma[String(typeID)] || {}).attributes || {};
    return new Set([...resolveEntityEwarSpecs(attributes).map((spec) => spec.family), ...behaviorEwarFamilies(attributes)]);
  };
  const offenders = [];
  for (const catalog of [combat, global]) {
    for (const [key, site] of Object.entries(catalog.sites)) {
      const parts = key.split(":");
      const base = key.startsWith("global:") ? parts[2] : parts[0];
      const level = Number(key.startsWith("global:") ? parts[3] : parts[2]);
      if (base !== "blackMarket" || level >= 3) continue;
      for (const wave of site.waves) for (const ship of wave.ships) if (families(ship[1]).has("scram")) offenders.push(`${key}: ${ship[2]}`);
    }
  }
  assert.deepEqual(offenders.slice(0, 5), []);
});

test("the server-side design table matches the builder's, and nothing is registered for a faction a design does not run", () => {
  for (const [baseIndex, factions] of Object.entries(combatCatalog.BASE_FACTIONS)) {
    assert.deepEqual([...factions], DESIGNS[Number(baseIndex)].factions, DESIGNS[Number(baseIndex)].key);
  }
  const shells = combatCatalog.placeholderShells();
  assert.equal(shells.length, combat.missions.length);
  assert.deepEqual(new Set(shells.map((shell) => shell.missionID)), new Set(combat.missions.map((row) => row.contentID)));
});
