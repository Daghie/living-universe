"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;
const helpers = require("./helpers/livingWorld");

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("home-duty-watched-world-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

// A materialized empire home-duty mining wing with a player on its grid (#334).
function fixture(t, { actorCount = 2, systemID = helpers.DEFAULT_SYSTEM_ID, beltID = 0, factionID = 500001, tier = "specialist", yieldTypeIDs = [], now = 1_800_000_000_000 } = {}) {
  // Stock 261108.1 rolls Math.random() belt-rat spawns every 30 s for a player ship sitting at a
  // belt (beltRatRuntime.tickScene from scene/tick.js). This file's watcher sits at the belt beside
  // a controlled LU wing; on a bad roll a pirate group spawns, aggresses the miners and they leave
  // before ore rises. Keep stock's random rats out of this fixture (as nativeEscortDefenseWorld).
  t.mock.property(require("../src/config"), "asteroidBeltNpcRatsEnabled", false);
  const space = require("../src/space/runtime");
  const world = require("../src/space/worldData");
  const homeSystem = systemID;
  const home = world.getStationsForSystem(homeSystem)[0];
  const belt = world.getAsteroidBeltsForSystem(homeSystem).find(row => !beltID || row.itemID === beltID);
  assert.ok(belt, "the test system needs an asteroid belt");
  const canonicalKey = require("../src/space/runtime/sceneIdentity").buildSolarSystemSceneKey(homeSystem);
  const previousScene = space.scenes.get(canonicalKey);
  space.scenes.delete(canonicalKey);   // Only this test process's already-cleaned fixture scene.
  const scene = space.ensureScene(homeSystem);
  assert.notEqual(scene, previousScene, "precondition: this fixture has a fresh native scene");
  assert.equal(scene.sceneKey, canonicalKey);
  assert.ok(scene.staticEntities.some(e => e.kind === "asteroid" &&
    require("../src/services/mining/miningRuntimeState").getMineableState(scene, e.itemID)?.beltID === belt.itemID),
    "precondition: the full native factory initialized real belt asteroids");
  require("../src/services/mining/miningResourceSiteService").handleSceneCreated(scene);
  const employer = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS
    .find(row => row.factionID === factionID && row.specialty === "mining");
  const profiles = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const data = require("../src/space/npc/npcData");
  const doctrineID = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog")
    .getMiningFits(tier).ore.doctrineID;
  const actors = Array.from({ length: actorCount }, (_unused, i) => {
    const profileID = profiles.getLivingProfileID(doctrineID), profile = data.getNpcProfile(profileID);
    return helpers.actor(`duty-pilot-${i}`, { ...data.getNpcLoadout(profile.loadoutID).governance,
      role: "miner", profileID, shipTypeID: profile.shipTypeID, skillTier: tier,
      homeStationID: home.itemID, flightID: "duty-wing", currentSystemID: homeSystem,
      corporationID: employer.corporationID, factionID, pilot: { characterID: 99090301 + i } });
  });
  const flight = helpers.flight("duty-wing", actors, { spawnGroupID: "living_jita_miner_wing_barge", currentSystemID: homeSystem, routeID: "duty-route", currentNodeIndex: 0,
    direction: 1, phase: "duty", materialized: false, entityIDs: [], nextTransitionAtMs: now + 3_600_000,
    homeCorporationID: employer.corporationID, homeFactionID: factionID, homeSystemID: homeSystem,
    empireTerritoryRevision: 1, homeStationID: home.itemID, operationalBaseStationID: home.itemID });
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const economy = createLivingEconomyRuntime({ marketDaemonClient: new Proxy({}, {
    get: () => () => { throw Error("FORBIDDEN_TEST_MARKET"); } }) });
  economy._testing.setRuntimeStateForTest(helpers.buildEconomyState({ ready: true }), now);
  const universe = createLivingUniverseRuntime({ spaceRuntime: space,
    config: { miningMissionsEnabled: true, livingUniverseMaterializationsPerTick: 10 },
    livingEconomyRuntime: economy, log: { info() {}, debug() {}, warn() {} } });
  const corporateTerritories = { rules: { empireTerritoryRevision: 1, hosting: [{
    corporationID: employer.corporationID, stationID: home.itemID,
    ownerCorporationID: home.corporationID, reason: "controlled authorized fixture" }] },
    corporations: [{ corporationID: employer.corporationID, factionID: employer.factionID, specialty: "mining",
      bases: [{ stationID: home.itemID, systemID: homeSystem, operatingSystemIDs: [homeSystem], routeIDs: [flight.routeID] }] }] };
  const { state } = helpers.installUniverse({ runtime: universe, actors, flights: [flight], nowMs: now, corporateTerritories });
  const ledger = universe.machines.getCorporationStockLedger(); ledger.clear();
  ledger.factionAccess.configure(state);
  assert.equal(ledger.factionAccess.authorize(employer, home.itemID), true);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).issued, actorCount);
  const route = { routeID: flight.routeID, kind: "duty", systemID: homeSystem, systemIDs: [homeSystem],
    stationID: home.itemID, dutyAnchorID: belt.itemID, resourceFamily: "ore", station: home,
    entityIDs: [], yieldTypeIDs: typeof yieldTypeIDs === "function" ? yieldTypeIDs(scene) : yieldTypeIDs };
  universe._testing.setRouteDefinitionsForTest([route]);
  scene.sessions.set(99090101, { characterID: 99090101 });
  scene.simTimeMs = now; scene.lastWallclockTickAt = now;
  assert.equal(scene.simTimeMs, now, "precondition: the new native scene starts on the fixture clock");
  let time = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => time);
  t.after(() => { universe.machines.cleanupPhysicalFlight(flight); scene.sessions.clear(); });
  return { space, scene, universe, flight, route, state, actors, economy, home, belt,
    now, clock: { get: () => time, set: value => { time = value; } } };
}

function snapshot(f) {
  const ops = require("../src/services/mining/miningNpcOperations");
  const state = require("../src/services/mining/miningRuntimeState");
  const fleet = f.flight.miningFleetID ? ops.getManagedMiningFleet(f.flight.miningFleetID,
    { operatorKind: "living_universe", operatorID: f.flight.flightID }) : null;
  const ships = f.actors.map(actor => f.scene.getEntityByID(actor.liveEntityID)).filter(Boolean);
  return { phase: f.flight.phase, reason: f.flight.lastTransitionReason, error: f.flight.lastError,
    materialized: f.flight.materialized,
    fleet: fleet && { state: fleet.state, ready: fleet.readyToReturn },
    ships: ships.map(ship => {
      const full = ops.getNpcMiningCargoFullState(ship, 0), lockID = [...(ship.lockedTargets?.keys() || [])][0];
      const rock = lockID && state.getMineableState(f.scene, lockID);
      return { mode: ship.mode, fx: ship.activeModuleEffects?.size || 0, locks: ship.lockedTargets?.size || 0,
        used: Math.round(full.usedVolumeM3 * 100) / 100, free: Math.round(full.freeVolumeM3 * 1000) / 1000,
        full: full.operationallyFull, smallest: full.smallestUnitVolumeM3,
        rockUnit: rock && rock.unitVolume, rockType: rock && rock.yieldTypeID };
    }) };
}

// A real player hull on the belt grid, parked well off the miners as a pilot warping in lands.
function addPlayerShip(f, offsetMeters = 14_000, itemID = 9988400099001) {
  const types = require("../src/services/inventory/itemTypeRegistry");
  const type = types.listShipTypeIDs().map(row => types.resolveItemByTypeID(row.typeID))
    .find(row => row.name === "Badger" && row.published);
  const anchor = f.scene.getEntityByID(f.belt.itemID);
  const player = f.space._testing.buildShipEntityForTesting({ characterID: 99090101, corporationID: 1000035 }, {
    itemID, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { x: anchor.position.x + offsetMeters, y: anchor.position.y, z: anchor.position.z },
      mode: "STOP" }, radius: 50 }, f.scene.systemID);
  const admitted = f.scene.spawnDynamicEntity(player, { broadcast: false });
  assert.equal(admitted.success, true, JSON.stringify(admitted));
  player.session = { characterID: 99090101 };
  return player;
}

const ALENTENE = { systemID: 30005304, beltID: 40335396, factionID: 500004, tier: "competent", actorCount: 4 };

function step(f, seconds, each = () => {}) {
  const mining = require("../src/services/mining/miningRuntime");
  let time = f.clock.get();
  for (let second = 1; second <= seconds; second++) {
    time += 1000; f.clock.set(time);
    f.scene.tick(time);
    mining.tickScene(f.scene, time);
    f.universe.machines.tickPhysical(f.space, f.route, f.flight, time);
    if (each(second) === false) break;
  }
}

test("#334 a watched home-duty wing mines for its shift, carries the ore home and docks", {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, t => {
  const f = fixture(t, ALENTENE);
  const player = addPlayerShip(f);
  t.after(() => f.scene.dynamicEntities.delete(player.itemID));
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  const held = [];
  let sawMining = false, peak = 0, lastKey = "";
  step(f, 7200, second => {
    const view = snapshot(f);
    if (view.ships.some(ship => ship.fx > 0 || ship.locks > 0)) sawMining = true;
    peak = Math.max(peak, ...view.ships.map(ship => ship.used));
    if (view.reason === "held-in-combat") held.push(second);
    if (`${view.phase}|${view.reason}` !== lastKey) t.diagnostic(`t+${second} ${view.phase} ${view.reason} holds=${view.ships.map(ship => ship.used)}`);
    lastKey = `${view.phase}|${view.reason}`;
    if (second % 600 === 0) t.diagnostic(`t+${second} ${JSON.stringify(view)}`);
    return f.flight.materialized;
  });
  t.diagnostic(`final ${JSON.stringify(snapshot(f))} peakHold=${peak}`);
  assert.equal(sawMining, true, "the wing runs lasers on a locked rock while a player watches");
  assert.ok(peak > 1000, "ore reaches the holds");
  assert.deepEqual(held, [], "mining alone is never reported as a fight");
  assert.equal(f.flight.materialized, false, "the wing leaves the belt at the end of its shift");
  assert.equal(f.flight.phase, "docked", "and docks at its station");
  assert.ok(f.flight.miningManifest.ore.reduce((sum, row) => sum + row.quantity, 0) > 0, "its ore is credited to the trip");
});

test("#334 a hull with less room than any rock's unit stops mining and the wing goes home", {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, t => {
  const state = require("../src/services/mining/miningRuntimeState");
  const ops = require("../src/services/mining/miningNpcOperations");
  let big = null;
  const f = fixture(t, { ...ALENTENE, yieldTypeIDs: scene => {
    big = scene.staticEntities.filter(row => row.kind === "asteroid")
      .map(row => state.getMineableState(scene, row.itemID)).find(row => row?.yieldKind === "ore" && row.unitVolume > 0.1 && row.beltID === ALENTENE.beltID && row.remainingQuantity > 0);
    assert.ok(big, "the belt has an ore whose unit is larger than a Veldspar unit");
    return [big.yieldTypeID];
  } });
  const player = addPlayerShip(f);
  t.after(() => f.scene.dynamicEntities.delete(player.itemID));
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  step(f, 20);
  const veldspar = require("../src/services/inventory/itemTypeRegistry").resolveItemByName("Veldspar").match;
  for (const actor of f.actors) {
    const ship = f.scene.getEntityByID(actor.liveEntityID), full = ops.getNpcMiningCargoFullState(ship, 0);
    ops.appendNpcMiningCargo(ship, veldspar.typeID, Math.round((full.capacityM3 - 0.1) / 0.1));
    const after = ops.getNpcMiningCargoFullState(ship, 0);
    assert.equal(after.operationallyFull, false, "a hull 0.1 m3 short is not full by the Veldspar rule");
    assert.ok(after.freeVolumeM3 < big.unitVolume, "yet it cannot take one unit of the rock it is mining");
  }
  let sawFx = false;
  step(f, 300, () => {
    if (snapshot(f).ships.some(ship => ship.fx > 0)) sawFx = true;
    return f.flight.phase === "duty_live";
  });
  t.diagnostic(`after ${JSON.stringify(snapshot(f))}`);
  const rec = ops.getManagedMiningFleet(f.flight.miningFleetID, { operatorKind: "living_universe", operatorID: f.flight.flightID });
  t.diagnostic(`fleet ${JSON.stringify({ blocked: rec?.holdBlockedMinerIDs, yields: rec?.yieldTypeIDs, state: rec?.state, miners: rec?.minerEntityIDs, ready: rec?.readyToReturn, big })}`);
  assert.notEqual(f.flight.phase, "duty_live", "a wing that cannot take another unit goes home");
});

test("#334 a watched wing with full holds goes home and docks", {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, t => {
  const ops = require("../src/services/mining/miningNpcOperations");
  const f = fixture(t, ALENTENE);
  const player = addPlayerShip(f);
  t.after(() => f.scene.dynamicEntities.delete(player.itemID));
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  step(f, 20);
  const veldspar = require("../src/services/inventory/itemTypeRegistry").resolveItemByName("Veldspar").match;
  for (const actor of f.actors) {
    const ship = f.scene.getEntityByID(actor.liveEntityID), full = ops.getNpcMiningCargoFullState(ship, 0);
    ops.appendNpcMiningCargo(ship, veldspar.typeID, Math.round(full.freeVolumeM3 / 0.1));
    assert.equal(ops.getNpcMiningCargoFullState(ship, 0).operationallyFull, true);
  }
  const reasons = new Set();
  step(f, 600, () => { reasons.add(f.flight.lastTransitionReason); return f.flight.materialized; });
  t.diagnostic(`reasons ${[...reasons]} final ${JSON.stringify(snapshot(f))}`);
  assert.equal(reasons.has("held-in-combat"), false);
  assert.equal(f.flight.phase, "docked", "a full wing goes home and docks");
});

test("#334 a wing mining when the last player leaves goes virtual and leaves no ships behind", {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, t => {
  const f = fixture(t, ALENTENE);
  const npc = require("../src/space/npc/npcService");
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  step(f, 120);
  const ids = [...f.flight.entityIDs];
  assert.equal(ids.length, 4);
  f.scene.sessions.clear();
  step(f, 30);
  assert.equal(f.flight.materialized, false);
  assert.ok(ids.every(id => !f.scene.getEntityByID(id) && !npc.getControllerByEntityID(id)),
    "no mining hull or controller is left in the unwatched scene");
});

// Bundle 12 live retest (27 Oct): Minmatar specialist wing, four Mackinaws at Eldulf VI Belt 1,
// sat STOPPED with no locks and frozen ore while a player watched.
const ELDULF = { systemID: 30002398, beltID: 40152512, factionID: 500002, tier: "specialist", actorCount: 4 };

test("#334 a watched Mackinaw wing mines, shows its ore rising, ends its shift and docks", {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, t => {
  const f = fixture(t, ELDULF);
  const player = addPlayerShip(f, 31_000);
  t.after(() => f.scene.dynamicEntities.delete(player.itemID));
  const held = () => f.actors.flatMap(actor => f.universe.machines.getActorHeldMiningOre(actor))
    .reduce((sum, row) => sum + row.quantity, 0);
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  const atStart = held();
  // The rocks themselves, read from the scene: what the wing cuts leaves the belt.
  const rockState = require("../src/services/mining/miningRuntimeState");
  const rocks = () => new Map(f.scene.staticEntities.filter(row => row.kind === "asteroid")
    .map(row => [row.itemID, rockState.getMineableState(f.scene, row.itemID)])
    .filter(([, rock]) => rock && rock.beltID === ELDULF.beltID).map(([id, rock]) => [id, rock.remainingQuantity]));
  const rocksAtStart = rocks();
  let sawFx = false, at300 = 0, hullsAt300 = 0, beltDrop = 0, worked = [];
  const reasons = new Set();
  step(f, 7200, second => {
    const view = snapshot(f);
    reasons.add(view.reason);
    if (view.ships.some(ship => ship.fx > 0 && ship.locks > 0)) sawFx = true;
    if (second === 300) {
      at300 = held();
      hullsAt300 = f.actors.flatMap(actor => require("../src/services/mining/miningNpcOperations")
        .getNpcOreCargoItems(f.scene.getEntityByID(actor.liveEntityID)))
        .reduce((sum, row) => sum + Number(row.quantity ?? row.stacksize), 0);
      const now = rocks();
      beltDrop = [...rocksAtStart].reduce((sum, [id, left]) => sum + left - (now.get(id) ?? 0), 0);
      worked = f.actors.flatMap(actor => [...(f.scene.getEntityByID(actor.liveEntityID).lockedTargets?.keys() || [])])
        .map(id => ({ id, before: rocksAtStart.get(id), after: now.get(id) }));
      t.diagnostic(`t+300 belt drop=${beltDrop} locked rocks=${JSON.stringify(worked)}`);
      t.diagnostic(`t+300 held=${at300} offGrid=${f.flight.miningManifest.ore.reduce((n, r) => n + r.quantity, 0)} ${JSON.stringify(view)}`);
    }
    return f.flight.materialized;
  });
  t.diagnostic(`reasons ${[...reasons]} final ${JSON.stringify(snapshot(f))}`);
  assert.equal(sawFx, true, "the Mackinaws lock rocks and run their lasers");
  assert.ok(at300 > atStart + 10_000, "the ore an observer reads rises while the player watches");
  assert.equal(at300, hullsAt300, "and it is the ore in the hulls");
  assert.ok(beltDrop > 10_000, "the belt's rocks lose what the wing mined");
  assert.ok(worked.length > 0 && worked.every(rock => rock.after < rock.before), "every locked rock is being depleted");
  assert.equal(reasons.has("held-in-combat"), false);
  assert.equal(f.flight.phase, "docked", "the wing ends its shift, warps home and docks");
  assert.ok(f.flight.miningManifest.ore.reduce((sum, row) => sum + row.quantity, 0) >= at300,
    "the trip is credited with everything the watched wing mined");
});

// Flight 0250 materialized carrying ~170,000 m3 of the off-grid shift's ore: ~98% of its holds.
test("#334 a watched wing that materializes with nearly full holds still mines or goes home", {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, t => {
  const f = fixture(t, ELDULF);
  const pyroxeres = require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(17460);
  for (const actor of f.actors) {
    const quantity = Math.floor(43_312.5 * 0.98 / pyroxeres.volume);
    actor.miningHold = { ore: [{ typeID: 17460, typeName: pyroxeres.name, quantity, volume: pyroxeres.volume }],
      volumeM3: quantity * pyroxeres.volume };
  }
  const player = addPlayerShip(f, 31_000);
  t.after(() => f.scene.dynamicEntities.delete(player.itemID));
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  const start = snapshot(f);
  t.diagnostic(`start ${JSON.stringify(start)}`);
  let sawFx = false;
  step(f, 600, second => {
    const view = snapshot(f);
    if (view.ships.some(ship => ship.fx > 0 && ship.locks > 0)) sawFx = true;
    if (second % 60 === 0) t.diagnostic(`t+${second} ${JSON.stringify(view)}`);
    return f.flight.materialized;
  });
  const end = snapshot(f);
  t.diagnostic(`end ${JSON.stringify(end)} sawFx=${sawFx}`);
  assert.ok(f.flight.phase === "docked" ||
    end.ships.reduce((n, s) => n + s.used, 0) > start.ships.reduce((n, s) => n + s.used, 0) + 100,
    "the wing either keeps mining or fills up and goes home");
});

// Owner finding F2 (bundle 18, 3 Nov 2026): at belts the owner saw LU barges and exhumers with
// no mining laser. A real recording session, as in livingStageArriveWorld.test.js: what counts
// is the OnSpecialFX a client is sent, not the server's own activeModuleEffects. A pilot who
// is on grid when the wing starts sees every in-range miner's laser within 30 s; a pilot who
// lands later sees them too, from the fresh-acquire replay.
function recordingSession(t, f, player, clientID) {
  const { inspectPackagedActionPayload } = require("../src/space/destiny/batching/packagedAction");
  const session = { clientID, characterID: clientID, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: f.scene.systemID, shipID: player.itemID, visibleDynamicEntityIDs: new Set() } };
  player.session = session;
  f.scene.sessions.set(clientID, session);
  assert.ok(f.scene.isBallInGridBubbles(player), "precondition: the watcher Ball is in the native Grid");
  assert.ok(f.scene.getGridBubbleObserver(session), "precondition: the real scene admits this observer");
  const fx = [], slims = new Map();
  const firstNativeStamp = f.scene.nextDestinyStamp;
  // The recording session receives the same final batches as a socket-backed observer.
  session.sendNotification = (name, _idType, tuple) => {
    if (name !== "DoDestinyUpdate") return;
    assert.ok(f.scene.nextDestinyStamp >= firstNativeStamp, "native delivery occurs on this fixture's own tick clock");
    for (const [, update] of tuple[0].items) {
      const packaged = inspectPackagedActionPayload(update);
      const actions = packaged ? packaged.actions.map(([, payload]) => payload) : [update];
      for (const payload of actions) {
        // The target's kind is taken when the FX is sent: a rock mined out later leaves the scene,
        // and judging an early beam by the end-of-run scene would drop it (gate3 F2, 16 Nov).
        if (payload && String(payload[0]) === "OnSpecialFX") fx.push({ at: f.clock.get(), args: payload[1],
          targetKind: f.scene.getEntityByID(Number(payload[1]?.[3]))?.kind || null });
        // AddBalls2 [[state, list([slimDict, damage], ...)]]: each delivered ball's slim item.
        if (payload && String(payload[0]) === "AddBalls2") {
          for (const row of payload[1]?.[0]?.[1]?.items || []) {
            const slim = Array.isArray(row) ? row[0] : row;
            if (!Array.isArray(slim?.entries)) continue;
            const dict = Object.fromEntries(slim.entries);
            slims.set(Number(dict.itemID), dict);
          }
        }
      }
    }
  };
  return { session, fx, slims };
}

// OnSpecialFX(shipID, moduleID, moduleTypeID, targetID, chargeTypeID, guid, isOffensive, start, active, ...):
// a beam start from a miner hull aimed at a rock on the belt (a rock when the FX was sent; it may be
// mined out since). Returns hull -> first time it was sent.
function laserStarts(f, fx, minerIDs) {
  const started = new Map();
  for (const { at, args, targetKind } of fx) {
    const shipID = Number(args[0]);
    if (minerIDs.has(shipID) && Number(args[7]) === 1 && Number(args[8]) === 1 && targetKind === "asteroid" &&
      !started.has(shipID)) started.set(shipID, at);
  }
  return started;
}

// What the V24 client needs to draw a sent beam (LU Mining, 3 Nov; docs/changelog/npc-module-fx-graphicinfo.md):
// the hull presented as a ship (category 6, not EntityShip's 11) so it fits turrets from
// slimItem.modules; that list carrying the laser's (itemID, typeID, flag) in a high slot; the FX
// bound to that module itemID; graphicInfo null or a dict, never a bare int; and turret hardpoints.
function assertBeamDrawable(f, recorder, minerIDs, label) {
  const { getShipBaseAttributeValue, typeHasEffectName } = require("../src/services/fitting/liveFittingState");
  const HIGH_SLOTS = new Set([27, 28, 29, 30, 31, 32, 33, 34]);
  let checked = 0;
  for (const { args } of recorder.fx) {
    const shipID = Number(args[0]);
    if (!minerIDs.has(shipID) || Number(args[7]) !== 1) continue;
    const slim = recorder.slims.get(shipID);
    assert.ok(slim, `${label}: the client got miner ${shipID}'s ball before its beam`);
    assert.notEqual(Number(slim.categoryID), 11, `${label}: miner ${shipID} is presented as a ship, not EntityShip`);
    const modules = slim.modules?.items || [];
    const moduleID = Number(args[1]), moduleTypeID = Number(args[2]);
    assert.notEqual(moduleID, shipID, `${label}: the beam binds to a module, not the hull`);
    const tuple = modules.find(row => Number(row[0]) === moduleID);
    assert.ok(tuple, `${label}: slimItem.modules of ${shipID} carries the laser ${moduleID}: ${JSON.stringify(modules, (_key, value) => typeof value === "bigint" ? value.toString() : value)}`);
    assert.equal(Number(tuple[1]), moduleTypeID, `${label}: with the laser's typeID`);
    assert.ok(HIGH_SLOTS.has(Number(tuple[2])), `${label}: in a high slot (flag ${tuple[2]})`);
    const graphicInfo = args[13];
    assert.ok(graphicInfo === null || (typeof graphicInfo === "object" && !Array.isArray(graphicInfo)),
      `${label}: graphicInfo is null or a dict, not ${JSON.stringify(graphicInfo, (_key, value) => typeof value === "bigint" ? value.toString() : value)}`);
    // Hardpoints bind only turret-fitted modules. A strip miner is not one (the SDE gives barges and
    // exhumers 0 turret hardpoints, as for a player's Retriever); a Miner I on a Venture is.
    if (typeHasEffectName(moduleTypeID, "turretFitted")) {
      const hardpoints = Number(getShipBaseAttributeValue(Number(slim.typeID), "turretSlotsLeft")) || 0;
      const turrets = modules.filter(row => HIGH_SLOTS.has(Number(row[2])) && typeHasEffectName(Number(row[1]), "turretFitted")).length;
      assert.ok(hardpoints >= turrets, `${label}: hull ${slim.typeID} has ${hardpoints} turret hardpoints for ${turrets} turrets`);
    }
    checked += 1;
  }
  return checked;
}

function inRangeMiners(f) {
  const ops = require("../src/services/mining/miningNpcOperations");
  const fleet = ops.getManagedMiningFleet(f.flight.miningFleetID, { operatorKind: "living_universe", operatorID: f.flight.flightID });
  return f.actors.map(actor => f.scene.getEntityByID(actor.liveEntityID)).filter(Boolean).map(ship => {
    const lockID = [...(ship.lockedTargets?.keys() || [])][0];
    const rock = lockID && f.scene.getEntityByID(lockID);
    const effects = [...(ship.activeModuleEffects?.values() || [])];
    return { id: Number(ship.itemID), mode: ship.mode, lock: Number(lockID || 0),
      dist: rock ? Math.round(Math.hypot(ship.position.x - rock.position.x, ship.position.y - rock.position.y, ship.position.z - rock.position.z) - (Number(rock.radius) || 0)) : null,
      fx: effects.map(effect => ({ guid: effect.guid, mining: effect.miningEffect === true, target: Number(effect.targetID || 0) })),
      full: ops.getNpcMiningCargoFullState(ship, 0).operationallyFull, fleetState: fleet && fleet.state };
  });
}

const F2_SITES = [["Gallente competent Alentene", ALENTENE], ["Minmatar specialist Mackinaws Eldulf", ELDULF]];
for (const [label, site] of F2_SITES) test(`F2 a pilot on grid with a working LU wing (${label}) is sent every in-range miner's laser within 30 s, and a late arrival is too`, {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, t => {
  const f = fixture(t, site);
  // The cases above share this belt's scene and rewind the fixture clock to the same start. The
  // scene's own sim clock only runs forward, so it is left ahead of the mocked one: cycles then
  // complete on one clock and reactivation is checked on the other, and lasers stop on
  // "capacitor" and stay locked out. A live server has one clock; start this scene's there too.
  f.scene.simTimeMs = f.now; f.scene.lastWallclockTickAt = f.now;
  const laserLines = [];
  t.mock.method(require("../src/utils/logger"), "info", line => { if (String(line).startsWith("[MiningLaser]")) laserLines.push(String(line)); });
  f.scene.sessions.delete(99090101);
  const watcherShip = addPlayerShip(f, site === ELDULF ? 31_000 : 14_000);
  const watcher = recordingSession(t, f, watcherShip, 99090101);
  t.after(() => { f.scene.dynamicEntities.delete(watcherShip.itemID); });
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  const minerIDs = new Set(f.actors.map(actor => Number(actor.liveEntityID)).filter(Boolean));
  assert.equal(minerIDs.size, 4, "four hulls on the belt");
  // When each hull is in laser range of its locked rock and its server-side laser runs.
  const laserOnAt = new Map();
  step(f, 180, second => {
    for (const ship of inRangeMiners(f)) {
      if (!laserOnAt.has(ship.id) && ship.fx.some(effect => effect.mining && effect.target === ship.lock)) laserOnAt.set(ship.id, f.clock.get());
    }
    if (second % 30 === 0) t.diagnostic(`t+${second} lasersOn=${laserOnAt.size} sent=${laserStarts(f, watcher.fx, minerIDs).size} ${JSON.stringify(inRangeMiners(f))}`);
  });
  const working = inRangeMiners(f), sent = laserStarts(f, watcher.fx, minerIDs);
  t.diagnostic(`lasers on at ${JSON.stringify([...laserOnAt].map(([id, at]) => [id, (at - f.now) / 1000]), (_key, value) => typeof value === "bigint" ? value.toString() : value)} sent at ${JSON.stringify([...sent].map(([id, at]) => [id, (at - f.now) / 1000]), (_key, value) => typeof value === "bigint" ? value.toString() : value)}`);
  assert.ok(working.every(ship => !ship.full), "holds are not full");
  assert.deepEqual([...laserOnAt.keys()].sort(), [...minerIDs].sort(), "every miner on the belt gets in range and runs a mining laser");
  assert.ok(working.every(ship => ship.fx.some(effect => effect.mining)), "and every one is still running it three minutes in");
  for (const [shipID, onAt] of laserOnAt) {
    assert.ok(sent.has(shipID), `the watching pilot is sent miner ${shipID}'s laser`);
    assert.ok(sent.get(shipID) - onAt <= 30_000, `within 30 s of it starting (miner ${shipID}: ${(sent.get(shipID) - onAt) / 1000} s)`);
  }
  // Gate3 F2 (16 Nov): a rock mined out after its beam started leaves the scene (removeStaticEntity)
  // and the hull locks the next one. The beam was still sent at its start, so it still counts.
  const [minedShipID] = sent.keys();
  const minedRockID = Number(watcher.fx.find(({ at, args }) => Number(args[0]) === minedShipID && at === sent.get(minedShipID)).args[3]);
  const sceneLookup = f.scene.getEntityByID;
  const minedOut = t.mock.method(f.scene, "getEntityByID", id => Number(id) === minedRockID ? null : sceneLookup.call(f.scene, id));
  try {
    assert.equal(laserStarts(f, watcher.fx, minerIDs).get(minedShipID), sent.get(minedShipID),
      `miner ${minedShipID}'s first beam counts after its rock ${minedRockID} is mined out`);
  } finally { minedOut.mock.restore(); }
  const watcherBeams = assertBeamDrawable(f, watcher, minerIDs, "watching pilot");

  const lateShip = addPlayerShip(f, 20_000, 9988400099002);
  const late = recordingSession(t, f, lateShip, 99090102);
  t.after(() => { f.scene.dynamicEntities.delete(lateShip.itemID); f.scene.sessions.delete(99090102); });
  const landedAt = f.clock.get();
  step(f, 30);
  const lateSent = laserStarts(f, late.fx, minerIDs);
  t.diagnostic(`late arrival sent ${JSON.stringify([...lateSent].map(([id, at]) => [id, (at - landedAt) / 1000]), (_key, value) => typeof value === "bigint" ? value.toString() : value)}`);
  assert.deepEqual([...lateSent.keys()].sort(), [...minerIDs].sort(), "a pilot who lands later is sent every running laser within 30 s");
  const lateBeams = assertBeamDrawable(f, late, minerIDs, "late arrival");
  t.diagnostic(`drawable beam starts checked: watcher=${watcherBeams} late=${lateBeams} slim=${JSON.stringify([...late.slims.values()].filter(row => minerIDs.has(Number(row.itemID))).map(row => [row.itemID, row.typeID, row.categoryID, row.modules?.items?.length]), (_key, value) => typeof value === "bigint" ? value.toString() : value)}`);
  assert.ok(watcherBeams >= minerIDs.size && lateBeams >= minerIDs.size);
  // A hull still flying in after a minute is reported as approaching; nothing else is.
  assert.deepEqual(laserLines.filter(line => !line.endsWith(" reason=approaching")), [], "a working wing writes no other no-laser diagnosis");
});

// F2 diagnosis: an activation the scene refuses was silent and retried every think. The same
// wing, with the scene refusing every laser: each hull reports why once it has sat a minute.
test("F2 a wing whose lasers the scene refuses logs one [MiningLaser] line per hull with the refusal", {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, t => {
  const f = fixture(t, ALENTENE);
  f.scene.simTimeMs = f.now; f.scene.lastWallclockTickAt = f.now;
  const laserLines = [];
  t.mock.method(require("../src/utils/logger"), "info", line => { if (String(line).startsWith("[MiningLaser]")) laserLines.push(String(line)); });
  const player = addPlayerShip(f);
  t.after(() => f.scene.dynamicEntities.delete(player.itemID));
  t.mock.method(f.scene, "activateGenericModule", () => ({ success: false, errorMsg: "MODULE_REACTIVATING" }));
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  const minerIDs = f.actors.map(actor => Number(actor.liveEntityID));
  step(f, 150);
  t.diagnostic(laserLines.join(" | "));
  const byMiner = new Map(laserLines.map(line => [Number(line.match(/ miner=(\d+) /)[1]), line]));
  assert.deepEqual([...byMiner.keys()].sort(), [...minerIDs].sort(), "every hull reports");
  assert.equal(laserLines.length, minerIDs.length, "once each in the window");
  const shape = /^\[MiningLaser\] fleet=\S+ flight=(\S+) system=(\d+) miner=\d+ noLaserFor=(\d+)s state=mining reason=refused:MODULE_REACTIVATING$/;
  for (const line of byMiner.values()) {
    const [, flight, system, idle] = line.match(shape) || [];
    assert.equal(flight, f.flight.flightID, line);
    assert.equal(Number(system), ALENTENE.systemID);
    assert.ok(Number(idle) > 60, "after a minute at the belt");
  }
});

// SPEC-local-sign-on-materialize-20261103 W2: a non-journey duty mining wing that materializes AFTER a hostile
// (by standing, no shot) came into null-sec local hears the LOCAL sign and its flight ladder takes it away.
// UHKL-N, the Blood Raider home of the live POD1 run.
test("local sign W2: a duty mining wing materializing with a hostile already in null-sec local is warned and leaves", { skip }, t => {
  const pilotEvents = require("../src/space/liveEvents/livingPilotEvents");
  pilotEvents.resetForTests();                     // only this universe's warnings hear the player events
  const lines = [];
  const pilotLog = require("../src/_secondary/livingPilotLog/livingPilotLog");
  t.mock.method(pilotLog, "logPilotState", fields => { lines.push(fields); });
  const HOSTILE = 920000778;
  const standings = require("../src/services/character/standingRuntime");
  t.mock.method(standings, "getCharacterEffectiveStanding", characterID => ({ standing: Number(characterID) === HOSTILE ? -10 : 0 }));
  const hostility = require("../src/services/character/factionHostilityRuntime");
  hostility._reset();
  t.after(() => hostility._reset());
  const UHKL = { systemID: 30004706, factionID: 500012, tier: "specialist", actorCount: 2 };
  const f = fixture(t, UHKL);
  t.after(() => f.universe.pilots.warnings.shutdown());
  const world = require("../src/space/worldData");
  assert.ok(Number(world.getSolarSystemByID(UHKL.systemID).security) < 0.45, "low/null-sec");
  // His real ship sits at a gate of UHKL-N, off the belt grid (LOCAL, not LANDING).
  const gate = world.getStargatesForSystem(UHKL.systemID)[0];
  const types = require("../src/services/inventory/itemTypeRegistry");
  const type = types.listShipTypeIDs().map(row => types.resolveItemByTypeID(row.typeID)).find(row => row.name === "Apocalypse" && row.published);
  const ship = f.space._testing.buildShipEntityForTesting({ characterID: HOSTILE, corporationID: 1000035 }, {
    itemID: 9988400099777, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { ...gate.position }, mode: "STOP" }, radius: 50 }, UHKL.systemID);
  ship.session = { characterID: HOSTILE };
  f.scene.dynamicEntities.set(ship.itemID, ship);
  f.scene.sessions.set(HOSTILE, { characterID: HOSTILE, _space: { shipID: ship.itemID } });
  t.after(() => f.scene.dynamicEntities.delete(ship.itemID));
  pilotEvents.emitPlayerEvent("playerEnteredSystem", ship, UHKL.systemID, null, f.clock.get());
  assert.equal(f.flight.materialized, false, "the wing was virtual when he came in");
  const arrivals = [];
  t.after(f.universe.pilots.events.on("livingFlightArrived", event => { if (event?.flight === f.flight) arrivals.push(event.reason); }));
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.materialized, true, f.flight.lastError);
  const mine = () => lines.filter(line => line.flightID === f.flight.flightID);
  const local = () => mine().filter(line => line.to === "alerted" && line.reason === "local");
  const at = f.clock.get();
  step(f, 5, () => local().length === 0);
  assert.equal(local().length, 1, `alerted reason=local (arrivals=${JSON.stringify(arrivals)}): ${JSON.stringify(mine())}`);
  assert.equal(local()[0].extra?.src, HOSTILE);
  assert.ok(f.clock.get() - at <= 5000, "within 5 s of the materialize");
  assert.equal(f.universe.pilots.warnings.isAlerted(f.flight.flightID), true, "inside its 60 s episode");
  step(f, 30, () => !mine().some(line => line.to === "escaping"));
  assert.ok(mine().some(line => line.to === "escaping"), "the flight ladder's escape: " + JSON.stringify(mine().map(l => [l.from, l.to, l.reason])));
  assert.equal(local().length, 1, "one warning");
});
