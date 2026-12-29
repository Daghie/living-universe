"use strict";

require("./helpers/testEnv")();

// playerCorporations/wiring's PI pieces over fake eve.js modules: buildPi hands back the
// planner, eve.js calls, colonies and rates; buildCorpWork builds the two-day
// pickups from them with the real adapters (hull, hold, stacks, consume, wallet).

const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

const { buildCorpWork, buildPi, piHolds } = require("../src/_secondary/playerCorporations/wiring");
const { createMemberLedger, PLANNING_TABLE } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const fakes = require("./helpers/playerCorp/piFakes");

const CORP = 98000001;
const MEMBER = 90000001;
const BARREN = 40900001;
const BASE_STATION = 60900001;
const BASE_SYSTEM = 30900002;
const PLANET_SYSTEM = 30900001;
const OFFICE = 777;
const HULL_ITEM = 5001;
const PI_SHIP_TYPE = 655;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 12, 12, 0, 0);

// eve.js's game modules, swapped in for this test (paths normalised for Windows).
function withGameModules(modules, body) {
  const realLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    if (typeof request === "string") {
      const normal = request.replace(/\\/g, "/");
      for (const [suffix, loaded] of Object.entries(modules)) if (normal.endsWith(suffix)) return loaded;
    }
    return realLoad.call(this, request, ...rest);
  };
  const realNow = Date.now;
  const clock = { now: T0 };
  Date.now = () => clock.now;
  const finish = () => {
    Module._load = realLoad;
    Date.now = realNow;
  };
  let result;
  try {
    result = body(clock);
  } catch (error) {
    finish();
    throw error;
  }
  return Promise.resolve(result).finally(finish);
}

test("buildPi and buildCorpWork: a PI pilot's setup trip and two-day pickup run through the wiring", async () => {
  const wallet = fakes.fakeWallet({ balance: 1e9 });
  const runtime = fakes.fakePlanetRuntimeStore();
  const deposits = [];
  const granted = new Set();
  const home = {
    dropToHangar(request) {
      deposits.push(request);
      granted.add(request.key);
      return { success: true, data: { duplicate: false } };
    },
  };
  const orbital = {
    buildDefaultCustomsOfficeItemID: (planetID) => 1200000000000 + planetID,
    resolveOrbitalOrDefaultByID: (id) => ({ itemID: id, ownerID: 1000148, corporationID: 1000148, taxRates: { corporation: 0.1, standingNeutral: 0.1 } }),
    peekOrbitalOwnerID: () => 1000148,
    getTaxRate: () => 0.1,
  };
  const calculator = {
    PI_JOURNAL_ENTRY_TYPE: { PLANETARY_IMPORT_TAX: 96, PLANETARY_EXPORT_TAX: 97, PLANETARY_CONSTRUCTION: 98 },
    calculateExportTax: (pin, commodities, rate) => Object.values(commodities).reduce((sum, qty) => sum + qty, 0) * 10 * rate,
    calculateImportTax: (pin, commodities, rate) => Object.values(commodities).reduce((sum, qty) => sum + qty, 0) * 5 * rate,
  };
  const modules = {
    "services/planet/planetRuntimeStore": runtime.store,
    "services/planet/planetStaticData": fakes.fakePlanetStaticData(),
    "services/planet/planetOrbitalState": orbital,
    "services/planet/planetCostCalculator": calculator,
    "services/account/walletState": wallet.walletState,
    "services/corporation/corpWalletState": { async adjustCorporationWalletDivisionBalanceAsync() { return { success: true }; } },
    "services/_shared/referenceData": fakes.fakeReferenceData(),
    "services/market/marketTopology": { getJumpCount: () => 2 },
  };
  const repo = fakes.memoryRepo();
  const scene = { sessions: new Map() };
  const consumed = [];
  const stacks = [];
  const member = { memberID: MEMBER, name: "Pilot One", isPiPilot: true, docked: true, homeStationID: BASE_STATION, activeHullID: null, skills: {}, hulls: [{ hullID: "h1", typeID: PI_SHIP_TYPE, itemID: HULL_ITEM }] };
  const boarded = [];
  const engine = {
    worldData: { getStationByID: (id) => (id === BASE_STATION ? { stationID: id, solarSystemID: BASE_SYSTEM, stationName: "Base" } : null) },
    itemStore: {
      findItemById: (id) => (id === HULL_ITEM ? { itemID: id, locationID: OFFICE } : null),
      consumeInventoryItemQuantityIdempotent: (itemID, quantity, options) => {
        consumed.push({ itemID, quantity, key: options.receiptKey });
        return { success: true };
      },
    },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ volume: 0.1 }) },
    corporationRuntimeState: { getCorporationOffices: () => [{ officeID: OFFICE, stationID: BASE_STATION, impounded: false }] },
    space: { getSceneByDescriptor: (systemID) => (systemID === PLANET_SYSTEM ? scene : null) },
  };

  await withGameModules(modules, async (clock) => {
    const pi = buildPi({ store: null, centers: null, basePlacement: null, repo, table: "dynamicCorpPi", home });
    assert.ok(pi, "PI is built over the fake eve.js modules");
    assert.deepEqual(Object.keys(pi).sort(), ["colonies", "eveJs", "planning", "rates"]);
    assert.equal(typeof pi.planning.begin, "function");

    const workArgs = {
      pi,
      ladders: { piHullTypeIDs: () => new Set([PI_SHIP_TYPE]) },
      engine,
      getCorporationRecord: () => ({ stationID: BASE_STATION }),
      standIn: { available: true },
      readMembers: () => [member],
      holdProfile: { holdsOf: () => [{ flagID: 149, m3: 45000 }, { flagID: 5, m3: 100 }], pickupHoldOf: () => ({ flagID: 149, m3: 45000, special: true }), shipFor: () => null, accepts: () => false },
      setActiveHull: (memberID, hullID) => { boarded.push([memberID, hullID]); return { success: true }; },
      wallets: { getBalance: () => wallet.state.balance },
      divisions: { flagFor: () => 115 },
      surplusSales: null,
      listIndustryStacks: () => stacks,
      planningRepo: repo,
      getBoard: () => null,
      typeName: (typeID) => `type ${typeID}`,
    };
    const work = buildCorpWork(workArgs);
    assert.ok(work.piPickups, "the pickups are built");
    // PI phase 6: the flight is built over the same eve.js PI calls (null here: off grid only).
    let flightOver = null;
    buildCorpWork({ ...workArgs, piFlight: (eveJs) => { flightOver = eveJs; return null; } });
    assert.equal(flightOver, pi.eveJs);
    assert.equal(typeof work.piPickups.tickFlights, "function");
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), false);

    const made = pi.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P1.REACTIVE_METALS, ccLevel: 5 });
    assert.equal(made.success, true, made.errorMsg);

    // A pilot on an op flies its op hull (phase 8 live check): no trip boards it into the PI ship.
    const opLedger = createMemberLedger({ repo, table: PLANNING_TABLE });
    assert.equal(opLedger.claim(CORP, MEMBER, { kind: "op", ref: `op:${CORP}-1:${MEMBER}` }).success, true);
    const onOp = buildCorpWork({ ...workArgs, ledger: opLedger });
    await onOp.piPickups.tick(CORP);
    assert.equal(onOp.piPickups.isBusy(CORP, MEMBER), false, "no trip while the pilot is on an op");
    assert.equal(wallet.calls.length, 0, "and no setup fee");
    assert.equal(boarded.length, 0);
    assert.equal(opLedger.release(CORP, MEMBER, `op:${CORP}-1:${MEMBER}`).success, true);

    // A player in the planet's system: the trip waits.
    scene.sessions.set(1, {});
    await work.piPickups.tick(CORP);
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), false, "no trip while a player is in the system");
    assert.equal(wallet.calls.length, 0, "and no setup fee");
    scene.sessions.clear();

    // The setup trip: the fee is paid, the pilot boards the PI ship from its base.
    await work.piPickups.tick(CORP);
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), true);
    assert.equal(work.piPickups.isFlying(CORP, MEMBER, "h1"), true);
    assert.equal(work.couriers.isHauling(CORP, MEMBER), false);
    assert.match(work.piPickups.describeMember(CORP, MEMBER), /PI pickup/);
    assert.deepEqual(boarded[0], [MEMBER, "h1"]);
    assert.equal(wallet.calls.filter((call) => call.options.entryTypeID === 98).length, 1, "the setup fee, once");
    for (let minute = 0; minute < 40; minute += 1) {
      clock.now += 60 * 1000;
      await work.piPickups.tick(CORP);
    }
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), false, "the setup trip is over");
    assert.equal(deposits.length, 0, "the setup trip brings nothing home");

    // Two days later: the pickup brings goods to the base office's Industry division and charges the export tax.
    clock.now += 2 * DAY;
    for (let minute = 0; minute < 60; minute += 1) {
      await work.piPickups.tick(CORP);
      clock.now += 60 * 1000;
    }
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), false, "the pickup is over");
    assert.equal(deposits.length, 1);
    const [deposit] = deposits;
    assert.equal(deposit.corporationID, CORP);
    assert.equal(deposit.division, 1, "flag 115 is division 1");
    assert.equal(deposit.officeID, OFFICE, "the pilot's base office");
    assert.match(deposit.key, /^pi:/);
    assert.ok(deposit.items[0].quantity > 0);
    assert.equal(wallet.calls.filter((call) => call.options.entryTypeID === 97).length, 1, "the export tax, once");
    assert.equal(work.piPickups.recent(CORP).length, 2);
    assert.equal(consumed.length, 0, "an extraction colony takes no inputs");

    // C97: the next pickup's clock counts the jumps of the corp's own way (5 here, 2 the shortest), out and back.
    const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../src/_secondary/playerCorporations/jobs/couriers");
    const asked = [];
    for (const [planTrip, jumps] of [[null, 2], [(...request) => { asked.push(request.map(Number)); return { jumps: 5, detoured: true }; }, 5], [() => null, 2]]) {
      const ownRepo = fakes.memoryRepo();
      clock.now += 2 * DAY;
      await buildCorpWork({ ...workArgs, planningRepo: ownRepo, planTrip }).piPickups.tick(CORP);
      const [trip] = Object.values(ownRepo.read(PLANNING_TABLE, `/piPickups/${CORP}`).data || {});
      assert.ok(trip, `a trip left (${jumps} jumps)`);
      assert.equal(trip.arriveAtMs - trip.createdAtMs, TRIP_BASE_MS + jumps * TRIP_PER_JUMP_MS, `out, ${jumps} jumps`);
      assert.equal(trip.backMs, TRIP_BASE_MS + jumps * TRIP_PER_JUMP_MS, `back, ${jumps} jumps`);
    }
    assert.deepEqual(asked[0], [CORP, BASE_SYSTEM, PLANET_SYSTEM]);
  });
});

test("buildPi: the setup fee's virtual Command Center costs the region's lowest sell order (phase 8 live check)", async () => {
  // Live on gridcheck the market sold Command Centers at about 95,400 ISK, but
  // buildPi never handed the colonies a market price: every setup paid the
  // 90,000 base price.
  const wallet = fakes.fakeWallet({ balance: 1e9 });
  const regions = [];
  const asked = [];
  const modules = {
    "services/planet/planetRuntimeStore": fakes.fakePlanetRuntimeStore().store,
    "services/planet/planetStaticData": fakes.fakePlanetStaticData(),
    "services/planet/planetOrbitalState": null,
    "services/planet/planetCostCalculator": { PI_JOURNAL_ENTRY_TYPE: { PLANETARY_IMPORT_TAX: 96, PLANETARY_EXPORT_TAX: 97, PLANETARY_CONSTRUCTION: 98 } },
    "services/account/walletState": wallet.walletState,
    "services/corporation/corpWalletState": null,
    "services/_shared/referenceData": fakes.fakeReferenceData(),
    "space/worldData": { getSolarSystemByID: (systemID) => { regions.push(systemID); return { solarSystemID: systemID, regionID: 10900001 }; } },
  };
  const realMarket = { lowestSell: async (typeID, regionID) => { asked.push([typeID, regionID]); return 95354.55; } };
  await withGameModules(modules, async () => {
    const pi = buildPi({ store: null, centers: null, basePlacement: null, repo: fakes.memoryRepo(), table: "dynamicCorpPi", home: null, realMarket });
    assert.ok(pi);
    assert.equal(pi.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P1.REACTIVE_METALS, ccLevel: 5 }).success, true);
    const paid = await pi.colonies.paySetup(CORP, MEMBER, BARREN);
    assert.equal(paid.success, true, paid.errorMsg);
    assert.deepEqual(asked, [[2524, 10900001]], "the barren CC in the planet's region");
    assert.equal(regions[0], PLANET_SYSTEM);
    const fee = pi.colonies.get(CORP, MEMBER, BARREN).setupFee;
    assert.equal(fee.commandCenterSource, "market");
    assert.equal(fee.commandCenter, 95355);
    assert.equal(wallet.calls.filter((call) => call.options.entryTypeID === 98)[0].amount, -fee.total);
  });
});

test("buildCorpWork with a queue: the PI tick publishes the pickup and the queue's dispatcher starts it (work queue steps 3 and 5)", async () => {
  const wallet = fakes.fakeWallet({ balance: 1e9 });
  const orbital = {
    buildDefaultCustomsOfficeItemID: (planetID) => 1200000000000 + planetID,
    resolveOrbitalOrDefaultByID: (id) => ({ itemID: id, ownerID: 1000148, corporationID: 1000148, taxRates: { corporation: 0.1, standingNeutral: 0.1 } }),
    peekOrbitalOwnerID: () => 1000148,
    getTaxRate: () => 0.1,
  };
  const calculator = { PI_JOURNAL_ENTRY_TYPE: { PLANETARY_IMPORT_TAX: 96, PLANETARY_EXPORT_TAX: 97, PLANETARY_CONSTRUCTION: 98 } };
  const modules = {
    "services/planet/planetRuntimeStore": fakes.fakePlanetRuntimeStore().store,
    "services/planet/planetStaticData": fakes.fakePlanetStaticData(),
    "services/planet/planetOrbitalState": orbital,
    "services/planet/planetCostCalculator": calculator,
    "services/account/walletState": wallet.walletState,
    "services/corporation/corpWalletState": { async adjustCorporationWalletDivisionBalanceAsync() { return { success: true }; } },
    "services/_shared/referenceData": fakes.fakeReferenceData(),
    "services/market/marketTopology": { getJumpCount: () => 2 },
  };
  const repo = fakes.memoryRepo();
  const member = { memberID: MEMBER, name: "Pilot One", career: "industrialist", sub: "hauler", isPiPilot: true, docked: true, homeStationID: BASE_STATION, activeHullID: null, skills: {}, hulls: [{ hullID: "h1", typeID: PI_SHIP_TYPE, itemID: HULL_ITEM }] };
  const engine = {
    worldData: { getStationByID: (id) => (id === BASE_STATION ? { stationID: id, solarSystemID: BASE_SYSTEM, stationName: "Base" } : null) },
    itemStore: { findItemById: (id) => (id === HULL_ITEM ? { itemID: id, locationID: OFFICE } : null), consumeInventoryItemQuantityIdempotent: () => ({ success: true }) },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ volume: 0.1 }) },
    corporationRuntimeState: { getCorporationOffices: () => [{ officeID: OFFICE, stationID: BASE_STATION, impounded: false }] },
    space: { getSceneByDescriptor: () => null },
  };
  await withGameModules(modules, async () => {
    const pi = buildPi({ store: null, centers: null, basePlacement: null, repo, table: "dynamicCorpPi", home: { dropToHangar: () => ({ success: true, data: { duplicate: false } }) } });
    const ledger = createMemberLedger({ repo, table: PLANNING_TABLE });
    const queue = createWorkQueue({ repo, table: PLANNING_TABLE, ledger, members: () => [member], log: { warn() {}, info() {} } });
    const work = buildCorpWork({
      pi, queue, ledger,
      ladders: { piHullTypeIDs: () => new Set([PI_SHIP_TYPE]) },
      engine, getCorporationRecord: () => ({ stationID: BASE_STATION }), standIn: { available: true },
      readMembers: () => [member],
      holdProfile: { holdsOf: () => [], pickupHoldOf: () => ({ flagID: 149, m3: 45000, special: true }), shipFor: () => null, accepts: () => false },
      setActiveHull: () => ({ success: true }),
      wallets: { getBalance: () => wallet.state.balance },
      divisions: { flagFor: () => 115 }, surplusSales: null, listIndustryStacks: () => [], planningRepo: repo, getBoard: () => null,
      typeName: (typeID) => `type ${typeID}`,
    });
    // The corp pass runs the producers, one dispatcher pass, then afterDispatch.
    assert.ok(work.producers.includes(work.piPickups));
    assert.equal(work.afterDispatch.length, 2, "the PI colony changes and the research agents");
    assert.equal(pi.colonies.install({ corporationID: CORP, characterID: MEMBER, planetID: BARREN, product: fakes.P1.REACTIVE_METALS, ccLevel: 5 }).success, true);
    await work.piPickups.tick(CORP);
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), false, "the PI tick only publishes");
    assert.deepEqual(queue.list(CORP).map((order) => [order.orderID, order.state]), [[`pi:${MEMBER}:${BARREN}`, "open"]]);
    await queue.dispatch(CORP);
    for (const entry of work.afterDispatch) await entry.tick(CORP);
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), true);
    assert.equal(queue.get(CORP, `pi:${MEMBER}:${BARREN}`).state, "assigned");
    assert.equal(wallet.calls.filter((call) => call.options.entryTypeID === 98).length, 1, "the setup fee, once");
  });
});

test("piHolds: what the member ledger says of a PI trip, over a restart; no ledger holds nobody", () => {
  const repo = fakes.memoryRepo();
  const member = { corporationID: CORP, characterID: MEMBER };
  const ref = `pi:${MEMBER}:${BARREN}`;
  const ledger = createMemberLedger({ repo, table: PLANNING_TABLE });
  const ask = (holds) => [holds.onTrip(member), holds.busy(CORP, MEMBER, BARREN), holds.busy(CORP, MEMBER, BARREN + 1), holds.busy(CORP + 1, MEMBER, BARREN)];
  assert.deepEqual(ask(piHolds(null)), [false, false, false, false]);
  assert.deepEqual(ask(piHolds(ledger)), [false, false, false, false]);
  ledger.claim(CORP, MEMBER, { kind: "pi", ref });
  assert.deepEqual(ask(piHolds(createMemberLedger({ repo, table: PLANNING_TABLE }))), [true, true, false, false]);
  ledger.release(CORP, MEMBER, ref);
  ledger.claim(CORP, MEMBER, { kind: "op", ref: "op:1" });
  assert.deepEqual(ask(piHolds(ledger)), [false, false, false, false]);
});

test("buildPi: the ledger is the picker's busy, the mining floor and worldData are belowFloor, and buildCorpWork's pickups ask it", async () => {
  const wallet = fakes.fakeWallet({ balance: 1e9 });
  const security = { [PLANET_SYSTEM]: 0.9 };
  const modules = {
    "services/planet/planetRuntimeStore": fakes.fakePlanetRuntimeStore().store,
    "services/planet/planetStaticData": fakes.fakePlanetStaticData(),
    "services/planet/planetOrbitalState": null,
    "services/planet/planetCostCalculator": { PI_JOURNAL_ENTRY_TYPE: { PLANETARY_IMPORT_TAX: 96, PLANETARY_EXPORT_TAX: 97, PLANETARY_CONSTRUCTION: 98 } },
    "services/account/walletState": wallet.walletState,
    "services/corporation/corpWalletState": null,
    "services/_shared/referenceData": fakes.fakeReferenceData(),
    "services/market/marketTopology": { getJumpCount: () => 2 },
    "space/worldData": { getSolarSystemByID: (systemID) => ({ solarSystemID: systemID, regionID: 1, security: security[systemID] }) },
  };
  const repo = fakes.memoryRepo();
  const member = { memberID: MEMBER, name: "Pilot One", isPiPilot: true, piStep: 1, docked: true, homeStationID: BASE_STATION, activeHullID: null, skills: { 2505: 5 }, hulls: [{ hullID: "h1", typeID: PI_SHIP_TYPE, itemID: HULL_ITEM }] };
  const engine = {
    worldData: { getStationByID: () => ({ solarSystemID: BASE_SYSTEM, stationName: "Base" }) },
    itemStore: { findItemById: (id) => (id === HULL_ITEM ? { itemID: id, locationID: OFFICE } : null) },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ volume: 0.1 }) },
    corporationRuntimeState: { getCorporationOffices: () => [{ officeID: OFFICE, stationID: BASE_STATION, impounded: false }] },
    space: { getSceneByDescriptor: () => null },
  };
  await withGameModules(modules, async () => {
    const ledger = createMemberLedger({ repo, table: PLANNING_TABLE });
    const area = { systems: [{ systemID: PLANET_SYSTEM, jumps: 0 }] };
    const pi = buildPi({
      store: { getMember: () => ({ characterID: MEMBER }) },
      centers: { of: () => ({ floors: { mining: { industrial_command: 0.5 } } }) },
      basePlacement: { workAreaOf: () => ({ solarSystemID: BASE_SYSTEM, radius: 1, floor: 0 }), areaSystems: () => area.systems },
      repo, table: PLANNING_TABLE, home: null, ledger,
    });
    const pass = () => pi.planning.begin(CORP, [member]).finish({});
    pass();
    const [record] = pi.colonies.list(CORP);
    const here = () => Boolean(pi.colonies.get(CORP, MEMBER, record.planetID));
    // Unpaid and outside the area: the ledger's hold keeps it, without it it goes.
    area.systems = [{ systemID: BASE_SYSTEM, jumps: 0 }];
    ledger.claim(CORP, MEMBER, { kind: "pi", ref: `pi:${MEMBER}:${record.planetID}` });
    pass();
    assert.equal(here(), true);
    ledger.release(CORP, MEMBER, `pi:${MEMBER}:${record.planetID}`);
    pass();
    assert.equal(here(), false);

    // belowFloor, from worldData's security and the corp's floor, reaches the pickups.
    area.systems = [{ systemID: PLANET_SYSTEM, jumps: 0 }];
    pass();
    const work = buildCorpWork({
      pi, ledger, engine, ladders: { piHullTypeIDs: () => new Set([PI_SHIP_TYPE]) },
      getCorporationRecord: () => ({ stationID: BASE_STATION }), standIn: { available: true }, readMembers: () => [member],
      holdProfile: { holdsOf: () => [], pickupHoldOf: () => ({ flagID: 149, m3: 45000, special: true }), shipFor: () => null, accepts: () => false },
      setActiveHull: () => ({ success: true }), wallets: { getBalance: () => 1e9 }, divisions: { flagFor: () => 115 },
      surplusSales: null, listIndustryStacks: () => [], planningRepo: repo, getBoard: () => null, typeName: (typeID) => `type ${typeID}`,
    });
    security[PLANET_SYSTEM] = 0.2;
    assert.equal(pi.planning.belowFloor(CORP, PLANET_SYSTEM), true);
    await work.piPickups.tick(CORP);
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), false);
    assert.match(work.piPickups.describe(CORP).info[0], /under the PI ship's security floor/);
    security[PLANET_SYSTEM] = 0.5;
    await work.piPickups.tick(CORP);
    assert.equal(work.piPickups.isBusy(CORP, MEMBER), true);
  });
});
