"use strict";

// hulls with the "behavior" EWAR effects (EoM Holy Binder web, Atoning Warrior web) have no
// chance attribute, so the runtime catalog never listed them and the L1-L2 "no EWAR" cap let them into sites.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { behaviorEwarFamilies } = require("../../tools/lu-mission-builder/difficultyCaps");

const DATA = path.join(__dirname, "..", "..", "_local", "gameStore", "data", "typeDogma", "data.json");
const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat-global.json");
const needsData = { skip: fs.existsSync(DATA) ? false : "typeDogma reference data absent" };

test("behaviorEwarFamilies reads the behaviour effects' range attributes", () => {
  assert.deepEqual(behaviorEwarFamilies({ 2500: 10000, 2501: 10000 }), ["web"]);
  assert.deepEqual(behaviorEwarFamilies({ 2504: 20000, 2507: 20000 }), ["scram"], "disrupt and scramble are one family");
  assert.deepEqual(behaviorEwarFamilies({ 2520: 8000, 2532: 30000 }), ["neut", "ecm"]);
  assert.deepEqual(behaviorEwarFamilies({ 54: 5000, 158: 4000 }), [], "plain weapon ranges are not EWAR");
  assert.deepEqual(behaviorEwarFamilies(null), []);
});

test("no L1-L2 global site fields a ship with behaviour EWAR", needsData, () => {
  const dogma = JSON.parse(fs.readFileSync(DATA, "utf8")).typesByTypeID;
  const catalog = JSON.parse(fs.readFileSync(GENERATED, "utf8"));
  const offenders = [];
  for (const [siteKey, site] of Object.entries(catalog.sites)) {
    if (Number(siteKey.split(":")[3]) > 2) continue;
    for (const wave of site.waves) {
      for (const ship of wave.ships) {
        const families = behaviorEwarFamilies((dogma[String(ship[1])] || {}).attributes || {});
        if (families.length) offenders.push(`${siteKey}: ${ship[2]} (${families.join("+")})`);
      }
    }
  }
  assert.deepEqual(offenders.slice(0, 5), [], `${offenders.length} L1-L2 ships carry behaviour EWAR`);
});
