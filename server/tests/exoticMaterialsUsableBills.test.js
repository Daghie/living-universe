"use strict";
require("./helpers/isolatedGameStore");
// #275, owner 18 Oct 2026: "make sure that these are generated for each faction
// in their stock, they should not get datacores that they cannot use". The real
// pulse stage, accrual engine, faction pool, exotic industry gates and premium
// cap, over synthetic invention recipes that use the real datacore fields of
// the named bills (Damage Control II: Nanite + Molecular, and so on).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");
const policy = require("../src/_secondary/exoticMaterials/exoticPolicy");
const stage = require("../src/_secondary/exoticMaterials/exoticStage");
// These bill/bank mechanism tests were written at the 3x datacore rate (pre-#253, now 6x by default);
// they pin it. The default and the config key are tested in datacoreSupplyMultiplier.test.js.
require("../src/config").livingEconomyDatacoreSupplyMultiplier = 3;
// b22 C3 3b: these tests pin the bill/bank mechanism; the sale pile (default 7 days) has its own tests.
require("../src/config").livingEconomyDatacoreSalePileDays = 0;
const { createExoticIndustry } = require("../src/_secondary/exoticMaterials/exoticIndustry");
const { createResearchBills, chooseBillSupply, createDatacoreSupply } = require("../src/_secondary/exoticMaterials/researchBills");
const { createResearchPlanner } = require("../src/_secondary/manufacturerTransport/researchPlanner");

const ids = new Map();
exoticCatalog.DATACORES.forEach((name, index) => ids.set(name, 9000 + index));
exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
const catalog = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const core = field => ids.get(`Datacore - ${field}`);
const NANITE = core("Nanite Engineering"), MOLECULAR = core("Molecular Engineering");
const HYDRO = core("Hydromagnetic Physics"), QUANTUM = core("Quantum Physics");
const MECHANICAL = core("Mechanical Engineering"), LASER = core("Laser Physics");
const GALLENTE = core("Gallentean Starship Engineering"), ROCKET = core("Rocket Science");
const GRAVITON = core("Graviton Physics"), ELECTROMAGNETIC = core("Electromagnetic Physics");
const ELECTRONIC = core("Electronic Engineering");

const typeOf = name => goods.find(good => good.name === name)?.typeID;
const DC2 = typeOf("Damage Control II"), MSE2 = typeOf("Medium Shield Extender II");
const MSM2 = typeOf("Modulated Strip Miner II"), MLU2 = typeOf("Mining Laser Upgrade II");
const SKIFF = typeOf("Skiff"), MACKINAW = typeOf("Mackinaw"), HULK = typeOf("Hulk");
const AB100 = typeOf("100MN Afterburner II"), AB10 = typeOf("10MN Afterburner II");
const MODULES = { [DC2]: [NANITE, MOLECULAR], [MSE2]: [HYDRO, QUANTUM], [MSM2]: [MECHANICAL, LASER], [MLU2]: [MECHANICAL, LASER] };
const HULLS = [SKIFF, MACKINAW, HULK];

// T1 blueprint b invents blueprint b + 1, which manufactures the product.
const definitions = [];
const sourceBlueprint = new Map();
function recipe(productTypeID, fields, quantity) {
  const b = 50_000 + definitions.length * 2;
  sourceBlueprint.set(productTypeID, b);
  definitions.push({ blueprintTypeID: b, blueprintName: `T1 for ${productTypeID}`, maxProductionLimit: 10,
    activities: { manufacturing: { products: [{ typeID: 70_000 + definitions.length }] }, copying: { time: 60 },
      invention: { time: 60, materials: fields.map(typeID => ({ typeID, quantity })),
        products: [{ typeID: b + 1, quantity: 10, probability: 0.34 }] } } });
  definitions.push({ blueprintTypeID: b + 1, activities: { manufacturing: { products: [{ typeID: productTypeID }] } } });
}
for (const [typeID, fields] of Object.entries(MODULES)) recipe(Number(typeID), fields, 2);
for (const hull of HULLS) recipe(hull, [GALLENTE, LASER], 8);
recipe(AB100, [ROCKET, GRAVITON], 2);
recipe(AB10, [ELECTROMAGNETIC, ELECTRONIC], 2);
const index = invention.createInventionIndex({ definitions, isDatacore: typeID => catalog.datacores.some(row => row.typeID === typeID) });
const industry = createExoticIndustry({ getCatalog: () => catalog, getIndex: () => index, getEmployer: employers.getEmployer, goods });

const CALDARI = 500001, GURISTAS = 500010;
const caldari = employers.EMPLOYERS.find(row => row.factionID === CALDARI);
const guristas = employers.EMPLOYERS.find(row => row.factionID === GURISTAS);
const C_SOURCE = 60003760, C_WORK = 60000907, C_WORK2 = 60000880, G_SOURCE = 60012568, G_WORK2 = 60012571;
const factionOf = corporationID => Number(employers.getEmployer(corporationID)?.factionID) || 0;

function world({ used = {}, ceiling = () => 60, sourceDesign = () => true } = {}) {
  const rows = new Map();
  const read = id => {
    if (rows.has(id)) return structuredClone(rows.get(id));
    if (id.lastIndexOf("/") > 0) return null;
    const children = [...rows].filter(([k]) => k.startsWith(`${id}/`));
    return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), structuredClone(v)])) : null;
  };
  const stations = [
    { factionID: CALDARI, corporationID: caldari.corporationID, stationID: C_SOURCE, kind: "headquarters", systemID: 1 },
    { factionID: CALDARI, corporationID: caldari.corporationID, stationID: C_WORK, kind: "factory", systemID: 2 },
    { factionID: CALDARI, corporationID: caldari.corporationID, stationID: C_WORK2, kind: "factory", systemID: 3 },
    { factionID: GURISTAS, corporationID: guristas.corporationID, stationID: G_SOURCE, kind: "headquarters", systemID: 4 },
    { factionID: GURISTAS, corporationID: guristas.corporationID, stationID: G_WORK2, kind: "factory", systemID: 5 },
  ];
  const authorize = (employer, stationID) => stations.some(row => row.corporationID === employer.corporationID && row.stationID === stationID);
  const pool = createFactionResources({ read, write: (id, v) => { rows.set(id, structuredClone(v)); return true; },
    remove: id => { rows.delete(id); return true; }, flush: () => {}, authorize });
  const ledger = { factionResources: pool, factionAccess: { active: () => true, authorize, productionStations: () => stations } };
  const hulls = { [CALDARI]: new Map([[SKIFF, 72], [MACKINAW, 52], [HULK, 40]]), [GURISTAS]: new Map() };
  const usage = { state: "available", revision: 1,
    has: (factionID, typeID) => (used[factionID] || []).includes(Number(typeID)),
    assignedHulls: (factionID, typeID) => hulls[factionID]?.get(Number(typeID)) || 0,
    assignedFit: () => [{ typeID: DC2, quantity: 1 }], roster: () => 1000 };
  const state = { industryPilots: {
    c1: { pilotID: 1, authoritativeActorID: "c1", corporationID: caldari.corporationID, stationID: C_WORK, systemID: 2 },
    c2: { pilotID: 2, authoritativeActorID: "c2", corporationID: caldari.corporationID, stationID: C_WORK2, systemID: 3 },
    g1: { pilotID: 3, authoritativeActorID: "g1", corporationID: guristas.corporationID, stationID: G_SOURCE, systemID: 4 },
    g2: { pilotID: 4, authoritativeActorID: "g2", corporationID: guristas.corporationID, stationID: G_WORK2, systemID: 5 },
  }, industryBlueprints: {}, industryJobs: {}, replacementDemands: {} };
  const deps = { goods, industry, schedulable: () => true, factionOf,
    activeJobs: current => Object.values(current.industryJobs || {}).filter(job => ["queued", "reserving", "running"].includes(job.status)),
    producerCeiling: (station, good) => ceiling(station, good), sourceDesign };
  const researchBills = createResearchBills(deps);
  const planner = createResearchPlanner(deps);
  const credit = (factionID, stationID, items, token) => assert.equal(pool.credit({
    corporationID: factionID === CALDARI ? caldari.corporationID : guristas.corporationID, stationID, token, items }).success, true);
  let wall = 1_000_000, lots = [], tick = 0;
  const lastTokens = new Map();
  function run() {
    stage.run({ ledger, usage, nowMs: wall, catalog, index, goods, state, livingState: { flights: {} }, researchBills,
      employers: [caldari, guristas], reportFailure: (_s, _i, error) => { throw error; } });
    for (const factionID of [CALDARI, GURISTAS]) {
      const row = pool.readExoticSource(`${factionID}:datacore`);
      if (row?.lastToken && lastTokens.get(factionID) !== row.lastToken) {
        lastTokens.set(factionID, row.lastToken);
        lots.push({ factionID, stationID: row.stationID, items: row.lastItems, priority: row.lastPriorityUnits });
      }
    }
  }
  function online(minutes) {
    for (let minute = 0; minute < minutes; minute++) {
      wall += 60_000; pool.advanceUsageClock(wall);
      if (++tick % 5 === 0) run();
    }
  }
  pool.advanceUsageClock(wall); run();
  const generated = (factionID, typeID) => lots.filter(lot => lot.factionID === factionID)
    .flatMap(lot => lot.items).filter(item => typeID === undefined || item.typeID === typeID)
    .reduce((sum, item) => sum + item.quantity, 0);
  const types = factionID => new Set(lots.filter(lot => lot.factionID === factionID).flatMap(lot => lot.items.map(item => item.typeID)));
  return { pool, ledger, usage, state, researchBills, planner, credit, online, run, lots: () => lots, generated, types };
}

const CALDARI_USES = [SKIFF, MACKINAW, HULK, DC2, MSE2, MSM2, MLU2, AB100, AB10];
function caldariWorld(extra = {}) {
  const w = world({ used: { [CALDARI]: CALDARI_USES, [GURISTAS]: [DC2, MSM2] }, ...extra });
  // Every faction already holds spare exhumers (the 17 Oct world held 124+).
  w.credit(CALDARI, C_WORK2, [{ typeID: SKIFF, quantity: 72 }, { typeID: MACKINAW, quantity: 52 }], "spare-exhumers");
  // 100MN Afterburner II shelves are full at both workplaces (70% of 60 is 42).
  w.credit(CALDARI, C_WORK, [{ typeID: AB100, quantity: 50 }], "full-shelf-a");
  w.credit(CALDARI, C_WORK2, [{ typeID: AB100, quantity: 50 }], "full-shelf-b");
  // 10MN Afterburner II already has three usable copies.
  for (let n = 0; n < 3; n++) w.state.industryBlueprints[`ab10-${n}`] = { blueprintAssetID: `ab10-${n}`, original: false,
    corporationID: caldari.corporationID, productTypeID: AB10, blueprintTypeID: 90_000, runsRemaining: 5 };
  return w;
}

test("no unusable datacore type is generated: only the fields of bills the factories may start", () => {
  const w = caldariWorld();
  w.online(48 * 60);
  const allowed = new Set([NANITE, MOLECULAR, HYDRO, QUANTUM, MECHANICAL, LASER, GALLENTE, ROCKET, GRAVITON]);
  assert.ok(w.generated(CALDARI) > 0);
  for (const typeID of w.types(CALDARI)) assert.ok(allowed.has(typeID), `unusable core ${typeID} generated`);
  assert.ok(w.generated(CALDARI, GALLENTE) > 0, "premium spares still need invention ahead");
  assert.ok(w.generated(CALDARI, ROCKET) + w.generated(CALDARI, GRAVITON) > 0, "full shelves still need ready copies");
  assert.equal(w.generated(CALDARI, ELECTROMAGNETIC) + w.generated(CALDARI, ELECTRONIC), 0, "three copies need no attempt");
  const pirate = w.types(GURISTAS);
  assert.ok(!pirate.has(GALLENTE) && ![...pirate].some(typeID => !allowed.has(typeID)));
});

test("the four module bills complete one at a time for a faction holding the T1 copies", () => {
  const w = caldariWorld({ sourceDesign: () => false });
  for (const [typeID] of Object.entries(MODULES)) {
    w.state.industryBlueprints[`t1-${typeID}`] = { blueprintAssetID: `t1-${typeID}`, original: false, corporationID: caldari.corporationID,
      productTypeID: 1, blueprintTypeID: sourceBlueprint.get(Number(typeID)), runsRemaining: 10 };
  }
  const order = [];
  const complete = new Set();
  for (let hour = 0; hour < 16 && complete.size < 4; hour++) {
    w.online(60);
    const held = typeID => w.pool.available(CALDARI, typeID, C_SOURCE);
    // Count completed bills by using the source stock up in bill order, as a trip would.
    const left = new Map([NANITE, MOLECULAR, HYDRO, QUANTUM, MECHANICAL, LASER].map(typeID => [typeID, held(typeID)]));
    let partial = 0;
    for (const [typeID, fields] of Object.entries(MODULES)) {
      const enough = fields.every(field => left.get(field) >= 2);
      if (enough) { fields.forEach(field => left.set(field, left.get(field) - 2)); if (!complete.has(typeID)) { complete.add(typeID); order.push(Number(typeID)); } }
      else if (fields.some(field => left.get(field) > 0)) {
        partial += 1;
        fields.forEach(field => left.set(field, Math.max(0, left.get(field) - 2)));
      }
    }
    assert.ok(partial <= 1, `at most one bill is in progress (hour ${hour})`);
  }
  assert.equal(complete.size, 4, "Damage Control II, Medium Shield Extender II, Modulated Strip Miner II and Mining Laser Upgrade II");
  assert.equal(w.generated(CALDARI), 16, "exactly four complete four-core bills in 16 online hours");
  // Each completed bill is a trip the Manufacturer collection planner will take.
  const plans = w.planner.plans({ state: w.state, usage: w.usage, ledger: w.ledger });
  assert.ok(plans.some(plan => plan.factionID === CALDARI && MODULES[plan.productTypeID]), "a Caldari trip is planned for a module bill");
  // Without a T1 copy or the right to copy one, an attempt cannot start: no supply.
  const bare = caldariWorld({ sourceDesign: () => false });
  bare.online(12 * 60);
  assert.equal(bare.generated(CALDARI), 0, "no T1 source, no usable bill, no cores");
  assert.ok(bare.pool.readExoticSource(`${CALDARI}:datacore`).progress > 0, "untyped supply banks until a bill can use it");
});

test("a pending exhumer replacement comes first, then ordinary invention ahead resumes", () => {
  const w = caldariWorld();
  w.online(6 * 60);
  assert.equal(w.generated(CALDARI, GALLENTE), 0);
  const start = w.lots().length;
  w.state.replacementDemands.skiff = { demandID: "skiff", corporationID: caldari.corporationID, factionID: CALDARI,
    status: "pending", createdAtMs: 1, requirements: [{ typeID: SKIFF, quantity: 1 }], fulfilledQuantities: {} };
  w.online(16 * 60);
  const lots = w.lots().slice(start).filter(lot => lot.factionID === CALDARI);
  let gallente = 0, served = 0;
  for (const lot of lots) {
    if (gallente >= 8) break;
    served += 1;
    for (const item of lot.items) {
      assert.ok([GALLENTE, LASER].includes(item.typeID), "the waiting pilot's Skiff bill is filled before any other bill");
      if (item.typeID === GALLENTE) gallente += item.quantity;
    }
    assert.ok(lot.priority > 0, "served through the grounded-pilot lane");
  }
  assert.equal(gallente, 8);
  assert.ok(lots.length > served, "ordinary bills resume once the Skiff bill is covered");
  assert.ok(w.pool.available(CALDARI, GALLENTE, C_SOURCE) >= 8 && w.pool.available(CALDARI, LASER, C_SOURCE) >= 8);
  assert.equal(w.generated(CALDARI, GALLENTE), 8, "one Skiff attempt, not one per spare exhumer");
  assert.equal(w.generated(CALDARI, MACKINAW) + w.generated(CALDARI, HULK), 0);
  // The replacement is filled: ordinary invention ahead includes premium hulls.
  w.state.replacementDemands.skiff.status = "fulfilled";
  const issued = w.generated(CALDARI, GALLENTE);
  w.online(24 * 60);
  assert.ok(w.generated(CALDARI, GALLENTE) > issued, "exhumer copies are prepared ahead even with spare hulls");
});

test("source-staffed factions still research at home, including items whose source shelf is full", () => {
  const w = world({ used: { [GURISTAS]: [DC2, MSM2] } });
  // The source's own Damage Control II shelf is full; the second workplace's is
  // empty, but it is not fed by collection (owner, 8 Oct 2026: "Keep that").
  w.credit(GURISTAS, G_SOURCE, [{ typeID: DC2, quantity: 60 }], "full-source-shelf");
  w.online(24 * 60);
  assert.ok(w.generated(GURISTAS, NANITE) >= 2 && w.generated(GURISTAS, MOLECULAR) >= 2, "full-stock Damage Control II still gets ready copies");
  assert.ok(w.generated(GURISTAS, MECHANICAL) >= 2 && w.generated(GURISTAS, LASER) >= 2, "Modulated Strip Miner II at the source");
  assert.ok(w.lots().filter(lot => lot.factionID === GURISTAS).every(lot => lot.stationID === G_SOURCE));
  assert.deepEqual(w.planner.plans({ state: w.state, usage: w.usage, ledger: w.ledger }).filter(plan => plan.factionID === GURISTAS), [],
    "researchers already staff the source, so no core leaves it");
});

test("rate and cap follow the configured multiplier (pinned to 3 here): 24 a day for a reference faction, the 28-day cap still stops supply", () => {
  const w = caldariWorld();
  w.online(24 * 60);
  assert.equal(w.generated(CALDARI), policy.dailyRate("datacore", { pilots: 1000, datacoreMultiplier: 3 }));
  const row = w.pool.readExoticSource(`${CALDARI}:datacore`);
  assert.equal(row.lastRatePerDay, 24);
  assert.equal(row.lastCap, policy.laneCap("datacore", { pilots: 1000, lotFloor: 16, datacoreMultiplier: 3 }));
  assert.equal(row.lastCap, 672);
  const full = caldariWorld();
  full.credit(CALDARI, C_SOURCE, [{ typeID: LASER, quantity: 672 }], "cap-full");
  full.online(12 * 60);
  assert.equal(full.generated(CALDARI), 0);
  assert.equal(full.pool.readExoticSource(`${CALDARI}:datacore`).lastReason, "CAP_FULL");
});

test("a lane with no usable bill banks supply to the existing cap, counting stock already held", () => {
  const w = world({ used: { [CALDARI]: [SKIFF, MACKINAW, HULK] }, sourceDesign: () => false });
  w.credit(CALDARI, C_WORK2, [{ typeID: SKIFF, quantity: 5 }], "spares");
  w.credit(CALDARI, C_SOURCE, [{ typeID: LASER, quantity: 7 }], "old-core-stock");
  w.online(24 * 60);
  assert.equal(w.generated(CALDARI), 0);
  const row = w.pool.readExoticSource(`${CALDARI}:datacore`);
  assert.equal(row.lastReason, "BANKING");
  assert.ok(Math.abs(row.progress - 24) < 1e-8);
  w.online(30 * 24 * 60);
  const capped = w.pool.readExoticSource(`${CALDARI}:datacore`);
  assert.equal(capped.lastReason, "BANK_FULL");
  assert.equal(capped.progress, capped.lastCap - 7);
  assert.ok(capped.discarded > 0, "supply beyond stock plus bank cap is discarded");
  w.online(24 * 60);
  assert.equal(w.pool.readExoticSource(`${CALDARI}:datacore`).progress, capped.progress);
  assert.equal(w.generated(CALDARI), 0, "no arbitrary datacore fields are credited without a usable bill");
});

test("the eligible-bill review is built once per due review, never per faction, pulse or lane", () => {
  const w = caldariWorld();
  const reviews = () => w.researchBills.getWorkCounts().reviews;
  const start = reviews();
  w.online(4); // not yet five online minutes: no lane is due
  assert.equal(reviews(), start);
  w.online(1);
  assert.equal(reviews(), start + 1, "nine factions share one review per due pulse");
  const counts = w.researchBills.getWorkCounts();
  // Caldari's two workplaces and Guristas' source, each gated once.
  assert.equal(counts.workplaceGates, 3 * counts.reviews);
});

test("supply uses covered stock once and finishes the bill in progress before starting the next", () => {
  const bills = [
    { datacores: [{ typeID: 1, quantity: 2 }, { typeID: 2, quantity: 2 }], stations: [10], copies: 0 },
    { datacores: [{ typeID: 1, quantity: 2 }, { typeID: 3, quantity: 2 }], stations: [10], copies: 0 },
  ];
  // The shared field is not counted twice: bill 2 still needs its own two.
  assert.deepEqual(chooseBillSupply(4, { source: new Map([[1, 2], [2, 2]]), bills }),
    [{ typeID: 1, quantity: 2 }, { typeID: 3, quantity: 2 }]);
  // Unlimited units: three rounds (the three-copy ceiling), minus covered stock.
  assert.deepEqual(chooseBillSupply(Infinity, { source: new Map([[1, 2], [2, 2]]), bills }),
    [{ typeID: 1, quantity: 10 }, { typeID: 2, quantity: 4 }, { typeID: 3, quantity: 6 }]);
  // Partial workplace stock is not a trip; the source must hold the whole bill.
  assert.deepEqual(chooseBillSupply(1, { source: new Map([[1, 1]]), at: new Map([[10, new Map([[2, 2]])]]), bills }),
    [{ typeID: 1, quantity: 1 }]);
  // A bill already complete at its workplace is covered there.
  assert.deepEqual(chooseBillSupply(2, { at: new Map([[10, new Map([[1, 2], [2, 2]])]]), bills }), [{ typeID: 1, quantity: 2 }]);
  // A copy holder waits until every item without a copy has its first attempt.
  assert.deepEqual(chooseBillSupply(4, { bills: [{ ...bills[0], copies: 1 }, bills[1]] }),
    [{ typeID: 1, quantity: 2 }, { typeID: 3, quantity: 2 }]);
  // A grounded bill uses the stock first and receives no units here, so the
  // ordinary bill sharing its field needs its own two.
  assert.deepEqual(chooseBillSupply(4, { source: new Map([[1, 2], [2, 2]]), reserved: [bills[0]], bills: [bills[1]] }),
    [{ typeID: 1, quantity: 2 }, { typeID: 3, quantity: 2 }]);
});

test("equal-deficit bills retain catalogue order within later copy rounds", () => {
  const review = createResearchBills({ goods: [1, 2].map(typeID => ({ typeID, factionRecipe: { kind: "advanced" } })),
    schedulable: () => true, factionOf: () => 1,
    industry: { createBlueprintLookup: () => ({ factionCopies: (_corp, typeID) => typeID === 1 ? [{ runsRemaining: 1 }] : [] }),
      planInvention: ({ candidate }) => ({ ok: false, reason: "WAITING_FOR_DATACORES",
        recipe: { datacores: [{ typeID: 100 + candidate.good.typeID, quantity: 2 }] } }) },
  }).review({ state: { industryPilots: { worker: { corporationID: 10, stationID: 200 } }, industryBlueprints: {} },
    usage: { state: "available", revision: 1, has: () => true }, ledger: {
      factionAccess: { active: () => true, productionStations: () => [{ factionID: 1, stationID: 100, kind: "headquarters" }] },
      factionResources: { available: () => 0 },
    } });
  const supply = createDatacoreSupply({ view: () => review, pool: { available: () => 0 }, factionOf: () => 1 }).get(1, 100);
  assert.deepEqual(supply.choose(3), [{ typeID: 101, quantity: 1 }, { typeID: 102, quantity: 2 }],
    "item 2 gets its first bill, then catalogue-first item 1 gets the next unit toward its second");
});
