"use strict";

// Mission builder v1 shared core (#565): content IDs, the gen: template registry (answered through the
// LU sample registry, no stock edit), the agent index and the deterministic daily picker.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 2.1-2.4 and 12 (B, E).
// Pure unit checks; the dungeonAuthority rows use the real stock routing with no reference data needed.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const ids = require("../src/_secondary/luMissions/contentIds");
const registry = require("../src/_secondary/luMissions/templateRegistry");
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");
const picker = require("../src/_secondary/luMissions/picker");
const sampleRegistry = require("../src/_secondary/luMissionSample/luMissionSampleRegistry");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");

// ---- content IDs -------------------------------------------------------------------------------

test("content IDs: every combat and mining ID is unique, in the LU range, and round-trips", () => {
  const seen = new Set();
  const add = (id) => {
    assert.ok(Number.isInteger(id) && id >= 910000000 && id <= 910999999, `range ${id}`);
    assert.ok(!seen.has(id), `duplicate ${id}`);
    seen.add(id);
  };
  for (let design = 0; design < ids.COMBAT_MAX_DESIGNS; design += 1) {
    for (const factionKey of ids.PIRATE_FACTION_KEYS) {
      for (let level = 1; level <= 5; level += 1) {
        const id = ids.combatContentID({ design, factionKey, level });
        add(id);
        assert.deepEqual(ids.parseContentID(id), { kind: "combat", design, factionKey, level });
        const templateID = ids.templateIDForContent(id);
        assert.equal(templateID, `lu-missions:gen:combat:${design}:${factionKey}:${level}`);
        assert.equal(ids.contentIDForTemplate(templateID), id, "1:1 content <-> template");
      }
    }
  }
  for (let template = 0; template < ids.MINING_MAX_TEMPLATES; template += 1) {
    for (let level = 1; level <= 5; level += 1) {
      const id = ids.miningContentID({ template, level });
      add(id);
      assert.deepEqual(ids.parseContentID(id), { kind: "mining", template, level });
      assert.equal(ids.contentIDForTemplate(ids.templateIDForContent(id)), id);
    }
  }
  for (let index = 1; index <= ids.SMALL_BLOCK_MAX; index += 1) {
    add(ids.supplyCategoryContentID(index));
    add(ids.stationCourierContentID(index));
    assert.deepEqual(ids.parseContentID(ids.stationCourierContentID(index)), { kind: "stationCourier", index });
    assert.equal(ids.templateIDForContent(ids.stationCourierContentID(index)), null, "couriers have no site");
  }
  // The existing shells and the sample stay outside every generated block.
  for (const existing of [910000001, 910000002, 910000003, 910100001, 910100002]) {
    assert.ok(!seen.has(existing), `collides with existing ${existing}`);
    assert.equal(ids.parseContentID(existing), null);
  }
});

test("content IDs: the pirate faction order is fixed forever (IDs are never reused)", () => {
  // b31 step 5: rogue drones APPEND as index 5 (500025); the five pirates and every ID they own stay.
  assert.deepEqual([...ids.PIRATE_FACTION_KEYS], ["guristas", "angels", "blood", "sanshas", "serpentis", "rogue_drones"]);
  assert.equal(ids.PIRATE_FACTION_IDS.rogue_drones, 500025);
  assert.equal(ids.combatContentID({ design: 0, factionKey: "rogue_drones", level: 1 }), 910200051);
  assert.equal(ids.combatContentID({ design: 38, factionKey: "rogue_drones", level: 5 }), 910203855);
  assert.equal(ids.combatContentID({ design: 0, factionKey: "guristas", level: 1 }), 910200001);
  assert.equal(ids.combatContentID({ design: 17, factionKey: "serpentis", level: 5 }), 910201745);
  assert.equal(ids.miningContentID({ template: 39, level: 4 }), 910300394);
  assert.equal(ids.PIRATE_FACTION_IDS.guristas, 500010);
  assert.equal(ids.PIRATE_FACTION_IDS.serpentis, 500020);
});

test("content IDs: out-of-range input is refused, not wrapped into another block", () => {
  assert.throws(() => ids.combatContentID({ design: ids.COMBAT_MAX_DESIGNS, factionKey: "guristas", level: 1 }));
  assert.throws(() => ids.combatContentID({ design: 0, factionKey: "nobody", level: 1 }));
  assert.throws(() => ids.combatContentID({ design: 0, factionKey: "guristas", level: 6 }));
  assert.throws(() => ids.miningContentID({ template: ids.MINING_MAX_TEMPLATES, level: 1 }));
  assert.throws(() => ids.miningContentID({ template: 0, level: 0 }));
  assert.throws(() => ids.stationCourierContentID(0));
  assert.equal(ids.parseTemplateID("lu-missions:gen:combat:0:nobody:1"), null);
  assert.equal(ids.parseTemplateID("lu-missions:sample-combat-1"), null);
  assert.equal(ids.parseTemplateID("lu-missions:gen:combat:0:guristas:1:extra"), null);
  assert.equal(ids.isGenTemplateID("lu-missions:gen:mining:3:2"), true);
  assert.equal(ids.isGenTemplateID("lu-missions:sample-mining-1"), false);
});

// ---- template registry --------------------------------------------------------------------------

function missionTemplate(templateID, extra = {}) {
  return { templateID, siteFamily: "mission", siteKind: "combat", title: "LU - Test", populationHints: { encounters: [] },
    ...extra };
}

test("gen: templates resolve through stock dungeonAuthority (both readers), with the sample switched off", (t) => {
  t.after(() => registry._testing.reset());
  registry._testing.reset();
  assert.equal(sampleRegistry.isRegistered(), false, "sample off in this process");
  const calls = [];
  registry.setSource("combat", (parsed) => {
    calls.push(parsed);
    return missionTemplate(ids.combatTemplateID(parsed));
  });
  const templateID = "lu-missions:gen:combat:2:angels:3";
  for (const read of [dungeonAuthority.getTemplateByID, dungeonAuthority.getTemplateByIDReadOnly]) {
    const template = read(templateID);
    assert.ok(template, "resolved");
    assert.equal(template.templateID, templateID);
    assert.equal(template.siteFamily, "mission", "the stock explicit-template rule needs siteFamily mission");
  }
  assert.deepEqual(calls[0], { kind: "combat", design: 2, factionKey: "angels", level: 3 });
  // The sample's own IDs still answer null while the sample is off.
  assert.equal(dungeonAuthority.getTemplateByID("lu-missions:sample-combat-1"), null);
});

test("gen: registry hands out a fresh copy each call (callers cannot change the catalog)", (t) => {
  t.after(() => registry._testing.reset());
  registry._testing.reset();
  const shared = missionTemplate("lu-missions:gen:mining:4:2");
  registry.setSource("mining", () => shared);
  const first = registry.getTemplate("lu-missions:gen:mining:4:2");
  first.title = "changed";
  first.populationHints.encounters.push({});
  const second = registry.getTemplate("lu-missions:gen:mining:4:2");
  assert.equal(second.title, "LU - Test");
  assert.equal(second.populationHints.encounters.length, 0);
});

test("gen: registry refuses a wrong template and survives a throwing source (counted, no throw)", (t) => {
  t.after(() => registry._testing.reset());
  registry._testing.reset();
  const warnings = [];
  registry.setLog({ warn: (line) => warnings.push(line), info() {} });
  registry.setSource("combat", (parsed) => {
    if (parsed.design === 0) return missionTemplate("lu-missions:gen:combat:9:guristas:1"); // wrong ID
    if (parsed.design === 1) return missionTemplate(ids.combatTemplateID(parsed), { siteFamily: "anomaly" });
    if (parsed.design === 2) throw new Error("catalog row broken");
    return null;
  });
  assert.equal(registry.getTemplate("lu-missions:gen:combat:0:guristas:1"), null);
  assert.equal(registry.getTemplate("lu-missions:gen:combat:1:guristas:1"), null);
  assert.equal(registry.getTemplate("lu-missions:gen:combat:2:guristas:1"), null);
  assert.equal(registry.getTemplate("lu-missions:gen:combat:3:guristas:1"), null);
  assert.equal(registry.getTemplate("lu-missions:gen:mining:0:1"), null, "no mining source installed");
  const stats = registry.stats();
  assert.equal(stats.refused, 2);
  assert.equal(stats.faults, 1);
  assert.equal(stats.misses, 2);
  assert.equal(warnings.length, 3, "one WARN per refusal/fault kind and template, not per call");
  registry.getTemplate("lu-missions:gen:combat:2:guristas:1");
  assert.equal(warnings.length, 3, "the same fault is not logged twice");
});

test("gen: registry answers nothing for non-gen IDs", () => {
  assert.equal(registry.getTemplate("lu-missions:sample-combat-1"), null);
  assert.equal(registry.getTemplate("client-dungeon:213"), null);
  assert.equal(registry.getTemplate(null), null);
});

// ---- agent index --------------------------------------------------------------------------------

function fixtureAgents() {
  return [
    { agentID: 1, missionKind: "encounter", level: 1, factionID: 500001, corporationID: 1000035, stationID: 11, solarSystemID: 101 },
    { agentID: 2, missionKind: "encounter", level: 4, factionID: 500002, corporationID: 1000051, stationID: 12, solarSystemID: 102 },
    { agentID: 3, missionKind: "mining", level: 2, factionID: 500003, corporationID: 1000066, stationID: 13, solarSystemID: 103 },
    { agentID: 4, missionKind: "courier", level: 3, factionID: 500004, corporationID: 1000120, stationID: 14, solarSystemID: 104 },
    { agentID: 5, missionKind: "encounter", level: 2, factionID: 500001, corporationID: 1000035, stationID: 15, solarSystemID: 105 },
    { agentID: 6, missionKind: "encounter", level: 1, factionID: 500001, corporationID: 1000035, isInSpace: true, solarSystemID: 101 },
    { agentID: 7, missionKind: "research", level: 1, factionID: 500001, corporationID: 1000035, stationID: 11, solarSystemID: 101 },
  ];
}

const BANDS = { 101: "highsec", 102: "lowsec", 103: "highsec", 104: "lowsec", 105: "nullsec" };
const PIRATES = { 101: "guristas", 102: "angels", 103: "mixed", 104: "serpentis", 105: "rogue_drones" };

function fixtureIndex(listCalls = { count: 0 }) {
  return createAgentIndex({
    listAgents: () => {
      listCalls.count += 1;
      return fixtureAgents();
    },
    securityBandOf: (systemID) => BANDS[systemID] || null,
    pirateKeyOf: (systemID) => PIRATES[systemID] || null,
  });
}

test("agent index: built once, lazily; band, level, kind and local pirate per agent", () => {
  const listCalls = { count: 0 };
  const index = fixtureIndex(listCalls);
  assert.equal(listCalls.count, 0, "nothing read until first use");
  assert.deepEqual(index.get(1), { agentID: 1, kind: "encounter", level: 1, band: "highsec", pirateKey: "guristas",
    factionID: 500001, corporationID: 1000035, stationID: 11, solarSystemID: 101, droneShare: 17 });
  assert.equal(index.get(2).band, "lowsec");
  assert.equal(index.get(2).pirateKey, "angels");
  for (let i = 0; i < 1000; i += 1) index.get(1 + (i % 7));
  assert.equal(listCalls.count, 1, "the agent table is read exactly once");
  assert.equal(index.buildCount(), 1);
  assert.equal(index.get(6), null, "agents in space are not indexed");
  assert.equal(index.get(7).kind, "research", "indexed; generators decide what they claim");
  assert.equal(index.get(999), null);
});

test("agent index: 'mixed' systems use the employer's empire pirate, rogue drones give none", () => {
  const index = fixtureIndex();
  assert.equal(index.get(3).pirateKey, "blood", "Amarr (500003) mixed -> Blood Raiders");
  assert.equal(index.get(4).pirateKey, "serpentis");
  assert.equal(index.get(5).pirateKey, "guristas", "a drone system keeps the employer's pirate as the other offers");
  assert.equal(index.get(5).droneShare, 60, "and offers drones in 60 % of its offers (b31 step 5, coord Q-D1 = per offer)");
  assert.equal(ids.PIRATE_FACTION_KEYS.includes(index.get(1).pirateKey), true);
});

// T11 b31 step 5 (design ADDENDUM 44 A2, coord Q-D1/Q-D2 = per OFFER): the index stores the agent's local pirate (never drones) and
// the share of its offers that are drones: 60 % in a drone system, 33 % at a mining corporation, 17 % (~1 in 6) elsewhere,
// 0 where there is no pirate (as before). Same for every agent of a kind, so no agent is drone-only.
test("T11 agent index: droneShare 60 in a drone system, 33 at a mining corp, 17 elsewhere, 0 without a pirate; pirateKey never drones", () => {
  const make = (systemKey, corporationID = 1000035, factionID = 500001) => createAgentIndex({
    listAgents: () => [{ agentID: 1, missionKind: "encounter", level: 1, factionID, corporationID, stationID: 1, solarSystemID: 101 }],
    securityBandOf: () => "highsec", pirateKeyOf: () => systemKey });
  const at = (index) => index.get(1);
  assert.deepEqual([at(make("rogue_drones")).pirateKey, at(make("rogue_drones")).droneShare], ["guristas", 60]);
  assert.deepEqual([at(make("rogue_drones", 1000035, 999)).pirateKey, at(make("rogue_drones", 1000035, 999)).droneShare], [null, 100],
    "a drone system, employer without a pirate: drones only (the old gap: no offers)");
  assert.equal(at(make("guristas")).droneShare, 17);
  assert.equal(at(make("guristas")).pirateKey, "guristas");
  for (const corp of [1000006, 1000007, 1000055, 1000098, 1000129]) assert.equal(at(make("guristas", corp)).droneShare, 33, `mining corp ${corp}`);
  assert.equal(at(make("rogue_drones", 1000129)).droneShare, 60, "the larger share wins");
  assert.deepEqual([at(make(null, 1000035, 999)).pirateKey, at(make(null, 1000035, 999)).droneShare], [null, 0], "no pirate, no drone system: none, as before");
  assert.equal(at(make("mixed")).pirateKey, "guristas");
});

test("agent index: a lookup is O(1) on a large table (work count)", () => {
  let reads = 0;
  const big = [];
  for (let agentID = 1; agentID <= 12000; agentID += 1) {
    big.push({ agentID, missionKind: "encounter", level: 1 + (agentID % 5), factionID: 500001, stationID: agentID,
      solarSystemID: 101 });
  }
  const index = createAgentIndex({
    listAgents: () => big,
    securityBandOf: () => { reads += 1; return "highsec"; },
    pirateKeyOf: () => "guristas",
  });
  index.get(1);
  const afterBuild = reads;
  for (let i = 0; i < 5000; i += 1) index.get(1 + (i * 7) % 12000);
  assert.equal(reads, afterBuild, "no band reads after the build");
  assert.equal(index.size(), 12000);
});

// ---- picker -------------------------------------------------------------------------------------

test("picker: hash is stable across processes (fixed values)", () => {
  assert.equal(picker.hash32("menu", 3008418, 20410, 910200001), picker.hash32("menu", 3008418, 20410, 910200001));
  assert.equal(picker.hash32(""), 0x811c9dc5, "FNV-1a offset basis for the empty string");
  assert.equal(picker.hash32("a"), 0xe40c292c, "FNV-1a 32 of 'a'");
  assert.equal(picker.dayIndex(86400000 * 3 + 5), 3);
});

test("picker: an agent's daily menu is stable within a day, changes across days, and is spread", () => {
  const candidates = Array.from({ length: 18 }, (_, i) => 910200001 + i * 100);
  const menu = picker.dailyMenu({ agentID: 3008418, day: 20410, candidates, size: 3 });
  assert.equal(menu.length, 3);
  assert.deepEqual(picker.dailyMenu({ agentID: 3008418, day: 20410, candidates: [...candidates].reverse(), size: 3 }), menu,
    "candidate order does not matter");
  let changed = 0;
  const used = new Set();
  for (let day = 20411; day < 20441; day += 1) {
    const next = picker.dailyMenu({ agentID: 3008418, day, candidates, size: 3 });
    if (next.join() !== menu.join()) changed += 1;
    next.forEach((id) => used.add(id));
  }
  assert.ok(changed >= 25, `menu changes most days (${changed}/30)`);
  assert.ok(used.size >= 15, `a month of menus covers most designs (${used.size}/18)`);
  assert.deepEqual(picker.dailyMenu({ agentID: 1, day: 1, candidates: [5, 6], size: 3 }).sort(), [5, 6]);
  assert.deepEqual(picker.dailyMenu({ agentID: 1, day: 1, candidates: [], size: 3 }), []);
});

test("picker: the pilot's pick and the LU share roll are deterministic and match the percent", () => {
  const menu = [910200001, 910200101, 910200201];
  const args = { menu, characterID: 90000001, agentID: 3008418, day: 20410, n: 0 };
  assert.equal(picker.pickFromMenu(args), picker.pickFromMenu({ ...args }));
  assert.equal(picker.pickFromMenu({ ...args, menu: [] }), null);
  let lu = 0;
  const seen = new Set();
  for (let characterID = 90000000; characterID < 90004000; characterID += 1) {
    if (picker.shareRoll({ characterID, agentID: 3008418, day: 20410, n: 0, percent: 50 })) lu += 1;
    seen.add(picker.pickFromMenu({ ...args, characterID }));
  }
  assert.ok(lu > 1800 && lu < 2200, `about half LU at 50 % (${lu}/4000)`);
  assert.equal(seen.size, 3, "every menu entry is picked by some pilot");
  assert.equal(picker.shareRoll({ characterID: 1, agentID: 1, day: 1, n: 0, percent: 0 }), false);
  assert.equal(picker.shareRoll({ characterID: 1, agentID: 1, day: 1, n: 0, percent: 100 }), true);
  assert.equal(picker.shareRoll({ characterID: 1, agentID: 1, day: 1, n: 0, percent: 150 }), true, "clamped");
});

test("picker: offer counter counts per pilot+agent and stays bounded", () => {
  const counter = picker.createOfferCounter({ max: 3 });
  assert.equal(counter.next(1, 10), 0);
  assert.equal(counter.next(1, 10), 1);
  assert.equal(counter.next(2, 10), 0);
  counter.next(3, 10);
  counter.next(4, 10);
  assert.equal(counter.size(), 3, "oldest pilot+agent dropped");
  assert.equal(counter.next(1, 10), 0, "dropped entry starts again at 0");
});

test("picker: the avoiding pick skips recent offers, else takes the oldest, and stays deterministic (mix fix 22 Nov)", () => {
  const menu = [11, 22, 33, 44, 55, 66, 77, 88];
  const args = { menu, characterID: 90000001, agentID: 3008418, day: 20410, n: 0 };
  assert.equal(picker.pickFromMenuAvoiding({ ...args, recent: [] }), picker.pickFromMenu(args), "no history: the plain pick");
  assert.equal(picker.pickFromMenuAvoiding({ ...args, menu: [] }), null);
  const recent = [11, 22, 33, 44];
  for (let n = 0; n < 40; n += 1) {
    const pick = picker.pickFromMenuAvoiding({ ...args, n, recent });
    assert.ok(!recent.includes(pick), `n=${n} picked recent ${pick}`);
    assert.equal(pick, picker.pickFromMenuAvoiding({ ...args, n, recent: [...recent] }), "same inputs, same pick");
  }
  // Every entry recent: the one offered longest ago (first in the list).
  assert.equal(picker.pickFromMenuAvoiding({ ...args, menu: [33, 11, 22], recent: [22, 11, 33] }), 22);
});

test("picker: one bounded map keeps the offer count and the last 4 offers per pilot+agent, oldest first", () => {
  const memory = picker.createOfferMemory({ keep: 4, max: 2 });
  assert.deepEqual(memory.next(1, 10), { n: 0, recent: [] });
  for (const id of [5, 6, 7, 8, 9]) memory.record(1, 10, id);
  assert.deepEqual(memory.next(1, 10), { n: 1, recent: [6, 7, 8, 9] });
  memory.record(1, 10, 7);
  assert.deepEqual(memory.recentOf(1, 10), [6, 8, 9, 7], "a repeat moves to the newest place");
  memory.next(2, 10);
  memory.next(3, 10);
  assert.equal(memory.size(), 2, "oldest pilot+agent dropped (count and offers together)");
  assert.deepEqual(memory.recentOf(1, 10), []);
  assert.deepEqual(memory.next(1, 10), { n: 0, recent: [] }, "a dropped pair starts again");
});

test("picker: the avoiding pick also avoids the site layout (base) of the last two offers while the menu has others", () => {
  // base = tens digit: 11/12/13 base 1, 21/22/23 base 2, 31/32 base 3, 41 base 4
  const baseOf = (id) => Math.floor(id / 10);
  const menu = [11, 12, 13, 21, 22, 23, 31, 41];
  for (let n = 0; n < 30; n += 1) {
    const args = { menu, characterID: 90000002, agentID: 3008418, day: 20410, n, baseOf, avoidBases: 2 };
    const pick = picker.pickFromMenuAvoiding({ ...args, recent: [31, 12, 21] });
    assert.ok(![1, 2].includes(baseOf(pick)) && pick !== 31, `n=${n}: ${pick} must be on a third base and new`);
    assert.equal(pick, 41);
  }
  // Only two bases: never the last offer's base, even if that means an older mission again.
  const two = [11, 12, 21];
  const pick = picker.pickFromMenuAvoiding({ menu: two, characterID: 1, agentID: 1, day: 1, n: 0,
    recent: [21, 11, 12], baseOf, avoidBases: 2 });
  assert.equal(pick, 21, "every mission seen: the other base beats a repeat on the last offer's base");
  // Mining and station courier keep their menu of 3 (they share dailyMenu; only combat changed, 22 Nov 2026).
  assert.equal(require("../src/_secondary/luMissions/miningMissions").MENU_SIZE, 3);
  assert.equal(require("../src/_secondary/luMissions/stationCourier").MENU_SIZE, 3);
});
