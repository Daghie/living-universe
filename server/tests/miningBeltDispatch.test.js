"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");
const { createPirateMining } = require("../src/_secondary/pirateMining");

function fixture(count = 3) {
  const state = { flights: {} }, route = { kind: "duty", systemID: 1, dutyAnchorID: 101, resourceFamily: "ore" };
  const belts = Array.from({ length: count }, (_, i) => ({ itemID: 101 + i, position: { x: i, y: 0, z: 0 } }));
  let rocks = belts.map(b => ({ beltID: b.itemID, remainingQuantity: 1, yieldKind: "ore", yieldTypeID: 1230 }));
  let surveys = 0, fits = 0;
  const dispatch = createMiningBeltDispatch({ flights: () => state.flights, route: () => route,
    belts: id => id === 1 ? belts : [], moonOre: id => id === 45510,
    mineables: () => { surveys++; return rocks; },
    snapshots: flight => { fits++; return [{ typeID: flight.allowedTypeID || 1230 }]; },
    compatible: (snapshot, rock) => snapshot.typeID === rock.yieldTypeID,
    reserve(flight, selectedRoute, beltID) {
      flight.miningBeltReservation = { systemID: selectedRoute.systemID, beltID,
        cycleNumber: (flight.miningCycleNumber || 0) + 1 };
    } });
  function miner(id, extra = {}) {
    return state.flights[id] = { flightID: id, family: "miner", currentSystemID: 1,
      resourceFamily: "ore", phase: "docked", rung: 3, homeCorporationID: 10, homeFactionID: 20,
      operationalBaseStationID: 100, ...extra };
  }
  function depart(flight, nowMs = 1) {
    if (dispatch.prepareDeparture(flight, route, nowMs)) return false;
    dispatch.claimDeparture(flight, route); flight.phase = "virtual_duty_departure"; return true;
  }
  function pirates(overrides = {}) {
    return createPirateMining({ state: () => state, beltDispatch: dispatch,
      mark() {}, supplied: () => true, holdUnits: () => 0,
      destinations: () => [{ systemID: 1, systemIDs: [1] }],
      site(_systemID, _moon, typeID, selection) {
        const selected = selection.pass.select(selection.miner, { ...route,
          yieldTypeIDs: typeID ? [typeID] : undefined }, selection.nowMs, { first: true, pirate: true });
        selection.reason = selected.reason;
        return selected.belt && { ...route, dutyAnchorID: selected.belt.itemID, anchorID: selected.belt.itemID, typeID };
      }, journeys: { assign(id, input) { state.flights[id].missionJourney = input; return { success: true }; } },
      ...overrides });
  }
  return { state, route, dispatch, miner, depart, pirates, get surveys() { return surveys; }, get fits() { return fits; },
    set rocks(value) { rocks = value; } };
}

test("one pass dispatches two wings to separate finite belts and leaves surplus wings waiting", () => {
  const f = fixture(2), wings = [f.miner("first"), f.miner("second"), f.miner("surplus")];
  f.dispatch.withPass(() => {
    assert.equal(f.depart(wings[0]), true); assert.equal(f.depart(wings[1]), true);
    assert.equal(f.depart(wings[2]), false);
  });
  assert.equal(new Set(wings.slice(0, 2).map(w => w.miningBeltReservation.beltID)).size, 2);
  assert.equal(wings[2].phase, "docked");
  assert.equal(wings[2].lastTransitionReason, "waiting-for-ore-system");
  assert.equal(wings[2].nextTransitionAtMs, 15001);
  assert.equal(wings[2].miningManifest, undefined);
});

test("outbound, mining and a return still at the belt exclude a second wing across factions", () => {
  for (const phase of ["virtual_duty_departure", "duty", "virtual_duty_return", "returning_to_station"]) {
    const f = fixture(1), working = f.miner("working", { phase, homeFactionID: 99,
      miningManifest: { systemID: 1, beltID: 101, resourceFamily: "ore" } });
    const waiting = f.miner("waiting");
    assert.equal(f.depart(waiting), false, phase);
    assert.equal(f.surveys, 0, "a fully occupied system needs no ore-baseline survey");
    assert.equal(f.fits, 0, "a fully occupied system needs no fitted-channel rebuild");
    working.phase = "docked";
    assert.equal(f.depart(waiting, 15001), true, "the next pass sees the docked return");
  }
});

test("pirate outbound destinations are reserved before arrival and returns release only after leaving", () => {
  const f = fixture(1), working = f.miner("pirate", { pirateMining: { resource: "ore" },
    phase: "docked", currentSystemID: 9, lowsecExpedition: { status: "rendezvous", site: { ...f.route, anchorID: 101 } } });
  const waiting = f.miner("empire");
  assert.equal(f.depart(waiting), false, "a docked rendezvous already owns its destination");
  working.lowsecExpedition.status = "returning"; working.currentSystemID = 1;
  assert.equal(f.depart(waiting), false, "the returning wing is still at the site");
  working.currentSystemID = 9;
  assert.equal(f.depart(waiting), true, "the return has left the destination system");
});

test("an older pirate trip reserves its actual manifest belt and excludes settled delivery history", () => {
  for (const status of ["mining", "returning"]) {
    const f = fixture(2), working = f.miner("pirate", { phase: "duty", pirateMining: { resource: "ore" },
      lowsecExpedition: { status, site: { ...f.route, anchorID: 101 } },
      miningManifest: { systemID: 1, beltID: 102, resourceFamily: "ore", depositStatus: null,
        completedAtMs: status === "returning" ? 1 : 0 } });
    const waiting = f.miner("empire");
    assert.equal(f.depart(waiting), true);
    assert.equal(waiting.miningBeltReservation.beltID, 101, "the old site's unused belt is free; its actual belt is taken");
    assert.equal(working.miningManifest.beltID, 102, "indexing never moves an existing trip or its cargo");
  }
  const f = fixture(2);
  f.miner("pirate", { phase: "docked", currentSystemID: 9, pirateMining: { resource: "ore" },
    lowsecExpedition: { status: "rendezvous", site: { ...f.route, anchorID: 101 } },
    miningManifest: { systemID: 1, beltID: 102, resourceFamily: "ore", depositStatus: "delivered" } });
  const waiting = f.miner("empire");
  assert.equal(f.depart(waiting), true);
  assert.equal(waiting.miningBeltReservation.beltID, 102, "a settled previous manifest cannot replace the new outbound destination");
});

test("pirate home and supply trips share belt claims with ordinary empire wings in both launch orders", () => {
  for (const pirateFirst of [false, true]) for (const supply of [false, true]) {
    const f = fixture(2), empire = f.miner("empire"), pirate = f.miner("pirate", { pirateMining: { resource: "ore" } });
    const dispatch = f.pirates(supply ? { destinations: () => [],
      supplyTargets: () => new Map([[10, [{ systemID: 1, systemIDs: [1], typeID: 1230, requiresEscort: false }]]]) } : {});
    if (pirateFirst) { dispatch(1); assert.equal(f.depart(empire), true); }
    else { assert.equal(f.depart(empire), true); dispatch(1); }
    assert.ok(pirate.lowsecExpedition, `${pirateFirst}:${supply}`);
    assert.equal(Boolean(pirate.lowsecExpedition.supply), supply);
    assert.notEqual(pirate.lowsecExpedition.site.dutyAnchorID, empire.miningBeltReservation.beltID);
  }
});

test("a depleted or incompatible belt never receives another wing, including after a new pass", () => {
  const f = fixture(2), waiting = f.miner("waiting");
  f.rocks = [{ beltID: 101, yieldTypeID: 999, remainingQuantity: 100 },
    { beltID: 102, yieldTypeID: 1230, remainingQuantity: 0 }];
  assert.equal(f.depart(waiting), false);
  f.rocks = [{ beltID: 102, yieldTypeID: 1230, remainingQuantity: 1 }];
  assert.equal(f.depart(waiting, 15001), true, "today's one-positive-unit test is retained");
  assert.equal(waiting.miningBeltReservation.beltID, 102);
});

test("an ore departure after a completed ice or gas trip reserves its new belt across passes", () => {
  for (const resourceFamily of ["ice", "gas"]) {
    const f = fixture(1), restored = f.miner("restored", { miningManifest: {
      beltID: 101, resourceFamily, completedAtMs: 1, depositedAtMs: 2, depositStatus: "delivered" } });
    const waiting = f.miner("waiting");
    assert.equal(f.depart(restored), true, "a settled old manifest cannot bypass the new ore departure gate");
    assert.equal(restored.miningBeltReservation.beltID, 101);
    assert.equal(f.depart(waiting), false, "an outbound ore reservation takes priority over the old resource family");
    assert.equal(waiting.lastTransitionReason, "waiting-for-ore-system");
    assert.equal(restored.miningManifest.resourceFamily, resourceFamily, "existing delivery history is preserved");
  }
});

// Owner decisions A/B, 7 Oct: each separate site owns one wing; native moon
// ore shares its ordinary belt. These replace the former system exclusions.
test("separate anomalies, deposits, ice fields and whole gas sites share a system without sharing a site", () => {
  for (const [resourceFamily, instanceID] of [["ore", "ore-anomaly"], ["ore", "home-deposit"],
    ["ice", "ice-field"], ["gas", "gas-site"]]) {
    const f = fixture(2), first = f.miner("first"), second = f.miner("second"), third = f.miner("third");
    const pass = f.dispatch.createPass([]);
    const one = { ...f.route, resourceFamily, instanceID, siteID: 201, dutyAnchorID: 201, entityIDs: [901, 902] };
    const two = { ...one, instanceID: instanceID + "-2", siteID: 202, dutyAnchorID: 202, entityIDs: [903] };
    pass.claim(first, one, true);
    assert.equal(pass.canUse(two, second), true);
    pass.claim(second, two, true);
    assert.equal(pass.canUse(one, third), false);
    assert.equal(pass.canUse({ ...one, entityIDs: [902] }, third), false, "gas clouds share their whole site's claim");
    assert.equal(pass.canUse(two, third), false);
    assert.equal(pass.canUse(f.route, third), true, "an independent belt remains free");
    pass.claim(third, f.route, true);
    assert.equal(pass.canUse(one, third), false, "a belt wing cannot invade an occupied anomaly");
    assert.equal(pass.canUse({ ...f.route, dutyAnchorID: 102 }, first, true), true);
    first.lowsecExpedition = { status: "outbound", site: one };
    second[resourceFamily === "gas" ? "gasExpedition" : resourceFamily === "ice" ? "knownSpaceIceExpedition" : "lowsecExpedition"] = { status: "mining", site: two };
    const restored = f.dispatch.createPass(Object.values(f.state.flights));
    assert.equal(restored.canUse(one, third), false, "saved outbound claims survive the next pass");
    assert.equal(restored.canUse(two, third), false);
  }
});

test("typed native moon ore and ordinary ore cannot be claimed by different wings in one belt", () => {
  const f = fixture(2), ore = f.miner("ore"), moon = f.miner("moon", { pirateMining: { resource: "moon" } });
  for (const moonFirst of [false, true]) {
    const pass = f.dispatch.createPass([]);
    const site = { ...f.route, typeID: 45510, yieldTypeIDs: [45510], entityIDs: [900] };
    assert.equal(pass.isBelt(site, moon), true);
    pass.claim(moonFirst ? moon : ore, moonFirst ? site : f.route, true);
    assert.equal(pass.canUse(moonFirst ? f.route : site, moonFirst ? ore : moon), false);
    assert.equal(pass.canUse({ ...site, dutyAnchorID: 102 }, moonFirst ? ore : moon), true);
    assert.equal(pass.canUse({ ...site, instanceID: "legacy-moon", dutyAnchorID: 201 }, moonFirst ? ore : moon), true);
  }
});

test("a dispatch scans unrelated flights once and surveys one system once, then forgets both snapshots", () => {
  const f = fixture(40), wings = Array.from({ length: 32 }, (_, i) => f.miner(`wing-${i}`));
  for (let i = 0; i < 5000; i++) f.state.flights[`other-${i}`] = { family: "hauler", phase: "docked" };
  let scans = 0;
  f.state.flights = new Proxy(f.state.flights, { ownKeys(target) { scans++; return Reflect.ownKeys(target); } });
  f.dispatch.withPass(() => { for (const wing of wings) assert.equal(f.depart(wing), true); });
  assert.equal(scans, 1); assert.equal(f.surveys, 1); assert.equal(f.fits, 32);
  assert.equal(new Set(wings.map(w => w.miningBeltReservation.beltID)).size, 32);
  f.dispatch.withPass(() => {});
  assert.equal(scans, 1, "a pass with no departure creates no occupancy index");
  f.rocks = [];
  const later = f.miner("later");
  assert.equal(f.depart(later, 15001), false);
  assert.equal(scans, 2); assert.equal(f.surveys, 2, "resource changes are visible next pass");
});

test("the production pirate adapter selects another ore belt and selects separate free home deposits", t => {
  let ports, deposits = [], seeded = 0;
  t.mock.method(require("../src/space/npc/ambientTraffic/livingLowsecExpeditions"), "createExpeditions", () => ({}));
  t.mock.method(require("../src/_secondary/pirateMining"), "createPirateMining", d => { ports = d; return () => {}; });
  t.mock.method(require("../src/space/npc/ambientTraffic/livingEconomyReprocessing"), "listOreGoods", () => []);
  t.mock.method(require("../src/services/mining/lowsecAnomalyResources"), "list", () => deposits);
  t.mock.method(require("../src/services/mining/lowsecAnomalyResources"), "seed", () => { seeded++; });
  const f = fixture(2), empire = f.miner("empire"), pirate = f.miner("pirate", { pirateMining: { resource: "ore" } });
  require("../src/space/npc/ambientTraffic/livingLowsecExpeditionRuntime").createExpeditionRuntime({
    world: { getAsteroidBeltsForSystem: () => [] }, state: () => f.state });
  assert.equal(f.depart(empire), true);
  for (const typeID of [0, 1230]) {
    const selection = { pass: f.dispatch.createPass(Object.values(f.state.flights)), miner: pirate, nowMs: 1 };
    const selected = ports.site(1, false, typeID, selection);
    assert.ok(selected);
    assert.notEqual(selected.dutyAnchorID, empire.miningBeltReservation.beltID);
  }
  f.rocks = [];
  const empty = { pass: f.dispatch.createPass(Object.values(f.state.flights)), miner: pirate, nowMs: 1 };
  assert.equal(ports.site(1, false, 1230, empty), null);
  assert.equal(empty.reason, "empty");
  assert.equal(ports.unavailable(1230, 1, 1), false, "a wing-specific ore/fit miss cannot hide a source from another wing");
  deposits = [{ instanceID: "home-deposit", anchor: { itemID: 999, position: { x: 1, y: 2, z: 3 } },
    rocks: [{ itemID: 1000 }] }];
  for (const typeID of [0, 1230]) {
    const selection = { pass: f.dispatch.createPass(Object.values(f.state.flights)), miner: pirate, nowMs: 1 };
    assert.equal(ports.site(1, false, typeID, selection).instanceID, "home-deposit");
  }
  assert.equal(seeded, 2, "a deposit is free even while a different belt is occupied");
  empire.phase = "docked";
  const free = { pass: f.dispatch.createPass(Object.values(f.state.flights)), miner: pirate, nowMs: 1 };
  const selected = ports.site(1, false, 1230, free);
  assert.equal(selected.instanceID, "home-deposit");
  assert.deepEqual(selected.entityIDs, [1000]);
  assert.equal(seeded, 3);
  free.pass.claim(pirate, selected, true);
  assert.equal(free.pass.canUse(selected, empire), false);

  for (const kind of ["home-deposit", "ore-anomaly"]) {
    deposits = [999, 1999].map(anchorID => ({ instanceID: `${kind}-${anchorID}`,
      anchor: { itemID: anchorID, position: { x: anchorID, y: 0, z: 0 } },
      rocks: [{ itemID: anchorID + 1 }] }));
    const pass = f.dispatch.createPass([]);
    const first = ports.site(1, false, 1230, { pass, miner: pirate, nowMs: 1 });
    pass.claim(pirate, first, true);
    const second = ports.site(1, false, 1230, { pass, miner: empire, nowMs: 1 });
    assert.equal(first.instanceID, `${kind}-999`);
    assert.equal(second.instanceID, `${kind}-1999`);
    pass.claim(empire, second, true);
    assert.equal(ports.site(1, false, 1230, { pass, miner: f.miner(`third-${kind}`), nowMs: 1 }), null);
  }
});

test("pirate trips have no count cap and still reserve one wing per free site", () => {
  for (const behind of [false, true]) {
    const f = fixture(32), factionCount = behind ? 1 : 6;
    for (let faction = 0; faction < factionCount; faction++) for (let i = 0; i < 8; i++)
      f.miner(`pirate-${faction}-${i}`, { homeCorporationID: 10 + faction, homeFactionID: 20 + faction,
        pirateMining: { resource: "ore" } });
    const dispatch = f.pirates({ destinations: () => [], supplyTargets() {
      const targets = new Map(Array.from({ length: factionCount }, (_, faction) => [10 + faction,
        [{ systemID: 1, systemIDs: [1], typeID: 1230, requiresEscort: false }]]));
      return targets;
    } });
    const active = () => Object.values(f.state.flights).filter(flight => flight.lowsecExpedition?.supply);
    for (let minute = 0; minute < 16; minute++) {
      const before = active().length;
      dispatch(1 + minute * 60000);
      // Owner decision, 14 Oct 2026: no trip caps; only the thirty-two finite sites bound starts.
      assert.equal(active().length - before, minute === 0 ? Math.min(32, factionCount * 8) : 0);
      const sameMinute = active().length;
      dispatch(15001 + minute * 60000);
      assert.equal(active().length, sameMinute);
      // Owner decision, 14 Oct 2026: no world trip cap; every available site can be occupied.
      assert.equal(active().length, Math.min(32, factionCount * 8));
      for (let faction = 0; faction < factionCount; faction++)
        // Owner decision, 14 Oct 2026: no faction trip cap; preserve crew order and finite site claims.
        assert.equal(active().filter(flight => flight.homeFactionID === 20 + faction).length,
          Math.min(8, Math.max(0, 32 - faction * 8)));
    }
    // Owner decision, 14 Oct 2026: no trip caps; eight crews in one faction or thirty-two free sites.
    assert.equal(active().length, behind ? 8 : 32);
    assert.equal(new Set(active().map(flight => flight.lowsecExpedition.site.anchorID)).size, active().length);
  }
});

test("a new outbound trip reserves its new site rather than a settled previous site's history", () => {
  const f = fixture();
  for (const [family, property] of [["ore", "lowsecExpedition"], ["ice", "knownSpaceIceExpedition"], ["gas", "gasExpedition"]]) {
    const old = { systemID: 1, dutyAnchorID: 201, instanceID: 301, resourceFamily: family };
    const next = { ...old, dutyAnchorID: 202, instanceID: 302 };
    const wing = { flightID: `next-${family}`, family: "miner", phase: "mission_waiting", currentSystemID: 1,
      [property]: { status: "outbound", site: next, resourceFamily: family },
      miningManifest: { currentSite: old, depositStatus: "delivered", depositedAtMs: 10 } };
    const pass = f.dispatch.createPass([wing]);
    assert.equal(pass.canUse(old, { flightID: "new" }), true);
    assert.equal(pass.canUse(next, { flightID: "new" }), false);
  }
});
