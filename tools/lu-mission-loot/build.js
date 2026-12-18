#!/usr/bin/env node
"use strict";

// Builds server/src/_secondary/missionLoot/generated.json from tools/lu-mission-loot/rules.js:
// the loot tables for the 110 special mission profiles and the profile -> table map. The output is
// committed and never edited by hand. Run it through the scratch store (it reads the static item
// data and asks the real loot roller which items each selector can pick):
//
//   node tools/with-scratch-store.js --reference tools/lu-mission-loot/build.js
//   node tools/with-scratch-store.js --reference tools/lu-mission-loot/build.js --check   (CI: no write)
//
// Fails (non-zero exit) on: an item name that does not resolve to one published type, a rare-item
// selector whose pool is not exactly the named items, a selector with an empty pool, a profile whose
// hull group has no rule, a profile count other than the stock 110.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const OUTPUT_PATH = path.join(ROOT, "server/src/_secondary/missionLoot/generated.json");
const EXPECTED_PROFILE_COUNT = 110;

function buildOutput() {
  const rules = require("./rules");
  const { TABLE, readStaticRows } = require(path.join(ROOT, "server/src/services/_shared/referenceData"));
  const { _testing } = require(path.join(ROOT, "server/src/space/npc/npcLoot"));
  const profiles = require(path.join(ROOT, "_local/gameStore/data/npcProfiles/data.json")).profiles;

  const types = readStaticRows(TABLE.ITEM_TYPES);
  const typeByID = new Map(types.map((type) => [Number(type.typeID), type]));
  const typeByName = new Map();
  for (const type of types) {
    if (type.published === false) continue;
    const key = String(type.name || "").trim().toLowerCase();
    if (!typeByName.has(key)) typeByName.set(key, []);
    typeByName.get(key).push(type);
  }
  const resolveName = (name) => {
    const found = typeByName.get(String(name).trim().toLowerCase()) || [];
    if (found.length !== 1) {
      throw new Error(`item name "${name}" resolves to ${found.length} published types`);
    }
    return found[0];
  };

  const tables = rules.buildTableRules();
  const rareTypeIDs = new Map();
  for (const table of tables) {
    for (const selector of table.selectors) {
      const pool = _testing.getRuleCandidatePool(selector);
      if (pool.length === 0) {
        throw new Error(`${table.lootTableID}: selector ${JSON.stringify(selector)} has an empty pool`);
      }
      if (selector.grade === "faction") {
        const wanted = new Set(selector.nameIncludes.map((name) => resolveName(name).typeID));
        const got = new Set(pool.map((type) => Number(type.typeID)));
        const same = wanted.size === got.size && [...wanted].every((id) => got.has(id));
        if (!same) {
          throw new Error(`${table.lootTableID}: rare selector pool differs from the named items: ` +
            `wanted ${[...wanted].join(",")} got ${[...got].join(",")}`);
        }
        for (const id of wanted) rareTypeIDs.set(id, table.lootTableID);
      }
    }
  }
  const tableIDs = new Set(tables.map((table) => table.lootTableID));

  const sources = profiles.filter((row) => row.lootTableID === rules.SOURCE_TABLE_ID);
  if (sources.length !== EXPECTED_PROFILE_COUNT) {
    throw new Error(`expected ${EXPECTED_PROFILE_COUNT} special mission profiles, found ${sources.length}`);
  }
  const profileMap = {};
  for (const profile of sources.sort((a, b) => String(a.profileID).localeCompare(String(b.profileID)))) {
    const type = typeByID.get(Number(profile.shipTypeID));
    if (!type) throw new Error(`${profile.profileID}: hull type ${profile.shipTypeID} not found`);
    let tableID;
    if (Object.prototype.hasOwnProperty.call(rules.HULL_OVERRIDES, profile.name)) {
      tableID = rules.HULL_OVERRIDES[profile.name];
    } else if (Object.prototype.hasOwnProperty.call(rules.GROUP_RULES, type.groupName)) {
      tableID = rules.GROUP_RULES[type.groupName];
    } else {
      throw new Error(`${profile.profileID}: hull group "${type.groupName}" has no rule`);
    }
    if (tableID !== null && !tableIDs.has(tableID)) {
      throw new Error(`${profile.profileID}: rule names unknown table ${tableID}`);
    }
    profileMap[profile.profileID] = tableID;
  }
  for (const name of Object.keys(rules.HULL_OVERRIDES)) {
    if (!sources.some((profile) => profile.name === name)) {
      throw new Error(`hull override "${name}" matches no special mission profile`);
    }
  }

  // Paper prices of the rare items, for the value check test.
  const paperPrices = {};
  const sizeOf = (tableID) => (/_small$/.test(tableID) ? "small" : /_medium$/.test(tableID) ? "medium" : "large");
  for (const [typeID, tableID] of [...rareTypeIDs].sort((a, b) => a[0] - b[0])) {
    const type = typeByID.get(typeID);
    paperPrices[typeID] = {
      name: type.name,
      priceISK: type.name === "Thukker Loot" ? rules.PAPER_PRICE_ISK.thukkerLoot : rules.PAPER_PRICE_ISK[sizeOf(tableID)],
    };
  }

  return {
    schema: "lu-mission-loot/1",
    generatedBy: "tools/lu-mission-loot/build.js (rules: tools/lu-mission-loot/rules.js); do not edit by hand",
    sourceTableID: rules.SOURCE_TABLE_ID,
    tables,
    profiles: profileMap,
    paperPrices,
  };
}

function main() {
  const text = `${JSON.stringify(buildOutput(), null, 2)}\n`;
  if (process.argv.includes("--check")) {
    const current = fs.existsSync(OUTPUT_PATH) ? fs.readFileSync(OUTPUT_PATH, "utf8") : "";
    if (current !== text) {
      console.error("generated.json is stale: re-run tools/lu-mission-loot/build.js");
      process.exit(1);
    }
    console.log("generated.json is current");
    return;
  }
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, text);
  const mapped = Object.values(JSON.parse(text).profiles).filter(Boolean).length;
  console.log(`wrote ${path.relative(ROOT, OUTPUT_PATH)}: ${JSON.parse(text).tables.length} tables, ` +
    `${mapped} profiles mapped, ${EXPECTED_PROFILE_COUNT - mapped} kept empty`);
}

if (require.main === module || path.resolve(process.argv[1] || "") === __filename) {
  main();
}

module.exports = { buildOutput, OUTPUT_PATH };
