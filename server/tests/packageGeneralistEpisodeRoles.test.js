"use strict";

// #32: the 108 Generalist packages are three kinds of finite episode per heritage and tier (combat, hauling,
// mining). All 108 used to be filed under the `combat` role, so 36 mining-laser Ventures and 36 cargo hulls sat
// beside the 36 real combat frigates. The role now follows the episode, so `combat` holds only combat fits.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const governance = path.join(__dirname, "..", "src", "space", "npc", "governance");
const EPISODE_ROLE = { combat: "combat", hauling: "hauler", mining: "miner" };
const MINING_MODULE = /mining laser|strip miner|ice harvester|\bminer\b|survey chipset|mining laser upgrade/i;

const generalists = () => require(path.join(governance, "packageDoctrineCatalog"))
  .getPackageDoctrines().filter(doctrine => doctrine.packageRole === "Generalist");
const episodeOf = doctrine => /_(combat|hauling|mining)_episode$/.exec(doctrine.doctrineID)?.[1];

test("each Generalist package is filed under the role of its episode", { skip }, () => {
  const rows = generalists();
  assert.equal(rows.length, 108);
  const wrong = rows.filter(doctrine => doctrine.role !== EPISODE_ROLE[episodeOf(doctrine)])
    .map(doctrine => `${doctrine.doctrineID}: ${doctrine.hullName} filed as ${doctrine.role}`);
  assert.deepEqual(wrong, []);
});

test("no combat-role package flies a Venture or carries a mining module", { skip }, () => {
  const bad = require(path.join(governance, "packageDoctrineCatalog")).getPackageDoctrines()
    .filter(doctrine => doctrine.role === "combat" && (doctrine.hullName === "Venture" ||
      doctrine.modules.some(entry => MINING_MODULE.test(String(entry.name || "")))))
    .map(doctrine => `${doctrine.doctrineID}: ${doctrine.hullName}`);
  assert.deepEqual(bad, []);
});

test("the three episodes keep all 36 rungs each and every rung is a different heritage and tier", { skip }, () => {
  const rungs = new Map();
  for (const doctrine of generalists()) {
    const key = `${episodeOf(doctrine)}|${doctrine.heritage}|${doctrine.skillTier}`;
    assert.ok(!rungs.has(key), `${key} twice`);
    rungs.set(key, doctrine.doctrineID);
  }
  for (const episode of Object.keys(EPISODE_ROLE)) {
    assert.equal([...rungs.keys()].filter(key => key.startsWith(`${episode}|`)).length, 36, episode);
  }
});
