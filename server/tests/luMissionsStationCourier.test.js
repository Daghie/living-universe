"use strict";

// Mission builder v1 (#565): the station courier fallback for Distribution agents. Design 2.7 and owner Q3.
// Pure unit checks; the cargo-type row needs the item reference data and skips without it.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { LEVEL_CAPS, THEMES, THEME_SHELLS, cargoQuantity, createStationCourier } = require("../src/_secondary/luMissions/stationCourier");
const freight = require("../src/_secondary/luMissions/freightCourier");
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");
const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");

const VOLUMES = { 3814: 0.1, 3812: 1, 3685: 1, 3647: 0.5, 3715: 0.5, 3699: 0.1, 45: 0.5, 3687: 1, 43: 0.2, 9850: 0.2 };
const NOW = 20410 * 86400000 + 1234;
const BANDS = { 100: "highsec", 101: "lowsec", 102: "nullsec" };

function agents() {
  const list = [];
  for (let agentID = 1; agentID <= 500; agentID += 1) {
    list.push({ agentID, missionKind: "courier", level: 1 + (agentID % 5), factionID: 500001, corporationID: 1000002,
      stationID: agentID, solarSystemID: 100 + (agentID % 2) });
  }
  list.push({ agentID: 901, missionKind: "courier", level: 2, factionID: 500001, stationID: 1, solarSystemID: 102 });
  list.push({ agentID: 902, missionKind: "encounter", level: 2, factionID: 500001, stationID: 1, solarSystemID: 100 });
  list.push({ agentID: 903, missionKind: "mining", level: 2, factionID: 500001, stationID: 1, solarSystemID: 100 });
  list.push({ agentID: 904, missionKind: "research", level: 2, factionID: 500001, stationID: 1, solarSystemID: 100 });
  list.push({ agentID: 905, missionKind: "courier", level: 6, factionID: 500001, stationID: 1, solarSystemID: 100 });
  return list;
}
const agentRecord = (agentID) => agents().find((agent) => agent.agentID === agentID);

function make(config = {}, counts = { builds: 0 }) {
  const rows = agents();
  const index = createAgentIndex({ listAgents: () => { counts.builds += 1; return rows; },
    securityBandOf: (id) => BANDS[id] || null, pirateKeyOf: () => "guristas" });
  const settings = { enabled: true, sharePercent: 100, ...config };
  return { settings, index, generator: createStationCourier({ agentIndex: index, itemVolume: (typeID) => VOLUMES[typeID], settings: () => settings }) };
}

test("ten theme shells: IDs 910120001-910120010, 'LU - Courier: ...', stock courier shape, unique", () => {
  assert.equal(THEMES.length, 10);
  assert.equal(THEME_SHELLS.length, 10);
  const titles = new Set();
  THEME_SHELLS.forEach((shell, position) => {
    assert.equal(shell.missionID, 910120001 + position);
    assert.match(shell.localizedName.text, /^LU - Freelance job: Courier: \S/);
    assert.ok(!titles.has(shell.localizedName.text));
    titles.add(shell.localizedName.text);
    assert.equal(shell.missionKind, "courier");
    assert.equal(shell.contentTemplate, "agent.missionTemplatizedContent_BasicCourierMission");
    assert.equal(shell.missionRewards, null, "stock courier table pays");
    assert.equal(shell.killMission, null);
    assert.ok(!/undefined|null|NaN/.test(Object.values(shell.localizedMessages).map((line) => line.text).join(" ")));
  });
  assert.equal(new Set(THEMES.map((theme) => theme.typeID)).size, 10, "ten different cargoes");
});

test("cargo never exceeds the station caps (volume as freight, value <= stock courier pay) at any level, any fraction; scales 40-100 %", () => {
  for (const theme of THEMES) {
    for (const level of [1, 2, 3, 4, 5]) {
      const caps = LEVEL_CAPS[level];
      for (const fraction of [0, 0.25, 0.5, 1]) {
        const quantity = cargoQuantity(theme, level, VOLUMES[theme.typeID], fraction);
        assert.ok(quantity >= 1, `${theme.key} L${level}`);
        assert.ok(quantity * VOLUMES[theme.typeID] <= caps.volumeM3 + 1e-9, `${theme.key} L${level} volume`);
        assert.ok(quantity * theme.refPriceISK <= caps.cargoValueISK, `${theme.key} L${level} value`);
      }
      assert.ok(cargoQuantity(theme, level, VOLUMES[theme.typeID], 0) <= cargoQuantity(theme, level, VOLUMES[theme.typeID], 1));
    }
  }
  assert.equal(cargoQuantity(THEMES[0], 6, 0.1), 0, "no caps for level 6");
  assert.equal(cargoQuantity(THEMES[0], 1, 1e9), 0, "a cargo too big for one unit");
});

test("caps: volume equals the freight courier's, value never above the stock courier pay of the level", () => {
  const stockPay = { 1: 13800, 2: 30000, 3: 65500, 4: 143000, 5: 312000 }; // REWARD_BY_SCALE_AND_LEVEL distribution ISK
  for (const level of [1, 2, 3, 4, 5]) {
    assert.equal(LEVEL_CAPS[level].volumeM3, freight.LEVEL_CAPS[level].volumeM3, `L${level} volume`);
    assert.ok(LEVEL_CAPS[level].cargoValueISK <= stockPay[level], `L${level} value cap ${LEVEL_CAPS[level].cargoValueISK} <= pay ${stockPay[level]}`);
    assert.ok(LEVEL_CAPS[level].cargoValueISK <= freight.LEVEL_CAPS[level].cargoValueISK);
  }
});

test("claims: only Distribution agents, level 1-5, high-sec or low-sec; switch OFF claims nothing", () => {
  const { generator, settings } = make({ enabled: false });
  assert.equal(generator.claims(agentRecord(1)), false);
  settings.enabled = true;
  for (let id = 1; id <= 500; id += 1) assert.equal(generator.claims(agentRecord(id)), true, `agent ${id}`);
  for (const id of [901, 902, 903, 904, 905]) assert.equal(generator.claims(agentRecord(id)), false, `agent ${id}`);
  assert.equal(generator.claims({ agentID: 777777, missionKind: "courier", level: 1 }), false);
  assert.equal(generator.claims(null), false);
});

test("an offer: a stock courier shell with themed cargo in caps and NO named drop-off (stock picks it)", () => {
  const { generator } = make();
  const seen = new Set();
  for (let id = 1; id <= 500; id += 1) {
    const agent = agentRecord(id);
    const offer = generator.offer(agent, 90000001 + (id % 7), NOW);
    assert.ok(offer, `agent ${id} always gets an offer at share 100`);
    const theme = THEMES.find((entry) => 910120000 + entry.index === offer.missionID);
    assert.ok(theme);
    seen.add(offer.missionID);
    assert.equal(offer.courierMission.objectiveTypeID, theme.typeID);
    const caps = LEVEL_CAPS[agent.level];
    assert.ok(offer.courierMission.objectiveQuantity * VOLUMES[theme.typeID] <= caps.volumeM3 + 1e-9);
    assert.ok(offer.courierMission.objectiveQuantity * theme.refPriceISK <= caps.cargoValueISK);
    assert.equal("luCourierDropoffStationID" in offer, false, "the stock runtime names the destination");
    assert.equal(offer.missionRewards, null);
    assert.equal(offer.missionKind, "courier");
  }
  assert.ok(seen.size >= 8, `most themes appear across agents (${seen.size}/10)`);
});

test("deterministic per pilot/agent/day/offer; one agent's day draws from all themes; the share roll gives null", () => {
  const a = make().generator;
  const b = make().generator;
  const seqA = [];
  for (let i = 0; i < 8; i += 1) {
    const offerA = a.offer(agentRecord(5), 90000001, NOW);
    const offerB = b.offer(agentRecord(5), 90000001, NOW);
    assert.deepEqual(offerA, offerB);
    seqA.push(offerA.missionID);
  }
  assert.equal(new Set(seqA).size, 8, "eight offers, eight different themes (owner C25)");
  const none = make({ sharePercent: 0 }).generator;
  for (let i = 0; i < 20; i += 1) assert.equal(none.offer(agentRecord(5), 90000001 + i, NOW), null);
  assert.equal(none.stats().shareStock, 20);
});

test("the menu day follows an injected world clock, not the offer time", () => {
  let simMs = NOW;
  const rows = agents();
  const index = createAgentIndex({ listAgents: () => rows, securityBandOf: (id) => BANDS[id] || null, pirateKeyOf: () => "guristas" });
  const make = () => createStationCourier({ agentIndex: index, itemVolume: (typeID) => VOLUMES[typeID],
    settings: () => ({ enabled: true, sharePercent: 100 }), clock: () => simMs });
  const seen = new Set();
  for (let day = 0; day < 20; day += 1) {
    simMs = NOW + day * 86400000;
    seen.add(make().offer(agentRecord(5), 90000001, NOW).missionID);
  }
  assert.ok(seen.size >= 5, `advancing the world clock rolls the themes (${seen.size} different)`);
  simMs = NOW;
  const frozen = new Set();
  for (let i = 0; i < 10; i += 1) frozen.add(make().offer(agentRecord(5), 90000001, NOW + i * 86400000).missionID);
  assert.equal(frozen.size, 1);
});

test("quits counter: only an accepted LU station courier counts; completed/expired clear it", () => {
  const records = new Map();
  const rows = agents();
  const index = createAgentIndex({ listAgents: () => rows, securityBandOf: (id) => BANDS[id] || null, pirateKeyOf: () => "guristas" });
  const gen = createStationCourier({ agentIndex: index, itemVolume: (typeID) => VOLUMES[typeID], settings: () => ({ enabled: true, sharePercent: 100 }),
    getRecord: (characterID, agentID) => records.get(`${characterID}:${agentID}`) || null });
  const luID = 910120003;
  const accept = (key, contentID) => { records.set(key, { contentID }); const [c, a] = key.split(":").map(Number); gen.onEvent({ characterID: c, agentID: a, event: "accepted" }); };
  const ev = (key, event) => { const [c, a] = key.split(":").map(Number); gen.onEvent({ characterID: c, agentID: a, event }); };
  accept("1:5", luID);
  accept("2:5", 555); // a stock courier
  ev("1:5", "quit");
  ev("2:5", "quit");
  assert.equal(gen.stats().quits, 1);
  accept("3:5", luID);
  ev("3:5", "completed");
  ev("3:5", "quit");
  assert.deepEqual([gen.stats().completed, gen.stats().quits], [1, 1]);
  accept("4:5", luID);
  ev("4:5", "offer_expired");
  ev("4:5", "quit");
  assert.equal(gen.stats().quits, 1);
});

test("work count: the agent table is read once for any number of offers", () => {
  const counts = { builds: 0 };
  const { generator } = make({}, counts);
  for (let i = 0; i < 3000; i += 1) {
    const agent = agentRecord(1 + (i % 500));
    generator.claims(agent);
    generator.offer(agent, 90000000 + (i % 31), NOW + i);
  }
  assert.equal(counts.builds, 1);
});

test("through the framework: shells register whatever the switch says; ON offers, OFF hands over to stock", () => {
  const hooks = {};
  const framework = createLuMissionFramework({
    missionRuntime: { setExternalMissionHooks: (h) => Object.assign(hooks, h) },
    missionAuthority: { registerExternalMissions: (shells) => ({ accepted: shells.map((s) => s.missionID), refused: [] }) },
    now: () => NOW,
  });
  const { generator, settings } = make({ enabled: false });
  framework.addGenerator(generator);
  assert.equal(framework.install().shells.length, 10);
  assert.equal(framework.offerProvider(agentRecord(1), 90000001), null);
  settings.enabled = true;
  assert.ok(framework.offerProvider(agentRecord(1), 90000001));
  const stats = framework.stats().generators.stationCourier;
  assert.deepEqual([stats.registered, stats.enabled, stats.setting, stats.offers], [10, true, "luMissionsStationCourierEnabled", 1]);
});

const hasItemData = fs.existsSync(path.join(__dirname, "../../_local/gameStore/data/itemTypes/data.json"));
test("every theme cargo is a real published type with a volume (item reference data)",
  { skip: hasItemData ? false : "needs _local/gameStore/data (item types)" }, () => {
    // The static item table itself (the test process's own store is a scratch copy without it).
    const table = JSON.parse(fs.readFileSync(path.join(__dirname, "../../_local/gameStore/data/itemTypes/data.json"), "utf8")).types;
    const byID = new Map(table.map((row) => [row.typeID, row]));
    for (const theme of THEMES) {
      const item = byID.get(theme.typeID);
      assert.ok(item && item.name, `type ${theme.typeID}`);
      assert.equal(item.volume, VOLUMES[theme.typeID], `${item.name} volume matches the test table`);
      assert.ok(item.volume > 0);
      // The cargo is free at accept: the reference price behind the value cap must stay well above the real price.
      assert.ok(item.basePrice > 0, `${item.name} has a static base price (a theme without one cannot be checked)`);
      assert.ok(theme.refPriceISK >= 2 * item.basePrice, `${item.name}: ref ${theme.refPriceISK} >= 2 x base ${item.basePrice}`);
    }
  });

// b29 first pass (missions MUST): six themes were living-economy goods the supply catalog prices 2-24x higher than the
// reference price (Fertilizer 500 vs 11,967): the free cargo could be sold for millions. Now no theme is a catalog good,
// and the offer values a unit at max(reference price, catalog anchor), so even a good that joins the catalog later stays
// under the stock courier pay of the level.
test("no theme is a living-economy catalog good; at the REAL catalog anchors every cargo stays under the stock courier pay", () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  for (const theme of THEMES) {
    const anchor = Number(catalog.getGood(theme.typeID)?.priceAnchor) || 0;
    assert.equal(anchor, 0, `${theme.key} (${theme.typeID}) must not be a catalog good (anchor ${anchor})`);
    for (const level of [1, 2, 3, 4, 5]) {
      for (const fraction of [0, 1]) {
        const quantity = cargoQuantity(theme, level, VOLUMES[theme.typeID], fraction, anchor);
        assert.ok(quantity * Math.max(theme.refPriceISK, anchor) <= LEVEL_CAPS[level].cargoValueISK, `${theme.key} L${level}`);
      }
    }
  }
  // A good that later joins the catalog at the anchors the six old themes had: still capped (never millions).
  const anchors = { 3689: 10310, 3695: 5418, 3645: 1000, 3693: 11967, 9836: 10552, 3828: 9606 };
  for (const [typeID, anchor] of Object.entries(anchors)) {
    const theme = { ...THEMES[0], typeID: Number(typeID), refPriceISK: 500 };
    for (const level of [1, 2, 3, 4, 5]) {
      const quantity = cargoQuantity(theme, level, 0.1, 1, anchor);
      assert.ok(quantity * anchor <= LEVEL_CAPS[level].cargoValueISK, `anchor ${anchor} L${level}: ${quantity} units`);
    }
  }
  // The same through the generator: an injected anchor shrinks the offer.
  const rows = agents();
  const index = createAgentIndex({ listAgents: () => rows, securityBandOf: (id) => BANDS[id] || null, pirateKeyOf: () => "guristas" });
  const settings = () => ({ enabled: true, sharePercent: 100 });
  const plain = createStationCourier({ agentIndex: index, itemVolume: (typeID) => VOLUMES[typeID], settings });
  const priced = createStationCourier({ agentIndex: index, itemVolume: (typeID) => VOLUMES[typeID], settings, priceAnchorOf: () => 5000 });
  const a = plain.offer(agentRecord(5), 90000001, NOW);
  const b = priced.offer(agentRecord(5), 90000001, NOW);
  assert.equal(a.missionID, b.missionID);
  assert.ok(b.courierMission.objectiveQuantity < a.courierMission.objectiveQuantity, "a high anchor means less cargo");
  assert.ok(b.courierMission.objectiveQuantity * 5000 <= LEVEL_CAPS[agentRecord(5).level].cargoValueISK, "valued at the anchor, still under the cap");
});
