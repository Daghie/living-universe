"use strict";

// The ore and gas packs call the guards of wormhole ore deposits, gas reservoirs and the Shattered
// Debris Field "Sleepers" but spawn them from npc_deadspace_hostiles, the pirate deadspace pool, so a
// wormhole mining anomaly was guarded by Dread Guristas, Shadow Serpentis and Domination ships.
// wormholeSleeperGuards.js swaps in the exact Sleepers EVE University lists for each site.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const guards = require("../src/services/dungeon/wormholeSleeperGuards");
const real = require("./helpers/realDungeonBase");

const SKIP = real.skipReason();
const ON = { config: { wormholeSleeperGuardsEnabled: true } };
const OFF = { config: { wormholeSleeperGuardsEnabled: false } };
const WORMHOLE_SYSTEM = 31002425;
const KSPACE_SYSTEM = 30000142;

let cached = null;
function packTemplates() {
  if (!cached) {
    cached = {
      ...real.mergedPack("evejs-ore-anomalies-1.3.1.json").templates,
      ...real.mergedPack("evejs-gas-sites-1.2.1.json").templates,
    };
  }
  return cached;
}

function applyTo(dungeonID, overrides = {}) {
  const template = packTemplates()[`client-dungeon:${dungeonID}`];
  assert.ok(template, `dungeon ${dungeonID} is in the packs`);
  const hints = structuredClone(template.populationHints || {});
  const instance = { templateID: `client-dungeon:${dungeonID}`, solarSystemID: WORMHOLE_SYSTEM, ...overrides };
  return { template, hints, instance };
}

function shipCounts(encounter) {
  const counts = {};
  for (const entry of encounter.spawnEntries) counts[entry.name] = (counts[entry.name] || 0) + 1;
  return counts;
}

test("every ore deposit and gas reservoir the module covers is in the packs", { skip: SKIP }, () => {
  for (const dungeonID of Object.keys(guards.COMPOSITIONS)) {
    assert.ok(packTemplates()[`client-dungeon:${dungeonID}`], `dungeon ${dungeonID}`);
  }
  assert.equal(Object.keys(guards.COMPOSITIONS).length, 20);
});

test("a wormhole ore deposit is guarded by the Sleepers its EVE University page lists", { skip: SKIP }, () => {
  const { template, hints, instance } = applyTo(3815);
  assert.equal(hints.encounters[0].spawnQuery, "npc_deadspace_hostiles", "the pack spawns pirate commanders (the bug)");
  const out = guards.applyWormholeSleeperGuards(instance, template, hints, ON);
  assert.equal(out.encounters.length, 1);
  assert.deepEqual(shipCounts(out.encounters[0]), { "Emergent Patroller": 3, "Emergent Watchman": 2 });
  assert.equal(out.encounters[0].spawnQuery, "sleepers_deadspace");
  assert.equal(out.encounters[0].amount, 5);
  assert.equal(out.encounters[0].key, hints.encounters[0].key, "the pack's own encounter key is kept");
  assert.equal(out.encounters[0].trigger, hints.encounters[0].trigger);
  assert.equal(out.encounters[0].lootProfile, hints.encounters[0].lootProfile);
  assert.deepEqual(out.encounter, out.encounters[0]);
  for (const entry of out.encounters[0].spawnEntries) {
    assert.equal(entry.factionKey, "sleepers");
    assert.match(entry.profileID, /^parity_sleeper_\d+_(emergent|awakened|sleepless)_[a-z]+$/);
  }
});

test("a gas reservoir keeps the pack's waves, triggers and countdown", { skip: SKIP }, () => {
  const bountiful = applyTo(3560);
  const bountifulOut = guards.applyWormholeSleeperGuards(bountiful.instance, bountiful.template, bountiful.hints, ON);
  assert.deepEqual(bountifulOut.encounters.map((e) => e.trigger), bountiful.hints.encounters.map((e) => e.trigger));
  for (const encounter of bountifulOut.encounters) {
    assert.deepEqual(shipCounts(encounter), { "Emergent Defender": 3, "Awakened Defender": 2 });
  }

  const vital = applyTo(3563);
  const vitalOut = guards.applyWormholeSleeperGuards(vital.instance, vital.template, vital.hints, ON);
  assert.equal(vitalOut.encounters[0].trigger, "visible_countdown");
  assert.equal(vitalOut.encounters[0].countdownSeconds, 900);
  assert.deepEqual(shipCounts(vitalOut.encounters[0]), { "Emergent Keeper": 4, "Sleepless Keeper": 4 });
});

test("Vast Frontier's second wave repeats the first on the pack's wave_cleared trigger, with no invented chance", { skip: SKIP }, () => {
  const { template, hints, instance } = applyTo(3561);
  const out = guards.applyWormholeSleeperGuards(instance, template, hints, ON);
  assert.equal(out.encounters.length, 2);
  assert.deepEqual(shipCounts(out.encounters[0]), { "Awakened Defender": 4, "Awakened Upholder": 4 });
  assert.deepEqual(shipCounts(out.encounters[1]), shipCounts(out.encounters[0]));
  assert.equal(out.encounters[0].spawnChance, undefined);
  assert.equal(out.encounters[1].spawnChance, undefined, "wave 2 stays at 100%, as the pack had it");
  assert.equal(out.encounters[1].trigger, "wave_cleared");
  assert.equal(hints.encounters[1].spawnChance, undefined, "the pack's wave 2 had no chance either");
});

test("the Shattered Debris Field gains its Sleeper wave and the Sleeper loot profile", { skip: SKIP }, () => {
  const { template, hints, instance } = applyTo(5605);
  assert.deepEqual(hints.encounters, [], "the pack gives this site no guards");
  const out = guards.applyWormholeSleeperGuards(instance, template, hints, ON);
  assert.equal(out.encounters.length, 1);
  assert.deepEqual(shipCounts(out.encounters[0]), { "Emergent Defender": 2, "Awakened Defender": 1 });
  assert.equal(out.encounters[0].trigger, "on_load", "the ore family's first-visit timer delays it");
  assert.ok(out.lootProfiles.some((profile) => profile.key === "sleeper_blue_loot"));
});

test("the guards change nothing with the switch off or outside wormhole space", { skip: SKIP }, () => {
  for (const dungeonID of Object.keys(guards.COMPOSITIONS)) {
    const { template, hints, instance } = applyTo(dungeonID);
    assert.equal(guards.applyWormholeSleeperGuards(instance, template, hints, OFF), hints, `switch off ${dungeonID}`);
    assert.equal(
      guards.applyWormholeSleeperGuards({ ...instance, solarSystemID: KSPACE_SYSTEM }, template, hints, ON),
      hints,
      `k-space ${dungeonID}`,
    );
  }
  const other = { templateID: "client-dungeon:1", solarSystemID: WORMHOLE_SYSTEM };
  const hints = { encounters: [{ key: "x" }] };
  assert.equal(guards.applyWormholeSleeperGuards(other, null, hints, ON), hints);
});

test("every covered site resolves to real Sleeper profiles with unique spawn keys and never mutates its input", { skip: SKIP }, () => {
  const poolSource = JSON.parse(fs.readFileSync(
    path.join(__dirname, "../../tools/DatabaseCreator/setupInputs/overrides/npcEncounters.json"), "utf8"));
  const pool = poolSource.npcSpawnPools
    .find((row) => row && row.spawnPoolID === "sleepers_deadspace");
  assert.ok(pool, "the sleepers_deadspace pool is authored");
  const poolProfiles = new Set(pool.members.map((member) => (Array.isArray(member) ? member[0] : member.profileID)));
  for (const dungeonID of Object.keys(guards.COMPOSITIONS)) {
    const { template, hints, instance } = applyTo(dungeonID);
    const frozen = structuredClone(hints);
    Object.freeze(hints);
    const out = guards.applyWormholeSleeperGuards(instance, template, hints, ON);
    assert.deepEqual(hints, frozen, `input untouched ${dungeonID}`);
    const keys = new Set();
    for (const encounter of out.encounters) {
      assert.equal(encounter.spawnEntries.length, encounter.amount);
      for (const entry of encounter.spawnEntries) {
        assert.ok(!keys.has(entry.key), `unique key ${entry.key}`);
        keys.add(entry.key);
        assert.ok(poolProfiles.has(entry.profileID), `${entry.profileID} is a sleepers_deadspace pool member`);
      }
    }
  }
});

// ---- Integration: the wiring in resolvePopulationHints (dungeonUniverseSiteService.js) ----
// The rows above call applyWormholeSleeperGuards directly; these go through the real resolver, so
// deleting the call there turns them red. They flip the live config object (restored in finally).

function withSwitch(value, fn) {
  const config = require("../src/config");
  const before = config.wormholeSleeperGuardsEnabled;
  config.wormholeSleeperGuardsEnabled = value;
  try {
    return fn();
  } finally {
    config.wormholeSleeperGuardsEnabled = before;
  }
}

function resolve(dungeonID, solarSystemID) {
  const siteService = require("../src/services/dungeon/dungeonUniverseSiteService")._testing;
  const template = packTemplates()[`client-dungeon:${dungeonID}`];
  const instance = { instanceID: 1, templateID: `client-dungeon:${dungeonID}`, solarSystemID, spawnState: {} };
  return siteService.resolvePopulationHints(instance, template);
}

test("resolvePopulationHints gives a wormhole ore site Sleeper guards; switch off or k-space leaves the pirate pool", { skip: SKIP }, () => {
  const on = withSwitch(true, () => resolve(3815, WORMHOLE_SYSTEM));
  assert.equal(on.encounters[0].spawnQuery, "sleepers_deadspace");
  assert.deepEqual(shipCounts(on.encounters[0]), { "Emergent Patroller": 3, "Emergent Watchman": 2 });
  for (const entry of on.encounters[0].spawnEntries) assert.equal(entry.factionKey, "sleepers");

  const off = withSwitch(false, () => resolve(3815, WORMHOLE_SYSTEM));
  assert.equal(off.encounters[0].spawnQuery, "npc_deadspace_hostiles");
  const kspace = withSwitch(true, () => resolve(3815, KSPACE_SYSTEM));
  assert.equal(kspace.encounters[0].spawnQuery, "npc_deadspace_hostiles");
  assert.deepEqual(kspace, off, "k-space with the switch on equals the switch-off result");

  const debris = withSwitch(true, () => resolve(5605, WORMHOLE_SYSTEM));
  assert.equal(debris.encounters.length, 1, "the Shattered Debris Field gains its wave through the resolver");
});

// ---- Rule 44: the new setting's config, guide and old-settings rows ----

test("wormholeSleeperGuardsEnabled: schema, world.json, env var and settings guide agree", () => {
  const schema = require("../src/config/schema").find((entry) => entry.key === "wormholeSleeperGuardsEnabled");
  assert.ok(schema, "declared in the schema");
  assert.equal(schema.defaultValue, true);
  assert.equal(schema.envVar, "EVEJS_WORMHOLE_SLEEPER_GUARDS_ENABLED");
  const world = JSON.parse(fs.readFileSync(path.join(__dirname, "../../config/world.json"), "utf8"));
  assert.equal(world.wormholes.wormholeSleeperGuardsEnabled, true);
  const guide = require("../../tools/ConfigEditor/core/settingsGuide");
  const entry = (guide.SETTINGS_GUIDE || guide)["wormholeSleeperGuardsEnabled"];
  assert.ok(entry && entry.label && entry.text, "settingsGuide has a label and text");
});

test("an old world.json without the key resolves to on; key=false turns the guards off", () => {
  const os = require("node:os");
  const schemaDefinitions = require("../src/config/schema");
  const { createConfigManager } = require("../src/config/manager");
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-wsg-"));
  try {
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    createConfigManager({ rootDir: root, schemaDefinitions }).initializeConfigFiles();
    const file = path.join(root, "config", "world.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    delete raw.wormholes.wormholeSleeperGuardsEnabled;
    fs.writeFileSync(file, JSON.stringify(raw, null, 2) + "\n");
    assert.equal(createConfigManager({ rootDir: root, schemaDefinitions }).wormholeSleeperGuardsEnabled, true);
    raw.wormholes.wormholeSleeperGuardsEnabled = false;
    fs.writeFileSync(file, JSON.stringify(raw, null, 2) + "\n");
    assert.equal(createConfigManager({ rootDir: root, schemaDefinitions }).wormholeSleeperGuardsEnabled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
