"use strict";
require("./helpers/testEnv")();

// SP: a share of ordinary NPC ore trips go to a free ore anomaly (livingUniverseOreAnomalyMiningPercent).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOreAnomalyMining, createRuntimeOreAnomalyMining, isDiscoveredAnomaly } =
  require("../src/_secondary/oreAnomalyMining");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");
const { routeForCurrentSite } = require("../src/_secondary/miningSiteContinuation");

const SYSTEM = 30000142;

function site(id, over = {}, extra = {}) {
  return { ...extra, instanceID: id, anchor: { itemID: 9000 + id, position: { x: id, y: 0, z: 0 },
    signalTrackerAnomalySite: true, signalTrackerAnomalySiteFamily: "ore", ...over },
  rocks: [{ itemID: 100 * id + 1, miningYieldTypeID: 1230, miningUnitVolume: 0.1 }] };
}

function build(sites, over = {}) {
  const seeded = [];
  const anomaly = createOreAnomalyMining({
    percent: () => over.percent ?? 100,
    sites: () => sites,
    seed: (systemID, chosen) => seeded.push(chosen.instanceID),
    isHomeBackup: row => row.home === true,
    compatible: () => over.compatible !== false,
  });
  const pass = { snapshots: () => [{}], canUse: candidate => !(over.taken || []).includes(candidate.instanceID),
    catalog: (_name, make) => make() };
  return { anomaly, seeded, pass };
}

const flight = n => ({ flightID: `flight-${n}`, family: "miner" });
const route = { routeID: "mining_jita", systemID: SYSTEM, kind: "duty", resourceFamily: "ore", dutyAnchorID: 40000001 };

test("a signature, an artificial moon field and a home-backup deposit are never anomalies", () => {
  assert.equal(isDiscoveredAnomaly(site(1)), true);
  assert.equal(isDiscoveredAnomaly(site(1, { signalTrackerAnomalySite: false })), false);
  assert.equal(isDiscoveredAnomaly(site(1, { signalTrackerAnomalySite: undefined, signalTrackerSignatureSite: true })), false);
  assert.equal(isDiscoveredAnomaly(site(1, { signalTrackerSiteTemplateID: "living-universe:moon-ore:r64" })), false);
  const { anomaly, pass } = build([{ ...site(2), home: true }, site(3, { signalTrackerAnomalySite: false })]);
  assert.equal(anomaly.pick(flight(1), route, 1, pass), null);
});

test("the roll is stable per trip and near the configured share", () => {
  const { anomaly } = build([], { percent: 20 });
  let hits = 0;
  for (let n = 0; n < 4000; n += 1) {
    const first = anomaly.roll(flight(n), 7);
    assert.equal(anomaly.roll(flight(n), 7), first);
    if (first) hits += 1;
  }
  assert.ok(hits > 650 && hits < 950, `expected about 800 of 4000, got ${hits}`);
  assert.equal(build([], { percent: 0 }).anomaly.roll(flight(1), 1), false);
  assert.equal(build([], { percent: 100 }).anomaly.roll(flight(1), 1), true);
});

test("pick returns a seeded, saved-shape site and skips occupied and unfittable ones", () => {
  const sites = [site(1), site(2)];
  const free = build(sites, { taken: [1] });
  const picked = free.anomaly.pick(flight(1), route, 1, free.pass);
  assert.equal(picked.instanceID, 2);
  assert.equal(picked.dutyAnchorID, 9002);
  assert.equal(picked.resourceFamily, "ore");
  assert.equal(picked.oreAnomaly, true, "the claimed site says it is an ore anomaly");
  assert.deepEqual(picked.entityIDs, [201]);
  assert.deepEqual(free.seeded, [2]);
  assert.equal(build(sites, { compatible: false }).anomaly.pick(flight(1), route, 1, build(sites).pass), null);
  assert.equal(build(sites, { taken: [1, 2] }).anomaly.pick(flight(1), route, 1, { ...build(sites).pass,
    canUse: () => false }), null);
  assert.equal(build(sites, { percent: 0 }).anomaly.pick(flight(1), route, 1, build(sites).pass), null);
});

test("a requested ore type the site does not hold is not an anomaly trip", () => {
  const { anomaly, pass } = build([site(1)]);
  assert.equal(anomaly.pick({ ...flight(1), missionTypeID: 1224 }, route, 1, pass), null);
  assert.ok(anomaly.pick({ ...flight(1), missionTypeID: 1230 }, route, 1, pass));
});

test("valid drops a reservation whose site is gone or taken", () => {
  const { anomaly, pass } = build([site(1)]);
  const reserved = anomaly.pick(flight(1), route, 1, pass);
  assert.equal(anomaly.valid(flight(1), route, reserved, pass), true);
  assert.equal(anomaly.valid(flight(1), route, { ...reserved, instanceID: 99 }, pass), false);
  assert.equal(anomaly.valid(flight(1), route, reserved, { ...pass, canUse: () => false }), false);
});

test("routeForCurrentSite aims a planned trip at its reserved anomaly without seeding a belt", () => {
  const { anomaly, pass } = build([site(1)]);
  const reserved = anomaly.pick(flight(1), route, 1, pass);
  const base = { ...route, dutyAnchorID: 40000001, seedBaselines: undefined };
  const planned = { ...flight(1), miningBeltReservation: { routeID: "mining_jita", systemID: SYSTEM,
    beltID: reserved.dutyAnchorID, site: reserved } };
  const merged = routeForCurrentSite(base, planned);
  assert.equal(merged.dutyAnchorID, 9001);
  assert.equal(merged.instanceID, 1);
  assert.equal(merged.seedBaselines, false);
  assert.equal(routeForCurrentSite(base, flight(1)), base);
  // A finished manifest no longer owns the route; the reservation does.
  const done = { ...planned, miningManifest: { depositedAtMs: 5, currentSite: { dutyAnchorID: 1, instanceID: 7 } } };
  assert.equal(routeForCurrentSite(base, done).dutyAnchorID, 9001);
  // A live manifest wins, and an instanced site never seeds belt baselines.
  const live = { ...planned, miningManifest: { currentSite: reserved } };
  assert.equal(routeForCurrentSite(base, live).seedBaselines, false);
  // Any other instanced site (a lowsec expedition's) keeps the route's own setting, as on dev.
  const expedition = { ...flight(1), miningManifest: { currentSite: { systemID: SYSTEM, instanceID: 7, dutyAnchorID: 1 } } };
  assert.equal(routeForCurrentSite({ ...base, seedBaselines: true }, expedition).seedBaselines, true);
  // The runtime spreads a wing out (spreadOut) only on this flag, so an expedition wing keeps belt behaviour.
  assert.equal(routeForCurrentSite(base, expedition).oreAnomaly, undefined);
  assert.equal(routeForCurrentSite(base, live).oreAnomaly, true);
});

test("prepareDeparture reserves the anomaly on a hit, the belt on a miss, and re-plans a stale reservation", () => {
  const belt = { itemID: 40000001, position: { x: 0, y: 0, z: 0 } };
  const rock = { entityID: 1, beltID: belt.itemID, remainingQuantity: 10, yieldTypeID: 1230 };
  const reservations = [];
  const makeDispatch = (percent, sites) => {
    const parts = build(sites, { percent });
    const flights = {};
    const dispatch = createMiningBeltDispatch({
      flights: () => flights, route: () => route, belts: () => [belt],
      mineables: () => [rock], seed: null, snapshots: () => [{}], compatible: () => true,
      anomaly: parts.anomaly,
      reserve(f, r, beltID, chosen) {
        f.miningBeltReservation = { routeID: r.routeID, systemID: r.systemID, beltID, ...(chosen ? { site: chosen } : {}) };
        reservations.push(f.miningBeltReservation);
      },
    });
    return { dispatch, flights };
  };

  const hit = makeDispatch(100, [site(1)]);
  const a = { ...flight(1), phase: "docked", currentSystemID: SYSTEM };
  hit.flights[a.flightID] = a;
  assert.equal(hit.dispatch.prepareDeparture(a, route, 0), false);
  assert.equal(a.miningBeltReservation.site.instanceID, 1);
  assert.equal(a.miningBeltReservation.beltID, 9001);

  const miss = makeDispatch(0, [site(1)]);
  const b = { ...flight(2), phase: "docked", currentSystemID: SYSTEM };
  miss.flights[b.flightID] = b;
  assert.equal(miss.dispatch.prepareDeparture(b, route, 0), false);
  assert.equal(b.miningBeltReservation.site, undefined);
  assert.equal(b.miningBeltReservation.beltID, belt.itemID);

  // The saved anomaly is gone: the reservation is dropped and the belt is chosen instead.
  const gone = makeDispatch(0, []);
  const c = { ...flight(3), phase: "docked", currentSystemID: SYSTEM, miningBeltReservation: a.miningBeltReservation };
  gone.flights[c.flightID] = c;
  assert.equal(gone.dispatch.prepareDeparture(c, route, 0), false);
  assert.equal(c.miningBeltReservation.site, undefined);
  assert.equal(c.miningBeltReservation.beltID, belt.itemID);

  // An expedition flight keeps its own site and never rolls for an anomaly.
  const trip = { ...flight(4), phase: "docked", currentSystemID: SYSTEM, lowsecExpedition: { status: "outbound" } };
  hit.flights[trip.flightID] = trip;
  hit.dispatch.prepareDeparture(trip, route, 0);
  assert.equal(trip.miningBeltReservation?.site, undefined);
});

test("an anomaly holds one wing and up to five solos; pirates and expeditions keep a site alone", () => {
  const actors = n => Array.from({ length: n }, (_x, i) => `a${i}`);
  const miner = (id, crew, extra = {}) => ({ flightID: id, family: "miner", phase: "duty",
    currentSystemID: SYSTEM, actorIDs: actors(crew), ...extra });
  const spot = { systemID: SYSTEM, instanceID: 1, anchorID: 9001, dutyAnchorID: 9001, oreAnomaly: true };
  const passFor = rows => createMiningBeltDispatch({ flights: () => ({}), route: () => route,
    belts: () => [], mineables: () => [], seed: null, snapshots: () => [], compatible: () => true }).createPass(rows);

  const solos = Array.from({ length: 6 }, (_x, i) => miner(`solo-${i}`, 1));
  const wingA = miner("wing-a", 4), wingB = miner("wing-b", 4);
  const pass = passFor([...solos, wingA, wingB]);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(pass.canUse(spot, solos[i]), true, `solo ${i} fits`);
    pass.claim(solos[i], spot);
  }
  assert.equal(pass.canUse(spot, solos[5]), false, "a sixth solo does not fit");
  assert.equal(pass.canUse(spot, wingA), true, "a wing is counted apart from the solos");
  pass.claim(wingA, spot);
  assert.equal(pass.canUse(spot, wingB), false, "a second wing does not fit");

  const pirate = miner("pirate", 1, { pirateMining: {} });
  const alone = passFor([pirate, solos[0]]);
  alone.claim(pirate, spot);
  assert.equal(alone.canUse(spot, solos[0]), false, "a pirate trip keeps its site alone");
  const expedition = miner("expedition", 1, { lowsecExpedition: { status: "mining" } });
  const guarded = passFor([expedition, solos[0]]);
  guarded.claim(solos[0], spot);
  assert.equal(guarded.canUse(spot, expedition), false, "an expedition does not join ordinary miners");
});

// #459 review 1: the live server built the picker without `compatible`, so every hit threw.
test("the runtime wiring picks anomalies with the dispatch's own compatible check and never throws", () => {
  const compatible = (snapshot, rock) => rock.yieldKind === "ore" && Number(rock.yieldTypeID) > 0;
  const seeded = [];
  // Exactly the call the runtime makes; only the two engine modules are stand-ins.
  const anomaly = createRuntimeOreAnomalyMining({ percent: () => 30, compatible }, {
    resources: { list: () => [site(1), site(2)], seed: (_systemID, chosen) => seeded.push(chosen.instanceID) },
    pirateSources: { isHomeBackup: () => false },
  });
  const belt = { itemID: 40000001, position: { x: 0, y: 0, z: 0 } };
  const rock = { entityID: 1, beltID: belt.itemID, remainingQuantity: 10, yieldTypeID: 1230, yieldKind: "ore" };
  let flights = {};
  const dispatch = createMiningBeltDispatch({
    flights: () => flights, route: () => route, belts: () => [belt], mineables: () => [rock], seed: null,
    snapshots: () => [{}], compatible, anomaly,
    reserve(f, r, beltID, chosen) { f.miningBeltReservation = { routeID: r.routeID, beltID, ...(chosen ? { site: chosen } : {}) }; },
  });
  let hits = 0;
  const errors = [];
  for (let n = 0; n < 1000; n += 1) {
    const f = { ...flight(n), phase: "docked", currentSystemID: SYSTEM };
    flights = { [f.flightID]: f };
    try { dispatch.prepareDeparture(f, route, 0); } catch (error) { errors.push(error.message); }
    if (f.miningBeltReservation?.site) hits += 1;
  }
  assert.deepEqual(errors.slice(0, 1), []);
  assert.ok(hits > 220 && hits < 380, `expected about 300 anomaly trips of 1000, got ${hits}`);
  assert.equal(seeded.length, hits);
  // A picker missing a dependency fails when it is built, not on the first hit.
  assert.throws(() => createRuntimeOreAnomalyMining({ percent: () => 30 }, { resources: {} }), /compatible/);
  assert.throws(() => createRuntimeOreAnomalyMining({ percent: () => 30, compatible }), /resources/);
  assert.throws(() => createOreAnomalyMining({ percent: () => 30, sites: () => [], seed: () => {} }), /compatible/);
});

// #459 review 3: the one-wing-plus-five-solos rule is for ore anomalies only.
test("ice and gas sites stay one owner each, at any anomaly percent", () => {
  const miner = (id, crew, family) => ({ flightID: id, family: "miner", phase: "duty", currentSystemID: SYSTEM,
    resourceFamily: family, actorIDs: Array.from({ length: crew }, (_x, i) => `${id}-${i}`) });
  const fields = {
    ice: { systemID: SYSTEM, kind: "duty", resourceFamily: "ice", dutyAnchorID: 5400027810000, generatedResourceSite: true },
    gas: { systemID: SYSTEM, kind: "duty", resourceFamily: "gas", instanceID: 77, dutyAnchorID: 9077, anchorID: 9077 },
    // An instanced ore site that is not one this feature chose (no flag) keeps the old rule too.
    ore: { systemID: SYSTEM, kind: "duty", resourceFamily: "ore", instanceID: 78, dutyAnchorID: 9078, anchorID: 9078 },
  };
  for (const percent of [0, 30, 100]) {
    for (const [family, field] of Object.entries(fields)) {
      const wing = miner("wing", 4, family), solo = miner("solo", 1, family), solo2 = miner("solo2", 1, family);
      const pass = createMiningBeltDispatch({ flights: () => ({}), route: () => field, belts: () => [],
        mineables: () => [], seed: null, snapshots: () => [], compatible: () => true,
        anomaly: build([site(1)], { percent }).anomaly }).createPass([wing, solo, solo2]);
      pass.claim(wing, field);
      assert.equal(pass.canUse(field, solo), false, `${family} at ${percent}%: a solo does not join a wing`);
      pass.claim(solo, field);
      assert.equal(pass.canUse(field, solo2), false, `${family} at ${percent}%: a second solo does not join`);
    }
  }
});

// #459 review 5: an anomaly whose rats are still there is skipped, as gas and ice skip defended fields.
test("a defended anomaly is neither picked nor kept", () => {
  const guarded = build([site(1, {}, { defendersPresent: true })]);
  assert.equal(guarded.anomaly.pick(flight(1), route, 1, guarded.pass), null);
  const open = build([site(1)]);
  const reserved = open.anomaly.pick(flight(1), route, 1, open.pass);
  assert.ok(reserved);
  assert.equal(guarded.anomaly.valid(flight(1), route, reserved, guarded.pass), false);
  const { oreSiteDefendersPresent } = require("../src/services/dungeon/dungeonUniverseSiteService");
  const plan = { key: "rats", spawnQuery: "rats", amount: 3 };
  assert.equal(oreSiteDefendersPresent({}, { encounters: [plan] }), true, "rats not yet killed");
  assert.equal(oreSiteDefendersPresent({ spawnState: { encounterStatesByKey: { rats: { completedAtMs: 5 } } } },
    { encounters: [plan] }), false, "rats killed");
  assert.equal(oreSiteDefendersPresent({}, { encounters: [plan], safeFromNpc: true }), false, "a safe site");
  assert.equal(oreSiteDefendersPresent({}, {}), false, "an anomaly with no rats authored");
});

// #459 review 4: only a spread-out (anomaly) wing stops on a full hold; a belt wing behaves as on dev.
test("a full hold stops the hulls only of a spread-out anomaly wing", (t) => {
  const ops = require("../src/services/mining/miningNpcOperations");
  for (const spreadOut of [false, true]) {
    const ships = [1, 2].map(id => ({ itemID: 7100 + id, kind: "ship", mode: "GOTO", position: { x: id * 1000, y: 0, z: 0 },
      direction: { x: 1, y: 0, z: 0 }, activeModuleEffects: new Map() }));
    const stops = [];
    const scene = { systemID: SYSTEM, getEntityByID: id => ships.find(ship => ship.itemID === id) || null,
      getDynamicEntities: () => ships, getCurrentSimTimeMs: () => 1000,
      stopShipEntity(ship) { stops.push(ship.itemID); ship.mode = "STOP"; return true; } };
    const fleet = ops._testing.createMiningFleetRecord({ scene, systemID: SYSTEM, source: "livingUniverse",
      operatorKind: "living_universe", operatorID: `hold-${spreadOut}`, minerEntityIDs: ships.map(ship => ship.itemID),
      originAnchor: { position: { x: 0, y: 1000000, z: 0 } }, spreadOut });
    t.after(() => ops._testing.miningFleetStateByID.delete(fleet.fleetID));
    fleet.state = "mining";
    fleet.holdBlockedMinerIDs = Object.fromEntries(ships.map(ship => [ship.itemID, true]));
    ops._testing.tickMiningFleet(scene, fleet, 1000, {});
    ops._testing.tickMiningFleet(scene, fleet, 2000, {});
    assert.equal(fleet.readyToReturn, true);
    assert.deepEqual(stops, spreadOut ? [7101, 7102] : [], `spreadOut=${spreadOut}`);
    if (!spreadOut) assert.deepEqual(ships.map(ship => ship.direction), [{ x: 1, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }]);
  }
});

// #459 review 10: the site list is read once per system per dispatch pass, and never at 0%.
test("one scheduler pass reads a system's anomalies once, and a belt-only server never reads them", () => {
  const belts = [1, 2, 3, 4].map(n => ({ itemID: 40000000 + n, position: { x: n, y: 0, z: 0 } }));
  const rocks = belts.map((belt, n) => ({ entityID: n + 1, beltID: belt.itemID, remainingQuantity: 10, yieldTypeID: 1230 }));
  const run = percent => {
    const reads = [], flights = {};
    const compatible = () => true;
    const dispatch = createMiningBeltDispatch({
      flights: () => flights, route: () => route, belts: () => belts, mineables: () => rocks, seed: null,
      snapshots: () => [{}], compatible,
      anomaly: createRuntimeOreAnomalyMining({ percent: () => percent, compatible }, {
        resources: { list: () => { reads.push(1); return [site(1), site(2)]; }, seed: () => {} },
        pirateSources: { isHomeBackup: () => false },
      }),
      reserve(f, r, beltID, chosen) {
        f.miningBeltReservation = { routeID: r.routeID, systemID: r.systemID, beltID, ...(chosen ? { site: chosen } : {}) };
      },
    });
    dispatch.withPass(() => {
      for (let n = 0; n < 3; n += 1) {
        const f = { ...flight(n), phase: "docked", currentSystemID: SYSTEM, actorIDs: ["a", "b"] };
        flights[f.flightID] = f;
        assert.equal(dispatch.prepareDeparture(f, route, 0), false);
        dispatch.claimDeparture(f, route);
      }
    });
    return reads.length;
  };
  assert.equal(run(100), 1, "three departures in one pass share one read");
  assert.equal(run(0), 0, "at 0 the saved sites are not read at all");
});

// PR #469 review LOW: a reservation saved for another route is dropped, and the drop is saved.
// ---- MINING-REACH r2: a factory-shortage anomaly up to 15 jumps from the base, with a guard ----

const FAR_ORE = 1231, HOME_ORE = 1230;
function rockOf(typeID, quantity) {
  return { itemID: 5000 + typeID + quantity, miningYieldTypeID: typeID, miningUnitVolume: 0.1,
    remainingQuantity: quantity, yieldKind: "ore" };
}
function farSite(id, typeID, quantity) {
  return { instanceID: id, anchor: { itemID: 9000 + id, position: { x: id, y: 0, z: 0 },
    signalTrackerAnomalySite: true, signalTrackerAnomalySiteFamily: "ore" }, rocks: [rockOf(typeID, quantity)] };
}
function cachingPass(over = {}) {
  const catalogs = new Map();
  return {
    snapshots: () => [{}],
    canUse: site => !(over.taken || []).includes(site.instanceID),
    crossSystemTrips: over.crossSystemTrips,
    survey: over.survey,
    catalog(name, make) { if (!catalogs.has(name)) catalogs.set(name, make()); return catalogs.get(name); },
  };
}
// A base (1) with two gates to 3 (via 2) and 4 (direct); candidate systems come from systemsForOre.
const FAR_REACH = new Map([[1, { jumps: 0, parent: null }], [2, { jumps: 1, parent: 1 }],
  [3, { jumps: 2, parent: 2 }], [4, { jumps: 1, parent: 1 }]]);
const HOME_SURVEY = new Map([[40000001, [{ yieldTypeID: HOME_ORE, remainingQuantity: 9000, miningUnitVolume: 0.1 }]]]);
function farBuild(over = {}) {
  const sites = over.sites || {};
  const reads = [];
  const seeded = [];
  const anomaly = createOreAnomalyMining({
    percent: () => over.percent ?? 100,
    sites: systemID => { reads.push(Number(systemID)); return sites[Number(systemID)] || []; },
    seed: (systemID, chosen) => seeded.push({ systemID: Number(systemID), instanceID: chosen.instanceID }),
    isHomeBackup: () => false,
    compatible: () => true,
    reach: () => over.reach || FAR_REACH,
    factionOf: () => 500003,
    baseSystem: () => 1,
    shortfalls: () => over.shortfalls || [{ factionID: 500003, oreTypeID: FAR_ORE, factoryShortfall: 4000 }],
    systemsForOre: typeID => over.systemsForOre?.[typeID] || [],
    holdM3: () => over.holdM3 ?? 100,
    valuePerM3: typeID => (over.values || { [HOME_ORE]: 10, [FAR_ORE]: 20 })[typeID] || 0,
    danger: over.danger || (() => false),
  });
  return { anomaly, seeded, reads };
}
const farPass = over => cachingPass({ survey: () => HOME_SURVEY, ...over });

test("R2 far pick: a shortage anomaly in reach is taken only when it beats the home belt", () => {
  const sites = { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1600)], 4: [] };
  const good = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3, 4] } });
  const picked = good.anomaly.pick(flight(1), route, 1, farPass());
  assert.equal(picked.systemID, 3);
  assert.equal(picked.instanceID, 31);
  assert.equal(picked.oreAnomaly, true);
  assert.deepEqual(good.seeded, [{ systemID: 3, instanceID: 31 }]);
  const ownFirst = farBuild({ sites: { [SYSTEM]: [site(1)], 3: [farSite(31, FAR_ORE, 1600)] },
    systemsForOre: { [FAR_ORE]: [3] } });
  assert.equal(ownFirst.anomaly.pick(flight(1), route, 1, farPass()).systemID, SYSTEM,
    "an own-system anomaly is always taken first and never guarded");
});

test("R2 shortage shape: the live policy rows (getLowsecMiningShortfalls policy path) drive the far pick", () => {
  // A live world on the mineral-reserve path returns runtimeState.mineralReservePolicy.mining.shortages
  // filtered to empire factions (livingEconomyRuntime.js:8397); those rows come from
  // mineralReserveMining.planMining and carry shortage/mineralShortfall, never factoryShortfall.
  const { planMining } = require("../src/_secondary/mineralReserveMining");
  const policy = { revision: 2, factions: [{ factionID: 500003, bases: [{ stationID: 1, corporationID: 10 }],
    miners: [{ stationID: 1, corporationID: 10, capacityM3: 30000 }],
    minerals: [{ typeID: 40, name: "Megacyte", shortfall: 1_000_000, burnPerDay: 1000 }] }] };
  const planned = planMining(policy, {}, { ores: [{ typeID: FAR_ORE, name: "Far ore", volume: 16, priceAnchor: 1 }],
    station: () => ({ systemID: 1 }), portion: () => ({ portionSize: 100, perPortion: new Map([[40, 20]]) }) });
  const rows = planned.shortages.filter(row => row.factionID < 500005);
  assert.equal(rows.length, 1);
  assert.equal("factoryShortfall" in rows[0], false, "the policy row has no factoryShortfall field");
  assert.ok(rows[0].shortage > 0 && rows[0].mineralShortfall > 0);
  const sites = { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1600)] };
  const build = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3] }, shortfalls: rows });
  const picked = build.anomaly.pick(flight(1), route, 1, farPass());
  assert.equal(picked && picked.systemID, 3, "a policy-shaped shortage row reaches the same far pick");
});

test("R2 value/hour: a low-value far trip is rejected, a rich one accepted", () => {
  const sites = { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1600)] };
  // 2 jumps: 2*(2*18 + 2*25) + 300 + 180 = 652 s; the home belt is 480 s at 10 ISK/m3.
  const low = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3] }, values: { [HOME_ORE]: 10, [FAR_ORE]: 12 } });
  assert.equal(low.anomaly.pick(flight(1), route, 1, farPass()), null);
  const rich = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3] }, values: { [HOME_ORE]: 10, [FAR_ORE]: 15 } });
  assert.equal(rich.anomaly.pick(flight(1), route, 1, farPass()).systemID, 3);
  assert.equal(require("../src/_secondary/oreAnomalyMining").travelSeconds(2), 652);
  // A 15-jump trip needs a little under 3.7x the home cargo value (the owner's "about 3.4x").
  const fifteen = require("../src/_secondary/oreAnomalyMining").travelSeconds(15);
  assert.ok(Math.abs(fifteen / 480 - 3.6875) < 0.01, String(fifteen));
});

test("R2 1.5 holds: a far site with less than one and a half holds of workable ore is not picked", () => {
  const thin = farBuild({ sites: { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1400)] },
    systemsForOre: { [FAR_ORE]: [3] } });
  assert.equal(thin.anomaly.pick(flight(1), route, 1, farPass()), null);
  const enough = farBuild({ sites: { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1600)] },
    systemsForOre: { [FAR_ORE]: [3] } });
  assert.equal(enough.anomaly.pick(flight(1), route, 1, farPass()).systemID, 3);
});

test("R2 danger: a far site is skipped when any system on its route is red, and the next route is tried", () => {
  const sites = { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1600)], 4: [farSite(41, FAR_ORE, 1600)] };
  const blocked = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3, 4] },
    danger: (_factionID, systemID) => Number(systemID) === 2 });
  assert.equal(blocked.anomaly.pick(flight(1), route, 1, farPass()).systemID, 4,
    "system 2 is on the only path to 3; 4 is direct and clear");
  const shut = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3, 4] }, danger: () => true });
  assert.equal(shut.anomaly.pick(flight(1), route, 1, farPass()), null);
});

test("R2 budget: a dispatch pass reads at most twelve new far-system site lists", () => {
  const sites = {}, byOre = [];
  for (let systemID = 2; systemID <= 20; systemID += 1) {
    byOre.push(systemID);
    sites[systemID] = [farSite(systemID, HOME_ORE, 1600)]; // workable, but not the shortage ore
  }
  const reach = new Map([[1, { jumps: 0, parent: null }]]);
  for (const systemID of byOre) reach.set(systemID, { jumps: 1, parent: 1 });
  const build = farBuild({ sites, systemsForOre: { [FAR_ORE]: byOre }, reach });
  const pass = farPass();
  for (let n = 0; n < 20; n += 1) build.anomaly.pick(flight(n), route, 1, pass);
  const far = build.reads.filter(systemID => Number(systemID) !== SYSTEM);
  assert.equal(far.length, 12, "twelve new far lists, never a thirteenth");
  assert.equal(new Set(far).size, 12);
  assert.ok(!far.includes(14), "the thirteenth reachable system is never listed");
});

test("R2 far systems per pick: exactly two are weighed, so the third is only reached on the next pick", () => {
  const { MAX_FAR_SYSTEMS_PER_PICK } = require("../src/_secondary/oreAnomalyMining");
  assert.equal(MAX_FAR_SYSTEMS_PER_PICK, 2);
  const reach = new Map([[SYSTEM, { jumps: 0, parent: null }], [2, { jumps: 1, parent: SYSTEM }],
    [3, { jumps: 1, parent: SYSTEM }], [4, { jumps: 1, parent: SYSTEM }]]);
  const systemsForOre = { [FAR_ORE]: [2, 3, 4] };
  // The second candidate holds the shortage site: a one-system pick would stop at 2 and miss it.
  const second = farBuild({ reach, systemsForOre, sites: { [SYSTEM]: [],
    2: [farSite(21, HOME_ORE, 1600)], 3: [farSite(31, FAR_ORE, 1600)], 4: [farSite(41, FAR_ORE, 1600)] } });
  assert.equal(second.anomaly.pick(flight(1), route, 1, farPass()).systemID, 3);
  // The third candidate holds the only shortage site: a three-system pick would reach it.
  const third = farBuild({ reach, systemsForOre, sites: { [SYSTEM]: [],
    2: [farSite(21, HOME_ORE, 1600)], 3: [farSite(31, HOME_ORE, 1600)], 4: [farSite(41, FAR_ORE, 1600)] } });
  assert.equal(third.anomaly.pick(flight(1), route, 1, farPass()), null);
  assert.deepEqual(third.reads.filter(systemID => Number(systemID) !== SYSTEM), [2, 3],
    "only the two nearest far systems were listed");
});

test("R2 reach pin: the runtime hands the exported REACH_JUMPS to territoryReach, and it stays fifteen", () => {
  const fs = require("node:fs"), path = require("node:path");
  const { REACH_JUMPS } = require("../src/_secondary/oreAnomalyMining");
  assert.equal(REACH_JUMPS, 15, "the approved reach; changing it needs the owner's word");
  const source = fs.readFileSync(path.join(__dirname,
    "../src/space/npc/ambientTraffic/livingUniverseRuntime.js"), "utf8");
  assert.match(source, /permits\(Number\(factionID\), id\), REACH_JUMPS\)/,
    "the reach map passes the exported constant, never a literal");
});

test("R2 8-trip cap: a faction with eight cross-system trips already running makes no far pick", () => {
  const sites = { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1600)] };
  for (const [count, expected] of [[7, 3], [8, null]]) {
    const build = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3] } });
    const pass = farPass({ crossSystemTrips: () => count });
    const picked = build.anomaly.pick(flight(1), route, 1, pass);
    assert.equal(picked && picked.systemID, expected, `trips=${count}`);
  }
  const dispatch = createMiningBeltDispatch({ flights: () => ({}), route: () => route,
    belts: () => [], mineables: () => [], seed: null, snapshots: () => [], compatible: () => true });
  const rows = Array.from({ length: 8 }, (_x, i) => ({ flightID: `far-${i}`, family: "miner", homeFactionID: 500003,
    miningBeltReservation: { routeID: "duty", systemID: SYSTEM, beltID: 9000 + i, site: { systemID: 300 + i,
      instanceID: i + 1, oreAnomaly: true } } }));
  const own = { flightID: "own", family: "miner", homeFactionID: 500003,
    miningBeltReservation: { routeID: "duty", systemID: SYSTEM, beltID: 5, site: { systemID: SYSTEM,
      instanceID: 99, oreAnomaly: true } } };
  assert.equal(dispatch.createPass([...rows, own]).crossSystemTrips(500003, SYSTEM), 8,
    "an own-system reservation is never a cross-system trip");
});

test("R2 8-trip cap: a wing working an anomaly in its own system is not a cross-system trip", () => {
  // Opus FINAL-75c P1: eight own-system anomaly wings at eight other bases. Every site is
  // outside the ASKING flight's base but inside its own route system, so no trip is far and
  // the cap must not count any of them (fed1e2e69 counted all eight).
  const dispatch = createMiningBeltDispatch({ flights: () => ({}), route: () => route,
    belts: () => [], mineables: () => [], seed: null, snapshots: () => [], compatible: () => true });
  const ownSystem = Array.from({ length: 8 }, (_x, i) => ({ flightID: `own-${i}`, family: "miner", homeFactionID: 500003,
    miningBeltReservation: { routeID: "duty", systemID: 400 + i, beltID: 1,
      site: { systemID: 400 + i, instanceID: i + 1, oreAnomaly: true } } }));
  assert.equal(dispatch.createPass(ownSystem).crossSystemTrips(500003, SYSTEM), 0,
    "no wing left its own route system");
  const far = { flightID: "far", family: "miner", homeFactionID: 500003,
    miningBeltReservation: { routeID: "duty", systemID: 500, beltID: 1,
      site: { systemID: 600, instanceID: 99, oreAnomaly: true } } };
  assert.equal(dispatch.createPass([...ownSystem, far]).crossSystemTrips(500003, SYSTEM), 1,
    "the one wing whose site is outside its own route system counts");
});

test("R2 8-trip cap: a far pick raises the cached count in the same pass", () => {
  // Opus FINAL-75c P4: the per-pass count was a snapshot taken at the start of the pass, so
  // a faction at 7 could make one more far trip per new far system it listed in that same
  // pass (up to the 12-list budget). A far pick must raise the cached count at once.
  const sites = { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1600)], 4: [farSite(41, FAR_ORE, 1600)] };
  const build = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3, 4] } });
  const dispatch = createMiningBeltDispatch({ flights: () => ({}), route: () => route,
    belts: () => [], mineables: () => [], seed: null, snapshots: () => [{}], compatible: () => true });
  const rows = Array.from({ length: 7 }, (_x, i) => ({ flightID: `far-${i}`, family: "miner", homeFactionID: 500003,
    miningBeltReservation: { routeID: "duty", systemID: SYSTEM, beltID: 9000 + i, site: { systemID: 300 + i,
      instanceID: i + 1, oreAnomaly: true } } }));
  const pass = dispatch.createPass(rows);
  assert.equal(pass.crossSystemTrips(500003, SYSTEM), 7, "seven far trips are cached for this pass");
  const first = build.anomaly.pick(flight(1), route, 1, pass);
  assert.equal(first && first.systemID, 4, "the eighth far trip is allowed (nearest reachable first)");
  assert.equal(pass.crossSystemTrips(500003, SYSTEM), 8, "the same pass carries the new far trip");
  const second = build.anomaly.pick(flight(2), route, 1, pass);
  assert.equal(second, null, "a second far pick in the same pass sees the cap");
});

test("R2 arrival: a far site that is gone drops the reservation and the ordinary belt trip continues", () => {
  const belt = { itemID: 40000001, position: { x: 0, y: 0, z: 0 } };
  const rock = { entityID: 1, beltID: belt.itemID, remainingQuantity: 10, yieldTypeID: HOME_ORE };
  const sites = { [SYSTEM]: [], 3: [farSite(31, FAR_ORE, 1600)] };
  const build = farBuild({ sites, systemsForOre: { [FAR_ORE]: [3] } });
  const f = { ...flight(1), phase: "docked", currentSystemID: SYSTEM, homeFactionID: 500003 };
  const pass = farPass();
  const reserved = build.anomaly.pick(f, route, 1, pass);
  assert.equal(reserved.systemID, 3);
  f.miningBeltReservation = { routeID: route.routeID, systemID: SYSTEM, beltID: reserved.dutyAnchorID, site: reserved };
  assert.equal(build.anomaly.valid(f, route, reserved, pass), true, "the far reservation is live");
  sites[3] = []; // the site emptied while the wing flew
  const dispatch = createMiningBeltDispatch({
    flights: () => ({ [f.flightID]: f }), route: () => route, belts: () => [belt], mineables: () => [rock],
    seed: null, snapshots: () => [{}], compatible: () => true, anomaly: build.anomaly,
    reserve(row, r, beltID, chosen) { row.miningBeltReservation = { routeID: r.routeID, systemID: r.systemID, beltID,
      ...(chosen ? { site: chosen } : {}) }; },
  });
  dispatch.prepareDeparture(f, route, 0);
  assert.equal(f.miningBeltReservation.site, undefined, "the dead far site is dropped");
  assert.equal(f.miningBeltReservation.beltID, belt.itemID, "the home belt is the ordinary fallback");
});

test("an anomaly reservation for another route is dropped and the flight marked dirty", () => {
  const belt = { itemID: 40000001, position: { x: 0, y: 0, z: 0 } };
  const rock = { entityID: 1, beltID: belt.itemID, remainingQuantity: 10, yieldTypeID: 1230 };
  const parts = build([site(1)], { percent: 0 });
  const reserved = build([site(1)]).anomaly.pick(flight(1), route, 1, build([site(1)]).pass);
  const f = { ...flight(1), phase: "docked", currentSystemID: SYSTEM,
    miningBeltReservation: { routeID: "another_route", systemID: SYSTEM, beltID: reserved.dutyAnchorID, site: reserved } };
  const dirty = [];
  const dispatch = createMiningBeltDispatch({
    flights: () => ({ [f.flightID]: f }), route: () => route, belts: () => [belt], mineables: () => [rock], seed: null,
    snapshots: () => [{}], compatible: () => true, anomaly: parts.anomaly, dirty: row => dirty.push(row.flightID),
    reserve(row, r, beltID, chosen) { row.miningBeltReservation = { routeID: r.routeID, beltID, ...(chosen ? { site: chosen } : {}) }; },
  });
  dispatch.prepareDeparture(f, route, 0);
  assert.deepEqual(dirty, [f.flightID]);
  assert.equal(f.miningBeltReservation.site, undefined);
  assert.equal(f.miningBeltReservation.routeID, route.routeID);
});
