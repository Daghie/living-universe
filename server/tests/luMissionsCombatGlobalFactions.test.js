// Global LU combat missions must not field loyal empire or DED ships (owner report 12 Dec 2026).
//
// A clone-soldier mission fought DED Soldiers and empire navy Soldier frigates, and the deserter missions
// fought plain "Republic Fleet Rupture" ships owned by the navy faction: the stock factionID rode into the
// mission-only profile copy, so every kill cost the pilot standing with that empire. The generated profiles
// now carry no empire faction, deserters read as deserters, and the clones are pirate-faction ships.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const catalog = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global.json"), "utf8"));
const loot = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global-loot.json"), "utf8"));

const EMPIRE_FACTION_IDS = [500001, 500002, 500003, 500004]; // Caldari, Minmatar, Amarr, Gallente
const CONCORD_FACTION_ID = 500006;
const DESERTER_GROUPS = ["deserters", "caldari_deserters", "minmatar_deserters", "gallente_deserters"];
const NAVY_PREFIX = /^(Imperial Navy|Ammatar Navy|Caldari Navy|Republic Fleet|Federation Navy|DED|CONCORD)\b/i;

const profiles = Object.values(loot.profiles);
const groupOf = (profile) => profile.profileID.replace(/^lu_global_/, "").split("_parity_")[0];

test("no mission-only profile belongs to an empire navy, CONCORD or the DED (a kill would cost that standing)", () => {
  assert.ok(profiles.length > 100, "the loot file lists the mission profiles");
  for (const profile of profiles) {
    assert.ok(!EMPIRE_FACTION_IDS.includes(Number(profile.factionID)) && Number(profile.factionID) !== CONCORD_FACTION_ID,
      `${profile.profileID} (${profile.name}) carries faction ${profile.factionID}`);
    assert.ok(!NAVY_PREFIX.test(String(profile.name)), `${profile.profileID} is named "${profile.name}"`);
    if (profile.shipNameTemplate) {
      assert.ok(!NAVY_PREFIX.test(String(profile.shipNameTemplate)), `${profile.profileID} template "${profile.shipNameTemplate}"`);
    }
  }
});

test("every deserter profile is renamed a deserter and has no empire corporation either", () => {
  const deserters = profiles.filter((profile) => DESERTER_GROUPS.includes(groupOf(profile)));
  assert.ok(deserters.length >= 30, "the four deserter groups have profiles");
  for (const profile of deserters) {
    assert.match(String(profile.name), /deserter|outlaw|renegade/i, `${profile.profileID} "${profile.name}"`);
    assert.equal(Number(profile.corporationID), 0, `${profile.profileID} keeps corporation ${profile.corporationID}`);
    assert.equal(Number(profile.allianceID || 0), 0, `${profile.profileID} keeps an alliance`);
  }
});

test("every wave ship label of every site is a mission-profile name, never a navy or DED name", () => {
  const nameOf = new Map(profiles.map((profile) => [profile.profileID, profile.name]));
  for (const row of catalog.missions) {
    for (const wave of catalog.sites[row.site].waves) {
      for (const [profileID, , label] of wave.ships) {
        assert.ok(nameOf.has(profileID), `${row.site}: ${profileID} has no mission profile`);
        assert.ok(!NAVY_PREFIX.test(String(label)), `${row.site}: label "${label}"`);
      }
    }
  }
});

test("a clone mission fields clone soldiers and Serpentis rats only", () => {
  const allowed = /clone soldier|^(Coreli|Corelior|Corelum|Corelatis|Core)\b/i;
  let seen = 0;
  for (const row of catalog.missions.filter((mission) => mission.groupKey === "clones")) {
    for (const wave of catalog.sites[row.site].waves) {
      for (const [profileID, , label] of wave.ships) {
        seen += 1;
        assert.match(String(label), allowed, `${row.site}: ${profileID} "${label}"`);
      }
    }
  }
  assert.ok(seen > 100, "the clone sites field ships");
});

test("deserter missions read as deserters in their title text", () => {
  const rows = catalog.missions.filter((mission) => DESERTER_GROUPS.includes(mission.groupKey));
  assert.ok(rows.length >= 300);
  for (const row of rows) {
    const title = catalog.text[row.textKey].title;
    assert.match(title, /Deserter/, `${row.contentID}: "${title}"`);
  }
});
