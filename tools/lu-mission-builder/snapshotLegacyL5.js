#!/usr/bin/env node
"use strict";

// One-off (port 261126.2): writes tools/lu-mission-builder/legacyL5Encounters.json, the pack 1.1.9 spawn lists of the
// level-5 single-faction templates that stock 261126.2 replaced (placeholder "faction battleship" rosters -> Burner
// missions). references.js puts them back so LU's level-5 sizing, rosters and pins stay as they were.
//
//   node tools/lu-mission-builder/snapshotLegacyL5.js <old level-5 pack file, evejs-security-missions-level-5-1.1.9.json>
//   (git show 73cbe8c7e^:content-packs/evejs-security-missions-level-5-1.1.9.json > <file>)
//
// A template is kept when its NPC list (profile and faction label) differs between the old pack and stock's resolved view AND the old pack
// labels a ship with a pirate faction (single-faction sites for the envelope, mixed ones for the rosters) (the resolved view lost the faction label of those templates' ships; they stay unclassified in the
// new view, so they are out of every level's envelope except through this snapshot).

const fs = require("fs");
const path = require("path");
const { readResolvedPack, SECURITY_PACKS, REPO_ROOT } = require("./references");
const { npcEntries } = require("./envelope");
const { PIRATES } = require("./rosters");

const oldFile = process.argv[2];
if (!oldFile) throw new Error("usage: snapshotLegacyL5.js <old level-5 pack file>");
const old = JSON.parse(fs.readFileSync(oldFile, "utf8")).payload.dungeon.templatesByID;
const fresh = readResolvedPack(path.join(REPO_ROOT, "content-packs", SECURITY_PACKS[5])).templates;
const sig = (template) => npcEntries(template).map((entry) => `${entry.profileID || entry.typeID}/${entry.factionKey || ""}`).sort().join(",");
const snapshot = {};
for (const [id, template] of Object.entries(fresh)) {
  if (!old[id]) continue;
  if (sig(old[id]) === sig(template)) continue;
  if (!npcEntries(old[id]).some((entry) => PIRATES[entry.factionKey])) continue;
  snapshot[id] = old[id].populationHints.encounters;
}
const out = path.join(__dirname, "legacyL5Encounters.json");
fs.writeFileSync(out, `${JSON.stringify(snapshot)}\n`);
console.log(`wrote ${out}: ${Object.keys(snapshot).length} templates, ${fs.statSync(out).size} bytes`);
