"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const catalogModule = require("../src/_secondary/planetaryOperators/catalog");
const { accrueLane, laneCapUnits, HOUR_MS } = require("../src/_secondary/planetaryOperators/accrual");
const { allocatePiOperatorSlots, designateOperators } = require("../src/_secondary/planetaryOperators/operators");
const { selectPlanets, assignLanes } = require("../src/_secondary/planetaryOperators/selection");
const { recipeNeeds } = require("../src/_secondary/planetaryOperators/reserves");
const { resolveConfig } = require("../src/_secondary/planetaryOperators/config");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const placement = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining] = EMPLOYERS;
const catalog = catalogModule.defaultCatalog();
const WATER = catalog.byName("Water"), NANITES = catalog.byName("Nanites");

function harness() {
  const cache = new Map(); let disk = new Map(), failFlush = false;
  const copy = value => value == null ? value : structuredClone(value);
  const options = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { cache.set(id, copy(value)); return true; },
    remove: id => { cache.delete(id); return true; },
    flush: () => { if (failFlush) throw Error("disk unavailable"); disk = new Map([...cache].map(([k, v]) => [k, copy(v)])); },
    authorize: (employer, station) => employer.factionID === mining.factionID && [10, 20].includes(station),
  };
  return { pool: createFactionResources(options), cache, failFlush: value => { failFlush = value; },
    restart() { cache.clear(); for (const [id, row] of disk) cache.set(id, copy(row)); return createFactionResources(options); } };
}
const lane = (overrides = {}) => ({ factionID: mining.factionID, planetID: 4001, lane: 0, planetTypeID: 11, systemID: 3001,
  berthStationID: 77, typeID: WATER.typeID, operatorKey: `allocation:${mining.factionID}:shuttle:0`, staffed: true, ...overrides });
const rates = (overrides = {}) => ({ unitsPerHour: 6000, p0Cost: WATER.p0Cost, capUnits: 1000, maxWindowMs: 30 * 24 * HOUR_MS, staffed: true, ...overrides });
const totalStock = (pool, typeID) => pool.planetary.listLanes().reduce((sum, row) => sum + (row.typeID === typeID ? row.available : 0), 0) +
  pool.available(mining.factionID, typeID);

test("every authored PI name resolves to the committed 83-good catalogue, with the issue's P0 costs", () => {
  assert.equal(catalog.products.size, 83);
  assert.equal([...catalog.products.values()].filter(row => row.tier === 4).length, 8);
  // #260 research: ten Nanite Repair Paste need 49,600 P0 (1 Data Chips, 1 Gel-Matrix, 4 Nanites).
  const paste = catalog.byName("Data Chips").p0Cost + catalog.byName("Gel-Matrix Biopaste").p0Cost + 4 * NANITES.p0Cost;
  assert.equal(paste, 49600);
  assert.equal(WATER.p0Cost, 150);
  for (const type of catalog.planetTypes.values()) for (const species of type.species) assert.equal(catalog.product(species)?.tier, 0);
  assert.throws(() => catalogModule.buildCatalog([], {}), /PI_ITEM_NAME_UNRESOLVED/);
});

test("a lane makes 6,000 P0-equivalent units an hour, in integers, and a replay adds nothing", () => {
  const start = { available: 0, accruedThroughMs: 0, msCarry: 0, p0Carry: 0 };
  const hour = accrueLane(start, HOUR_MS, rates());
  assert.equal(hour.produced, 40); // 6,000 / 150 Water
  const split = accrueLane(accrueLane(start, HOUR_MS / 3, rates()).lane, HOUR_MS, rates());
  assert.equal(accrueLane(start, HOUR_MS / 3, rates()).produced + split.produced, 40);
  assert.equal(accrueLane(hour.lane, HOUR_MS, rates()).produced, 0);
  assert.equal(accrueLane(hour.lane, HOUR_MS - 1, rates()).produced, 0);
  assert.equal(accrueLane(start, HOUR_MS, rates({ p0Cost: NANITES.p0Cost })).produced, 2);
  assert.equal(accrueLane(start, 2 * HOUR_MS, rates({ p0Cost: NANITES.p0Cost })).produced, 5);
});

test("a full lane stops at its cap and discards the time it could not use", () => {
  const start = { available: 0, accruedThroughMs: 0, msCarry: 0, p0Carry: 0 };
  const full = accrueLane(start, 10 * HOUR_MS, rates({ capUnits: 100 }));
  assert.equal(full.produced, 100); assert.equal(full.lane.available, 100);
  assert.equal(full.lane.p0Carry, 0); assert.equal(full.lane.msCarry, 0);
  assert.ok(full.discardedMs >= 7 * HOUR_MS);
  // Drawing stock down does not bring the lost hours back.
  const after = accrueLane({ ...full.lane, available: 0 }, 11 * HOUR_MS, rates({ capUnits: 100 }));
  assert.equal(after.produced, 40);
  assert.equal(laneCapUnits({ recipeNeed: 90, burstFraction: 0.5, volume: 3, storageM3: 1000 }), 135);
  assert.equal(laneCapUnits({ recipeNeed: 900, burstFraction: 0.5, volume: 3, storageM3: 1000 }), 333);
});

test("offline time is credited once on restart, within the cap, with a receipt", () => {
  const h = harness();
  const { laneID } = h.pool.planetary.upsertLane(lane(), 0);
  h.pool.planetary.accrue(laneID, HOUR_MS, rates({ bootAtMs: 0 }));
  // Server stops at one hour; restarts at 25 hours. Boot instant is 25 h.
  const pool = h.restart(), boot = 25 * HOUR_MS;
  const credit = pool.planetary.accrue(laneID, boot, rates({ bootAtMs: boot, capUnits: 500 }));
  assert.equal(credit.offline, true); assert.equal(credit.produced, 460); assert.equal(credit.available, 500);
  assert.equal(credit.receipt.kind, "planetary-offline-accrual");
  assert.equal(credit.receipt.fromMs, HOUR_MS); assert.equal(credit.receipt.toMs, boot);
  // A second restart replaying the same boot instant credits nothing.
  const again = h.restart().planetary.accrue(laneID, boot, rates({ bootAtMs: boot, capUnits: 500 }));
  assert.equal(again.replayed, true); assert.equal(again.produced, 0);
  assert.equal(h.restart().planetary.getLane(laneID).available, 500);
  const offline = h.restart().planetary.listReceipts(mining.factionID).filter(row => row.kind === "planetary-offline-accrual");
  assert.equal(offline.length, 1);
});

test("a lost flush reply cannot credit an offline gap twice", () => {
  const h = harness();
  const { laneID } = h.pool.planetary.upsertLane(lane(), 0);
  h.failFlush(true);
  assert.throws(() => h.pool.planetary.accrue(laneID, 5 * HOUR_MS, rates({ bootAtMs: 5 * HOUR_MS })), /disk unavailable/);
  h.failFlush(false);
  const pool = h.restart();
  assert.equal(pool.planetary.accrue(laneID, 5 * HOUR_MS, rates({ bootAtMs: 5 * HOUR_MS })).produced, 200);
  assert.equal(pool.planetary.accrue(laneID, 5 * HOUR_MS, rates({ bootAtMs: 5 * HOUR_MS })).produced, 0);
  assert.equal(pool.planetary.getLane(laneID).available, 200);
});

test("an unstaffed operator's lane accrues nothing, online or offline", () => {
  const h = harness();
  const { laneID } = h.pool.planetary.upsertLane(lane({ staffed: false }), 0);
  const result = h.pool.planetary.accrue(laneID, 10 * HOUR_MS, rates({ staffed: true, bootAtMs: 10 * HOUR_MS }));
  assert.equal(result.produced, 0);
  // Staffing observed now starts counting from now, never backwards.
  assert.equal(h.pool.planetary.accrue(laneID, 11 * HOUR_MS, rates()).produced, 40);
  assert.equal(h.pool.planetary.getLane(laneID).lastBlocker, null);
});

test("a hauler pickup moves exactly the planet's goods into transit and delivery credits them once", () => {
  const h = harness();
  const { laneID } = h.pool.planetary.upsertLane(lane(), 0);
  h.pool.planetary.accrue(laneID, HOUR_MS, rates());
  const pickup = { corporationID: mining.corporationID, token: "pi-job-1", planetID: 4001, stationID: 77,
    destinationStationID: 20, items: [{ typeID: WATER.typeID, quantity: 30 }], nowMs: HOUR_MS };
  assert.equal(h.pool.haulPlanetary(pickup).status, "in-transit");
  assert.equal(h.pool.haulPlanetary(pickup).replayed, true);
  assert.equal(h.pool.planetary.getLane(laneID).available, 10);
  assert.equal(h.pool.available(mining.factionID, WATER.typeID, 20), 0); // in the hold, not at the factory
  assert.equal(h.pool.listPlanetaryHoldings()[0].available, 10);
  h.pool.settleTransfer({ corporationID: mining.corporationID, token: "pi-job-1", delivered: true, nowMs: 2 * HOUR_MS });
  h.pool.settleTransfer({ corporationID: mining.corporationID, token: "pi-job-1", delivered: true, nowMs: 2 * HOUR_MS });
  assert.equal(h.pool.available(mining.factionID, WATER.typeID, 20), 30);
  assert.equal(totalStock(h.pool, WATER.typeID), 40);
  assert.throws(() => h.pool.haulPlanetary({ ...pickup, token: "pi-job-2", items: [{ typeID: WATER.typeID, quantity: 11 }] }),
    /FACTION_STOCK_UNAVAILABLE/);
  assert.throws(() => h.pool.haulPlanetary({ ...pickup, items: [{ typeID: WATER.typeID, quantity: 5 }] }), /TOKEN_COLLISION/);
  assert.throws(() => h.pool.haulPlanetary({ ...pickup, token: "pi-job-3", destinationStationID: 99,
    items: [{ typeID: WATER.typeID, quantity: 5 }] }), /FACTION_BASE_UNAUTHORIZED/);
});

// Owner decision (4 Oct 2026): undelivered planet goods are unloaded as normal
// faction stock at the pickup station; nothing goes back onto the planet.
test("a lost carrier consumes its cargo once and a cancelled pickup is unloaded at the pickup station, never onto the planet", () => {
  const h = harness();
  const { laneID } = h.pool.planetary.upsertLane(lane(), 0);
  h.pool.planetary.accrue(laneID, HOUR_MS, rates());
  const base = { corporationID: mining.corporationID, planetID: 4001, stationID: 77, destinationStationID: 20, nowMs: HOUR_MS };
  h.pool.haulPlanetary({ ...base, token: "lost", items: [{ typeID: WATER.typeID, quantity: 15 }] });
  h.pool.settleTransfer({ ...base, token: "lost", delivered: false });
  h.pool.settleTransfer({ ...base, token: "lost", delivered: false });
  const cancel = { ...base, token: "cancel", items: [{ typeID: WATER.typeID, quantity: 25 }] };
  h.pool.haulPlanetary(cancel);
  assert.equal(h.pool.planetary.getLane(laneID).available, 0);
  h.pool.cancelTransfer(cancel); h.pool.cancelTransfer(cancel);
  assert.equal(h.pool.planetary.getLane(laneID).available, 0);
  assert.equal(h.pool.planetary.getLane(laneID).inTransit, 0);
  assert.equal(h.pool.available(mining.factionID, WATER.typeID, 77), 25);
  assert.equal(totalStock(h.pool, WATER.typeID), 25); // 40 made, 15 lost with the hauler
});

test("retiring or re-pointing a lane never deletes planet stock", () => {
  const h = harness();
  const { laneID } = h.pool.planetary.upsertLane(lane(), 0);
  h.pool.planetary.accrue(laneID, HOUR_MS, rates());
  h.pool.planetary.upsertLane(lane({ typeID: NANITES.typeID }), HOUR_MS);
  assert.equal(h.pool.planetary.getLane(laneID).typeID, WATER.typeID);
  assert.equal(h.pool.planetary.getLane(laneID).pendingTypeID, NANITES.typeID);
  assert.equal(h.pool.planetary.retireLane(laneID, HOUR_MS).retained, true);
  assert.equal(h.pool.planetary.accrue(laneID, 3 * HOUR_MS, rates()).produced, 0);
  assert.equal(h.pool.planetary.getLane(laneID).available, 40);
  h.pool.haulPlanetary({ corporationID: mining.corporationID, token: "drain", planetID: 4001, stationID: 77,
    destinationStationID: 20, items: [{ typeID: WATER.typeID, quantity: 40 }], nowMs: 3 * HOUR_MS });
  // P2: the original return address stays until hauler custody settles.
  assert.equal(h.pool.planetary.getLane(laneID).inTransit, 40);
  h.pool.settleTransfer({ corporationID: mining.corporationID, token: "drain", delivered: true, nowMs: 4 * HOUR_MS });
  assert.equal(h.pool.planetary.getLane(laneID), null);
});

test("PI operators come from travel-block slots: totals, miners and combat are untouched at every tier", () => {
  for (const target of [1_000, 2_000, 3_000, 4_000, 5_000]) {
    const data = placement.populationFactionRoleTargets(target);
    const plan = allocatePiOperatorSlots(data, resolveConfig({ operatorsPerFaction: 2 }));
    for (const [factionID, row] of Object.entries(plan)) {
      const sum = values => Object.values(values).reduce((total, value) => total + value, 0);
      assert.equal(row.piOperators, 2, `${target}/${factionID}`);
      assert.equal(sum(row.after), sum(row.before));
      for (const role of ["miner", "courier", "market_operator", "manufacturer", "hauler", "escort", "police", "highsec_pirate", "combat"]) {
        assert.equal(row.after[role], row.before[role]);
      }
      assert.ok(row.after.shuttle >= 1, "the industry network wing keeps its shuttle");
    }
  }
  const three = allocatePiOperatorSlots(placement.populationFactionRoleTargets(1_000), resolveConfig({ operatorsPerFaction: 3 }));
  assert.ok(Object.values(three).some(row => row.blocker === "PI_OPERATOR_TRAVEL_SLOTS_EXHAUSTED"));
  assert.equal(resolveConfig({ operatorsPerFaction: 9 }).operatorsPerFaction, 3);
  assert.equal(resolveConfig({ operatorsPerFaction: 1 }).operatorsPerFaction, 2);
});

test("operator designation is stable, keeps saved slots and never takes a network-wing pilot", () => {
  const f = mining.factionID;
  const flights = [
    { flightID: "b", homeFactionID: f, coverageRole: "shuttle", coverage: { key: `allocation:${f}:shuttle:1` } },
    { flightID: "a", homeFactionID: f, coverageRole: "shuttle", coverage: { key: `allocation:${f}:shuttle:0` } },
    { flightID: "c", homeFactionID: f, coverageRole: "shuttle", coverage: { key: `allocation:${f}:shuttle:2` } },
    { flightID: "net", homeFactionID: f, coverageRole: "shuttle", coverage: { key: `allocation:${f}:shuttle:mixed:0` } },
    { flightID: "miner", homeFactionID: f, coverageRole: "miner", coverage: { key: `allocation:${f}:miner:0` } },
  ];
  assert.deepEqual(designateOperators(flights, f, 2).map(row => row.flightID), ["a", "b"]);
  assert.deepEqual(designateOperators(flights, f, 2, [`allocation:${f}:shuttle:2`]).map(row => row.flightID), ["c", "a"]);
  assert.deepEqual(designateOperators(flights.slice(3), f, 2), []);
});

test("converted single-pilot travel places retain PI authority without taking ordinary haulers", () => {
  const f = mining.factionID;
  const flights = [
    { flightID: "converted", homeFactionID: f, coverageRole: "hauler", actorIDs: ["pilot"],
      coverageKey: `allocation:${f}:shuttle:0` },
    { flightID: "legacy", homeFactionID: f, coverageRole: "shuttle",
      coverageKey: `allocation:${f}:shuttle:1` },
    { flightID: "ordinary", homeFactionID: f, coverageRole: "hauler", actorIDs: ["pilot"],
      coverageKey: `allocation:${f}:hauler:0` },
    { flightID: "wing", homeFactionID: f, coverageRole: "hauler", actorIDs: ["one", "two", "three"],
      coverageKey: `allocation:${f}:shuttle:2` },
    { flightID: "market", homeFactionID: f, coverageRole: "market_operator", actorIDs: ["pilot"],
      coverageKey: `allocation:${f}:shuttle:3` },
  ];
  assert.deepEqual(designateOperators(flights, f, 3).map(row => row.flightID), ["converted", "legacy"]);
  assert.deepEqual(designateOperators(flights, f, 2, [`allocation:${f}:shuttle:1`])
    .map(row => row.flightID), ["legacy", "converted"]);
  assert.deepEqual(designateOperators(flights.slice(2), f, 2), []);
});

test("planet selection prefers territory, covers missing planet types nearby, and blocks unknown types", () => {
  const needs = recipeNeeds(catalog);
  const candidates = [
    { planetID: 1, typeID: 11, systemID: 1 }, { planetID: 2, typeID: 2016, systemID: 1 },
    { planetID: 3, typeID: 12, systemID: 2, outsideTerritory: true, jumps: 1 },
    { planetID: 4, typeID: 2063, systemID: 3, outsideTerritory: true, jumps: 2 },
    { planetID: 5, typeID: 13, systemID: 3, outsideTerritory: true, jumps: 2 },
    { planetID: 6, typeID: 2017, systemID: 2, outsideTerritory: true, jumps: 1 },
    { planetID: 7, typeID: 30889, systemID: 1 },
    // Data Chips need Felsic Magma, which only Lava gives.
    { planetID: 8, typeID: 2015, systemID: 3, outsideTerritory: true, jumps: 2 },
  ];
  const picked = selectPlanets({ catalog, candidates, needs, maxPlanets: 10 });
  assert.equal(picked.blockedTypes, 1);
  assert.equal(picked.planets[0].outsideTerritory, undefined);
  assert.deepEqual(picked.missingSpecies, []);
  const { lanes, blocked } = assignLanes({ catalog, planets: picked.planets, needs, lanesPerPlanet: 2 });
  assert.deepEqual(blocked, []);
  assert.deepEqual([...new Set(lanes.map(row => row.typeID))].sort(), [...needs.keys()].sort());
  const poor = selectPlanets({ catalog, candidates: candidates.slice(0, 1), needs, maxPlanets: 10 });
  assert.ok(poor.missingNames.length > 0);
  assert.ok(assignLanes({ catalog, planets: poor.planets, needs, lanesPerPlanet: 2 }).blocked
    .every(row => row.blocker === "PI_PLANET_TYPE_MISSING"));
});
