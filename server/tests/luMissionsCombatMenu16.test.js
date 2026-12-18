"use strict";

// go1q 67a rows (owner request 5 Dec 2026): the daily LU combat menu is 16 missions instead of 8, the repeat guard
// grew with it (last 8 missions / last 4 site layouts), and a bucket smaller than the menu is offered whole.
// Each row is RED on base e36cdeb2c by assertion: base has DEFAULT_MENU_SIZE 8 and RECENT_KEEP / RECENT_BASES 4 / 2,
// so R1 sees 8 distinct offers, R2 33 distinct over 7 days and R3 8 distinct from a 12-mission bucket.
// Pure catalog and generator: no world, no server.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { createCombatMissions, DEFAULT_MENU_SIZE, RECENT_KEEP, RECENT_BASES } =
  require("../src/_secondary/luMissions/combatMissions");
const { DAY_MS } = require("../src/_secondary/luMissions/picker");

const CATALOG_PATH = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json");
const CATALOG = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const byContentID = new Map(CATALOG.missions.map((row) => [row.contentID, row]));

// Two ordinary high-sec Security agents of the two ends of the range: L1 and L4, both with a bucket of 39.
const AGENTS = {
  101: { band: "highsec", level: 1, pirateKey: "guristas", solarSystemID: 1001 },
  104: { band: "highsec", level: 4, pirateKey: "serpentis", solarSystemID: 1001 },
};

function generator(catalog = CATALOG) {
  const settings = { enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4 };
  return createCombatMissions({
    catalog,
    agentIndex: { get: (agentID) => (AGENTS[agentID] ? { agentID, ...AGENTS[agentID] } : null) },
    isOrdinarySecurityAgent: () => true,
    securityOf: () => 0.9,
    settings: () => settings,
  });
}

function agentRecord(agentID) {
  return { agentID, level: AGENTS[agentID].level, missionKind: "encounter",
    solarSystemID: AGENTS[agentID].solarSystemID, isInSpace: false };
}

function pick(combat, agentID, characterID, count, day = 2000) {
  const ids = [];
  for (let n = 0; n < count; n += 1) {
    const offer = combat.offer(agentRecord(agentID), characterID, day * DAY_MS + 5000);
    assert.ok(offer, `agent ${agentID} offer ${n}`);
    ids.push(offer.missionID);
  }
  return ids;
}

test("R1 default menu of 16: 32 offers at one L1 and one L4 high-sec agent in one day cover 16 different missions", () => {
  assert.equal(DEFAULT_MENU_SIZE, 16, "default menu size is 16");
  assert.deepEqual([RECENT_KEEP, RECENT_BASES], [8, 4], "repeat guard grew with the menu (8 missions / 4 layouts)");
  for (const agentID of [101, 104]) {
    // 24 offers covered the 16-mission menu before the 12 Dec 2026 variety designs; with 3 jobs of each new layout in the bucket
    // the layout-avoiding repeat guard needs a few more offers (32) to show all 16.
    const ids = pick(generator(), agentID, 9000001, 32);
    for (const id of ids) {
      const row = byContentID.get(id);
      assert.equal(row.level, AGENTS[agentID].level, `agent ${agentID}: offered an L${row.level} mission`);
      assert.equal(row.factionKey, AGENTS[agentID].pirateKey, `agent ${agentID}: offered another faction's mission`);
    }
    assert.equal(new Set(ids).size, 16, `agent ${agentID}: the whole 16-mission menu over 32 offers ${[...new Set(ids)]}`);
  }
});

test("R2 over 7 sim days one character sees at least 36 different missions at one agent (base 8-mission menu: 33)", () => {
  for (const agentID of [101, 104]) {
    const combat = generator();
    const ids = [];
    for (let day = 0; day < 7; day += 1) ids.push(...pick(combat, agentID, 9000001, 16, 2000 + day));
    const distinct = new Set(ids).size;
    assert.ok(distinct >= 36, `agent ${agentID}: ${distinct} distinct missions over 7 days of 16 offers (want >= 36)`);
  }
});

test("R3 a bucket below 16 is offered whole: a 12-mission bucket gives 12 different missions and no repeat in the first 12", () => {
  // Real catalog rows of one level/pirate pair cut down to 12 (below the default menu of 16).
  const tiny = { ...CATALOG, missions: CATALOG.missions.filter((row) => row.level === 4 && row.factionKey === "serpentis").slice(0, 12) };
  assert.equal(tiny.missions.length, 12);
  const ids = pick(generator(tiny), 104, 9000200, 32);
  assert.equal(new Set(ids).size, 12, `the 12-mission bucket is offered whole ${[...new Set(ids)]}`);
  assert.equal(new Set(ids.slice(0, 12)).size, 12, `no duplicate in the first 12 offers ${ids.slice(0, 12)}`);
});
