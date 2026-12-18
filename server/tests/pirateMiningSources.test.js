"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningSources } = require("../src/_secondary/pirateMiningSources");

test("one dispatch shares positive and negative typed answers, and the next observes depletion and replacement", () => {
  const belt = { itemID: 100, position: { x: 1, y: 2, z: 3 } };
  let rocks = [{ entityID: 5001, beltID: 100, yieldTypeID: 1230, remainingQuantity: 100 }];
  let reads = 0, misses = 0;
  const d = { belts: () => [belt], sites: () => [], remaining: () => ({}), seed() {},
    rocks: () => { reads++; return rocks; }, unavailable: () => misses++ };
  const one = createMiningSources(d);
  for (let crew = 0; crew < 100; crew++) {
    assert.equal(one.has(1, 17426), false); assert.equal(one.site(1, 17426), null);
    assert.equal(one.has(1, 1230), true); assert.equal(one.site(1, 1230).anchorID, belt.itemID);
  }
  assert.equal(reads, 1); assert.equal(misses, 1);
  rocks = [];
  const two = createMiningSources(d);
  assert.equal(two.has(1, 1230), false); assert.equal(reads, 2);
  rocks = [{ entityID: 5002, beltID: 100, yieldTypeID: 17426, remainingQuantity: 10 }];
  const three = createMiningSources(d);
  assert.equal(three.has(1, 1230), false); assert.equal(three.has(1, 17426), true);
  assert.equal(three.site(1, 17426).anchorID, 100); assert.equal(reads, 3);
});

test("only remaining active-site ore is offered, and expired anomaly rows cannot become belt sources", () => {
  const site = { instanceID: 10, anchor: { itemID: 200, position: { x: 1 } }, rocks: [
    { itemID: 5001, miningYieldTypeID: 1230, miningRemainingQuantity: 200000 },
    { itemID: 5002, miningYieldTypeID: 1227, miningRemainingQuantity: 10000 },
  ] };
  const saved = { 5001: { siteInstanceID: 10, remainingQuantity: 0 }, 5002: { siteInstanceID: 9, remainingQuantity: 0 } };
  let seed = 0;
  const d = { belts: () => [], sites: () => [site], remaining: () => saved, seed: () => seed++,
    rocks: () => [{ entityID: 5003, beltID: 201, yieldTypeID: 17426, remainingQuantity: 100 }] };
  const sources = createMiningSources(d);
  assert.equal(sources.has(1, 1230), false, "the current generation's saved depletion wins over its template");
  assert.equal(sources.has(1, 1227), true, "an old generation's depletion cannot empty a new active instance");
  assert.equal(sources.has(1, 17426), false, "an expired site's persisted rock has no live belt or active-site anchor");
  assert.equal(seed, 0, "planning seeds no rock and changes no quantity");
  assert.equal(sources.site(1, 1227).instanceID, 10); assert.equal(seed, 1);
});

test("native source ordering and finite moon entity restrictions are retained", () => {
  const belt = { itemID: 100, position: { x: 1 } };
  const site = { instanceID: 10, anchor: { itemID: 200, position: { x: 2 } }, rocks: [
    { itemID: 5001, miningYieldTypeID: 1230, miningRemainingQuantity: 100 } ] };
  const sources = createMiningSources({ belts: () => [belt], sites: () => [site], remaining: () => ({}), seed() {},
    moonOre: id => id === 45502,
    rocks: () => [1230, 45502, 45502, 45503].map((yieldTypeID, i) => ({ entityID: 6000 + i,
      beltID: 100, yieldTypeID, remainingQuantity: 100 })) });
  assert.equal(sources.site(1, 1230).anchorID, 200, "typed native admission selects an active anomaly before a belt");
  assert.deepEqual(sources.site(1, 45502).entityIDs, [6001, 6002]);
});

function runtimeFixture(t, { backup = false, empty = false, lateWant = false, prospective = false, presence = false } = {}) {
  const root = "../src/space/npc/ambientTraffic/";
  t.mock.method(require(root + "livingLowsecExpeditions"), "createExpeditions", () => ({}));
  const homes = [1], admitted = Array.from({ length: 40 }, (_, i) => i + 2);
  const graph = new Map([[1, admitted], ...admitted.map(id => [id, [1]])]);
  t.mock.method(require(root + "livingLowsecCorridors"), "forWorld", () => ({ graph,
    excludes: () => false, classify: id => id === 1 ? "nullsec" : "lowsec",
    corridors: [{ pirateFactionID: 500020, homeSystemIDs: homes,
      admitted: admitted.map(systemID => ({ systemID })), limits: { maxStagingJumps: 5 } }] }));
  t.mock.method(require(root + "livingEconomyReprocessing"), "listOreGoods", () => [
    { typeID: 17426, volume: 16 }, { typeID: 1230, volume: 0.1 }]);
  t.mock.method(require(root + "livingEconomyReprocessing"), "describeOrePortion", (_service, id) => ({
    portionSize: 100, perPortion: new Map([[id === 17426 ? 35 : 34, 100]]) }));
  const intel = require("../src/services/mining/miningResourceIntelligence");
  t.mock.method(intel, "getDefaultResourceIntelligenceService", () => ({ effectiveSystemsForAsteroidType: () => [1, ...admitted] }));
  const deposit = { instanceID: 10, anchor: { itemID: 200, position: { x: 1 },
    signalTrackerSiteTemplateID: "living-universe:pirate-home:Veldspar" }, rocks: [
    { itemID: 5001, miningYieldTypeID: 1230, miningRemainingQuantity: 200000 } ] };
  const saved = { 5001: { siteInstanceID: 10, remainingQuantity: empty ? 0 : 200000 } };
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  let seeds = 0, siteReads = 0;
  t.mock.method(resources, "list", systemID => {
    siteReads++;
    return backup && systemID === 1 && saved[5001].remainingQuantity > 0 ? [deposit] : [];
  });
  t.mock.method(resources, "seed", () => seeds++);
  t.mock.method(require("../src/services/mining/miningRuntimeState"), "readPersistedSystemEntities", () => saved);
  const miner = { flightID: "miner", family: "miner", rung: 3, phase: "docked", homeFactionID: 500020,
    homeCorporationID: 10, currentSystemID: 1, operationalBaseStationID: 100, pirateMining: { resource: "ore" } };
  const escort = { ...miner, flightID: "escort", family: "escort", pirateMining: undefined };
  const state = { flights: { miner, escort } }, reads = [];
  let beltQuantity = 100;
  let prospectiveReads = 0, beltSeeds = 0;
  let presenceReads = 0;
  const belts = systemID => (!backup || prospective) && systemID === 2 ? [{ itemID: 100, position: { x: 1 } }] : [];
  const beltDispatch = prospective ? require("../src/_secondary/miningBeltDispatch").createMiningBeltDispatch({
    belts, mineables: query => {
      prospectiveReads++;
      return query.systemID === 2 && beltQuantity > 0
        ? [{ entityID: 6001, beltID: 100, yieldTypeID: 1230, remainingQuantity: beltQuantity }] : [];
    }, snapshots: () => [{}], compatible: () => true,
    seed: () => { beltSeeds++; return { success: true }; },
  }) : null;
  const runtime = require(root + "livingLowsecExpeditionRuntime").createExpeditionRuntime({
    state: () => state, runtime: () => ({ scenes: new Map() }),
    world: { getAsteroidBeltsForSystem: belts },
    ...(beltDispatch ? { beltDispatch } : {}),
    ...(presence ? {
      ordinaryOreTypes: systemID => systemID === 2 ? [1230] : [],
      ordinaryOrePresent: (systemID, typeID) => { presenceReads++; return systemID === 2 && typeID === 1230 && beltQuantity > 0; },
    } : {}),
    reprocessing: () => ({}), supplied: () => true, holdUnits: () => 0, mark() {},
    supplyShortfalls: () => lateWant
      ? Array.from({ length: 45 }, (_, i) => ({ factionID: 500020, mineralTypeID: 34,
        oreTypeID: i === 23 ? 1230 : 17426, shortfall: 1000 - i, factoryShortfall: 1000 - i }))
      : [35, 34].map(mineralTypeID => ({ factionID: 500020, mineralTypeID,
        shortfall: 1000, factoryShortfall: mineralTypeID === 35 ? 1000 : 500 })),
    offGrid: () => ({ listOffGridMineables(options) {
      reads.push(options);
      return !backup && !prospective && options.systemID === 2 && beltQuantity > 0 ? [
        { entityID: 6001, beltID: 100, yieldTypeID: 1230, remainingQuantity: beltQuantity } ] : [];
    } }),
    journeys: { assign(id, claim) { state.flights[id].missionJourney = claim; return { success: true }; }, returnHome() {} },
  });
  return { state, miner, reads, saved, runtime, deplete: () => { beltQuantity = 0; },
    restore: () => { beltQuantity = 100; }, get seeds() { return seeds; },
    get prospectiveReads() { return prospectiveReads; }, get beltSeeds() { return beltSeeds; },
    get siteReads() { return siteReads; }, get presenceReads() { return presenceReads; } };
}

test("production adapter skips a possible-only ore and launches to the next real belt source", t => {
  const f = runtimeFixture(t);
  f.runtime.dispatchPirates(0);
  assert.equal(f.miner.lowsecExpedition.typeID, 1230);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 2);
  assert.equal(f.miner.lowsecExpedition.supply, true);
  assert.equal(f.reads.length, 41, "one current inventory per legal system, shared by both ore questions and the crew");
  assert.ok(f.reads.every(q => q.seedBaselines === false && q.beltID === undefined));
  delete f.miner.lowsecExpedition; delete f.miner.missionJourney;
  f.deplete(); f.runtime.dispatchPirates(300000);
  assert.equal(f.miner.lowsecExpedition, undefined, "the next pass observes real depletion");
});

test("when only a finite home backup exists, the production adapter offers it and launches a wing", t => {
  const f = runtimeFixture(t, { backup: true });
  f.runtime.dispatchPirates(0);
  assert.equal(f.miner.lowsecExpedition.supply, true);
  assert.equal(f.miner.lowsecExpedition.site.instanceID, 10);
  assert.equal(f.miner.lowsecExpedition.typeID, 1230);
  assert.equal(f.miner.lowsecExpedition.escortFlightID, null);
  assert.equal(f.seeds, 1, "only the launched current deposit is seeded");
  assert.equal(f.saved[5001].remainingQuantity, 200000);
});

test("an emptied home backup takes no offer and launches no supply wing", t => {
  const f = runtimeFixture(t, { backup: true, empty: true });
  f.runtime.dispatchPirates(0);
  assert.equal(f.miner.lowsecExpedition, undefined);
  assert.equal(f.state.pirateMiningSupply.work.offered, 0);
  assert.equal(f.seeds, 0);
});

test("the twenty-fourth want's only real source is a home backup offered and launched in the same pass", t => {
  const f = runtimeFixture(t, { backup: true, lateWant: true });
  f.runtime.dispatchPirates(0);
  assert.equal(f.state.pirateMiningSupply.work.offered, 1);
  assert.equal(f.miner.lowsecExpedition.supply, true);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 1);
  assert.equal(f.miner.lowsecExpedition.site.instanceID, 10);
  assert.equal(f.miner.lowsecExpedition.typeID, 1230);
  assert.equal(f.seeds, 1);
  assert.equal(f.reads.length, 41, "forty-five wants and dispatch share one world inventory per legal system");
  assert.equal(f.saved[5001].remainingQuantity, 200000, "planning and departure invent or consume no ore");
});

test("a current source restored on the next pass overrules the old five-minute empty-source hint", t => {
  const f = runtimeFixture(t);
  f.deplete(); f.runtime.dispatchPirates(0);
  assert.equal(f.miner.lowsecExpedition, undefined);
  const reads = f.reads.length;
  f.restore(); f.runtime.dispatchPirates(60000);
  // Owner, 7 Oct #281 rework (e): no empty pass while a real source exists.
  // A dispatch-local inventory refresh is authoritative over a stale hint.
  assert.equal(f.reads.length, reads + 41, "the next planning pass reads a fresh inventory once per system");
  assert.equal(f.miner.lowsecExpedition.typeID, 1230);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 2);
});

test("the planner uses the belt survey for unseeded ore and seeds only its departure choice", t => {
  const f = runtimeFixture(t, { prospective: true });
  f.runtime.dispatchPirates(0);
  assert.equal(f.miner.lowsecExpedition.typeID, 1230);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 2);
  assert.equal(f.miner.lowsecExpedition.escortFlightID, "escort");
  assert.equal(f.reads.length, 0, "the native pass survey serves planning and selection without a saved-only inventory");
  assert.equal(f.prospectiveReads, 41, "every queried system is surveyed once for every ore and the departing crew");
  assert.equal(f.siteReads, 41, "departure reuses every current active-site survey instead of repeating a typed query");
  assert.equal(f.beltSeeds, 1, "only the chosen real belt enters native quantity custody");
});

test("an escorted source of the same ore wins over the nearer home deposit, and depletion restores the backup", t => {
  const f = runtimeFixture(t, { prospective: true, backup: true });
  f.runtime.dispatchPirates(0);
  assert.equal(f.miner.lowsecExpedition.typeID, 1230);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 2);
  assert.equal(f.miner.lowsecExpedition.escortFlightID, "escort");
  assert.equal(f.seeds, 0, "the fallback deposit is neither chosen nor seeded");
  delete f.miner.lowsecExpedition; delete f.miner.missionJourney;
  f.deplete(); f.runtime.dispatchPirates(60000);
  assert.equal(f.miner.lowsecExpedition.site.instanceID, 10);
  assert.equal(f.miner.lowsecExpedition.escortFlightID, null);
  assert.equal(f.seeds, 1); assert.equal(f.beltSeeds, 1);
});

test("same-system ordinary and backup sources stay separate, including multiple free sites after a claim", () => {
  const backup = { instanceID: 10, anchor: { itemID: 200, position: { x: 1 },
    signalTrackerSiteTemplateID: "living-universe:pirate-home:Veldspar" }, rocks: [
    { itemID: 5001, miningYieldTypeID: 1230, miningRemainingQuantity: 100 } ] };
  const ordinary = { ...backup, instanceID: 11, anchor: { itemID: 201, position: { x: 2 } } };
  const occupied = new Set(), pass = { canUse: site => !occupied.has(site.anchorID) };
  let reads = 0, seeds = 0;
  const sources = createMiningSources({ belts: () => [{ itemID: 100, position: { x: 3 } }],
    sites: () => [backup, ordinary], remaining: () => ({}), seed: () => seeds++,
    rocks: () => { reads++; return [{ entityID: 6000, beltID: 100, yieldTypeID: 1230, remainingQuantity: 1 }]; } });
  assert.deepEqual(sources.classify(1, 1230, pass), { ordinary: true, homeBackup: true });
  assert.equal(sources.site(1, 1230, { pass, miner: {}, homeBackup: false }).anchorID, 201);
  occupied.add(201);
  assert.equal(sources.site(1, 1230, { pass, miner: {}, homeBackup: false }).anchorID, 100);
  occupied.add(100);
  const selection = { pass, miner: {}, homeBackup: false };
  assert.equal(sources.site(1, 1230, selection), null); assert.equal(selection.reason, "occupied");
  assert.equal(sources.site(1, 1230, { pass, miner: {}, homeBackup: true }).anchorID, 200);
  assert.equal(reads, 1); assert.equal(seeds, 2);
});

test("native pool exclusions avoid generating absent ore without hiding saved ore or advertising possible ore", () => {
  let reads = 0, pools = 0, savedReads = 0;
  const sources = createMiningSources({
    belts: () => [{ itemID: 100, position: { x: 1 } }], sites: () => [], seed() {},
    remaining: () => { savedReads++; return { 5001: { beltID: 100, yieldTypeID: 17426, remainingQuantity: 10 } }; },
    beltTypeIDs: () => { pools++; return [1230, 1227]; },
    rocks: () => { reads++; return [
      { entityID: 5001, beltID: 100, yieldTypeID: 17426, remainingQuantity: 10 },
      { entityID: 5002, beltID: 100, yieldTypeID: 1230, remainingQuantity: 1 },
    ]; },
  });
  for (let crew = 0; crew < 100; crew++) assert.equal(sources.has(1, 19), false);
  assert.equal(reads, 0, "an anomaly-only absent type needs no full ordinary belt generation");
  assert.equal(sources.has(1, 17426), true, "saved positive ore remains mineable outside today's spawn pool");
  assert.equal(sources.has(1, 1230), true);
  assert.equal(sources.has(1, 1227), false, "a native pool possibility alone does not establish a real rock");
  assert.equal(reads, 1); assert.equal(pools, 1); assert.equal(savedReads, 1);
});

test("saved positive ordinary rows answer classification before a full survey, and departure still checks claims", () => {
  let surveys = 0, savedReads = 0;
  let saved = { 5001: { entityID: 5001, beltID: 100, yieldTypeID: 17426, remainingQuantity: 10 } };
  const d = { belts: () => [{ itemID: 100, position: { x: 1 } }], sites: () => [], seed() {},
    beltTypeIDs: () => [1230], remaining: () => { savedReads++; return saved; },
    rocks: () => { surveys++; return Object.values(saved).filter(row => row.remainingQuantity > 0); } };
  const sources = createMiningSources(d);
  for (let origin = 0; origin < 100; origin++)
    assert.deepEqual(sources.classify(1, 17426), { ordinary: true, homeBackup: false });
  assert.equal(savedReads, 1); assert.equal(surveys, 0);
  const selection = { pass: { canUse: () => false }, miner: {}, homeBackup: false };
  assert.equal(sources.site(1, 17426, selection), null); assert.equal(selection.reason, "occupied");
  assert.equal(surveys, 1, "the selected departure reads the full native survey before it can claim a belt");
  saved[5001].remainingQuantity = 0;
  assert.deepEqual(createMiningSources(d).classify(1, 17426), { ordinary: false, homeBackup: false });
  assert.equal(surveys, 1, "depletion removes the saved proof; the exact pool excludes this absent type");
  saved = { 5002: { entityID: 5002, beltID: 100, yieldTypeID: 17426, remainingQuantity: 20 } };
  assert.deepEqual(createMiningSources(d).classify(1, 17426), { ordinary: true, homeBackup: false });
  assert.equal(surveys, 1, "a replacement is read afresh on the next dispatch without a surviving cache");
});

test("saved zero, expired-site, invalid and unready moon rows cannot supply a positive classification", () => {
  let surveys = 0;
  const sources = createMiningSources({
    belts: () => [{ itemID: 100, position: { x: 1 } }], sites: () => [], seed() {}, beltTypeIDs: () => [],
    remaining: () => ({
      5001: { entityID: 5001, beltID: 100, yieldTypeID: 1230, remainingQuantity: 0 },
      5002: { entityID: 5002, beltID: 999, yieldTypeID: 19, remainingQuantity: 10, siteInstanceID: 1 },
      5003: { entityID: 0, beltID: 100, yieldTypeID: 1227, remainingQuantity: 10 },
      5004: { entityID: 5004, beltID: 100, yieldTypeID: 45502, remainingQuantity: 10, resourceSource: "moon-belt" },
    }),
    moonOre: typeID => typeID === 45502,
    rocks: () => { surveys++; return []; },
  });
  for (const typeID of [1230, 19, 1227, 45502])
    assert.deepEqual(sources.classify(1, typeID), { ordinary: false, homeBackup: false });
  assert.equal(surveys, 1, "saved rows that need native admission cannot bypass the exact survey");
});

test("production existence checks defer the full native inventory until departure and refresh after depletion", t => {
  const f = runtimeFixture(t, { prospective: true, presence: true });
  f.runtime.dispatchPirates(0);
  assert.equal(f.miner.lowsecExpedition.typeID, 1230);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 2);
  assert.equal(f.miner.lowsecExpedition.escortFlightID, "escort");
  assert.equal(f.presenceReads, 1, "the exact native pool excludes the other forty empty systems");
  assert.equal(f.prospectiveReads, 1, "only the chosen departure needs a full grouped belt survey");
  assert.equal(f.beltSeeds, 1); assert.equal(f.siteReads, 41);
  delete f.miner.lowsecExpedition; delete f.miner.missionJourney;
  f.deplete(); f.runtime.dispatchPirates(60000);
  assert.equal(f.miner.lowsecExpedition, undefined);
  assert.equal(f.presenceReads, 2, "the next planning minute asks the current native authority again");
  assert.equal(f.prospectiveReads, 1, "a current negative answer never seeds or fully surveys a departure");
});

test("the native pool is shared by exact exclusions and every typed question in one system", () => {
  let pools = 0, questions = 0;
  const pool = { orePool: [1230, 1227].map(typeID => ({ typeID })) };
  const has = (_systemID, typeID, _saved, current) => { questions++; assert.equal(current, pool); return typeID === 1230; };
  has.pool = () => { pools++; return pool; };
  const d = { belts: () => [{ itemID: 100, position: { x: 1 } }], sites: () => [], remaining: () => ({}), seed() {},
    beltTypeIDs: () => { throw Error("duplicate native pool read"); }, ordinaryOrePresent: has,
    rocks: () => { throw Error("planning cannot need a full survey"); } };
  const sources = createMiningSources(d);
  for (let faction = 0; faction < 5; faction++) for (const typeID of [1230, 1227, 17426])
    assert.deepEqual(sources.classify(1, typeID), { ordinary: typeID === 1230, homeBackup: false });
  assert.equal(pools, 1); assert.equal(questions, 2, "an absent native type is excluded without another presence scan");
  assert.deepEqual(createMiningSources(d).classify(1, 1230), { ordinary: true, homeBackup: false });
  assert.equal(pools, 2); assert.equal(questions, 3, "the next dispatch owns a new current native pool");
});
