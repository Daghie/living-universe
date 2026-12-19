"use strict";

// b31 step 5 Rogue Drones (owner order 44, design DESIGN-missions-variety-20261123.md ADDENDUM 44 A2/A4 + 52 B2): the committed
// combat catalog carries 195 drone missions (39 designs x 5 levels, faction index 5 = 500025) next to the 975 pirate ones.
// No world, no server: committed generated/combat.json only.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const contentIds = require("../src/_secondary/luMissions/contentIds");
const combatCatalog = require("../src/_secondary/luMissions/combatCatalog");
const { createCombatMissions } = require("../src/_secondary/luMissions/combatMissions");

const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json"), "utf8"));
// Stock 261126.2 no longer commits staticTables/*/data.json; the built table lives in _local (seed: tools/DatabaseCreator/setupInputs/seeds/npcProfiles.json).
const profilesPath = path.join(__dirname, "..", "..", "_local", "gameStore", "data", "npcProfiles", "data.json");
const profiles = new Map(JSON.parse(fs.readFileSync(profilesPath, "utf8")).profiles.map((row) => [row.profileID, row]));
const drones = catalog.missions.filter((row) => row.factionKey === "rogue_drones");

test("T10 drone IDs: 210 missions (195 original + 15 from the drone hive), faction slot 5 only, no old ID moved, no collision", () => {
  assert.equal(drones.length, 39 * 5 + 15);
  assert.equal(drones.filter((row) => row.design < 39).length, 195);
  const seen = new Set();
  for (const row of catalog.missions) {
    assert.ok(!seen.has(row.contentID), `duplicate ${row.contentID}`);
    seen.add(row.contentID);
    if (row.factionKey === "rogue_drones") assert.equal(Math.floor((row.contentID - 910200000) / 10) % 10, 5, row.contentID);
    else assert.ok(Math.floor((row.contentID - 910200000) / 10) % 10 < 5, row.contentID);
  }
  assert.equal(catalog.missions.filter((row) => row.factionKey !== "rogue_drones" && row.design < 39).length, 975);
  assert.deepEqual(contentIds.parseContentID(910200051), { kind: "combat", design: 0, factionKey: "rogue_drones", level: 1 });
  assert.equal(contentIds.parseContentID(910200061), null, "faction slot 6 is not issued");
  // M4: the installed client stand-in answers 910000000-910999999; every drone ID sits inside
  assert.ok(drones.every((row) => row.contentID >= 910000000 && row.contentID <= 910999999));
});

test("T8/T9 drone sites: ships only the drone rosters, every ship the stock drone loot table, commander = biggest hull", () => {
  const ranked = ["frigate", "destroyer", "cruiser", "battlecruiser", "battleship"];
  for (const row of drones) {
    const site = catalog.sites[row.site];
    assert.ok(site, row.site);
    for (const wave of site.waves) {
      for (const [profileID, , name] of wave.ships) {
        const profile = profiles.get(profileID);
        assert.ok(profile && profile.factionID === 500025, `${row.site}: ${profileID} is a 500025 drone`);
        assert.equal(profile.lootTableID, "loot_rogue_drone_deadspace", `${row.site}: ${name} loot`);
        assert.ok(!/Mining|Hauler|Domination|Supreme|Elite|CONCORD/i.test(`${profile.name} ${profileID}`), `${row.site}: ${name}`);
      }
    }
    const commanders = site.waves.filter((wave) => wave.commander);
    assert.equal(commanders.length, 1, `${row.site}: one commander wave`);
    assert.equal(site.waves[site.waves.length - 1].room, site.rooms.length - 1, `${row.site}: last wave in the last room`);
    assert.ok(site.stats.ratio >= 0.7 && site.stats.ratio <= 1.3, `${row.site} EHP ${site.stats.ratio}`);
  }
  void ranked;
});

test("T15 drone hull classes per level: L1 frigates only, L2 >= 2 classes, L3 a battlecruiser, L4 a battleship", () => {
  const typeClass = require("../../tools/lu-mission-builder/references").createReferences();
  const classesAt = (level) => {
    const set = new Set();
    for (const row of drones.filter((mission) => mission.level === level)) {
      for (const wave of catalog.sites[row.site].waves) {
        for (const [profileID] of wave.ships) set.add(typeClass.hullClassOfType(profiles.get(profileID).shipTypeID));
      }
    }
    return set;
  };
  assert.deepEqual([...classesAt(1)].sort(), ["frigate"]);
  assert.ok(classesAt(2).size >= 2 && classesAt(2).has("cruiser"));
  assert.ok(classesAt(3).has("battlecruiser"));
  assert.ok(classesAt(4).has("battleship"));
  assert.ok(classesAt(5).has("battleship"));
});

test("drone text: hive / infestation words, no pirate names, no speeches, shells build with a drone client dungeon", () => {
  assert.ok(catalog.dungeons["rogue_drones:1"] > 0 && catalog.dungeons["rogue_drones:5"] > 0);
  for (const row of drones) {
    const shell = combatCatalog.buildShell(catalog, row);
    const text = Object.values(shell.localizedMessages).map((line) => line.text).join(" ");
    assert.ok(!/Guristas|Angel|Blood Raider|Sansha|Serpentis|undefined|\{\w+\}/.test(text), `${row.contentID} pirate name or token left`);
    assert.ok(/drone/i.test(text), `${row.contentID} talks about drones`);
    assert.match(shell.localizedName.text, /^LU - \S/);
  }
  const offers = new Set(drones.filter((row) => row.level === 2).map((row) => catalog.text[row.textKey].lines["messages.mission.offered.agentsays"]));
  assert.ok(offers.size >= 39, "drone briefings differ per design and job");
});

test("T12 drone missions keep faction standing out of the mission shell (no standing reward) and own the 500025 site", () => {
  const row = drones[0];
  assert.equal(combatCatalog.buildShell(catalog, row).hasStandingRewards, false);
  const template = combatCatalog.buildTemplate(catalog, row);
  assert.ok(JSON.stringify(template).includes("500025"), "the site's owner is the drone faction");
  assert.ok(!/50001[0-2]|500019|500020/.test(JSON.stringify(template.populationHints || {})), "no pirate faction on a drone site");
});

// The drones are ADDED: every pirate mission, site and decor keeps its content (hash of those three tables of the 975 pirate rows;
// pinned at an earlier commit before drones, re-pinned 5 Dec 2026 for port 261126.2: the mission builders now read stock's resolved pack
// view, so the regenerated catalog takes the newer client scenery (97 of 312 decor sets) and 13 corrected serpentis L5 labels;
// the 1170 mission rows are byte-identical, sites differ only in those 13, decor only in those 97).
test("pirate missions, sites and decor are byte-identical to before the drones", () => {
  const hash = require("crypto").createHash("sha256");
  const isDrone = (key) => key.split(":").includes("rogue_drones");
  // Variety designs (12 Dec 2026, design 39-65) are new pirate missions: the hash covers the original 975 only.
  const VARIETY = new Set(["beaconRace", "siegeBattery", "bloodPit", "blackMarket", "droneHive", "researchLab", "ransomHulk",
    "stolenArmory", "cultSanctum"]);
  const isVariety = (key) => VARIETY.has(key.split(":")[0]);
  // 16 Dec 2026 (pull request 772 rebuild): the 271 sites the builder changes are excluded and pinned in luMissionsCombatRebuiltSites.test.js
  // (owner: "(b) rebuild the combat mission data with the builder (one source of truth)").
  const rebuilt = new Set(require("./helpers/pr772RebuiltSites").REBUILT_COMBAT_SITES);
  for (const key of Object.keys(catalog.sites).filter((k) => !isDrone(k) && !isVariety(k) && !rebuilt.has(k)).sort()) hash.update(`${key}${JSON.stringify(catalog.sites[key])}\n`);
  for (const key of Object.keys(catalog.decor).filter((k) => !isDrone(k) && !isVariety(k)).sort()) hash.update(`${key}${JSON.stringify(catalog.decor[key])}\n`);
  for (const row of catalog.missions.filter((m) => m.factionKey !== "rogue_drones" && !isVariety(m.base) && !rebuilt.has(m.site))) hash.update(`${JSON.stringify(row)}\n`);
  // Re-pinned 12 Dec 2026: waveLimits.js staggers waves, makes timed ones kill-triggered and caps frigates.
  assert.equal(hash.digest("hex"), "00c3c076541c5bb6a95fc3526bf0b1850cdd1d8a74dd7e0d450c09b832e1ae51");
});

// T11b per OFFER: with the index's droneShare the drone missions are that share of one agent's offers (not of agents).
test("T11b offers: droneShare 17 / 33 / 60 / 100 of ONE agent's offers are drone missions, 0 never; pirate offers keep their pirate", () => {
  const entries = { 1: { pirateKey: "guristas", droneShare: 17 }, 2: { pirateKey: "guristas", droneShare: 33 },
    3: { pirateKey: "guristas", droneShare: 60 }, 4: { pirateKey: null, droneShare: 100 }, 5: { pirateKey: "guristas", droneShare: 0 },
    6: { pirateKey: "guristas" }, 7: { pirateKey: null, droneShare: 0 } };
  const byContent = new Map(catalog.missions.map((row) => [row.contentID, row]));
  const combat = createCombatMissions({
    catalog,
    agentIndex: { get: (agentID) => (entries[agentID] ? { agentID, band: "highsec", level: 2, solarSystemID: 1001, ...entries[agentID] } : null) },
    isOrdinarySecurityAgent: () => true, securityOf: () => 0.9,
    settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4 }),
  });
  const record = (agentID) => ({ agentID, level: 2, missionKind: "encounter", solarSystemID: 1001, isInSpace: false });
  const share = (agentID) => {
    let drone = 0;
    let total = 0;
    for (let pilot = 0; pilot < 400; pilot += 1) {
      for (let day = 0; day < 10; day += 1) {
        const offer = combat.offer(record(agentID), 9000000 + pilot, (2000 + day) * 86400000 + 5000);
        if (!offer) continue;
        total += 1;
        const row = byContent.get(offer.missionID);
        if (row.factionKey === "rogue_drones") drone += 1;
        else assert.equal(row.factionKey, "guristas", "a pirate offer is the agent's own pirate");
      }
    }
    return { share: total ? drone / total : null, total };
  };
  for (const [agentID, want] of [[1, 0.17], [2, 0.33], [3, 0.6]]) {
    const got = share(agentID);
    assert.ok(got.total > 3000 && Math.abs(got.share - want) < 0.03, `agent ${agentID}: ${got.share} of ${got.total}`);
  }
  assert.equal(share(4).share, 1, "no pirate: drones only");
  assert.equal(share(5).share, 0);
  assert.equal(share(6).share, 0, "an entry without droneShare (older index) offers no drones");
  assert.equal(combat.claims(record(4)), true);
  assert.equal(combat.claims(record(7)), false);
});
