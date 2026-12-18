"use strict";

// #553: scripts/verifyLivingEconomy.js pins the living-economy catalog counts, but it only runs in the isolated
// verification (market daemon + generated data), so a catalog addition went unnoticed there for weeks (460 pinned,
// 571 real). This fast-lane check keeps the verifier's pinned counts equal to the catalog it verifies.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const source = fs.readFileSync(path.join(__dirname, "../scripts/verifyLivingEconomy.js"), "utf8");

const pinned = name => {
  const match = new RegExp(`assert\\.strictEqual\\(catalog\\.${name}\\.length, ([\\d_]+),`).exec(source);
  assert.ok(match, `verifyLivingEconomy.js pins catalog.${name}.length`);
  return Number(match[1].replace(/_/g, ""));
};

test("#553: the verifier's pinned catalog counts match the catalog", () => {
  for (const name of ["GOODS", "PROCUREMENT_GOODS", "PROCUREMENT_INPUT_GOODS", "FREIGHT_ROUTES"]) {
    assert.equal(pinned(name), catalog[name].length, `catalog.${name}.length`);
  }
});
