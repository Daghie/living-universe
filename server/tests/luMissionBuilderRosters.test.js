"use strict";

// Mission builder v1 (#565) build tool: the per-faction NPC rosters generated combat sites draw from.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 2.5. Reads the stock
// security packs, npcProfiles and the generated item/dogma reference tables (skipped without them).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { createReferences, hullClassOfGroupName, HULL_CLASSES } = require("../../tools/lu-mission-builder/references");
const { buildRosters, shipsFor, PIRATES, isFactionRat } = require("../../tools/lu-mission-builder/rosters");

const DATA_DIR = path.join(__dirname, "..", "..", "_local", "gameStore", "data");
const needsData = {
  skip: fs.existsSync(path.join(DATA_DIR, "itemTypes", "data.json")) && fs.existsSync(path.join(DATA_DIR, "typeDogma", "data.json"))
    ? false
    : "itemTypes/typeDogma reference tables absent (docs/RUNNING.md)",
};

let built = null;
function rosters() {
  if (!built) {
    const references = createReferences();
    built = { references, ...buildRosters(references) };
  }
  return built;
}

test("hull class comes from the group name, battlecruiser before cruiser", () => {
  assert.equal(hullClassOfGroupName("Deadspace Guristas Frigate"), "frigate");
  assert.equal(hullClassOfGroupName("Asteroid Angel Cartel BattleCruiser"), "battlecruiser");
  assert.equal(hullClassOfGroupName("Deadspace Serpentis Battle Cruiser"), "battlecruiser");
  assert.equal(hullClassOfGroupName("Asteroid Guristas Battleship"), "battleship");
  assert.equal(hullClassOfGroupName("Deadspace Sansha's Nation Cruiser"), "cruiser");
  assert.equal(hullClassOfGroupName("Deadspace Blood Raiders Destroyer"), "destroyer");
  assert.equal(hullClassOfGroupName("Mission Container"), null);
});

test("every roster ship is the faction's own mission rat, its exact profile, and its class by type group", needsData, () => {
  const { references, rosters: all, rejected } = rosters();
  const profiles = references.profiles();
  let ships = 0;
  for (const [factionKey, byLevel] of Object.entries(all)) {
    for (const [level, byClass] of Object.entries(byLevel)) {
      for (const [hullClass, list] of Object.entries(byClass)) {
        for (const ship of list) {
          ships += 1;
          const profile = profiles.get(ship.profileID);
          assert.ok(profile, `${ship.profileID} exists`);
          assert.equal(profile.factionID, PIRATES[factionKey].factionID, `${ship.profileID} faction`);
          assert.equal(references.hullClassOfType(ship.typeID), hullClass, `${ship.name} L${level} class by group`);
          assert.ok(isFactionRat(factionKey, ship.name), `${ship.name} is a ${factionKey} rat`);
        }
      }
    }
  }
  assert.ok(ships > 500, `rosters hold the stock mission rats (${ships})`);
  const reasons = new Set(rejected.map((row) => row.reason.replace(/ \(.*$/, "")));
  assert.deepEqual([...reasons].filter((reason) => reason !== "not a plain mission rat"), [],
    "stock rats are dropped only for being commander-tier under a plain label, never for a bad profile or group");
});

test("the battleship named 'destroyer' never lands in a destroyer list", needsData, () => {
  const { rosters: all } = rosters();
  for (const byLevel of Object.values(all)) {
    for (const byClass of Object.values(byLevel)) {
      for (const ship of byClass.destroyer) assert.notEqual(ship.typeID, 23339);
    }
  }
});

test("every faction has every hull class at every level, from its own level or the nearest one", needsData, () => {
  const { rosters: all } = rosters();
  for (const factionKey of Object.keys(PIRATES)) {
    for (let level = 1; level <= 5; level += 1) {
      for (const hullClass of HULL_CLASSES) {
        const found = shipsFor(all, factionKey, level, hullClass);
        assert.ok(found.ships.length > 0, `${factionKey} L${level} ${hullClass}`);
        assert.ok(Math.abs(found.level - level) <= 3, `${factionKey} L${level} ${hullClass} from L${found.level}`);
      }
      // Frigates and cruisers exist at their own level for the levels that use them most.
      if (level >= 2 && level <= 4) assert.equal(shipsFor(all, factionKey, level, "cruiser").level, level);
    }
  }
});

test("shipsFor prefers the lower level when both neighbours have the class", () => {
  const fake = { guristas: { 1: { destroyer: [{ profileID: "a" }] }, 2: { destroyer: [] }, 3: { destroyer: [{ profileID: "c" }] } } };
  assert.deepEqual(shipsFor(fake, "guristas", 2, "destroyer"), { level: 1, ships: [{ profileID: "a" }] });
  assert.deepEqual(shipsFor(fake, "nobody", 2, "destroyer"), { level: null, ships: [] });
});

test("ship stats: hit points and damage from type dogma, bigger hulls are tougher", needsData, () => {
  const { references, rosters: all } = rosters();
  const frigate = references.statsOfType(all.guristas[1].frigate[0].typeID);
  const battleship = references.statsOfType(all.guristas[4].battleship[0].typeID);
  assert.ok(frigate.ehp > 0 && battleship.ehp > frigate.ehp * 20, `${frigate.ehp} vs ${battleship.ehp}`);
  assert.ok(battleship.dps > frigate.dps);
  assert.equal(references.statsOfType(999999999), null);
});

// T15 b31 (owner order 52, design DESIGN-missions-variety-20261123.md ADDENDUM 52 B2): enemy hull classes per level in
// the committed catalog. L1 nothing above a destroyer, and a destroyer commander where the faction's own stock L1 roster
// has one; L2 >= 2 classes incl a cruiser; L3 a battlecruiser; L4 a battleship plus frigate AND cruiser screens.
test("T15 hull classes per level: L1 <= destroyer (L1-roster destroyer used), L2 cruiser + 2 classes, L3 BC, L4 BS + frigate and cruiser screens", needsData, () => {
  const { references, rosters: all } = rosters();
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json"), "utf8"));
  const rank = Object.fromEntries(HULL_CLASSES.map((hullClass, index) => [hullClass, index]));
  const l1Destroyer = {};
  for (const [siteKey, site] of Object.entries(catalog.sites)) {
    const [, factionKey, levelText] = siteKey.split(":");
    const level = Number(levelText);
    const classes = new Set(site.waves.flatMap((wave) => wave.ships.map(([, typeID]) => references.hullClassOfType(typeID))));
    if (level === 1) {
      for (const hullClass of classes) assert.ok(rank[hullClass] <= rank.destroyer, `${siteKey} has a ${hullClass}`);
      if (classes.has("destroyer")) l1Destroyer[factionKey] = true;
    }
    if (level === 2) assert.ok(classes.has("cruiser") && classes.size >= 2, `${siteKey}: ${[...classes]}`);
    if (level === 3) assert.ok(classes.has("battlecruiser"), `${siteKey}: ${[...classes]}`);
    if (level === 4) {
      assert.ok(classes.has("battleship") && classes.has("frigate") && classes.has("cruiser"), `${siteKey}: ${[...classes]}`);
    }
  }
  for (const factionKey of Object.keys(PIRATES)) {
    const ownL1 = (all[factionKey][1].destroyer || []).length > 0;
    assert.equal(Boolean(l1Destroyer[factionKey]), ownL1, `${factionKey}: L1 destroyer used iff its stock L1 roster has one`);
  }
});

// T8/T9 b31 step 5 (design ADDENDUM 44 A2 / A4): rogue drones roster = only faction 500025 plain mission rats (Alvi, Alvum,
// Alvior, Alvatis, Alvus names), their stock loot table, no belt "Mining Drone", haulers, CONCORD, commander tier or officers.
test("T8/T9 rogue drone roster: only 500025 plain rats with the drone loot table, 2+ hull classes from L2, no belt/hauler/officer", needsData, () => {
  const { references, rosters: all } = rosters();
  assert.equal(PIRATES.rogue_drones.factionID, 500025);
  const profiles = references.profiles();
  let ships = 0;
  for (let level = 1; level <= 5; level += 1) {
    const classes = new Set();
    for (const [hullClass, list] of Object.entries(all.rogue_drones[level])) {
      for (const ship of list) {
        ships += 1;
        const profile = profiles.get(ship.profileID);
        assert.equal(profile.factionID, 500025, ship.profileID);
        assert.equal(profile.lootTableID, "loot_rogue_drone_deadspace", `${ship.profileID} loot`);
        assert.ok(/ (Alvi|Alvum|Alvior|Alvatis|Alvus)$|^Alvus /.test(profile.name), `${profile.name} is a plain drone`);
        assert.ok(!/Mining|Hauler|Domination|Dread|Supreme|Elite|CONCORD|Officer/i.test(`${profile.name} ${ship.profileID}`), `${profile.name} is not belt/hauler/commander tier`);
        classes.add(hullClass);
      }
    }
    if (level >= 2) assert.ok(classes.size >= 2, `L${level} drone hull classes ${[...classes]}`);
  }
  assert.ok(ships >= 20, `drone rosters hold stock drones (${ships})`);
});
