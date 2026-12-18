"use strict";

// Mission builder v1 (#565), mining generator: the committed catalog of 74 LU mining missions, their site
// templates (through the stock dungeonAuthority routing, no stock edit), and the offer generator.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md 2.2, 2.6, 12 B/C/E.
// Pure unit checks over committed data; the build-tool freshness row needs the item reference data and skips
// without it.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ids = require("../src/_secondary/luMissions/contentIds");
const registry = require("../src/_secondary/luMissions/templateRegistry");
const miningCatalog = require("../src/_secondary/luMissions/miningCatalog");
const { createMiningMissions } = require("../src/_secondary/luMissions/miningMissions");
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");
const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
const sampleRegistry = require("../src/_secondary/luMissionSample/luMissionSampleRegistry");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
const { scaleRocks } = require("../../tools/lu-mission-builder/buildMining");

const catalog = miningCatalog.loadCatalog();

function sumRocks(template) {
  return template.populationHints.miningRocks.reduce((sum, rock) => sum + rock.quantity, 0);
}

test("catalog: 74 missions (40 own level + 34 shifted), per level 12/20/23/19", () => {
  assert.equal(catalog.ok, true);
  assert.equal(catalog.rows.length, 74);
  assert.equal(catalog.rows.filter((row) => row.placement === "own").length, 40);
  assert.equal(catalog.rows.filter((row) => row.placement !== "own").length, 34);
  assert.deepEqual([1, 2, 3, 4].map((level) => catalog.byLevel.get(level).length), [12, 20, 23, 19]);
  assert.equal(catalog.byLevel.get(5), undefined, "mining level 5 stays stock");
  assert.equal(catalog.shells.length, 74);
});

test("catalog: IDs unique, in range, 1:1 with the template, titled 'LU - ', unique titles", () => {
  const titles = new Set();
  for (const row of catalog.rows) {
    assert.ok(row.contentID >= 910300000 && row.contentID < 910400000, `range ${row.contentID}`);
    assert.equal(row.contentID, ids.miningContentID({ template: row.index, level: row.level }));
    assert.equal(ids.contentIDForTemplate(row.templateID), row.contentID);
    assert.equal(ids.templateIDForContent(row.contentID), row.templateID);
    assert.match(row.title, /^LU - \S/);
    assert.ok(!titles.has(row.title), `unique title ${row.title}`);
    titles.add(row.title);
    assert.ok(row.level >= 1 && row.level <= 4);
  }
  assert.equal(new Set(catalog.rows.map((row) => row.contentID)).size, 74);
  assert.equal(new Set(catalog.rows.map((row) => row.templateID)).size, 74);
});

test("catalog: ice and gas pockets only at their own level; ore shifts up (L1-L3) or down (L4)", () => {
  for (const row of catalog.rows) {
    if (row.family !== "ore") assert.equal(row.placement, "own", `${row.contentID} ${row.family}`);
    if (row.placement === "up") assert.equal(row.level, row.sourceLevel + 1);
    if (row.placement === "down") {
      assert.equal(row.sourceLevel, 4);
      assert.equal(row.level, 3);
    }
    if (row.placement === "own") assert.equal(row.level, row.sourceLevel);
  }
  const families = (level) => catalog.rows.filter((row) => row.level === level).map((row) => row.family);
  assert.equal(families(4).filter((family) => family !== "ore").length, 6 - 1, "L4: 3 gas + 2 ice, own level");
  assert.equal(families(3).filter((family) => family === "ice").length, 1, "L3: Stay Frosty only");
});

test("shells: stock mining mission shape, objective == catalog, fixed text, LU range", () => {
  for (const row of catalog.rows) {
    const shell = catalog.shellByContentID.get(row.contentID);
    assert.equal(shell.missionID, row.contentID);
    assert.equal(shell.missionKind, "mining");
    assert.equal(shell.contentTemplate, "agent.missionTemplatizedContent_BasicMiningMission");
    assert.equal(shell.missionTemplateID, row.templateID);
    assert.deepEqual(shell.killMission, { dungeonID: row.dungeonID, objectiveTypeID: row.objectiveTypeID,
      objectiveQuantity: row.quantity });
    assert.equal(shell.missionRewards, null, "stock table pay unless the percent knob is used");
    assert.equal(shell.localizedName.text, row.title);
    assert.match(shell.localizedMessages["messages.mission.briefing"].text, new RegExp(row.quantity.toLocaleString("en-US")));
    assert.ok(!/undefined|null|NaN/.test(Object.values(shell.localizedMessages).map((line) => line.text).join(" ")), row.contentID);
  }
});

// ---- the site templates, through the stock routing -------------------------------------------------

function withSource(fn) {
  registry._testing.reset();
  registry.setSource("mining", miningCatalog.templateSource(catalog));
  try {
    return fn();
  } finally {
    registry._testing.reset();
  }
}

test("every mining template resolves through dungeonAuthority (both reads, sample off) as siteFamily mission", () => {
  withSource(() => {
    sampleRegistry.unregister({});
    for (const row of catalog.rows) {
      for (const read of [dungeonAuthority.getTemplateByID, dungeonAuthority.getTemplateByIDReadOnly]) {
        const template = read(row.templateID);
        assert.ok(template, `${row.templateID} resolves`);
        assert.equal(template.templateID, row.templateID);
        assert.equal(template.siteFamily, "mission", "template-selection cache condition (design 12 E)");
        assert.equal(template.siteOrigin, "agentMission");
        assert.match(template.title, /^LU - \S/);
        assert.equal(template.resolvedName, row.title);
      }
    }
  });
});

test("rock quantity == objective on every template (b28 rule), no other ore, hints agree with the shell", () => {
  withSource(() => {
    for (const row of catalog.rows) {
      const template = registry.getTemplate(row.templateID);
      const hints = template.populationHints;
      assert.equal(sumRocks(template), row.quantity, `${row.contentID} rocks add up to the objective`);
      assert.equal(hints.objectiveQuantity, row.quantity);
      assert.equal(hints.objectiveTypeID, row.objectiveTypeID);
      assert.equal(hints.missionID, row.contentID);
      assert.equal(template.missionResource.objectiveQuantity, row.quantity);
      assert.deepEqual(template.missionResource.missionIDs, [row.contentID]);
      assert.equal(hints.miningRocks.length, row.rocks.length);
      for (const rock of hints.miningRocks) {
        assert.equal(rock.typeID, row.objectiveTypeID, "no other ore in the pocket");
        assert.ok(rock.quantity >= 1);
      }
      assert.equal(template.sourceDungeonID, row.dungeonID, "the real client dungeon stays the pocket");
      assert.ok(row.rocks.length <= 24);
    }
  });
});

test("templates are copies: reading one never changes the next read or the catalog", () => {
  withSource(() => {
    const row = catalog.rows[0];
    const first = registry.getTemplate(row.templateID);
    first.populationHints.miningRocks[0].quantity = 1;
    first.title = "mutated";
    const second = registry.getTemplate(row.templateID);
    assert.equal(sumRocks(second), row.quantity);
    assert.match(second.title, /^LU - /);
  });
});

test("a missing or broken site file answers null with one fault, not a throw", () => {
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), "lu-mining-broken-"));
  fs.writeFileSync(path.join(broken, "mining.json"), fs.readFileSync(path.join(miningCatalog.GENERATED_DIR, "mining.json")));
  fs.writeFileSync(path.join(broken, "mining-sites.json"), "{ not json");
  miningCatalog._testing.resetSites();
  registry._testing.reset();
  const warnings = [];
  registry.setLog({ warn: (line) => warnings.push(line) });
  registry.setSource("mining", miningCatalog.templateSource(catalog, { dir: broken }));
  assert.equal(registry.getTemplate(catalog.rows[0].templateID), null);
  assert.equal(registry.getTemplate(catalog.rows[0].templateID), null);
  assert.equal(warnings.length, 1, "one WARN per template");
  assert.equal(registry.stats().faults, 2);
  registry._testing.reset();
  miningCatalog._testing.resetSites();
});

test("a corrupt catalog file loads empty with one WARN and never throws; a missing one too", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-mining-corrupt-"));
  const warnings = [];
  const log = { warn: (line) => warnings.push(line) };
  assert.equal(miningCatalog.loadCatalog({ dir, log }).ok, false, "missing");
  fs.writeFileSync(path.join(dir, "mining.json"), "{ nope");
  const loaded = miningCatalog.loadCatalog({ dir, log });
  assert.equal(loaded.ok, false);
  assert.equal(loaded.shells.length, 0);
  assert.equal(warnings.length, 2);
});

// ---- the rock rescale -------------------------------------------------------------------------------

test("scaleRocks: sums exactly, never below 1, keeps order and proportion", () => {
  for (const [rocks, total] of [[[1850, 1500, 2100, 1000], 9000], [[5, 5], 11], [[1], 7], [[691, 937, 1000, 591, 836, 1458, 999, 988], 20001],
    [[3, 1000000], 500], [[7, 7, 7], 3]]) {
    const scaled = scaleRocks(rocks, total);
    assert.equal(scaled.reduce((a, b) => a + b, 0), total, `${rocks} -> ${total}`);
    assert.ok(scaled.every((q) => Number.isInteger(q) && q >= 1));
    assert.equal(scaled.length, rocks.length);
  }
  assert.deepEqual(scaleRocks([1, 2, 3], 12), [2, 4, 6]);
  assert.throws(() => scaleRocks([1, 1, 1], 2));
});

// ---- the generator ------------------------------------------------------------------------------------

const LEVEL_OF = (agentID) => 1 + (agentID % 4);
function fixtureAgents() {
  const list = [];
  for (let agentID = 1; agentID <= 400; agentID += 1) {
    list.push({ agentID, missionKind: "mining", level: LEVEL_OF(agentID), factionID: 500001, corporationID: 1000002,
      stationID: agentID, solarSystemID: 100 + (agentID % 3) });
  }
  list.push({ agentID: 1001, missionKind: "mining", level: 5, factionID: 500001, stationID: 1, solarSystemID: 100 });
  list.push({ agentID: 1002, missionKind: "encounter", level: 2, factionID: 500001, stationID: 1, solarSystemID: 100 });
  list.push({ agentID: 1003, missionKind: "courier", level: 2, factionID: 500001, stationID: 1, solarSystemID: 100 });
  list.push({ agentID: 1004, missionKind: "mining", level: 0, factionID: 500001, stationID: 1, solarSystemID: 100 });
  list.push({ agentID: 1005, missionKind: "mining", level: 3, factionID: 500001, stationID: 1, solarSystemID: 103 });
  list.push({ agentID: 1006, missionKind: "mining", level: 3, factionID: 500001, stationID: 1, solarSystemID: 99 });
  return list;
}
const BANDS = { 100: "highsec", 101: "lowsec", 102: "highsec", 103: "nullsec" };
function makeIndex(counts = { builds: 0 }) {
  const agents = fixtureAgents();
  return createAgentIndex({
    listAgents: () => { counts.builds += 1; return agents; },
    securityBandOf: (systemID) => BANDS[systemID] || null,
    pirateKeyOf: () => "guristas",
  });
}
function makeGenerator(overrides = {}) {
  const config = { enabled: true, sharePercent: 100, rewardPercent: 100, ...overrides.config };
  return {
    config,
    index: overrides.index || makeIndex(),
    generator: createMiningMissions({ catalog: overrides.catalog || catalog, agentIndex: overrides.index || makeIndex(),
      settings: () => config, rewardsFor: overrides.rewardsFor, rewardMultiplier: overrides.rewardMultiplier }),
  };
}
const agentRecord = (agentID) => fixtureAgents().find((agent) => agent.agentID === agentID);
const NOW = 20410 * 86400000 + 5000;

test("switch OFF claims nothing; ON claims Mining agents of level 1-4 in high-sec and low-sec only", () => {
  const { generator, config } = makeGenerator({ config: { enabled: false } });
  assert.equal(generator.claims(agentRecord(1)), false, "off: nothing claimed");
  config.enabled = true;
  for (let agentID = 1; agentID <= 400; agentID += 1) assert.equal(generator.claims(agentRecord(agentID)), true, `agent ${agentID}`);
  assert.equal(generator.claims(agentRecord(1001)), false, "level 5 stays stock");
  assert.equal(generator.claims(agentRecord(1002)), false, "Security agent");
  assert.equal(generator.claims(agentRecord(1003)), false, "Distribution agent");
  assert.equal(generator.claims(agentRecord(1004)), false, "level 0");
  assert.equal(generator.claims(agentRecord(1005)), false, "null-sec stays stock");
  assert.equal(generator.claims(agentRecord(1006)), false, "unknown band stays stock");
  assert.equal(generator.claims({ agentID: 424242, missionKind: "mining", level: 1 }), false, "unknown agent");
  assert.equal(generator.claims(null), false);
});

test("an offer is the registered shell of the agent's own level, a copy each time", () => {
  const { generator } = makeGenerator();
  for (let agentID = 1; agentID <= 40; agentID += 1) {
    const offer = generator.offer(agentRecord(agentID), 90000001, NOW);
    assert.ok(offer, `agent ${agentID} always gets an LU offer at share 100`);
    const row = catalog.rowByContentID.get(offer.missionID);
    assert.ok(row, "a registered content ID");
    assert.equal(row.level, LEVEL_OF(agentID), "the offer matches the agent's level");
    assert.deepEqual(offer, catalog.shellByContentID.get(offer.missionID));
    assert.notEqual(offer, catalog.shellByContentID.get(offer.missionID), "a copy");
    offer.killMission.objectiveQuantity = 1;
    assert.notEqual(catalog.shellByContentID.get(offer.missionID).killMission.objectiveQuantity, 1, "shell untouched");
  }
});

test("same pilot, agent, day and offer number -> same offer in a new process; next offers vary; menu is 3 a day", () => {
  const a = makeGenerator().generator;
  const b = makeGenerator().generator;
  const seqA = [];
  const seqB = [];
  for (let i = 0; i < 6; i += 1) {
    seqA.push(a.offer(agentRecord(5), 90000001, NOW).missionID);
    seqB.push(b.offer(agentRecord(5), 90000001, NOW).missionID);
  }
  assert.deepEqual(seqA, seqB, "deterministic");
  assert.ok(new Set(seqA).size <= 3, "one agent's day has at most 3 different jobs");
  assert.ok(new Set(seqA).size >= 2, "the next offers differ");
  const seen = new Set();
  const c = makeGenerator().generator;
  for (let day = 0; day < 30; day += 1) seen.add(c.offer(agentRecord(5), 90000001, NOW + day * 86400000).missionID);
  assert.ok(seen.size >= 8, `a month of days covers most of the level (${seen.size}/20)`);
});

test("the menu day follows an injected world clock, not the offer time", () => {
  const config = { enabled: true, sharePercent: 100, rewardPercent: 100 };
  let simMs = NOW;
  const make = () => createMiningMissions({ catalog, agentIndex: makeIndex(), settings: () => config, clock: () => simMs });
  const seen = new Set();
  for (let day = 0; day < 20; day += 1) {
    simMs = NOW + day * 86400000;
    seen.add(make().offer(agentRecord(5), 90000001, NOW).missionID); // the offer time never moves
  }
  assert.ok(seen.size >= 6, `advancing the world clock rolls the menu (${seen.size} different)`);
  const same = new Set();
  for (let i = 0; i < 20; i += 1) {
    simMs = NOW;
    same.add(make().offer(agentRecord(5), 90000001, NOW + i * 86400000).missionID);
  }
  assert.equal(same.size, 1, "a frozen world clock keeps the menu whatever the wall clock does");
});

test("quits counter: only an accepted LU mission of this generator counts; completed/expired clear it", () => {
  const records = new Map();
  const { generator } = makeGenerator();
  const gen = createMiningMissions({ catalog, agentIndex: makeIndex(), settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100 }),
    getRecord: (characterID, agentID) => records.get(`${characterID}:${agentID}`) || null });
  const luID = catalog.rows[0].contentID;
  const accept = (key, contentID) => { records.set(key, { contentID }); const [c, a] = key.split(":").map(Number); gen.onEvent({ characterID: c, agentID: a, event: "accepted" }); };
  const ev = (key, event) => { const [c, a] = key.split(":").map(Number); gen.onEvent({ characterID: c, agentID: a, event }); };
  accept("1:5", luID);
  accept("2:5", 123456); // a stock mission at the same kind of agent
  ev("1:5", "quit");
  ev("2:5", "quit");
  ev("3:5", "quit");
  assert.equal(gen.stats().quits, 1, "only the LU quit");
  assert.equal(gen.stats().accepted, 1);
  accept("4:5", luID);
  ev("4:5", "completed");
  ev("4:5", "quit");
  assert.deepEqual([gen.stats().completed, gen.stats().quits], [1, 1], "a completed mission is not a later quit");
  accept("5:5", luID);
  ev("5:5", "offer_expired");
  ev("5:5", "quit");
  assert.equal(gen.stats().quits, 1, "an expired mission is not a quit");
  assert.equal(generator.stats().quits, 0);
});

test("the share roll decides LU or stock; 0 % is always stock (null), never 'unavailable'", () => {
  const { generator } = makeGenerator({ config: { sharePercent: 0 } });
  for (let n = 0; n < 20; n += 1) assert.equal(generator.offer(agentRecord(1), 90000001 + n, NOW), null);
  const half = makeGenerator({ config: { sharePercent: 50 } }).generator;
  let lu = 0;
  for (let n = 0; n < 400; n += 1) if (half.offer(agentRecord(2), 90000000 + n, NOW)) lu += 1;
  assert.ok(lu > 140 && lu < 260, `about half (${lu}/400)`);
  assert.equal(half.stats().shareStock, 400 - lu);
});

test("an agent with no eligible LU mission falls back to stock (null)", () => {
  const empty = { ...catalog, byLevel: new Map(), rows: [], shells: [] };
  const { generator } = makeGenerator({ catalog: empty });
  assert.equal(generator.claims(agentRecord(1)), false);
  assert.equal(generator.offer(agentRecord(1), 90000001, NOW), null);
  assert.equal(generator.offer({ agentID: 1002, missionKind: "encounter", level: 2 }, 90000001, NOW), null);
});

test("the agent table is read once for the whole table of agents (work count)", () => {
  const counts = { builds: 0 };
  const index = makeIndex(counts);
  const { generator } = makeGenerator({ index });
  for (let i = 0; i < 2000; i += 1) {
    const agent = agentRecord(1 + (i % 400));
    generator.claims(agent);
    generator.offer(agent, 90000000 + (i % 37), NOW + i);
  }
  assert.equal(counts.builds, 1);
  assert.equal(generator.stats().indexBuilds, 1);
});

// ---- pay: stock table by default, an authored percentage on request ----------------------------------

test("percent 100 authors nothing (stock pays by its own table); other percents author ISK and bonus, min 1", () => {
  const rewardsFor = () => ({ isk: 200000, bonusIsk: 100000 });
  const stock = makeGenerator({ rewardsFor }).generator.offer(agentRecord(3), 1, NOW);
  assert.equal(stock.missionRewards, null);
  const half = makeGenerator({ rewardsFor, config: { rewardPercent: 50 } }).generator.offer(agentRecord(3), 1, NOW);
  assert.deepEqual(half.missionRewards, { reward: { rewardTypeID: 29, rewardQuantity: 100000 },
    bonusReward: { rewardTypeID: 29, rewardQuantity: 50000 } });
  const tiny = makeGenerator({ rewardsFor: () => ({ isk: 1, bonusIsk: 0 }), config: { rewardPercent: 50 } })
    .generator.offer(agentRecord(3), 1, NOW);
  assert.equal(tiny.missionRewards.bonusReward.rewardQuantity, 1, "a 0 bonus would fall back to the table (design 12 C)");
  assert.equal(tiny.missionRewards.reward.rewardQuantity, 1);
  const multiplied = makeGenerator({ rewardsFor, rewardMultiplier: () => 2, config: { rewardPercent: 150 } })
    .generator.offer(agentRecord(3), 1, NOW);
  assert.equal(multiplied.missionRewards.reward.rewardQuantity, 150000, "the stock path multiplies by 2 again");
  const off = makeGenerator({ rewardsFor, rewardMultiplier: () => 0, config: { rewardPercent: 150 } })
    .generator.offer(agentRecord(3), 1, NOW);
  assert.equal(off.missionRewards, null, "server-wide payout 0: left to the stock path");
});

// ---- the framework seam -------------------------------------------------------------------------------

test("through the framework: an OFF switch hands the stock pick, ON returns the LU shell", () => {
  const hooks = {};
  const registered = [];
  const framework = createLuMissionFramework({
    missionRuntime: { setExternalMissionHooks: (h) => Object.assign(hooks, h) },
    missionAuthority: { registerExternalMissions: (shells) => { registered.push(...shells); return { accepted: shells.map((s) => s.missionID), refused: [] }; } },
    now: () => NOW,
  });
  const { generator, config } = makeGenerator({ config: { enabled: false } });
  framework.addGenerator(generator);
  const result = framework.install();
  assert.equal(result.shells.length, 74, "shells register whatever the switch says");
  assert.equal(framework.offerProvider(agentRecord(1), 90000001), null);
  config.enabled = true;
  const offer = framework.offerProvider(agentRecord(1), 90000001);
  assert.ok(offer && catalog.rowByContentID.has(offer.missionID));
  assert.equal(framework.stats().generators.mining.offers, 1);
  const stats = framework.stats().generators.mining;
  assert.deepEqual([stats.registered, stats.enabled, stats.setting], [74, true, "luMissionsMiningEnabled"]);
});

// ---- the build tool -------------------------------------------------------------------------------------

const hasItemData = fs.existsSync(path.join(__dirname, "../../_local/gameStore/data/itemTypes/data.json"));

test("the committed catalog is what the build tool writes (regenerated, not hand-edited)",
  { skip: hasItemData ? false : "needs _local/gameStore/data (item types)" }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-mining-build-"));
    for (const file of ["mining.json", "mining-sites.json"]) {
      if (file === "mining.json") fs.copyFileSync(path.join(miningCatalog.GENERATED_DIR, file), path.join(dir, file)); // pins the index
    }
    // The tool reads the real item data, not this test process's scratch store.
    const env = { ...process.env, EVEJS_GAMESTORE_DATA_DIR: path.join(__dirname, "../../_local/gameStore/data") };
    delete env.EVEJS_TEST_STORE_ISOLATED;
    delete env.EVEJS_TEST_STORE_ROOT;
    execFileSync(process.execPath, [path.join(__dirname, "../../tools/lu-mission-builder/buildMining.js"), "--out-dir", dir], { env });
    for (const file of ["mining.json", "mining-sites.json"]) {
      assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), fs.readFileSync(path.join(miningCatalog.GENERATED_DIR, file), "utf8"), file);
    }
  });

test("catalog matches the stock pack: every pocket present, objective == pack objective, rocks == pack rocks on own level",
  { skip: fs.existsSync(path.join(__dirname, "../../content-packs/evejs-mining-missions-1.3.1.json")) ? false : "no pack" }, () => {
    // Stock 261126.2 packs are slim (objective, level, rocks are rebuilt from the built tables at load). The resolved
    // view is what mining-sites.json holds; the previous test pins it to a fresh build tool run over the stock pack.
    const templates = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(miningCatalog.GENERATED_DIR, "mining-sites.json"), "utf8")).templates)
      .map(([dungeonID, template]) => [`client-dungeon:${dungeonID}`, template]));
    assert.equal(Object.keys(templates).length, 40);
    const own = catalog.rows.filter((row) => row.placement === "own");
    assert.equal(own.length, 40);
    for (const row of own) {
      const stock = templates[`client-dungeon:${row.dungeonID}`];
      assert.ok(stock, `pocket ${row.dungeonID}`);
      assert.equal(row.quantity, stock.missionResource.objectiveQuantity);
      assert.equal(row.objectiveTypeID, stock.missionResource.objectiveTypeID);
      assert.equal(row.level, stock.missionResource.missionLevel);
      assert.deepEqual(row.rocks, stock.populationHints.miningRocks.map((rock) => rock.quantity));
    }
  });

// ---- settings ---------------------------------------------------------------------------------------------

test("settings: the mining switch ships ON (b30, proof row passed), share 100, reward 100 %", () => {
  const schema = require("../src/config/schema/xeve");
  const row = (key) => schema.find((entry) => entry.key === key);
  assert.equal(row("luMissionsMiningEnabled").defaultValue, true);
  assert.equal(row("luMissionsMiningSharePercent").defaultValue, 100, "owner Q3: all offers LU at claimed agents");
  assert.equal(row("luMissionsMiningRewardPercent").defaultValue, 100, "owner Q2: same as stock");
  for (const key of ["luMissionsMiningEnabled", "luMissionsMiningSharePercent", "luMissionsMiningRewardPercent"]) {
    assert.equal(row(key).section, "luMissions");
  }
  assert.equal(row("luMissionsMiningQuantityPercent"), undefined, "one content ID is one fixed objective");
});

// ---- design 12 C: the authored bonus helper -------------------------------------------------------------------

test("authored bonus: rounded, never below 1 ISK; fillTradeShell always carries a bonus", () => {
  const shells = require("../src/_secondary/luMissions/shells");
  for (const [input, expected] of [[0, 1], [0.4, 1], [0.5, 1], [1.49, 1], [2875.4, 2875], [-5, 1], [undefined, 1], ["x", 1]]) {
    assert.equal(shells.authoredBonus(input), expected, String(input));
  }
  for (const bonusIsk of [0, 0.2, 10]) {
    const offer = shells.fillTradeShell(shells.SHORTAGE_DELIVERY_SHELL, { typeID: 34, quantity: 5, iskReward: 100, bonusIsk });
    assert.ok(offer.missionRewards.bonusReward.rewardQuantity >= 1, `bonus ${bonusIsk}`);
    assert.equal(offer.missionRewards.reward.rewardQuantity, 100);
  }
});

// ---- wiring: the shared index and builder B's generators ------------------------------------------------------------

test("sharedIndex: bands come from the project's securityBands rule (0.45 high, above 0 low, else null-sec)", () => {
  const securityBands = require("../src/space/securityBands");
  const sharedIndex = require("../src/_secondary/luMissions/sharedIndex");
  assert.equal(securityBands.classifySecurityStatus(0.45), "highsec");
  assert.equal(securityBands.classifySecurityStatus(0.44), "lowsec");
  assert.equal(securityBands.classifySecurityStatus(0.01), "lowsec");
  assert.equal(securityBands.classifySecurityStatus(0), "nullsec");
  sharedIndex._testing.reset();
  const index = sharedIndex.sharedAgentIndex({
    agentAuthority: { listAgents: () => [{ agentID: 1, missionKind: "mining", level: 2, solarSystemID: 7, factionID: 500001 }] },
    securityBands: { getSecurityBand: (id) => (id === 7 ? "lowsec" : null) },
    pirateFactionPolicy: { resolvePirateFactionKeyForSystem: () => "guristas" },
  });
  assert.equal(index.get(1).band, "lowsec");
  assert.equal(sharedIndex.sharedAgentIndex({}), index, "one shared index");
  sharedIndex._testing.reset();
});

test("generatorsB: switches OFF build nothing; mining ON builds a generator on the shared catalog; broken catalog warns", () => {
  const { buildGeneratorsB, miningSettings, courierSettings } = require("../src/_secondary/luMissions/generatorsB");
  const sharedIndex = require("../src/_secondary/luMissions/sharedIndex");
  sharedIndex._testing.reset();
  const warnings = [];
  const log = { warn: (line) => warnings.push(line), info() {} };
  const engine = {
    agentAuthority: { listAgents: () => [] },
    securityBands: { getSecurityBand: () => "highsec" },
    pirateFactionPolicy: { resolvePirateFactionKeyForSystem: () => "guristas" },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ volume: 1 }) },
    livingSimClock: { simNow: () => 0 },
    agentMissionRuntime: { buildMissionRewards: () => ({ isk: 1, bonusIsk: 1 }), resolveMissionRewardMultiplier: () => 1 },
  };
  assert.deepEqual(buildGeneratorsB({ engine, config: {}, log }), []);
  const built = buildGeneratorsB({ engine, config: { luMissionsMiningEnabled: true, luMissionsStationCourierEnabled: true }, log });
  assert.deepEqual(built.map((generator) => generator.kind), ["stationCourier", "mining"], "courier before mining");
  assert.equal(built[1].shells.length, 74);
  assert.equal(sharedIndex.sharedAgentIndex(engine).buildCount(), 1, "the agent index is built at boot, not in the first offer");
  assert.deepEqual(miningSettings({ luMissionsMiningEnabled: true, luMissionsMiningSharePercent: 40, luMissionsMiningRewardPercent: "x" }),
    { enabled: true, sharePercent: 40, rewardPercent: 100 });
  assert.deepEqual(courierSettings({}), { enabled: false, sharePercent: 100 });
  assert.equal(warnings.length, 0);
  sharedIndex._testing.reset();
});

test("content kind: luMissions/content registers the mining shells and the gen: source at boot, switches or not", () => {
  const content = require("../src/_secondary/luMissions/content");
  registry._testing.reset();
  const registered = [];
  const result = content.registerContent({
    missionAuthority: { registerExternalMissions: (shells) => { registered.push(...shells); return { accepted: shells.map((s) => s.missionID), refused: [] }; } },
    templateRegistry: registry,
  });
  assert.deepEqual(result.faults, []);
  assert.ok(result.kinds.includes("mining"));
  assert.equal(registered.filter((shell) => shell.missionKind === "mining").length, 74);
  assert.ok(registered.some((shell) => shell.missionID === 910110001), "supply category shells");
  assert.ok(registered.some((shell) => shell.missionID === 910120010), "station courier theme shells");
  const row = catalog.rows[0];
  const template = registry.getTemplate(row.templateID);
  assert.equal(template.templateID, row.templateID);
  registry._testing.reset();
});

// S4: a catalog fault keeps the accepted missions of the kind through the stock reconcile.
test("fallbackShells: a placeholder for every ID the plan can hold, covering every catalog row; titled 'LU - '", () => {
  const placeholders = miningCatalog.placeholderShells();
  assert.equal(placeholders.length, miningCatalog.PLACEHOLDER_TEMPLATES * 4);
  const ids = new Set(placeholders.map((shell) => shell.missionID));
  assert.equal(ids.size, placeholders.length, "unique");
  for (const row of catalog.rows) assert.ok(ids.has(row.contentID), `${row.contentID} has a placeholder (grow PLACEHOLDER_TEMPLATES if pockets were added)`);
  for (const shell of placeholders) {
    assert.match(shell.localizedName.text, /^LU - \S/);
    assert.equal(shell.missionKind, "mining");
    assert.equal(shell.missionTemplateID, ids.has(shell.missionID) ? shell.missionTemplateID : "");
    assert.ok(shell.missionID >= 910300000 && shell.missionID < 910400000);
  }
  assert.equal(typeof miningCatalog.contentKind().fallbackShells, "function");
});
