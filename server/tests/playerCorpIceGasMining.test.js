"use strict";

require("./helpers/testEnv")();

// Members mine ice and gas (step 3): the family chooser, the ice field and
// gas site path through luFleetCore's off-grid mining (siteID, v1.4), and a
// miner's window choosing ice when the corp lacks ice products.

const test = require("node:test");
const assert = require("node:assert/strict");

const { chooseMiningFamilies } = require("../src/_secondary/playerCorporations/mining/familyChooser");
const { createSiteMining, withSiteMining } = require("../src/_secondary/playerCorporations/mining/siteMining");
const { createMiningChoice } = require("../src/_secondary/playerCorporations/mining/miningChoice");
const { createOrePreference } = require("../src/_secondary/playerCorporations/jobs/orePreference");
const { createSimulation } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;
const HOME = 30000120;
const NEXT = 30000121;
const ICE_SITE = "5400001200000";
const ICE_SITE_2 = "5400001200001";
const GAS_SITE = "6550000120001";
const WHITE_GLAZE = 16265;
const BLUE_ICE = 16264;
const GAS = 25268;
const HEAVY_WATER = 16272;
const OZONE = 16273;

const ship = (hullID, families) => ({ hull: { hullID, typeID: 1 }, rung: { rungID: hullID }, families: new Set(families) });

test("chooser: ice when ice products are short and it has an ice ship", () => {
  const ships = [ship("ore", ["ore"]), ship("ice", ["ice"])];
  const order = chooseMiningFamilies({ ships, shortfall: { minerals: { 34: 10 }, iceProducts: { [HEAVY_WATER]: 5 } }, activeHullID: "ore" });
  assert.deepEqual(order.map((entry) => [entry.family, entry.ship.hull.hullID]), [["ice", "ice"], ["ore", "ore"]]);
});

test("chooser: ore when minerals are short, or nothing is short and it has an ore ship", () => {
  const ships = [ship("ice", ["ice"]), ship("ore", ["ore"]), ship("gas", ["gas"])];
  assert.deepEqual(chooseMiningFamilies({ ships, shortfall: { minerals: { 34: 10 } } }).map((e) => e.family), ["ore", "ice", "gas"]);
  assert.deepEqual(chooseMiningFamilies({ ships, shortfall: {} }).map((e) => e.family), ["ore", "ice", "gas"]);
  // Ice products short but no ice ship: ore.
  assert.deepEqual(chooseMiningFamilies({ ships: [ship("ore", ["ore"])], shortfall: { iceProducts: { 1: 1 } } }).map((e) => e.family), ["ore"]);
});

test("chooser: no shortfall and no ore ship gives ice, then gas; gas alone only without ore or ice ships", () => {
  assert.deepEqual(chooseMiningFamilies({ ships: [ship("gas", ["gas"]), ship("ice", ["ice"])] }).map((e) => e.family), ["ice", "gas"]);
  assert.deepEqual(chooseMiningFamilies({ ships: [ship("gas", ["gas"])], shortfall: { minerals: { 34: 1 } } }).map((e) => e.family), ["gas"]);
  assert.deepEqual(chooseMiningFamilies({ ships: [] }), []);
});

test("chooser: the active ship is preferred among ships mining the same family", () => {
  const ships = [ship("a", ["ore"]), ship("b", ["ore", "gas"])];
  assert.equal(chooseMiningFamilies({ ships, activeHullID: "b" })[0].ship.hull.hullID, "b");
  assert.equal(chooseMiningFamilies({ ships, activeHullID: "x" })[0].ship.hull.hullID, "a");
});

// ---- a fake luFleetCore (sites and off-grid mining, v1.4) ----

function fakeCore({ occupied = new Set(), iceFields = null, gasActive = true } = {}) {
  const sites = new Map([
    [ICE_SITE, { siteID: ICE_SITE, systemID: HOME, family: "ice", active: true, name: "White Glaze field", resourceTypeIDs: [WHITE_GLAZE] }],
    [ICE_SITE_2, { siteID: ICE_SITE_2, systemID: HOME, family: "ice", active: true, name: "Blue Ice field", resourceTypeIDs: [BLUE_ICE] }],
    [GAS_SITE, { siteID: GAS_SITE, systemID: NEXT, family: "gas", active: gasActive, name: "Barren Perimeter Reservoir", resourceTypeIDs: [GAS] }],
  ]);
  const rocks = {
    [ICE_SITE]: [{ entityID: 1, yieldTypeID: WHITE_GLAZE, unitVolume: 1000, remainingQuantity: 30, yieldKind: "ice" }],
    [ICE_SITE_2]: [{ entityID: 2, yieldTypeID: BLUE_ICE, unitVolume: 1000, remainingQuantity: 30, yieldKind: "ice" }],
    [GAS_SITE]: [{ entityID: 3, yieldTypeID: GAS, unitVolume: 10, remainingQuantity: 2000, yieldKind: "gas" }],
  };
  const commits = [];
  const receipts = new Map();
  const next = { result: null };
  const core = {
    sites: {
      listIceFields: (systemID) => (iceFields || [...sites.values()].filter((site) => site.family === "ice")).filter((site) => site.systemID === systemID),
      listGasSites: (systemID) => [...sites.values()].filter((site) => site.family === "gas" && site.systemID === systemID),
      getSite: (siteID) => sites.get(String(siteID)) || null,
    },
    offGridMining: {
      sceneOccupied: (systemID) => occupied.has(systemID),
      buildYieldSnapshots: ({ modules, resourceFamily }) => (modules || []).filter((entry) => entry.family === resourceFamily).map((entry) => ({ family: resourceFamily, miningAmountM3: entry.miningAmountM3 ?? 1000 })),
      holdCapacityM3: () => 10000,
      listMineables: ({ siteID }) => (rocks[siteID] || []).map((rock) => ({ ...rock })),
      runCycles: ({ mineables, snapshots }) => ({
        cyclesRun: 3,
        stopReason: "elapsed",
        allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 3 * snapshots.length, transferredQuantity: 3 * snapshots.length,
          yieldTypeID: mineables[0].yieldTypeID, unitVolume: mineables[0].unitVolume }],
      }),
      commitBatch: (request) => {
        commits.push(request);
        if (next.result) {
          const result = next.result;
          next.result = null;
          return result;
        }
        if (receipts.has(request.transactionID)) return { ...receipts.get(request.transactionID), idempotent: true };
        const result = { success: true, data: { results: request.allocations.map((entry) => ({ entityID: entry.entityID, acceptedQuantity: entry.requestedQuantity })) } };
        receipts.set(request.transactionID, result);
        return result;
      },
    },
  };
  return { core, commits, next, sites };
}

function neighbours(systemID) {
  return { [HOME]: [NEXT], [NEXT]: [HOME] }[systemID] || [];
}

function systemsInRange(home, range = 1) {
  const out = [{ systemID: home, jumps: 0 }];
  if (range >= 1) for (const id of neighbours(home)) out.push({ systemID: id, jumps: 1 });
  return out;
}

const ICE_FIT = [{ typeID: 16278, quantity: 2, family: "ice" }];
const GAS_FIT = [{ typeID: 25266, quantity: 2, family: "gas" }];

function siteMining(fake, extra = {}) {
  const removed = [];
  const folder = extra.folder || [{ siteID: GAS_SITE, systemID: NEXT }];
  const mining = createSiteMining({
    getCore: () => fake.core,
    systemsInRange,
    gasSites: () => folder.filter((entry) => !removed.some((gone) => gone.siteID === entry.siteID)),
    removeGasSite: (entry) => removed.push(entry),
    ...extra.deps,
  });
  return { mining, removed };
}

const request = (family, modules, extra = {}) => ({
  resourceFamily: family, corporationID: CORP, homeSystemID: HOME, shipTypeID: 17478, modules, pilotSkills: [],
  windowMs: 20 * 60 * 1000, spread: 0, random: () => 0.5, nowMs: 1, ...extra,
});

test("an ice trip plans on an ice field in range, commits once by its key, and replays the same", () => {
  const fake = fakeCore();
  const { mining } = siteMining(fake);
  const planned = mining.plan(request("ice", ICE_FIT));
  assert.equal(planned.success, true);
  assert.equal(planned.data.siteID, ICE_SITE);
  assert.equal(planned.data.resourceFamily, "ice");
  assert.equal(planned.data.siteName, "White Glaze field");
  const pending = { ...planned.data, key: "pcs:1:5", characterID: 1, corporationID: CORP };
  const first = mining.commit(pending, 10);
  assert.deepEqual(first.data.ore, [{ typeID: WHITE_GLAZE, quantity: 3 }]);
  assert.deepEqual(fake.commits[0], { transactionID: "pcs:1:5", eventID: "player-corp-member:1", systemID: HOME, siteID: ICE_SITE,
    allocations: [{ entityID: 1, requestedQuantity: 3 }] });
  // A restart replays the same transaction: the same ore, nothing mined twice.
  const again = mining.commit(pending, 11);
  assert.deepEqual(again.data.ore, first.data.ore);
  assert.equal(fake.commits.length, 2);
  assert.equal(fake.commits[1].transactionID, "pcs:1:5");
});

test("ice fields are ranked by the ice product shortfall and spread by member", () => {
  const fake = fakeCore();
  const MATERIALS = { [WHITE_GLAZE]: [{ materialTypeID: HEAVY_WATER, quantity: 100 }], [BLUE_ICE]: [{ materialTypeID: OZONE, quantity: 100 }] };
  const pref = createOrePreference({ shortfallForSystem: () => ({}), materialsOf: (typeID) => MATERIALS[typeID] || [], portionSize: () => 1, volume: () => 1000 });
  const shortOf = { iceProducts: { [OZONE]: 500 } };
  const { mining } = siteMining(fake, { deps: {
    rankFields: (fields, req) => pref.rank(fields, req.iceShort || {}, (entry) => entry.site.resourceTypeIDs[0]),
    rankMineables: (list, req) => pref.rank(list, req.iceShort || {}),
  } });
  assert.equal(mining.plan(request("ice", ICE_FIT, { iceShort: shortOf.iceProducts })).data.siteID, ICE_SITE_2);
  // No shortfall: by site, rotated by member.
  assert.equal(mining.plan(request("ice", ICE_FIT, { spread: 0 })).data.siteID, ICE_SITE);
  assert.equal(mining.plan(request("ice", ICE_FIT, { spread: 1 })).data.siteID, ICE_SITE_2);
});

test("an ice field in an occupied system is skipped; none in range says so", () => {
  const fake = fakeCore({ occupied: new Set([HOME]) });
  const { mining } = siteMining(fake);
  assert.equal(mining.plan(request("ice", ICE_FIT)).errorMsg, "ICE_FIELDS_OCCUPIED");
  const empty = siteMining(fakeCore({ iceFields: [] })).mining;
  assert.equal(empty.plan(request("ice", ICE_FIT)).errorMsg, "NO_ICE_IN_RANGE");
  // A fit that harvests no ice.
  assert.equal(mining.plan(request("ice", GAS_FIT)).errorMsg, "NO_MINING_FIT");
});

test("gas: only the corp's scanned gas sites, in range; a gone site loses its bookmark", () => {
  const fake = fakeCore();
  const { mining } = siteMining(fake);
  const planned = mining.plan(request("gas", GAS_FIT));
  assert.equal(planned.success, true);
  assert.equal(planned.data.siteID, GAS_SITE);
  assert.equal(planned.data.jumps, 1);
  // No bookmarks: members never scan.
  assert.equal(siteMining(fake, { folder: [] }).mining.plan(request("gas", GAS_FIT)).errorMsg, "NO_GAS_SITES");
  // Out of range.
  assert.equal(mining.plan(request("gas", GAS_FIT, { jumpRange: 0 })).errorMsg, "NO_GAS_IN_RANGE");
  // A site core no longer lists as active.
  const gone = fakeCore({ gasActive: false });
  const dropped = siteMining(gone);
  assert.equal(dropped.mining.plan(request("gas", GAS_FIT)).errorMsg, "NO_GAS_SITES");
  assert.deepEqual(dropped.removed, [{ corporationID: CORP, siteID: GAS_SITE }]);
});

test("commit: SITE_NOT_ACTIVE is a gone site (no retry, the gas bookmark goes); retryable errors retry; siteDepleted drops the bookmark", () => {
  const fake = fakeCore();
  const { mining, removed } = siteMining(fake);
  const pending = { ...mining.plan(request("gas", GAS_FIT)).data, key: "pcs:2:1", characterID: 2, corporationID: CORP };
  fake.next.result = { success: false, retry: false, errorMsg: "SITE_NOT_ACTIVE" };
  const gone = mining.commit(pending, 1);
  assert.deepEqual([gone.success, gone.data.ore, gone.data.siteGone], [true, [], true]);
  assert.deepEqual(removed, [{ corporationID: CORP, siteID: GAS_SITE }]);
  fake.next.result = { success: false, retry: true, errorMsg: "SITE_WRITE_FAILED" };
  assert.deepEqual(mining.commit(pending, 2), { success: false, retry: true, errorMsg: "SITE_WRITE_FAILED" });
  fake.next.result = { success: false, retry: false, errorMsg: "TRANSACTION_CONFLICT" };
  assert.equal(mining.commit(pending, 3).data.refused, "TRANSACTION_CONFLICT");
  fake.next.result = { success: true, data: { siteDepleted: true, results: [{ entityID: 3, acceptedQuantity: 3 }] } };
  const last = mining.commit({ ...pending, key: "pcs:2:2" }, 4);
  assert.equal(last.data.siteDepleted, true);
  assert.equal(removed.length, 2);
  // An ice field mined out keeps no bookmark to drop.
  const ice = siteMining(fakeCore());
  const icePending = { ...ice.mining.plan(request("ice", ICE_FIT)).data, key: "pcs:3:1", characterID: 3, corporationID: CORP };
  fake.next.result = null;
  assert.equal(ice.mining.commit(icePending, 5).success, true);
  assert.deepEqual(ice.removed, []);
});

test("without core v1.4 every site plan says so, and the belts still mine", () => {
  const { mining } = siteMining({ core: { offGridMining: {}, sites: { listOreAnomalies: () => [] } } });
  assert.equal(mining.available(), false);
  assert.equal(mining.plan(request("ice", ICE_FIT)).errorMsg, "SITES_NEED_CORE");
  const belts = { plan: () => ({ success: true, data: { beltID: 7 } }), commit: () => ({ success: true, data: { ore: [{ typeID: 1230, quantity: 5 }] } }) };
  const both = withSiteMining(belts, mining);
  assert.equal(both.plan({ homeSystemID: HOME }).data.beltID, 7);
  assert.equal(both.plan(request("gas", GAS_FIT)).errorMsg, "SITES_NEED_CORE");
  assert.deepEqual(both.commit({ beltID: 7 }).data.ore, [{ typeID: 1230, quantity: 5 }]);
  // A window planned on a site before core went away mines nothing, and goes on.
  assert.deepEqual(both.commit({ siteID: ICE_SITE, resourceFamily: "ice", allocations: [{ entityID: 1, requestedQuantity: 1 }] }).data,
    { ore: [], refused: "SITES_NEED_CORE" });
});

// ---- the miner's window ----

const ORE_RUNG = { rungID: "miner_2_f21", step: 2, index: 1, variantOf: 2, hullTypeID: 17478, requirements: [], modules: [{ typeID: 482, quantity: 2 }] };
const ICE_RUNG = { rungID: "miner_2_f22", step: 2, index: 1, variantOf: 2, hullTypeID: 17478, requirements: [], modules: [{ typeID: 16278, quantity: 2 }] };
const FAMILY = { 482: "ore", 16278: "ice", 25266: "gas" };
const capability = { familiesOfFit: ({ modules }) => new Set(modules.map((entry) => FAMILY[entry.typeID]).filter(Boolean)) };

function miner(extra = {}) {
  return {
    characterID: 2129000200, corporationID: CORP, careerRole: "miner", state: "active", actorNumber: 9000200,
    homeStationID: 60000001, homeSystemID: HOME, skills: {},
    hangar: [
      { hullID: "m-1", typeID: 17478, name: "Retriever", source: "issued", itemID: 1, rungID: "miner_2_f21" },
      { hullID: "m-2", typeID: 17478, name: "Retriever", source: "issued", itemID: 2, rungID: "miner_2_f22" },
    ],
    activeHullID: "m-1",
    ...extra,
  };
}

function choiceFor(ladder, shortfall) {
  return createMiningChoice({
    ladders: { getLadder: () => ladder },
    training: { requirementsMet: () => true },
    capability,
    shortfallOf: () => shortfall,
  });
}

test("a miner's ships and their families come from each hull's own fit", () => {
  const choice = choiceFor([ORE_RUNG, ICE_RUNG], { iceProducts: { [HEAVY_WATER]: 10 } });
  const attempts = choice.attemptsFor(miner());
  assert.deepEqual(attempts.map((entry) => [entry.family, entry.hull.hullID, entry.rung.rungID]),
    [["ice", "m-2", "miner_2_f22"], ["ore", "m-1", "miner_2_f21"]]);
  // A one-fit ore ladder: one ore attempt with its active ship (the window mines as before).
  const one = choiceFor([{ ...ORE_RUNG, rungID: "miner_2", variantOf: undefined }], {})
    .attemptsFor(miner({ hangar: [{ hullID: "m-1", typeID: 17478, rungID: "miner_2" }] }));
  assert.deepEqual(one.map((entry) => [entry.family, entry.hull.hullID]), [["ore", "m-1"]]);
});

function simulationHarness({ sites, choice, idleBelts, ladder = [ORE_RUNG, ICE_RUNG], member = miner(), programs = undefined }) {
  const rows = new Map();
  const members = new Map([[member.characterID, member]]);
  const setActive = [];
  let nowMs = 1_000_000;
  const simulation = createSimulation({
    store: {
      getMember: (id) => members.get(id) || null,
      getSimulation: (id) => rows.get(id) || null,
      saveSimulation: (row) => {
        rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
        return { success: true };
      },
      getSimulationSettings: () => ({}),
      saveSimulationSettings: () => ({ success: true }),
    },
    members: { settleMember: () => {}, getMemberActor: () => ({ pilotSkills: [] }), recordLoss: () => ({ success: true }) },
    ladders: { getLadder: () => ladder, listCareers: () => ["miner"] },
    idleMining: withSiteMining(idleBelts, sites),
    oreMarket: { price: async ({ ore }) => ({ success: true, data: { sales: ore.map((entry) => ({ ...entry, value: 10 * entry.quantity })), marketAnswered: true } }), deliver: async () => ({ success: false }) },
    wallets: { post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    treasury: { recordWindow: () => ({ success: true }), recordSkipped: () => {} },
    getCorporationRecord: () => ({ corporationID: CORP, taxRate: 0 }),
    DeadlineQueue,
    createRandom: () => () => 0.5,
    miningChoice: choice,
    programs,
    setActiveHull: (characterID, hullID) => {
      setActive.push(hullID);
      return { success: true };
    },
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return { simulation, rows, member, setActive, advance: (ms) => { nowMs += ms; } };
}

test("a miner's window mines ice when the corp lacks ice products, in its ice ship, and says so", async () => {
  const fake = fakeCore();
  const { mining } = siteMining(fake);
  const beltCalls = [];
  const belts = { plan: (req) => { beltCalls.push(req); return { success: false, errorMsg: "NO_ORE_IN_RANGE" }; }, commit: () => ({ success: true, data: { ore: [] } }) };
  const choice = choiceFor([ORE_RUNG, { ...ICE_RUNG, modules: [{ typeID: 16278, quantity: 2, family: "ice" }] }], { iceProducts: { [HEAVY_WATER]: 10 } });
  const h = simulationHarness({ sites: mining, choice, idleBelts: belts });
  h.simulation.track(h.member.characterID);
  h.advance(31 * 60 * 1000);
  await h.simulation.kick();
  const row = h.rows.get(h.member.characterID);
  assert.equal(row.pending, null);
  const site = fake.sites.get(fake.commits[0].siteID);
  assert.equal(site.family, "ice");
  assert.ok(row.lastWindow.note.startsWith(`mined ice at ${site.name}`), row.lastWindow.note);
  assert.deepEqual(row.lastWindow.ore, [{ typeID: site.resourceTypeIDs[0], quantity: 3 }]);
  assert.deepEqual(h.setActive, ["m-2"]);
  assert.equal(beltCalls.length, 0);
});

test("without core v1.4 the ice choice is skipped and the window mines ore as before", async () => {
  const { mining } = siteMining({ core: null });
  const beltCalls = [];
  const belts = {
    plan: (req) => {
      beltCalls.push(req);
      return { success: true, data: { systemID: HOME, beltID: 40000001, jumps: 0, minedMs: 1, cyclesRun: 1, allocations: [{ entityID: 9, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230 }] } };
    },
    commit: () => ({ success: true, data: { ore: [{ typeID: 1230, quantity: 5 }] } }),
  };
  const choice = choiceFor([ORE_RUNG, ICE_RUNG], { iceProducts: { [HEAVY_WATER]: 10 } });
  const h = simulationHarness({ sites: mining, choice, idleBelts: belts });
  h.simulation.track(h.member.characterID);
  h.advance(31 * 60 * 1000);
  await h.simulation.kick();
  const row = h.rows.get(h.member.characterID);
  assert.deepEqual(row.lastWindow.ore, [{ typeID: 1230, quantity: 5 }]);
  assert.match(row.lastWindow.note, /^ice and gas mining are not in LU Corp yet/);
  assert.equal(beltCalls.length, 1);
  assert.deepEqual(beltCalls[0].modules, ORE_RUNG.modules);
  assert.equal(beltCalls[0].resourceFamily, undefined);
  assert.deepEqual(h.setActive, []);
});

test("a chooser that throws leaves the window mining ore as before", async () => {
  const belts = {
    plan: () => ({ success: true, data: { systemID: HOME, beltID: 1, jumps: 0, minedMs: 1, cyclesRun: 1, allocations: [{ entityID: 9, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230 }] } }),
    commit: () => ({ success: true, data: { ore: [{ typeID: 1230, quantity: 5 }] } }),
  };
  const h = simulationHarness({ sites: siteMining(fakeCore()).mining, choice: { attemptsFor: () => { throw new Error("boom"); } }, idleBelts: belts });
  h.simulation.track(h.member.characterID);
  h.advance(31 * 60 * 1000);
  await h.simulation.kick();
  assert.deepEqual(h.rows.get(h.member.characterID).lastWindow.ore, [{ typeID: 1230, quantity: 5 }]);
});

// ---- a hull refitted to another step on the same hull type ----

// Step 1 is a Venture's ore fit, step 2 its gas fit: one hull type, rung ids
// without a variant suffix. A hull refitted for step 2 carries "miner_2".
const VENTURE = 32880;
const STEP_1_ORE = { rungID: "miner_1", step: 1, index: 0, hullTypeID: VENTURE, requirements: [], modules: [{ typeID: 482, quantity: 1 }] };
const STEP_2_GAS = { rungID: "miner_2", step: 2, index: 1, hullTypeID: VENTURE, requirements: [], modules: [{ typeID: 25266, quantity: 2, family: "gas" }] };
const refitted = () => miner({
  hangar: [{ hullID: "v-1", typeID: VENTURE, name: "Venture", source: "issued", itemID: 5, rungID: "miner_2" }],
  activeHullID: "v-1",
});

test("a hull refitted to step 2 on step 1's hull type mines with step 2's rung, not step 1's", () => {
  const choice = choiceFor([STEP_1_ORE, STEP_2_GAS], {});
  const attempts = choice.attemptsFor(refitted());
  assert.deepEqual(attempts.map((entry) => [entry.family, entry.hull.hullID, entry.rung.rungID]), [["gas", "v-1", "miner_2"]]);
  // A hull from before rung ids were recorded still reads as the first step on its type.
  const old = choiceFor([STEP_1_ORE, STEP_2_GAS], {}).attemptsFor(miner({ hangar: [{ hullID: "v-0", typeID: VENTURE, name: "Venture" }], activeHullID: "v-0" }));
  assert.deepEqual(old.map((entry) => [entry.family, entry.rung.rungID]), [["ore", "miner_1"]]);
});

test("the simulation flies a refitted hull in the rung it was fitted for", async () => {
  const seen = [];
  const belts = {
    plan: (req) => {
      seen.push(req);
      return { success: false, errorMsg: "NO_ORE_IN_RANGE" };
    },
    commit: () => ({ success: true, data: { ore: [] } }),
  };
  const gasOre = { ...STEP_2_GAS, modules: [{ typeID: 482, quantity: 3 }] };
  const h = simulationHarness({ sites: siteMining(fakeCore()).mining, choice: null, idleBelts: belts, ladder: [STEP_1_ORE, gasOre], member: refitted() });
  h.simulation.track(h.member.characterID);
  h.advance(31 * 60 * 1000);
  await h.simulation.kick();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].modules, gasOre.modules);
});

test("a core without a hold capacity read answers SITES_NEED_CORE", () => {
  const fake = fakeCore();
  delete fake.core.offGridMining.holdCapacityM3;
  const { mining } = siteMining(fake);
  assert.equal(mining.available(), false);
  assert.equal(mining.plan(request("ice", ICE_FIT)).errorMsg, "SITES_NEED_CORE");
});

test("isIceOre does not cache a failed read: a later read with a working table answers true", () => {
  const access = require("../src/_secondary/playerCorporations/runtimeAccess");
  const wiringPath = require.resolve("../src/_secondary/playerCorporations/wiring");
  const accessEntry = require.cache[require.resolve("../src/_secondary/playerCorporations/runtimeAccess")];
  const original = access.game;
  let table = null;
  accessEntry.exports = { ...access, game: (key) => (key === "reprocessingStaticData" ? table() : original(key)) };
  delete require.cache[wiringPath];
  try {
    const { isIceOre } = require("../src/_secondary/playerCorporations/wiring");
    const staticData = { isIceProduct: (typeID) => typeID === HEAVY_WATER };
    table = () => { throw new Error("reprocessing table not ready"); };
    assert.equal(isIceOre(staticData, WHITE_GLAZE), false);
    table = () => ({ getTypeMaterials: () => [{ materialTypeID: HEAVY_WATER, quantity: 10 }] });
    assert.equal(isIceOre(staticData, WHITE_GLAZE), true);
    // A good read is cached: the table going away again changes nothing.
    table = () => { throw new Error("gone"); };
    assert.equal(isIceOre(staticData, WHITE_GLAZE), true);
  } finally {
    accessEntry.exports = access;
    delete require.cache[wiringPath];
  }
});

test("a share under one unit per cycle is taken as time (a 0 roll would end the run); a larger one stays per cycle", () => {
  const fake = fakeCore();
  const seen = [];
  const runCycles = fake.core.offGridMining.runCycles;
  fake.core.offGridMining.runCycles = (options) => { seen.push({ elapsedMs: options.elapsedMs, efficiency: options.efficiency }); return runCycles(options); };
  const { mining } = siteMining(fake, { deps: { efficiency: 0.6 } });
  const planAndSee = (family, fit) => {
    const before = seen.length;
    const planned = mining.plan(request(family, fit));
    assert.equal(planned.success, true);
    assert.equal(seen.length, before + 1, "plan reached runCycles");
    return { planned, call: seen[before] };
  };
  // Ice: a 1,000 m3 cycle at 0.6 is 0.6 of a 1,000 m3 block.
  const ice = planAndSee("ice", [{ ...ICE_FIT[0], miningAmountM3: 1000 }]);
  assert.equal(ice.call.efficiency, 1);
  assert.equal(ice.call.elapsedMs, ice.planned.data.minedMs * 0.6);
  // A small gas scoop: 10 m3 x 0.6 is under one 10 m3 unit, the same.
  const scoop = planAndSee("gas", [{ ...GAS_FIT[0], miningAmountM3: 10 }]);
  assert.equal(scoop.call.efficiency, 1);
  assert.equal(scoop.call.elapsedMs, scoop.planned.data.minedMs * 0.6);
  // A large gas cycle: 200 m3 x 0.6 is many units, so the share stays per cycle.
  const big = planAndSee("gas", [{ ...GAS_FIT[0], miningAmountM3: 200 }]);
  assert.equal(big.call.efficiency, 0.6);
  assert.equal(big.call.elapsedMs, big.planned.data.minedMs);
});

// Operation centers, step 2: the buyback offer is asked for the miner's base
// system, and the office it names is saved with the window's buyback.
test("a mining window asks the buyback for the miner's base and keeps the office it names", async () => {
  const { mining } = siteMining({ core: null });
  const belts = {
    plan: () => ({ success: true, data: { systemID: HOME, beltID: 40000001, jumps: 0, minedMs: 1, cyclesRun: 1, allocations: [{ entityID: 9, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230 }] } }),
    commit: () => ({ success: true, data: { ore: [{ typeID: 1230, quantity: 5 }] } }),
  };
  const offers = [];
  const programs = {
    buybackOffer: (request) => {
      offers.push(request);
      return { take: true, percent: 50, mode: "required", division: 1, hangarDivision: 1, officeID: 4242, value: request.value, payment: 25, marketNet: 50 };
    },
    // The corp's wallet is not answering: the window stays at its priced stage.
    payBuyback: async () => ({ success: false, retry: true }),
  };
  const choice = choiceFor([ORE_RUNG, ICE_RUNG], {});
  const h = simulationHarness({ sites: mining, choice, idleBelts: belts, programs });
  h.simulation.track(h.member.characterID);
  h.advance(31 * 60 * 1000);
  await h.simulation.kick();
  assert.equal(offers.length, 1);
  assert.equal(offers[0].baseSystemID, HOME);
  const row = h.rows.get(h.member.characterID);
  assert.equal(row.pending.buyback.officeID, 4242, "the office is saved with the buyback, so a retry cannot move it");
});

test("a held ship mines on its fit's skills: a skill added to a plan does not stop its pilot", () => {
  const needs = (skills, requirements) => requirements.every((entry) => (skills[entry.typeID] || 0) >= entry.level);
  const choose = (rung, skills) => createMiningChoice({
    ladders: { getLadder: () => [rung] },
    training: { requirementsMet: needs },
    capability,
    shortfallOf: () => ({}),
  }).attemptsFor(miner({ skills, hangar: [{ hullID: "m-1", typeID: 17478, rungID: rung.rungID }] }));
  const planSkill = { typeID: 9999, level: 1 };
  const fitSkill = { typeID: 3386, level: 3 };
  const edited = { ...ORE_RUNG, fit: { fittingID: 1, name: "f" }, requirements: [planSkill, fitSkill], fitRequirements: [fitSkill] };
  assert.equal(choose(edited, { 3386: 3 }).length, 1, "plan skill missing, fit skills held: still mines");
  assert.equal(choose(edited, {}).length, 0, "fit skills missing: does not");
  const bare = { ...edited, fitRequirements: [] };
  assert.equal(choose(bare, {}).length, 1, "a fit that needs no skills is flown without the plan's");
});
