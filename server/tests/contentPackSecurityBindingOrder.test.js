"use strict";
// Port 261108.1, LU Missions G4 R1: LU applies content packs one at a time from a one-shot stream
// and retires legacy placeholders per pack, where stock pre-scans the whole list. The installed
// Security mission bindings must not depend on the order the packs arrive in.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const manager = require("../src/contentPacks/contentPackManager");
const security = require("../src/contentPacks/securityMissionBinding");

const PACKS = path.join(__dirname, "..", "..", "content-packs");
const files = ["evejs-security-missions-level-1-1.1.10.json", "evejs-career-agents-1.4.4.json"];
const available = files.every((file) => fs.existsSync(path.join(PACKS, file)));

function bindings(order) {
  const packs = order.map((file) => JSON.parse(fs.readFileSync(path.join(PACKS, file), "utf8")));
  const merged = manager.applyDungeonContentPacks({ templatesByID: {}, spawnProfiles: { families: {} } },
    packs.map((pack) => ({ pack }))[Symbol.iterator]());
  return Object.entries(merged.templatesByID)
    .filter(([templateID, template]) => security.isSecurityMissionAlias(template, templateID))
    .map(([templateID, template]) => [templateID, template.securityMission.missionID, template._contentPack.id])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

test("Security mission bindings are the same whichever order the packs are streamed in",
  { skip: available ? false : "content packs not in this tree" }, () => {
    const forward = bindings(files);
    const reverse = bindings([...files].reverse());
    assert.ok(forward.length > 0, "the level 1 pack installs bindings");
    assert.deepEqual(reverse, forward);
  });
