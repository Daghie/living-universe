"use strict";

// Real domain/profile/environment precedence, confined to a private config root.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createConfigManager } = require("../../src/config/manager");
const schemaDefinitions = require("../../src/config/schema");
const ROOT = path.resolve(__dirname, "../../..");
const SOURCES = Object.freeze([
  { layer: "default", source: "default", shadowed: false },
  { layer: "domain", source: "config/xeve.json", shadowed: false },
  { layer: "profile", source: "evejs.config.x-eve.json", shadowed: true },
  { layer: "local", source: "evejs.config.x-eve.local.json", shadowed: true },
  { layer: "env", source: "env", shadowed: true },
]);

function settingSourceConfig(t, layer, trainingSpeed = false) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-setting-source-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const environment = {
    EVEJS_LIVING_UNIVERSE_MAX_MATERIALIZED_GLOBAL: "480",
    EVEJS_LIVING_CONFLICT_ROAMING_ENABLED: "true",
    EVEJS_SKILL_TRAINING_SPEED: "25",
  };
  for (const name of Object.keys(environment)) {
    const previous = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const make = () => createConfigManager({ rootDir, schemaDefinitions });
  if (layer !== "default") {
    make().saveConfig({
      livingUniverseMaxMaterializedGlobal: 120,
      livingConflictRoamingEnabled: false,
      skillTrainingSpeed: 1,
    }, { domains: ["xeve", "gameplay"] });
  }
  if (["profile", "local", "env"].includes(layer)) {
    // These are the shipped bytes, including both affected ordinary settings.
    fs.copyFileSync(path.join(ROOT, "evejs.config.x-eve.json"), path.join(rootDir, "evejs.config.x-eve.json"));
    // Training speed is optional in a profile; exercise its real layer too.
    if (trainingSpeed) {
      const profilePath = path.join(rootDir, "evejs.config.x-eve.json");
      const profile = JSON.parse(fs.readFileSync(profilePath, "utf8"));
      profile.skillTrainingSpeed = 2;
      fs.writeFileSync(profilePath, JSON.stringify(profile));
    }
    if (layer !== "profile") fs.writeFileSync(path.join(rootDir, "evejs.config.x-eve.local.json"), JSON.stringify({
      livingUniverseMaxMaterializedGlobal: 240,
      livingConflictRoamingEnabled: false,
      ...(trainingSpeed ? { skillTrainingSpeed: 5 } : {}),
    }));
  }
  if (layer === "env") Object.assign(process.env, environment);
  function bytes() {
    const result = {};
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else result[path.relative(rootDir, file)] = fs.readFileSync(file).toString("base64");
      }
    }
    walk(rootDir);
    return result;
  }
  return { rootDir, config: make(), make, bytes };
}

module.exports = { SOURCES, settingSourceConfig };
