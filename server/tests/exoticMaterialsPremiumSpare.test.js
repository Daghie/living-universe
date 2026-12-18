"use strict";
// #262 owner decisions, 4 Oct 2026: premium hulls are at most 10% of a
// faction's pilots plus ONE full fitted spare ship (hull and full fit) per
// faction, and a faction above the cap keeps replacing its premium pilots'
// ships while the cap stops extra stock. No reference data needed.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const premium = require("../src/_secondary/exoticMaterials/premiumCap");
const { createExoticIndustry } = require("../src/_secondary/exoticMaterials/exoticIndustry");
const { createFactionPilotProductionUsage } = require("../src/_secondary/factionPilotProductionUsage");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");

const GILA = 17715, WORM = 17930, RATTLESNAKE = 17918;
const LAUNCHER = 501, SHIELD = 502, DRONE = 503;
const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
const angel = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500011);
const exoticIndustry = createExoticIndustry({ getCatalog: () => null, getIndex: () => null,
  getEmployer: employers.getEmployer, goods });
const ids = exoticIndustry.premiumIDs();

// The real usage index over synthetic pilots: each hull has one authored fit.
const FITS = {
  [GILA]: [{ typeID: GILA, quantity: 1 }, { typeID: LAUNCHER, quantity: 4 }, { typeID: SHIELD, quantity: 1 }, { typeID: DRONE, quantity: 2 }],
  [WORM]: [{ typeID: WORM, quantity: 1 }, { typeID: LAUNCHER, quantity: 2 }],
  [RATTLESNAKE]: [{ typeID: RATTLESNAKE, quantity: 1 }, { typeID: SHIELD, quantity: 3 }],
  1: [{ typeID: 1, quantity: 1 }],
};
function pilot(n, shipTypeID, extra = {}) {
  return { actorID: `a${n}`, corporationID: guristas.corporationID, factionID: guristas.factionID,
    profileID: `p${shipTypeID}`, doctrineID: `d${shipTypeID}`, shipTypeID, ...extra };
}
function usageFor(actors) {
  const usage = createFactionPilotProductionUsage({ getEmployer: employers.getEmployer,
    resolveFit: actor => ({ shipTypeID: actor.shipTypeID, items: FITS[actor.shipTypeID] || [] }) });
  usage.replacePopulation(actors);
  return usage;
}
// 100 pilots: `premiumCounts` premium hulls, the rest a non-premium hull.
function roster(premiumCounts) {
  const actors = [];
  for (const [typeID, count] of premiumCounts) for (let n = 0; n < count; n += 1) actors.push(pilot(actors.length, typeID));
  while (actors.length < 100) actors.push(pilot(actors.length, 1));
  return actors;
}
const stationOf = (usage, corporationID = guristas.corporationID) =>
  ({ stationID: 7, corporationID, pilotProductionUsage: usage.snapshot() });
const fullFit = typeID => new Map(FITS[typeID].filter(row => row.typeID !== typeID).map(row => [row.typeID, row.quantity]));

test("the usage index names the fit pilots fly in each assigned hull, primary fits included", () => {
  const usage = usageFor([pilot(1, GILA), pilot(2, GILA), pilot(3, WORM),
    pilot(4, 1, { primaryDoctrineID: `d${GILA}`, primaryProfileID: `p${GILA}`, primaryShipTypeID: GILA })]);
  const snapshot = usage.snapshot();
  assert.equal(snapshot.assignedHulls(guristas.factionID, GILA), 3, "a fallback pilot counts its saved primary");
  assert.deepEqual(snapshot.assignedFit(guristas.factionID, GILA), FITS[GILA]);
  assert.deepEqual(snapshot.assignedFit(guristas.factionID, RATTLESNAKE), []);
  usage.removeActor("a1"); usage.removeActor("a2"); usage.removeActor("a4");
  assert.deepEqual(usage.snapshot().assignedFit(guristas.factionID, GILA), [], "the last pilot takes its fit with it");
  assert.deepEqual(usage.snapshot().assignedFit(guristas.factionID, WORM), FITS[WORM]);
});

test("the spare is the most-flown premium hull, built independently of its fit, one per faction", () => {
  const usage = usageFor(roster([[GILA, 6], [WORM, 3], [RATTLESNAKE, 1]]));
  const measured = premium.measure(usage.snapshot(), guristas.factionID, ids);
  assert.deepEqual([measured.slots, measured.assigned, measured.cap, measured.spareAllowance], [100, 10, 10, 1]);
  assert.equal(measured.spareHullTypeID, GILA);
  assert.deepEqual(measured.spareFit, [{ typeID: LAUNCHER, quantity: 4 }, { typeID: SHIELD, quantity: 1 },
    { typeID: DRONE, quantity: 2 }], "the full fit, without the hull");
  const gate = (typeID, available, spares = 0) => exoticIndustry.premiumGate({ good: { typeID }, demandDriven: false,
    station: stationOf(usage) }, spares, t => available.get(t) || 0);
  // At the cap the one spare is still allowed, but only as a fully fitted Gila.
  const ok = gate(GILA, fullFit(GILA));
  assert.deepEqual([ok.allowed, ok.reason, ok.spare], [true, "PREMIUM_SPARE_SHIP", true]);
  assert.equal(gate(WORM, fullFit(WORM)).reason, "PREMIUM_SPARE_OTHER_HULL", "not a bare spare of every premium type");
  const short = fullFit(GILA); short.set(DRONE, 1);
  assert.equal(gate(GILA, short).allowed, true, "partial fit stock never gates a hull");
  assert.equal(gate(GILA, new Map()).allowed, true, "zero fit stock never gates a hull");
  assert.equal(exoticIndustry.premiumGate({ good: { typeID: GILA }, station: stationOf(usage) }, 0,
    () => { throw Error("fit stock must not be read"); }).allowed, true);
  // One spare per faction: any premium hull already held blocks the next.
  assert.equal(gate(GILA, fullFit(GILA), 1).reason, "PREMIUM_SPARE_HELD");
  assert.equal(gate(GILA, fullFit(GILA), () => 1).reason, "PREMIUM_SPARE_HELD", "a lazy count is read");
});

test("a faction whose premium pilots have no validated fit gets no spare", () => {
  const usage = usageFor(roster([[GILA, 2]]));
  const original = FITS[GILA];
  FITS[GILA] = [];
  try {
    const stale = usageFor(roster([[GILA, 2]]));
    const gate = exoticIndustry.premiumGate({ good: { typeID: GILA }, demandDriven: false, station: stationOf(stale) }, 0, () => 99);
    assert.equal(gate.reason, "PREMIUM_SPARE_FIT_UNKNOWN");
  } finally { FITS[GILA] = original; }
  assert.equal(exoticIndustry.premiumGate({ good: { typeID: GILA }, demandDriven: false, station: stationOf(usage) }, 0,
    t => fullFit(GILA).get(t) || 0).allowed, true);
});

test("owner decision 4: above the cap, replacements continue and only extra stock stops", () => {
  const usage = usageFor(roster([[GILA, 14], [WORM, 2]]));
  const measured = premium.measure(usage.snapshot(), guristas.factionID, ids);
  assert.deepEqual([measured.assigned, measured.cap, measured.over], [16, 10, 6]);
  let counted = 0;
  const spares = () => { counted += 1; return 5; };
  for (const typeID of [GILA, WORM]) {
    const replacement = exoticIndustry.premiumGate({ good: { typeID }, demandDriven: true, station: stationOf(usage) },
      spares, () => 0);
    assert.deepEqual([replacement.allowed, replacement.reason], [true, "REPLACES_ASSIGNED_PILOT"],
      "an over-cap faction still replaces a premium pilot's ship, with no fit or spare in stock");
  }
  assert.equal(counted, 0, "a replacement never pays for the spare count");
  const stock = exoticIndustry.premiumGate({ good: { typeID: GILA }, demandDriven: false, station: stationOf(usage) },
    0, t => fullFit(GILA).get(t) || 0);
  assert.deepEqual([stock.allowed, stock.reason], [false, "PREMIUM_CAP_REACHED"], "no spare above the cap");
  // Pilots keep their ships: measuring and gating never touch the roster.
  assert.equal(usage.snapshot().assignedHulls(guristas.factionID, GILA), 14);
});

test("spares are counted faction-wide: every station's inventory once, plus running spare lines", () => {
  const stations = [
    { stationID: 1, corporationID: guristas.corporationID },
    { stationID: 2, corporationID: guristas.corporationID },
    { stationID: 2, corporationID: guristas.corporationID }, // a duplicate view of one inventory
    { stationID: 3, corporationID: angel.corporationID },
  ];
  const stock = new Map([["1:" + WORM, 1], ["2:" + GILA, 2], ["3:" + GILA, 9], ["1:1", 50]]);
  const read = (station, typeID) => stock.get(`${station.stationID}:${typeID}`) || 0;
  const jobs = [
    { premiumSpare: true, corporationID: guristas.corporationID, productQuantity: 1 },
    { premiumSpare: false, corporationID: guristas.corporationID, productQuantity: 4 },
    { premiumSpare: true, corporationID: angel.corporationID, productQuantity: 1 },
  ];
  assert.equal(exoticIndustry.premiumSpares({ factionID: guristas.factionID, stations, read, jobs }), 1 + 2 + 1,
    "a Worm at one base and two Gilas at another are all spares; another faction's are not");
  assert.equal(exoticIndustry.premiumSpares({ factionID: angel.factionID, stations, read, jobs }), 9 + 1);
  assert.equal(exoticIndustry.premiumSpares({ factionID: 0, stations, read, jobs }), 0);
});

// The real scheduler, one faction factory. The empire T2 recipe needs refining
// reference data, so the faction recipe for Cerberus is stubbed with a
// minerals-only finite recipe; everything after it (candidate, gate, copy,
// job, reservation) is the production code.
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const recipes = require("../src/space/npc/ambientTraffic/factionProductionRecipes");
const CERBERUS = 11993, HAMMERHEAD = 2185, MORPHITE = 11399;
const caldari = employers.EMPLOYERS.find(e => e.factionID === 500001 && e.specialty === "industry");

function schedulerFixture(t, { premiumPilots = 10, fitStock = 5 } = {}) {
  const real = recipes.recipe;
  t.mock.method(recipes, "recipe", (good, ...rest) => Number(good?.typeID) === CERBERUS ? Object.freeze({
    blueprintTypeID: 11994, blueprintName: "Cerberus Blueprint Copy", productTypeID: CERBERUS, productTypeName: "Cerberus",
    productQuantityPerRun: 1, timePerRunSeconds: 600, maxProductionLimit: 10, permanentAccess: false, finiteRuns: true,
    materials: Object.freeze([Object.freeze({ typeID: MORPHITE, typeName: "Morphite", quantityPerRun: 100 })]),
  }) : real(good, ...rest));
  const fit = [{ typeID: CERBERUS, quantity: 1 }, { typeID: HAMMERHEAD, quantity: 5 }];
  const usage = createFactionPilotProductionUsage({ getEmployer: employers.getEmployer,
    resolveFit: a => ({ shipTypeID: a.shipTypeID, items: a.shipTypeID === CERBERUS ? fit : [{ typeID: a.shipTypeID, quantity: 1 }] }) });
  const actors = [];
  for (let n = 0; n < 100; n += 1) actors.push({ actorID: `c${n}`, corporationID: caldari.corporationID, factionID: 500001,
    doctrineID: n < premiumPilots ? "cerberus" : "caracal", shipTypeID: n < premiumPilots ? CERBERUS : 621 });
  usage.replacePopulation(actors);
  // A catalogued station id, so input reservation can resolve its custody address.
  const station = { stationID: catalog.STATIONS[0].stationID, systemID: catalog.STATIONS[0].systemID,
    corporationID: caldari.corporationID, factionID: 500001,
    raceID: 1, regionID: 10000002, hubTier: "local", security: 0.9, demand: {}, production: { [catalog.CATEGORY.SHIP]: 1 },
    seedBaseStock: false, factionResourceAccess: true, pilotProductionUsage: usage.snapshot() };
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Builder", career: "manufacturer",
    corporationID: caldari.corporationID, factionID: 500001, stationID: station.stationID, skills: {},
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true, manufacturingSlots: 3,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.nextIndustryPilotNumber = 10;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const copy = industry._testing.createBlueprintAsset(state, { corporationID: caldari.corporationID, stationID: station.stationID,
    blueprintTypeID: 11994, productTypeID: CERBERUS, productTypeName: "Cerberus", original: false,
    materialEfficiency: 2, timeEfficiency: 4, runsRemaining: 5 }, 1);
  const stock = new Map([[MORPHITE, 1_000_000], [HAMMERHEAD, fitStock]]);
  const deps = {
    getStockRow: (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID, quantity: stock.get(typeID) || 0, price: 1 }),
    adjustStock: async d => { stock.set(d.good.typeID, (stock.get(d.good.typeID) || 0) + d.deltaQuantity); return { success: true }; },
    addEvent: () => {}, stations: [station], allStations: [station], factionScoped: false,
  };
  const cerberusJobs = () => Object.values(state.industryJobs).filter(job => job.productTypeID === CERBERUS);
  return { state, deps, stock, copy, cerberusJobs };
}

test("the scheduler builds one fully fitted spare Cerberus for a faction at its cap, then stops", async t => {
  const f = schedulerFixture(t);
  await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000);
  const jobs = f.cerberusJobs();
  assert.equal(jobs.length, 1, "one spare hull line");
  assert.equal(jobs[0].premiumSpare, true);
  assert.equal(jobs[0].productQuantity, 1);
  assert.equal(f.copy.runsRemaining, 4, "the spare draws one run from the faction's finite copy");
  assert.equal(f.stock.get(HAMMERHEAD), 5, "the fit stays in stock beside the spare; nothing consumes it");
  // Later pulses: the spare is in production, so no second premium hull starts.
  const deferredBefore = f.state.metrics.industryPremiumHullDeferred || 0;
  await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000 + 10 * 60_000);
  assert.equal(f.cerberusJobs().length, 1);
  assert.ok((f.state.metrics.industryPremiumHullDeferred || 0) > deferredBefore, "the extra line is deferred");
});

test("the scheduler builds a premium hull with no fit stock and reserves only its manufacturing bill", async t => {
  const f = schedulerFixture(t, { fitStock: 0 });
  await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000);
  assert.equal(f.cerberusJobs().length, 1);
  assert.equal(f.cerberusJobs()[0].status, "running");
  assert.equal(f.cerberusJobs()[0].premiumSpare, true);
  assert.equal(f.copy.runsRemaining, 4);
  assert.equal(f.cerberusJobs()[0].inputs.find(input => input.typeID === MORPHITE).quantity, 98);
  assert.equal(f.stock.get(MORPHITE), 999_902, "ME 2 reduces the 100-Morphite bill to exactly 98 consumed");
  assert.equal(f.stock.get(HAMMERHEAD), 0, "fit modules are neither granted nor reserved");
});

test("an over-cap faction still replaces a premium pilot's ship but builds no spare", async t => {
  const f = schedulerFixture(t, { premiumPilots: 14 });
  await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000);
  assert.equal(f.cerberusJobs().length, 0, "no speculative spare above the cap");
  const replacement = { ...f.deps, priorityRequirements: [{ typeID: CERBERUS, remainingQuantity: 1, requirementKind: "hull",
    demandKind: "replacement", stationID: f.deps.stations[0].stationID, corporationID: caldari.corporationID,
    preferredProducerStationID: f.deps.stations[0].stationID }] };
  await industry.process(f.state, new Map(), replacement, 1_800_000_000_000 + 10 * 60_000);
  const jobs = f.cerberusJobs();
  assert.equal(jobs.length, 1, "the lost pilot's Cerberus is rebuilt");
  assert.notEqual(jobs[0].premiumSpare, true, "a replacement is not the spare");
  assert.equal(f.stock.get(HAMMERHEAD), 5, "a replacement needs no spare fit in stock");
});
