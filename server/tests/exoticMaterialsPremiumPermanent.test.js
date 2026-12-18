"use strict";
// b19 Fix 4 (LU Industry ruling, soak3 read 13, 4 Nov 2026): the 17 pirate
// hulls are permanent `materials` recipes (no finite copy), yet they stay
// premium hulls. The real scheduler must apply the owner's 4 Oct rule to them:
// at most 10% of a faction's pilots plus one fitted spare, replacements always.
// These rows drive industry.process with the real permanent Worm recipe and
// its NET in stock; they never call premiumGate() directly.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const exoticIndustry = require("../src/space/npc/ambientTraffic/livingExoticMaterials").industry;
const { createFactionPilotProductionUsage } = require("../src/_secondary/factionPilotProductionUsage");

const WORM = 17930, RIFTER = 587, LAUNCHER = 501;
const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010 && e.corporationName === "Guristas Production");

function permanentWormFixture({ premiumPilots }) {
  const recipe = industry.getRecipe(catalog.getGood(WORM), guristas.corporationID);
  assert.equal(recipe.permanentAccess, true, "the Worm is a permanent pirate recipe");
  assert.notEqual(recipe.finiteRuns, true, "no finite copy: the gate may not key on finiteness");
  assert.ok(exoticIndustry.premiumIDs().has(WORM), "the Worm is still a premium hull");
  const net = recipe.materials.find(m => /NET Resonator$/.test(m.typeName));
  assert.ok(net, "the Worm bill needs its faction NET");
  const fit = [{ typeID: WORM, quantity: 1 }, { typeID: LAUNCHER, quantity: 2 }];
  const usage = createFactionPilotProductionUsage({ getEmployer: employers.getEmployer,
    resolveFit: a => ({ shipTypeID: a.shipTypeID, items: a.shipTypeID === WORM ? fit : [{ typeID: a.shipTypeID, quantity: 1 }] }) });
  const actors = [];
  for (let n = 0; n < 100; n += 1) actors.push({ actorID: `g${n}`, corporationID: guristas.corporationID,
    factionID: guristas.factionID, doctrineID: n < premiumPilots ? "worm" : "rifter",
    shipTypeID: n < premiumPilots ? WORM : RIFTER });
  usage.replacePopulation(actors);
  // Pirate hulls are built only by their own faction at a nullsec station. A
  // shipyard multiplier of 3 makes an ungated stock line batch three Worms.
  const station = { stationID: catalog.STATIONS[0].stationID, systemID: catalog.STATIONS[0].systemID,
    corporationID: guristas.corporationID, factionID: guristas.factionID,
    raceID: 1, regionID: 10000015, hubTier: "local", security: -0.4, demand: {}, production: { [catalog.CATEGORY.SHIP]: 3 },
    seedBaseStock: false, factionResourceAccess: true, pilotProductionUsage: usage.snapshot() };
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Builder", career: "manufacturer",
    corporationID: guristas.corporationID, factionID: guristas.factionID, stationID: station.stationID, skills: {},
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true, manufacturingSlots: 3,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.nextIndustryPilotNumber = 10;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  // Enough minerals and NET for many Worms, so only the premium gate can stop a line.
  const stock = new Map(recipe.materials.map(m => [m.typeID, m.quantityPerRun * 50]));
  stock.set(LAUNCHER, 10);
  const deps = {
    getStockRow: (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID, quantity: stock.get(typeID) || 0, price: 1 }),
    adjustStock: async d => { stock.set(d.good.typeID, (stock.get(d.good.typeID) || 0) + d.deltaQuantity); return { success: true }; },
    addEvent: () => {}, stations: [station], allStations: [station], factionScoped: false,
  };
  const wormJobs = () => Object.values(state.industryJobs).filter(job => job.productTypeID === WORM);
  const deferred = () => Number(state.metrics.industryPremiumHullDeferred) || 0;
  return { state, deps, stock, station, net, wormJobs, deferred };
}

const NOW = 1_800_000_000_000;

test("Fix 4: a permanent Worm above the premium cap with no replacement starts no line", async () => {
  const f = permanentWormFixture({ premiumPilots: 14 });
  const before = f.deferred();
  await industry.process(f.state, new Map(), f.deps, NOW);
  assert.equal(f.wormJobs().length, 0, "no speculative Worm above the 10% cap, though NET is in stock");
  assert.equal(f.deferred(), before + 1, "the refused line counts once in industryPremiumHullDeferred");
});

test("Fix 4: below the cap with no spare held, the scheduler builds exactly one spare Worm", async () => {
  const f = permanentWormFixture({ premiumPilots: 5 });
  await industry.process(f.state, new Map(), f.deps, NOW);
  const jobs = f.wormJobs();
  assert.equal(jobs.length, 1, "one spare line");
  assert.equal(jobs[0].productQuantity, 1, "one hull, not a stock batch");
  assert.equal(jobs[0].premiumSpare, true, "the line is the faction's spare");
  assert.equal(f.stock.get(LAUNCHER), 10, "the fit is neither required nor reserved");
  await industry.process(f.state, new Map(), f.deps, NOW + 10 * 60_000);
  assert.equal(f.wormJobs().length, 1, "no second speculative Worm while the spare runs");
});

test("Fix 4: below the cap, a Worm already held as the spare stops the next stock line", async () => {
  const f = permanentWormFixture({ premiumPilots: 5 });
  f.stock.set(WORM, 1);
  const before = f.deferred();
  await industry.process(f.state, new Map(), f.deps, NOW);
  assert.equal(f.wormJobs().length, 0, "one spare per faction: a held Worm is that spare");
  assert.equal(f.deferred(), before + 1, "the refused line counts in industryPremiumHullDeferred");
});

test("Fix 4: above the cap a waiting replacement Worm is still built, one hull, not the spare", async () => {
  const f = permanentWormFixture({ premiumPilots: 14 });
  await industry.process(f.state, new Map(), f.deps, NOW);
  assert.equal(f.wormJobs().length, 0, "no speculative Worm above the cap");
  const replacement = { ...f.deps, priorityRequirements: [{ typeID: WORM, remainingQuantity: 1, requirementKind: "hull",
    demandKind: "replacement", stationID: f.station.stationID, corporationID: guristas.corporationID,
    preferredProducerStationID: f.station.stationID }] };
  await industry.process(f.state, new Map(), replacement, NOW + 10 * 60_000);
  const jobs = f.wormJobs();
  assert.equal(jobs.length, 1, "the lost pilot's Worm is rebuilt above the cap");
  assert.equal(jobs[0].productQuantity, 1);
  assert.notEqual(jobs[0].premiumSpare, true, "a replacement is not the spare");
});
