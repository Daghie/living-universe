#!/usr/bin/env node
"use strict";

// Builds tools/lu-mission-loot/generated/spawns.json: for each stock security mission template
// (the five security-mission content packs) that places any of the 110 special mission profiles,
// the level and how many rats of each loot table it places. The value check test
// (server/tests/missionSpecialLootValue.test.js) multiplies these counts by each table's
// expected paper value. Counts are the roster's mean count; every rat in the template is
// counted (the b23 belt tables included) so the figure is the whole mission's loot.
//
//   node tools/with-scratch-store.js --reference tools/lu-mission-loot/buildSpawns.js
//
// It parses about 240 MB of pack JSON (one pack at a time); run it only when the packs or
// tools/lu-mission-loot/rules.js change.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const OUTPUT_PATH = path.join(__dirname, "generated", "spawns.json");
const PACKS = [
  "evejs-security-missions-level-1-1.2.1.json",
  "evejs-security-missions-level-2-1.2.1.json",
  "evejs-security-missions-level-3-1.2.1.json",
  "evejs-security-missions-level-4-1.2.2.json",
  "evejs-security-missions-level-5-1.2.2.json",
];

function main() {
  const { TABLE, readStaticRows } = require(path.join(ROOT, "server/src/services/_shared/referenceData"));
  const { missionLootFallbackTableID } = require(path.join(ROOT, "server/src/space/npc/missionLootFallback"));
  const profiles = require(path.join(ROOT, "_local/gameStore/data/npcProfiles/data.json")).profiles;
  const profileByID = new Map(profiles.map((row) => [row.profileID, row]));
  const typeByID = new Map(readStaticRows(TABLE.ITEM_TYPES).map((type) => [Number(type.typeID), type]));
  const SPECIAL = "parity_mission_special_entities_";
  const templates = [];
  let templateCount = 0;
  for (const pack of PACKS) {
    const data = JSON.parse(fs.readFileSync(path.join(ROOT, "content-packs", pack), "utf8"));
    const byID = data.payload.dungeon.templatesByID;
    for (const [templateID, template] of Object.entries(byID)) {
      templateCount += 1;
      let hasSpecial = false;
      const rats = {};
      const walk = (node) => {
        if (Array.isArray(node)) { node.forEach(walk); return; }
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node.rosterSelections)) {
          for (const selection of node.rosterSelections) {
            const profileID = selection && selection.profileID;
            if (!profileID) continue;
            const range = Array.isArray(selection.countRange) ? selection.countRange : null;
            const count = range ? (Number(range[0]) + Number(range[1])) / 2 : Number(selection.count) || 0;
            const profile = profileByID.get(profileID);
            if (!profile) continue;
            const type = typeByID.get(Number(profile.shipTypeID));
            const tableID = missionLootFallbackTableID(profile, type && type.groupName) || profile.lootTableID || "none";
            if (profileID.startsWith(SPECIAL)) hasSpecial = true;
            rats[tableID] = (rats[tableID] || 0) + count;
          }
          return;
        }
        Object.values(node).forEach(walk);
      };
      walk(template.populationHints);
      if (hasSpecial) {
        templates.push({
          templateID,
          level: Number(template.missionLevel) || null,
          rats: Object.fromEntries(Object.entries(rats).sort(([a], [b]) => a.localeCompare(b))),
        });
      }
    }
  }
  templates.sort((a, b) => a.templateID.localeCompare(b.templateID, "en", { numeric: true }));
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify({
    schema: "lu-mission-loot-spawns/1",
    generatedBy: "tools/lu-mission-loot/buildSpawns.js; do not edit by hand",
    templatesScanned: templateCount,
    templates,
  }, null, 2)}\n`);
  console.log(`scanned ${templateCount} templates, ${templates.length} place a special profile`);
}

if (require.main === module || path.resolve(process.argv[1] || "") === __filename) {
  main();
}
