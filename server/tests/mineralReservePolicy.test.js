"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { buildPolicy, stationView, saleable, FACTIONS } = require("../src/_secondary/mineralReservePolicy");
const { MINERALS } = require("../src/_secondary/mineralReserveConfig");
const { planMining, minerForStation } = require("../src/_secondary/mineralReserveMining");
const resourcePolicy = require("../src/services/mining/lowsecResourcePolicy");

function fixture() {
  const stations = FACTIONS.map((factionID, i) => ({ factionID, corporationID: 1000 + i, stationID: 6000 + i,
    systemID: 3000 + i, name: "Base " + i, factionResourceAccess: true }));
  const actors = {}, flights = {};
  for (const base of stations) {
    for (let i = 0; i < 24; i++) actors[`${base.factionID}:${i}`] = { actorID: `${base.factionID}:${i}`,
      corporationID: base.corporationID, homeStationID: base.stationID, shipTypeID: 200,
      role: i < 4 ? "miner" : i < 6 ? "escort" : i === 6 ? "manufacturer" : "hauler" };
    flights[base.factionID] = { flightID: String(base.factionID), family: "miner", homeCorporationID: base.corporationID,
      homeStationID: base.stationID, actorIDs: Array.from({ length: 4 }, (_, i) => `${base.factionID}:${i}`) };
  }
  const goods = new Map(MINERALS.map(m => [m.typeID, { ...m, category: "mineral", targetQuantity: 0 }]));
  for (const [typeID, name] of [[1230, "Veldspar"], [17470, "Veldspar II"], [11396, "Mercoxit"]]) goods.set(typeID, { typeID, name, category: "ore", volume: 1, priceAnchor: 1 });
  const deps = { stations, livingState: { actors, flights }, balances: [],
    catalog: { CATEGORY: { ORE: "ore" }, getGood: id => goods.get(id) },
    employer: id => stations.find(row => row.corporationID === id),
    usage: { clock: { onlineMs: 86_400_000 }, rows: [], bootstrap: { revision: 1 } },
    family: resourcePolicy.familyForTypeID, receipt: () => null,
    portion: id => ({ portionSize: 100, efficiency: 0.5, perPortion: new Map(id === 11396 ? [[11399, 140]] : [[34, id === 17470 ? 210 : 200], [35, 100]]) }),
    fit: actor => ({ shipTypeID: actor.shipTypeID, items: [{ typeID: 200, quantity: 1 }, { typeID: 201, quantity: 2 }] }),
    recipe: typeID => ({ productQuantityPerRun: 1, materials: [{ typeID: 34, quantityPerRun: typeID === 200 ? 100 : 10 }] }),
  };
  return { deps, stations, goods };
}

test("all nine factions retain their own exact refined floors, three online days and 24 full fits", () => {
  const { deps } = fixture();
  deps.usage.rows.push({ factionID: 500001, stationID: 6000, typeID: 34, buckets: { 0: { used: 100, refined: 200 } } });
  const original = structuredClone(deps.balances), policy = buildPolicy({}, deps, 1234);
  assert.equal(policy.factions.length, 9);
  for (const faction of policy.factions) {
    assert.deepEqual(faction.minerals.map(m => m.strategic), MINERALS.map(m => m.floor));
    assert.equal(faction.burst.fits, 24);
    assert.equal(faction.burst.escortActorIDs.length, 2);
    assert.deepEqual(faction.burst.blockers, []);
    assert.equal(faction.bases[0].reserveOnly, false, "production base identity survives a JSON checkpoint");
    assert.equal(faction.minerals[0].working, 24 * 120 + (faction.factionID === 500001 ? 300 : 0));
    assert.equal(faction.minerals[0].sellFloor, 500_000_000, "working overlaps strategic");
    assert.equal(faction.minerals[0].ready, 0, "targets never grant fresh stock");
  }
  assert.deepEqual(deps.balances, original);
});

test("mineral vectors pool grades, preserve portion remainders and count pending custody only once", () => {
  const { deps } = fixture();
  deps.balances.push(...[1230, 17470].map(typeID => ({ factionID: 500001, stationID: 6000, typeID, available: 250 })));
  deps.balances.push({ factionID: 500001, stationID: 9999, typeID: 34, available: 1_000_000 });
  const state = { reprocessingRuns: { a: { status: "pending", corporationID: 1000, stationID: 6000,
    oreTypeID: 1230, oreUnits: 100, outputs: [{ typeID: 34, quantity: 200 }] } } };
  const faction = buildPolicy(state, deps, 1).factions[0];
  assert.equal(faction.minerals[0].ready, 0, "foreign berths cannot become strategic stock");
  assert.equal(faction.minerals[0].orePotential, 620);
  assert.equal(faction.minerals[0].promised, 200);
  require("../src/_secondary/refineryIdentity").hold(state.reprocessingRuns.a, new Set([34]));
  assert.equal(buildPolicy(state, deps, 1).factions[0].minerals[0].promised, 0, "a held mineral is not promised");
  assert.equal(faction.families.length, 1);
  assert.deepEqual(faction.families[0].grades.map(row => row.remainder), [50, 50]);
});

test("moon grades share one family vector and material targets use consumption plus actual fits", () => {
  const { deps, goods, stations } = fixture();
  const ores = require("../src/_secondary/moonBeltPolicy").ORES.filter(row => row.family === "Zeolites");
  for (const ore of ores) {
    goods.set(ore.typeID, { ...ore, category: "ore", targetQuantity: 0 });
    deps.balances.push({ factionID: 500001, stationID: stations[0].stationID, typeID: ore.typeID, available: 250 });
  }
  goods.set(16634, { typeID: 16634, name: "Atmospheric Gases", category: "material", targetQuantity: 0 });
  const ordinaryPortion = deps.portion, ordinaryRecipe = deps.recipe;
  deps.portion = id => {
    const ore = ores.find(row => row.typeID === id);
    return ore ? { portionSize: 100, efficiency: 0.5, perPortion: new Map([[16634, [100, 110, 115][ore.grade]], [35, 2]]) }
      : ordinaryPortion(id);
  };
  deps.recipe = (id, corporationID) => ({ ...ordinaryRecipe(id, corporationID), materials: [
    ...ordinaryRecipe(id, corporationID).materials, { typeID: 16634, quantityPerRun: 10 }] });
  deps.usage.rows.push({ factionID: 500001, stationID: stations[0].stationID, typeID: 16634,
    buckets: { 0: { used: 100, refined: 0 } } });
  const faction = buildPolicy({}, deps, 1).factions[0];
  assert.equal(faction.families.length, 1);
  assert.equal(faction.families[0].family, "Zeolites");
  assert.deepEqual(faction.families[0].grades.map(row => row.remainder), [50, 50, 50]);
  assert.equal(faction.families[0].outputs.find(row => row.typeID === 16634).quantity, 650);
  assert.equal(faction.minerals.find(row => row.typeID === 35).orePotential, 12, "the co-product covers its own gap once");
  const material = faction.materials.find(row => row.typeID === 16634);
  assert.equal(material.working, 300 + 24 * 30, "three days of use plus one real 24-fit recovery bill");
  assert.equal(material.shortfall, 370);
  assert.ok(ores.every(ore => faction.bases[0].working[ore.typeID] === undefined), "no independent grade shelves");
});

test("one mineral can be sold independently and strategic placement follows measured factory use", () => {
  const { deps, stations } = fixture();
  deps.stations.push({ ...stations[0], stationID: 6100 });
  deps.usage.rows.push(...[[6000, 300], [6100, 100]].map(([stationID, used]) => ({ factionID: 500001, stationID, typeID: 34, buckets: { 0: { used, refined: 0 } } })));
  const policy = buildPolicy({}, deps, 1), mineral = policy.factions[0].minerals[0];
  assert.deepEqual(mineral.bases.map(base => base.strategic), [375_000_000, 125_000_000]);
  assert.equal(saleable(policy, 500001, 34, 500_000_123), 123);
  assert.equal(saleable(policy, 500001, 35, 0), 0);
  assert.equal(mineral.growth, "no-positive-growth");
  assert.equal(mineral.daysToStrategic, null, "no invented ETA at zero/negative growth");
  const view = stationView(stations[0], policy);
  assert.equal(view.mineralReserveTargets[34], 3780, "three days of actual use plus its burst is the buying target");
  assert.equal(view.mineralReservePlacementTargets[34], 375_000_000, "strategic placement stays separate");
  assert.equal(stations[0].mineralReserveTargets, undefined);
});
test("fit and recipe exceptions isolate the affected burst and leave the other factions available", () => {
  const { deps } = fixture(), fit = deps.fit, recipe = deps.recipe;
  deps.fit = actor => { if (actor.actorID === "500001:0") throw Error("fit unavailable"); return fit(actor); };
  deps.recipe = (typeID, corporationID) => { if (corporationID === 1000 && typeID === 201) throw Error("recipe unavailable"); return recipe(typeID); };
  const policy = buildPolicy({}, deps, 1);
  assert.ok(policy.factions[0].burst.blockers.includes("FIT_UNAVAILABLE:500001:0"));
  assert.ok(policy.factions[0].burst.blockers.includes("RECIPE_UNAVAILABLE:201"));
  assert.ok(policy.factions.slice(1).every(f => f.burst.blockers.length === 0));
});
test("bases without Manufacturers have bootstrap shelves and no duplicated manufacturing burst", () => {
  const { deps, stations } = fixture();
  deps.stations.push({ ...stations[0], stationID: 6100 });
  const faction = buildPolicy({}, deps, 1).factions[0];
  assert.equal(faction.bases[0].working[34], 2880);
  assert.equal(faction.bases[1].working[34], 0);
  assert.equal(faction.minerals[0].working, 2880, "a non-building base cannot add another 24-fit bill");
});

test("queries do no source work and one capture costs only 24 fits per faction", () => {
  const { deps, stations } = fixture();
  for (let i = 0; i < 5500; i++) deps.livingState.actors[`extra:${i}`] = { actorID: `extra:${i}`, corporationID: 1000, role: "hauler", shipTypeID: 200 };
  const policy = buildPolicy({}, deps, 1), before = structuredClone(policy.work);
  assert.equal(policy.work.actorRows, 5716);
  assert.equal(policy.work.fitsCosted, 216);
  assert.equal(policy.work.recipeLookups, 432);
  for (let i = 0; i < 1000; i++) {
    stationView(stations[0], policy); saleable(policy, 500001, 34, 600_000_000); minerForStation(policy, stations[0]);
  }
  assert.deepEqual(policy.work, before);
});

test("factory custody and real incoming ore remain separate from ready stock", () => {
  const { deps } = fixture();
  const state = { jobs: {
    cargo: { factionLogistics: true, status: "in_transit", factionID: 500001, destinationStationID: 6000, typeID: 1230, quantity: 250 },
    intent: { factionLogistics: true, status: "reserving", factionID: 500001, destinationStationID: 6000, typeID: 1230, quantity: 250 },
  }, industryJobs: { job: { corporationID: 1000, status: "running", inputs: [{ typeID: 34, quantity: 30 }], reservedInputTypeIDs: [34] } } };
  const mineral = buildPolicy(state, deps, 1).factions[0].minerals[0];
  assert.equal(mineral.ready, 0); assert.equal(mineral.inUse, 30);
  assert.equal(mineral.inbound, 400, "only real dispatched cargo covers a future gap, at receiving yield");
});

test("Morphite is legally minable by all nine and requests are cargo-sized through actual miners", () => {
  const { deps, goods } = fixture(), policy = buildPolicy({}, deps, 1);
  const result = planMining(policy, {}, { ores: [...goods.values()].filter(g => g.category === "ore"), station: id => deps.stations.find(row => row.stationID === id), portion: deps.portion });
  assert.equal(result.shortages.filter(row => row.oreTypeID === 11396).length, 9);
  assert.ok(result.shortages.every(row => row.shortage <= 6000));
  assert.ok(resourcePolicy.enrichmentPlan("corridor").candidates.some(row => row.typeID === 11396));
  assert.equal(resourcePolicy.isTypeAllowedInBand(11396, "highsec"), false);
  policy.factions[8].miners[0].corporationID = 1000157;
  const owner = minerForStation(policy, { factionID: 500020, corporationID: 1000135 });
  assert.equal(owner.corporationID, 1000157, "Serpentis Corporation requests Inquest miners");
  policy.factions[8].miners = [];
  assert.equal(minerForStation(policy, { factionID: 500020, corporationID: 1000135 }), null);
});

// Draft (owner decides): with livingEconomyEmpireDeepOresEnabled on, an empire's Megacyte order
// takes the cheapest legal ore per Megacyte, which is Arkonor; off, it stays on Spodumain.
test("empire deep ores: the reserve planner picks Arkonor for empire Megacyte only when the switch is on", (t) => {
  const config = require("../src/config");
  const before = config.livingEconomyEmpireDeepOresEnabled;
  t.after(() => { config.livingEconomyEmpireDeepOresEnabled = before; });
  const { deps, goods } = fixture(), policy = buildPolicy({}, deps, 1);
  goods.set(19, { typeID: 19, name: "Spodumain", category: "ore", volume: 16, priceAnchor: 10 });
  goods.set(22, { typeID: 22, name: "Arkonor", category: "ore", volume: 16, priceAnchor: 5 });
  const portion = id => (id === 19 ? { portionSize: 100, efficiency: 0.5, perPortion: new Map([[40, 10]]) }
    : id === 22 ? { portionSize: 100, efficiency: 0.5, perPortion: new Map([[40, 40]]) } : deps.portion(id));
  const megacyteOre = (factionID) => {
    const result = planMining(policy, {}, { ores: [...goods.values()].filter(g => g.category === "ore"),
      station: id => deps.stations.find(row => row.stationID === id), portion });
    return result.shortages.find(row => row.factionID === factionID && row.mineralTypeID === 40)?.oreTypeID;
  };
  config.livingEconomyEmpireDeepOresEnabled = false;
  assert.equal(megacyteOre(500001), 19, "off: empire Megacyte from Spodumain");
  assert.equal(megacyteOre(500010), 22, "pirates already take Arkonor");
  config.livingEconomyEmpireDeepOresEnabled = true;
  for (const factionID of [500001, 500002, 500003, 500004]) assert.equal(megacyteOre(factionID), 22, `on: ${factionID} takes Arkonor`);
});
