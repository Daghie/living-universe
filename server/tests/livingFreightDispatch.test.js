"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const { fixture, early, late, NOW } = require("./helpers/dispatchFreight");

async function plan(f) {
  const assigned = await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
  return { assigned, jobs: Object.values(f.state.jobs) };
}

for (const grounded of [false, true]) test(`logistics-mtm's last slot goes to the later faction's ${grounded ? "grounded pilot" : "factory bill"}`, async () => {
  const f = fixture(); f.credit(early, 10, 34, 200); f.credit(late, 30, 34, 200);
  f.request(late, 40, 34, grounded ? "grounded" : "stock", grounded ? "replacement" : "production_input");
  const result = await plan(f);
  assert.equal(result.assigned, 1);
  assert.equal(result.jobs[0].assignedFlightID, "b");
  assert.equal(result.jobs[0].destinationStationID, 40);
});

for (const [higher, lower] of [["grounded", "factory"], ["factory", "resupply"], ["resupply", "working"], ["working", "reserve"]]) {
  test(`${higher} precedes ${lower} across factions`, async () => {
    const f = fixture();
    function add(owner, source, destination, kind) {
      const typeID = kind === "working" || kind === "reserve" ? 34 : 200;
      f.credit(owner, source, typeID, 200);
      if (kind === "working") return;
      if (kind === "reserve") {
        const faction = f.state.mineralReservePolicy.factions.find(row => row.factionID === owner.factionID);
        faction.bases.forEach(base => { base.working[34] = 0; });
        return;
      }
      f.request(owner, destination, typeID, kind === "factory" ? "stock" : kind,
        kind === "factory" ? "production_input" : "replacement");
    }
    add(early, 10, 20, lower); add(late, 30, 40, higher);
    assert.equal((await plan(f)).jobs[0].assignedFlightID, "b");
  });
}

test("all 24 slots may serve materials before any faction's equipment or buffers", async () => {
  const f = fixture(); f.credit(early, 10, 34, 1000); f.credit(late, 30, 200, 1000);
  f.request(late, 40, 200, "stock", "production_input", 1000);
  for (let i = 0; i < 25; i++) f.crew(`b-${String(i).padStart(2, "0")}`, late, 30);
  f.services.getMaxJobsPerPulse = () => 24;
  const result = await plan(f);
  assert.equal(result.assigned, 24); assert.equal(result.jobs.length, 24);
  assert.ok(result.jobs.every(job => job.factionID === late.factionID && job.typeID === 200));
  assert.equal(f.livingState.flights.a.freightJobID, undefined);
});

test("an unusable high class spills to another faction's lower work", async () => {
  const f = fixture(); f.credit(early, 10, 34, 200); f.credit(late, 30, 200, 200);
  f.request(late, 40, 200, "grounded");
  f.services.assignRoute = (_flight, spec) => spec.endpointStationIDs[1] !== 40;
  assert.equal((await plan(f)).jobs[0].assignedFlightID, "a");
});

test("a covered factory bill's buffer remainder waits for another faction's equipment", async () => {
  const f = fixture(); f.credit(early, 10, 34, 200); f.credit(late, 30, 200, 200);
  f.crew("a-2", early, 10);
  f.request(early, 20, 34, "stock", "production_input"); f.request(late, 40, 200, "replacement");
  f.services.getMaxJobsPerPulse = () => 2;
  const result = await plan(f);
  assert.deepEqual(result.jobs.map(job => job.assignedFlightID), ["a", "b"]);
});

test("a lower-class dockside forecast cannot hide materials from a legal remote crew", async () => {
  const f = require("./helpers/factoryFreight").fixture(2);
  f.livingState.flights["haul-1"].stationID = 30;
  f.credit(10, 34, 5);
  f.services.requirements = () => [f.request(20, 34, 5, "replacement"), f.request(40, 34, 5)];
  const requests = f.services.requirements(); requests[0].demandKind = "replacement";
  f.services.requirements = () => requests;
  f.services.allowsRoute = (_state, flight, spec) => flight.flightID !== "haul-0" || spec.endpointStationIDs[1] !== 40;
  f.services.getMaxJobsPerPulse = () => 1;
  f.routePlanner.chooseRepositionForFlight = (_flight, _stationID, rows, _profile, options) => {
    const row = rows.find(offer => (options.pickupLoads.get(offer)?.destinationNeeded || 0) > 0 &&
      (options.pickupLoads.get(offer)?.sourceAvailable || 0) > 0);
    return row ? { ...row, quantity: 5, repositionRouteSpec: { systemIDs: [30, 10] } } : null;
  };
  let pickup;
  f.services.startReposition = (flight, row) => { pickup = [flight.flightID, row.destinationStation.stationID]; return true; };
  assert.equal((await plan(f)).assigned, 1);
  assert.deepEqual(pickup, ["haul-1", 40]);
  assert.equal(Object.keys(f.state.jobs).length, 0);
});

test("a pickup forecast covering a factory bill cannot spend a second material slot on its buffer", async () => {
  const f = fixture(); f.credit(early, 10, 34, 200); f.credit(late, 30, 200, 200);
  f.livingState.flights.a.stationID = 20; f.crew("a-2", early, 20);
  f.request(early, 20, 34, "stock", "production_input"); f.request(late, 40, 200, "replacement");
  f.services.getMaxJobsPerPulse = () => 2;
  f.routePlanner.chooseRepositionForFlight = (_flight, stationID, rows, _profile, options) => {
    const view = rows.map(row => options.pickupLoads.get(row)).find(row => row.sourceAvailable > 0 && row.destinationNeeded > 0);
    return view ? { ...view, quantity: 5, repositionRouteSpec: { systemIDs: [stationID, view.sourceStation.stationID] } } : null;
  };
  const pickups = [];
  f.services.startReposition = (flight, row) => {
    pickups.push([flight.flightID, row.factoryInputNeeded]);
    flight.freightReposition = { status: "enroute", targetStationID: row.sourceStation.stationID }; return true;
  };
  const result = await plan(f);
  assert.equal(result.assigned, 2);
  assert.deepEqual(pickups, [["a", 5]]);
  assert.deepEqual(result.jobs.map(job => job.assignedFlightID), ["b"]);
});

for (const localFactory of [false, true]) test(`a local planet ${localFactory ? "factory pickup" : "hub refill"} waits for another faction's grounded pilot`, async () => {
  const f = fixture();
  const product = require("../src/_secondary/planetaryOperators/catalog").defaultCatalog().byName("Nanites");
  f.pool.listPlanetaryHoldings = () => [{ factionID: early.factionID, planetID: 4001,
    typeID: product.typeID, berthStationID: 10, available: 100 }];
  f.livingState.corporateTerritories = { corporations: [{ corporationID: early.corporationID,
    factionID: early.factionID, operationalHQStationID: 10, bases: [] }] };
  if (localFactory) f.request(early, 10, product.typeID, "stock", "production_input");
  f.services.getFlightLogisticsProfile = () => ({ capacityM3: 100, maximumCargoValueISK: 1000 });
  f.credit(late, 30, 200, 200); f.request(late, 40, 200, "grounded");
  const result = await plan(f);
  assert.equal(result.assigned, 1);
  assert.deepEqual(result.jobs.map(job => job.assignedFlightID), ["b"]);
  assert.equal(result.jobs[0].planetTrip, undefined);
  assert.equal(f.pool.listPlanetaryHoldings()[0].available, 100);
});

test("dispatch shares one freight roster and the existing two balance listings across all classes", async () => {
  const f = fixture(); f.credit(early, 10, 34, 200); f.credit(late, 30, 200, 200);
  f.request(late, 40, 200, "grounded");
  for (let i = 0; i < 10000; i++) f.livingState.flights[`miner-${i}`] = { flightID: `miner-${i}`, family: "miner" };
  let listings = 0, balances = 0;
  f.livingState.flights = new Proxy(f.livingState.flights, { ownKeys(target) { listings++; return Reflect.ownKeys(target); } });
  const listBalances = f.pool.listBalances;
  f.pool.listBalances = () => { balances++; return listBalances(); };
  assert.equal((await plan(f)).jobs[0].assignedFlightID, "b");
  assert.equal(listings, 1, "targets use direct flight IDs; forecasts reuse the one sorted freight roster");
  assert.equal(balances, 2, "target inputs and source stock keep their existing two listings");
});

test("auxiliary raw-ore collections retain the purpose of the mineral request they can supply", () => {
  const owner = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => row.pirate);
  const collect = require("../src/_secondary/miningDropoffFreight").opportunities;
  const { dispatchClass } = require("../src/_secondary/freightDispatchOrder");
  const f = fixture();
  const requirements = [{ corporationID: owner.corporationID, stationID: 20, typeID: 34,
    remainingQuantity: 5, demandKind: "production_input" }];
  const args = { requirements, pool: { listMiningDropoffs: () => [{ factionID: owner.factionID,
    corporationID: owner.corporationID, stationID: 10, typeID: 1230, available: 100 }] },
    access: { authorize: () => true }, catalog: f.catalog, routePlanner: f.routePlanner,
    stationTransfer: { isStationTransferSpec: () => false }, efficiency: () => 0.5,
    reprocessing: { getReprocessingProfile: () => ({ portionSize: 100 }),
      getTypeMaterials: () => [{ materialTypeID: 34, quantity: 20 }] },
    reportFailure: (_stage, _item, error) => { throw error; } };
  for (const [demandClass, reservePurpose, expected] of [["stock", undefined, "factory"],
    ["replacement", undefined, "factory"], ["reserve", "working", "working"],
    ["reserve", "stockpile", "reserve"], ["reserve", undefined, "reserve"]]) {
    Object.assign(requirements[0], { demandClass, reservePurpose });
    const rows = collect({ ...args, state: {} });
    assert.equal(rows.length, 1); assert.equal(dispatchClass(rows[0]), expected);
  }
  // A bill for a different mineral cannot promote ore that does not yield it.
  Object.assign(requirements[0], { demandClass: "reserve", reservePurpose: "working" });
  requirements.push({ ...requirements[0], typeID: 35, demandClass: "stock" });
  assert.equal(dispatchClass(collect({ ...args, state: {} })[0]), "working");
  args.reprocessing.getTypeMaterials = () => [{ materialTypeID: 34, quantity: 20 }, { materialTypeID: 35, quantity: 10 }];
  assert.equal(dispatchClass(collect({ ...args, state: {} })[0]), "factory");
});

test("auxiliary planetary routes and timed trips distinguish bills from working or stockpile requests", () => {
  const collect = require("../src/_secondary/planetaryOperators/freight").opportunities;
  const { dispatchClass } = require("../src/_secondary/freightDispatchOrder");
  const product = require("../src/_secondary/planetaryOperators/catalog").defaultCatalog().byName("Nanites");
  const f = fixture();
  for (const local of [false, true]) for (const [demandClass, reservePurpose, expected] of [
    ["stock", undefined, "factory"], ["reserve", "working", "working"], ["reserve", "stockpile", "reserve"]]) {
    const trips = [], stationID = local ? 10 : 20;
    const rows = collect({ pool: { available: () => 0, listPlanetaryHoldings: () => [{ factionID: early.factionID,
      planetID: 4001, typeID: product.typeID, berthStationID: 10, available: 100 }] },
      access: { authorize: () => true }, catalog: f.catalog, routePlanner: f.routePlanner, state: {}, trips,
      hubOf: () => null, requirements: [{ corporationID: early.corporationID, stationID, typeID: product.typeID,
        remainingQuantity: 5, demandKind: "production_input", demandClass, reservePurpose }] });
    const selected = local ? trips : rows;
    assert.equal(selected.length, 1); assert.equal(dispatchClass(selected[0]), expected);
  }
});

test("same-class crew order is deterministic after reversed population insertion and save/reload", async () => {
  async function run(reverse, reload) {
    const f = fixture(); f.credit(early, 10, 200, 200); f.credit(late, 30, 200, 200);
    f.request(early, 20, 200, "grounded"); f.request(late, 40, 200, "grounded");
    if (reverse) f.livingState.flights = Object.fromEntries(Object.entries(f.livingState.flights).reverse());
    if (reload) {
      const saved = JSON.stringify({ state: f.state, population: f.livingState, stock: [...f.rows] });
      const restored = JSON.parse(saved);
      Object.assign(f.state, restored.state); Object.assign(f.livingState, restored.population);
      f.rows.clear(); for (const [key, value] of restored.stock) f.rows.set(key, value);
      assert.equal(JSON.stringify({ state: f.state, population: f.livingState, stock: [...f.rows] }), saved);
    }
    const before = f.pool.listBalances();
    const result = await plan(f);
    assert.equal(result.jobs[0].assignedFlightID, "a");
    return { result, before, after: f.pool.listBalances() };
  }
  assert.deepEqual(await run(true, true), await run(false, false));
});
