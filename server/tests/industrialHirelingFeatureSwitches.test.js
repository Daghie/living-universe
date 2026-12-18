"use strict";

// #530 (coordinator d617d0ef, 17 Nov): on/off switches for three hired-crew features that had none:
// crews at ore anomalies (#483), booster parking (#486) and ore compression (#489). Each ships ON,
// which is today's behaviour, and each is one gate line in its own feature.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const hirelingDir = path.join(ROOT, "server/src/services/industrialHirelings");
const { createIndustrialMiningSiteCatalog } = require(path.join(hirelingDir, "industrialHirelingSites"));

const SYSTEM = 30002537;
const KEYS = ["industrialHirelingOreAnomaliesEnabled", "industrialHirelingBoosterParkingEnabled",
  "industrialHirelingOreCompressionEnabled"];

function catalog(enabled) {
  const summaries = [{ instanceID: 1, solarSystemID: SYSTEM, siteFamily: "ore", siteKind: "anomaly", lifecycleState: "active",
    position: { x: 1, y: 0, z: 0 }, metadata: { siteID: 777, label: "Ore site" } }];
  return createIndustrialMiningSiteCatalog({
    worldData: { getSolarSystemByID: () => ({ solarSystemID: SYSTEM }), getAsteroidBeltByID: () => null,
      getAsteroidBeltsForSystem: () => [] },
    dungeonRuntime: { listActiveInstancesBySystem: () => summaries, listInstancesByFamily: () => summaries },
    oreAnomaliesEnabled: () => enabled,
  });
}

test("the three switches exist in config/xeve.json's schema and ship on (today's behaviour)", () => {
  const schema = require(path.join(ROOT, "server/src/config/schema"));
  for (const key of KEYS) {
    const entry = schema.find((row) => row.key === key);
    assert.ok(entry, `${key} is declared`);
    assert.equal(entry.domain, "xeve");
    assert.equal(entry.defaultValue, true, `${key} ships on`);
  }
});

test("#483: with the switch off a hired crew sees no ore anomaly; on, it does", () => {
  assert.deepEqual(catalog(true).listOreAnomaliesForSystem(SYSTEM).map((site) => site.itemID), [777]);
  assert.deepEqual(catalog(false).listOreAnomaliesForSystem(SYSTEM), []);
  assert.equal(catalog(false).getSite(777, SYSTEM), null, "an anomaly is not a site while switched off");
});

// #482 (owner exception 17 Nov): LU Corp fleet ops' foe tags get the same kind of switch.
test("#482: fleetOpFoeTagsEnabled ships on and gates only the entity tag and the re-tag", () => {
  const schema = require(path.join(ROOT, "server/src/config/schema"));
  const entry = schema.find((row) => row.key === "fleetOpFoeTagsEnabled");
  assert.ok(entry);
  assert.equal(entry.defaultValue, true);
  const squads = fs.readFileSync(path.join(ROOT, "server/src/_secondary/playerCorporations/playerCorpCombatSquads.js"), "utf8");
  // #506 turned the tags into change-detected wakes; the switch's placement is unchanged: the
  // entity tag stays behind foeTagsEnabled() and the controller tag stays unconditional.
  assert.ok(squads.includes("if (foeTagsEnabled() && entity.combatGroupID !== ours) { entity.combatGroupID = ours; changed = true; }"),
    "the entity tag stays behind the switch (and only a real change wakes the hulls, #506)");
  assert.ok(squads.includes("if (!entity.combatGroupID && foeTagsEnabled()) {"));
  assert.ok(squads.includes("if (controller && controller.combatGroupID !== ours) { controller.combatGroupID = ours; changed = true; }"),
    "the controller tag is unconditional (the switch gates only the entity tag)");
});

test("config/xeve.json ships all four switches on", () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, "config/xeve.json"), "utf8"));
  for (const key of KEYS) assert.equal(shipped.industrialHirelings[key], true, key);
  assert.equal(shipped.playerCorporations.fleetOpFoeTagsEnabled, true);
});

test("#486 and #489: the gate lines are in place where the features start", () => {
  const runtime = fs.readFileSync(path.join(hirelingDir, "industrialHirelingRuntime.js"), "utf8");
  assert.ok(runtime.includes("config.industrialHirelingBoosterParkingEnabled !== false &&"),
    "booster parking runs only while its switch is on");
  assert.ok(runtime.includes("enabled: config.industrialHirelingOreCompressionEnabled !== false,"),
    "a crew spawns with ore compression only while its switch is on");
});
