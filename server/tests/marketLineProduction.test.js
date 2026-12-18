"use strict";

// Lane A (markets, owner order 7 Dec 2026, item 2): the faction industry market line builds T1 ammo, modules and
// drones for the market on LEFTOVER factory slots. Owner Q4 order (ammo, modules, drones first), Q6 (surplus only),
// owner 24 Nov/7 Dec order lifts the #296 own-use rule for THIS lane only. The switch lives behind
// livingEconomyMarketProductionEnabled, default OFF until the coordinator flips it after the owner's proof run.
// Rows: OFF = the b30 planner; ON = a market job from materials already at the factory; own needs and player
// build-to-order always win the slot; at most a quarter of the faction's build slots; war-basket goods rank first;
// the lane D sell-point seam decides where the good is sold. No reference data needed.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createBuildToOrder } = require("../src/_secondary/factionMarkets/buildToOrder");
const sellPoints = require("../src/_secondary/factionMarkets/sellPoints");
const gates = require("../src/config/subsystemGates");
const schema = require("../src/config/schema/xeve.js");

const ARBALEST = 16519;    // 'Arbalest' Cruise Launcher I: permanent fabrication recipe, 1 per run, 5 per batch
const SMARTBOMB = 9678;    // 'Vehemence' Compact Large EMP Smartbomb
const ANTIMATTER = 197;    // Depleted Uranium L: 100 per run
const MINERALS = [34, 35, 36, 37, 38, 39, 40];
const NOW = 1_800_000_000_000;
const empire = employers.EMPLOYERS.find(row => !row.pirate);
const station = { ...catalog.STATIONS[0], corporationID: empire.corporationID, factionID: empire.factionID,
  hubTier: "local", demand: {}, production: { combat_module: 1, ammo: 1, drone: 1 }, seedBaseStock: false,
  factionResourceAccess: true };
const PLAYER = 90000001;

const bid = (extra = {}) => ({ orderId: "7001", ownerId: PLAYER, walletOwnerId: PLAYER, isCorp: false,
  escrowType: "buy", typeId: ARBALEST, stationId: station.stationID, price: 20_000, remainingQuantity: 2, ...extra });

function fixture({ bids = [], stock = MINERALS.map(id => [id, 1_000_000]), slots = 2, replacement = null,
  marketLine = true, warGoods = null, skills = null } = {}) {
  const stockMap = new Map(stock);
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  // The real factionBuildSlots sums manufacturingSlots(pilot) = 1 + MASS_PRODUCTION + ADVANCED_MASS_PRODUCTION
  // over the faction's manufacturers (livingEconomyIndustrialWorkforce.js:145, 891-906), so the pilot's SKILLS
  // are what the quarter-cap reads; a `manufacturingSlots` field alone is dead. Derive the skills from `slots`
  // (RV 20261209 F2: the old fixture gave every pilot 1 slot and the 4-slot cap row could not bite).
  const pilotSkills = skills || { 3387: Math.max(0, Math.min(5, slots - 1)) };
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Builder", career: "manufacturer",
    corporationID: empire.corporationID, factionID: empire.factionID, stationID: station.stationID, skills: pilotSkills,
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    scienceSlots: 1, manufacturingSlots: slots,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.nextIndustryPilotNumber = 10;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const getStockRow = (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID,
    quantity: stockMap.has(typeID) ? stockMap.get(typeID) : 1_000_000, price: 1 });
  const escrow = new Map(bids.map(row => [row.orderId, row]));
  const orders = bids.length ? createBuildToOrder({ root: state, nowMs: NOW, dailyLimit: 3, marginPercent: 15,
    factionIDs: [empire.factionID], employerOf: employers.getEmployer,
    stationOf: id => (Number(id) === station.stationID ? station : null),
    eligible: (s, typeID) => industry.isCustomerEligible(s, typeID),
    listBids: () => [...escrow.values()], getBid: id => escrow.get(String(id)) || null }) : null;
  const deps = {
    getStockRow,
    adjustStock: async d => { stockMap.set(d.good.typeID, (stockMap.get(d.good.typeID) || 0) + d.deltaQuantity); return { success: true }; },
    addEvent: () => {}, stations: [station], allStations: [station], factionScoped: false,
    priorityRequirements: replacement ? [{ typeID: replacement, remainingQuantity: 1, requirementKind: "fitting",
      demandKind: "replacement", stationID: station.stationID, corporationID: empire.corporationID,
      preferredProducerStationID: station.stationID }] : [],
    ...(orders ? { customerOrders: { requirements: orders.intake, pays: orders.pays, unitCost: orders.unitCost,
      accept: orders.accept, refuse: orders.refuse } } : {}),
    ...(marketLine ? { marketLine: { warGoods: warGoods || undefined } } : {}),
  };
  const jobs = typeID => Object.values(state.industryJobs).filter(job => Number(job.productTypeID) === typeID);
  const marketJobs = () => Object.values(state.industryJobs).filter(job => job.marketLine === true);
  const customerJobs = () => Object.values(state.industryJobs).filter(job => job.customerOrderID);
  return { state, stockMap, jobs, marketJobs, customerJobs, run: (nowMs = NOW) => industry.process(state, new Map(), deps, nowMs) };
}

test("switches: the three lane-A keys ship OFF in the schema and the gates agree; a switch ON is still bounded by its chain", () => {
  const fresh = Object.fromEntries(schema.map(entry => [entry.key, entry.defaultValue]));
  // The two surplus kinds ship ON since the lane A flip (owner order 50; pin in b33MarketSwitchesOn); the production line stays OFF.
  for (const key of ["livingEconomyMarketGasSurplusEnabled", "livingEconomyMarketPiSalvageSurplusEnabled"]) {
    assert.equal(fresh[key], true, key + " schema default");
  }
  assert.equal(fresh.livingEconomyMarketProductionEnabled, false, "livingEconomyMarketProductionEnabled schema default");
  assert.equal(gates.isEnabled("livingEconomy.marketProduction", {}), false);
  assert.equal(gates.isEnabled("livingEconomy.marketProduction", { livingEconomyMarketProductionEnabled: true }), true);
  // C3 (final review 9 Dec): the market line's output sells through the finished-surplus rule, so the switch needs
  // faction surplus sales - ON with that off built goods nothing could sell (schema text: "Requires station trading").
  const productionOnly = { livingEconomyStationTradingEnabled: true, livingEconomyFactionSurplusSalesEnabled: false,
    livingEconomyMarketProductionEnabled: true };
  assert.equal(gates.isEnabled("livingEconomy.marketProduction", productionOnly), false,
    "needs faction surplus sales for its output");
  // The surplus kinds sit under surplus selling (an absent parent key resolves to its schema default, which is on).
  const gasOn = { livingEconomyStationTradingEnabled: true, livingEconomyFactionSurplusSalesEnabled: false,
    livingEconomyMarketGasSurplusEnabled: true };
  assert.equal(gates.isEnabled("livingEconomy.marketGasSurplus", gasOn), false, "needs its parent chain");
  const full = { livingEconomyStationTradingEnabled: true, livingEconomyFactionSurplusSalesEnabled: true,
    livingEconomyMarketGasSurplusEnabled: true };
  assert.equal(gates.isEnabled("livingEconomy.marketGasSurplus", full), true);
});

test("OFF: with no marketLine dependency the planner builds nothing for a full shelf (the b30 #296 rule stands)", async () => {
  const f = fixture({ marketLine: false });
  await f.run();
  assert.equal(Object.keys(f.state.industryJobs).length, 0, "no own need, no job");
  assert.equal(f.marketJobs().length, 0);
});

test("ON: a leftover slot builds one market batch of a war-basket good, from materials already at the factory", async () => {
  const f = fixture({ warGoods: () => new Set([ARBALEST]) });
  await f.run();
  const built = f.jobs(ARBALEST);
  assert.equal(built.length, 1, "one market job for the top-ranked good");
  assert.equal(built[0].marketLine, true, "tagged so the quarter cap can count it");
  assert.equal(built[0].activity, "manufacturing");
  assert.equal(built[0].productQuantity, 5, "one production batch (productionBatch 5)");
  assert.deepEqual(Object.keys(f.state.stockInputWatch || {}), [], "never asks for inputs: it uses what is there");
});

test("ON: the faction's own replacement demand takes the only slot; the market line stays out", async () => {
  const f = fixture({ slots: 1, replacement: ARBALEST, warGoods: () => new Set([ANTIMATTER]),
    stock: [...MINERALS.map(id => [id, 1_000_000]), [ARBALEST, 0]] });
  await f.run();
  const own = f.jobs(ARBALEST);
  assert.equal(own.length, 1, "own replacement built");
  assert.equal(own[0].marketLine, undefined, "not a market line");
  assert.equal(f.marketJobs().length, 0, "leftover slots only");
});

test("ON: a player build-to-order line keeps the last slot; the market line gets none", async () => {
  const f = fixture({ bids: [bid()], slots: 1, warGoods: () => new Set([ANTIMATTER]) });
  await f.run();
  assert.equal(f.customerJobs().length, 1, "the customer line is served first");
  assert.equal(f.marketJobs().length, 0, "#595's last slot is not taken by a market line");
});

test("ON: the market line holds at most a quarter of the faction's build slots (4 slots -> 1 line)", async () => {
  // Four REAL build slots (MASS_PRODUCTION 3) -> floor(4 x 0.25) = 1 market line; the second candidate is
  // counted held. Without the cap both would install (the pulse allows 4 starts) - the row bites the share.
  const f = fixture({ slots: 4, warGoods: () => new Set([ARBALEST, SMARTBOMB]) });
  await f.run();
  assert.equal(f.marketJobs().length, 1, "one quarter-share line");
  assert.ok(Number(f.state.metrics.industryMarketLineHeldByFactionCap) >= 1, "the second candidate is counted held");
  assert.equal(Number(f.state.metrics.industryMarketLineStarts), 1);
});

test("ON: an 8-slot faction gets at most two market lines (floor(8 x 0.25))", async () => {
  // MASS_PRODUCTION 4 + ADVANCED_MASS_PRODUCTION 3 = 8 build slots; three eligible goods -> cap 2.
  const f = fixture({ slots: 8, skills: { 3387: 4, 24625: 3 },
    warGoods: () => new Set([ARBALEST, SMARTBOMB, ANTIMATTER]) });
  await f.run();
  assert.equal(f.marketJobs().length, 2, "two quarter-share lines");
  assert.ok(Number(f.state.metrics.industryMarketLineHeldByFactionCap) >= 1, "the third candidate is counted held");
  assert.equal(Number(f.state.metrics.industryMarketLineStarts), 2);
});

test("rank: war-basket goods come before a higher-demand ordinary good, orders are deterministic", () => {
  const stationDemand = { ...station, demand: { combat_module: 3, drone: 3, ammo: 3 } };
  const war = new Set([ARBALEST]);
  const ranked = industry._testing.rankMarketLineGoods(stationDemand, war);
  assert.equal(Number(ranked[0].typeID), ARBALEST, "the war good is first");
  const again = industry._testing.rankMarketLineGoods(stationDemand, war).map(good => Number(good.typeID));
  assert.deepEqual(ranked.map(good => Number(good.typeID)), again, "same order on the next pulse");
  // No war basket: the same call is still deterministic.
  assert.deepEqual(industry._testing.rankMarketLineGoods(stationDemand, null).map(good => Number(good.typeID)),
    industry._testing.rankMarketLineGoods(stationDemand, new Set()).map(good => Number(good.typeID)));
});

test("sell point: lane D's frozen seam is off in the shipped defaults and answers the caller's station", () => {
  // The market line calls sellPoints.sellStationFor(factionID, good, { state, config, stationID, regionID }) and
  // builds only when the answer is that station. Off (default) and for every empire the answer is the fallback,
  // so this SHA's behaviour is unchanged; lane D owns the on-path (its own marketSellPoints.test.js covers it).
  const answer = sellPoints.sellStationFor(empire.factionID, { typeID: ARBALEST },
    { state: {}, config: {}, stationID: station.stationID, regionID: station.regionID });
  assert.equal(Number(answer), Number(station.stationID));
  assert.equal(gates.isEnabled("livingEconomy.marketSellPoints", {}), false, "the lane D switch ships off");
});
