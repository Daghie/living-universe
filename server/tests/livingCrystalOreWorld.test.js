"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;
const helpers = require("./helpers/livingWorld");
// The crystal rule reads the client type lists (as moonBeltWorld.test.js): copy the small
// read-only table into scratch before its first read. A live server has it in its data.
if (linked.available) {
  const fs = require("fs"), path = require("path");
  fs.cpSync(path.join(__dirname, "../../_local/gameStore/data/clientTypeLists"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "clientTypeLists"), { recursive: true });
}

// Owner finding F2b (bundle 19, 3 Nov 2026): Hulks and Covetors at a Bistot belt never ran a
// laser. Every crystal-fit LU miner carried only a Simple crystal, which in EVE (and here)
// cannot mine Bistot, Kernite, Spodumain ... A miner now loads the crystal of its fit's grade
// that fits its trip's ore, or none (internal-docs/reviewers/mining/SPEC-F2-crystal-matches-ore-20261103.md).

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("crystal-ore-world-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

// LU highsec belts carry only Simple ores (lowsecResourcePolicy), so the non-Simple belt is in
// Decon, Gallente lowsec; the wing is based at Alentene in highsec and works Decon's belt.
const ALENTENE = { systemID: 30005304, beltID: 40335396, factionID: 500004 };
const DECON = { systemID: 30002635, beltID: 0, factionID: 500004, homeSystemID: ALENTENE.systemID };
const CRYSTAL_ATTRIBUTE = "specializationAsteroidTypeList";

function typeListOf(typeID) {
  const { getTypeAttributeValue } = require("../src/services/fitting/liveFittingState");
  return Number(getTypeAttributeValue(Number(typeID), CRYSTAL_ATTRIBUTE)) || 0;
}
function crystalHolds(crystalTypeID, oreTypeID) {
  const list = typeListOf(crystalTypeID);
  return list > 0 && require("../src/services/inventory/typeListAuthority").matchesTypeList({ typeID: Number(oreTypeID) }, list);
}
function loadoutOf(doctrineID) {
  const data = require("../src/space/npc/npcData");
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID(doctrineID);
  const profile = profileID && data.getNpcProfile(profileID);
  return profile && { profileID, profile, loadout: data.getNpcLoadout(profile.loadoutID) };
}
// Generated from the catalog, so a new crystal fit is covered: one ore doctrine per hull whose
// loadout loads a mining crystal (a charge with a target type list).
function crystalFitsByHull() {
  const byHull = new Map(), seen = new Set();
  for (const catalog of require("../src/space/npc/governance/npcCatalogRegistry").listAllDoctrines()) {
    for (const doctrine of catalog.doctrines) {
      if (seen.has(doctrine.doctrineID) || doctrine.role !== "miner") continue;
      seen.add(doctrine.doctrineID);
      const fit = loadoutOf(doctrine.doctrineID);
      const crystal = (fit?.loadout?.charges || []).find(charge => typeListOf(charge.typeID) > 0);
      if (!crystal || byHull.has(doctrine.hullName)) continue;
      byHull.set(doctrine.hullName, { doctrineID: doctrine.doctrineID, tier: doctrine.skillTier, crystalTypeID: Number(crystal.typeID) });
    }
  }
  return byHull;
}

function fixture(t, { doctrineID, actorCount = 2, systemID = ALENTENE.systemID, beltID = ALENTENE.beltID,
  factionID = ALENTENE.factionID, homeSystemID = systemID, yieldTypeIDs = [], watched = true, now = 1_800_000_000_000 } = {}) {
  // Stock 261108.1 rolls Math.random() belt-rat spawns every 30 s for a player ship sitting at a
  // belt (beltRatRuntime.tickScene from scene/tick.js). This file's watcher sits at the belt beside
  // a controlled LU wing; on a bad roll a pirate group spawns, aggresses the miners and they leave
  // before ore rises. Keep stock's random rats out of this fixture (as nativeEscortDefenseWorld).
  t.mock.property(require("../src/config"), "asteroidBeltNpcRatsEnabled", false);
  const space = require("../src/space/runtime");
  const world = require("../src/space/worldData");
  // A station of the employer's own faction: the only kind a faction mining corp may base at.
  const policy = require("../src/space/npc/ambientTraffic/livingEmpireBasePolicy");
  const home = world.getStationsForSystem(homeSystemID).find(row => policy.stationPermitted(factionID, row, world));
  assert.ok(home, `system ${homeSystemID} has a station of faction ${factionID}`);
  const belt = world.getAsteroidBeltsForSystem(systemID).find(row => !beltID || row.itemID === beltID);
  assert.ok(belt, "the test system needs an asteroid belt");
  const canonicalKey = require("../src/space/runtime/sceneIdentity").buildSolarSystemSceneKey(systemID);
  const previousScene = space.scenes.get(canonicalKey);
  space.scenes.delete(canonicalKey);   // Only this test process's already-cleaned fixture scene.
  const scene = space.ensureScene(systemID);
  assert.notEqual(scene, previousScene, "precondition: this fixture has a fresh native scene");
  assert.equal(scene.sceneKey, canonicalKey);
  assert.ok(scene.staticEntities.some(e => e.kind === "asteroid" &&
    require("../src/services/mining/miningRuntimeState").getMineableState(scene, e.itemID)?.beltID === belt.itemID),
    "precondition: the full native factory initialized real belt asteroids");
  require("../src/services/mining/miningResourceSiteService").handleSceneCreated(scene);
  const employer = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS
    .find(row => row.factionID === factionID && row.specialty === "mining");
  const { profileID, profile, loadout } = loadoutOf(doctrineID);
  const actors = Array.from({ length: actorCount }, (_unused, i) => helpers.actor(`crystal-pilot-${i}`, {
    ...loadout.governance, role: "miner", profileID, shipTypeID: profile.shipTypeID,
    skillTier: loadout.governance?.skillTier || "specialist", homeStationID: home.itemID, flightID: "crystal-wing",
    currentSystemID: systemID, corporationID: employer.corporationID, factionID,
    pilot: { characterID: 99091301 + i } }));
  const flight = helpers.flight("crystal-wing", actors, { spawnGroupID: "living_jita_miner_wing_barge", currentSystemID: systemID,
    routeID: "crystal-route", currentNodeIndex: 0, direction: 1, phase: "duty", materialized: false, entityIDs: [],
    nextTransitionAtMs: now + 3_600_000, homeCorporationID: employer.corporationID, homeFactionID: factionID,
    homeSystemID, empireTerritoryRevision: 1, homeStationID: home.itemID, operationalBaseStationID: home.itemID });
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
      bases: [{ stationID: home.itemID, systemID: homeSystemID, operatingSystemIDs: [...new Set([homeSystemID, systemID])], routeIDs: [flight.routeID] }] }] };
  const { state } = helpers.installUniverse({ runtime: universe, actors, flights: [flight], nowMs: now, corporateTerritories });
  const ledger = universe.machines.getCorporationStockLedger(); ledger.clear();
  ledger.factionAccess.configure(state);
  assert.equal(ledger.factionAccess.authorize(employer, home.itemID), true);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).issued, actorCount);
  const route = { routeID: flight.routeID, kind: "duty", systemID, systemIDs: [systemID],
    stationID: home.itemID, dutyAnchorID: belt.itemID, resourceFamily: "ore", station: home,
    yieldTypeIDs: typeof yieldTypeIDs === "function" ? yieldTypeIDs(scene, belt.itemID) : yieldTypeIDs };
  universe._testing.setRouteDefinitionsForTest([route]);
  scene.sessions.clear();
  if (watched) scene.sessions.set(99091101, { characterID: 99091101 });
  scene.simTimeMs = now; scene.lastWallclockTickAt = now;
  assert.equal(scene.simTimeMs, now, "precondition: the new native scene starts on the fixture clock");
  let time = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => time);
  // The shared scene's sim clock only runs forward; start it on the fixture clock (see the F2 row).
  scene.simTimeMs = now; scene.lastWallclockTickAt = now;
  t.after(() => { universe.machines.cleanupPhysicalFlight(flight); scene.sessions.clear(); });
  return { space, scene, universe, flight, route, state, actors, economy, home, belt, loadout,
    now, clock: { get: () => time, set: value => { time = value; } } };
}

// The ores on the fixture belt, split by whether the Simple Type A II crystal mines them.
function beltOres(scene, beltID) {
  const state = require("../src/services/mining/miningRuntimeState");
  const simple = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Simple Asteroid Mining Crystal Type A II");
  const ores = new Set(scene.staticEntities.filter(row => row.kind === "asteroid")
    .map(row => state.getMineableState(scene, row.itemID))
    .filter(row => row?.yieldKind === "ore" && row.beltID === beltID && row.remainingQuantity > 0)
    .map(row => Number(row.yieldTypeID)));
  return { simple: [...ores].filter(id => crystalHolds(simple, id)), other: [...ores].filter(id => !crystalHolds(simple, id)) };
}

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

// A real recording client on the belt grid (as the F2 row): the OnSpecialFX a pilot is sent.
function watcher(t, f) {
  const types = require("../src/services/inventory/itemTypeRegistry");
  const { inspectPackagedActionPayload } = require("../src/space/destiny/batching/packagedAction");
  const type = types.listShipTypeIDs().map(row => types.resolveItemByTypeID(row.typeID)).find(row => row.name === "Badger" && row.published);
  const anchor = f.scene.getEntityByID(f.belt.itemID), clientID = 99091101;
  const player = f.space._testing.buildShipEntityForTesting({ characterID: clientID, corporationID: 1000035 }, {
    itemID: 9988400199001, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { x: anchor.position.x + 14_000, y: anchor.position.y, z: anchor.position.z }, mode: "STOP" },
    radius: 50 }, f.scene.systemID);
  const admitted = f.scene.spawnDynamicEntity(player, { broadcast: false });
  assert.equal(admitted.success, true, JSON.stringify(admitted));
  const session = { clientID, characterID: clientID, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: f.scene.systemID, shipID: player.itemID, visibleDynamicEntityIDs: new Set() } };
  player.session = session;
  f.scene.sessions.set(clientID, session);
  assert.ok(f.scene.isBallInGridBubbles(player), "precondition: the watcher Ball is in the native Grid");
  assert.ok(f.scene.getGridBubbleObserver(session), "precondition: the real scene admits this observer");
  t.after(() => f.scene.dynamicEntities.delete(player.itemID));
  const fx = [];
  const firstNativeStamp = f.scene.nextDestinyStamp;
  // Record only the native observer's final delivery; history and visibility stay real.
  session.sendNotification = (name, _idType, tuple) => {
    if (name !== "DoDestinyUpdate") return;
    assert.ok(f.scene.nextDestinyStamp >= firstNativeStamp, "native delivery occurs on this fixture's own tick clock");
    for (const [, update] of tuple[0].items) {
      const packaged = inspectPackagedActionPayload(update);
      for (const payload of packaged ? packaged.actions.map(([, p]) => p) : [update]) {
        if (payload && String(payload[0]) === "OnSpecialFX") fx.push({ at: f.clock.get(), args: payload[1] });
      }
    }
  };
  return fx;
}

function hulls(f) {
  const ops = require("../src/services/mining/miningNpcOperations");
  return f.actors.map(actor => f.scene.getEntityByID(actor.liveEntityID)).filter(Boolean).map(ship => ({
    id: Number(ship.itemID), used: ops.getNpcMiningCargoFullState(ship, 0).usedVolumeM3,
    lasers: [...(ship.activeModuleEffects?.values() || [])].filter(effect => effect.miningEffect === true)
      .map(effect => ({ target: Number(effect.targetID || 0), charge: Number(effect.chargeTypeID || 0) })) }));
}

// Materialize the wing with a watcher and run it: each hull's laser start, beam sent, hold gain.
function runWatched(t, f, seconds = 120) {
  const fx = watcher(t, f);
  const laserLines = [];
  t.mock.method(require("../src/utils/logger"), "info", line => { if (String(line).startsWith("[MiningLaser]")) laserLines.push(String(line)); });
  f.universe.machines.tickVirtual(f.space, f.route, f.flight, f.clock.get());
  assert.equal(f.flight.phase, "duty_live", f.flight.lastError);
  const start = new Map(hulls(f).map(ship => [ship.id, ship.used]));
  const laserOnAt = new Map(), charges = new Map();
  step(f, seconds, () => {
    for (const ship of hulls(f)) {
      if (ship.lasers.length && !laserOnAt.has(ship.id)) laserOnAt.set(ship.id, f.clock.get());
      // b30.4 (order 34): a competent fit is one deep-core strip miner (crystal) + one Strip Miner I (never takes one),
      // so the wing's crystal is the crystal a laser runs with, not the last laser's (which may be the Strip Miner I).
      for (const laser of ship.lasers) if (laser.charge || !charges.has(ship.id)) charges.set(ship.id, laser.charge);
    }
  });
  const sent = new Map();
  for (const { at, args } of fx) {
    const shipID = Number(args[0]);
    if (start.has(shipID) && Number(args[7]) === 1 && !sent.has(shipID)) sent.set(shipID, at);
  }
  const end = hulls(f);
  t.diagnostic(`laserOn=${JSON.stringify([...laserOnAt].map(([id, at]) => [id, (at - f.now) / 1000]))} ` +
    `sent=${JSON.stringify([...sent].map(([id, at]) => [id, (at - f.now) / 1000]))} charges=${JSON.stringify([...charges])} ` +
    `holds=${JSON.stringify(end.map(ship => [ship.id, Math.round(start.get(ship.id)), Math.round(ship.used)]))} lines=${laserLines.join(" | ")}`);
  return { ids: [...start.keys()], start, end, laserOnAt, sent, charges, laserLines };
}

function assertEveryHullMines(f, run, label, laserWithinMs = 60_000) {
  assert.equal(run.ids.length, f.actors.length, `${label}: every hull is on the belt`);
  for (const id of run.ids) {
    assert.ok(run.laserOnAt.has(id), `${label}: hull ${id} runs a mining laser`);
    assert.ok(run.laserOnAt.get(id) - f.now <= laserWithinMs,
      `${label}: within ${laserWithinMs / 1000} s (${(run.laserOnAt.get(id) - f.now) / 1000} s)`);
    assert.ok(run.sent.has(id) && run.sent.get(id) - run.laserOnAt.get(id) <= 30_000, `${label}: the watcher is sent hull ${id}'s beam within 30 s`);
    const ship = run.end.find(row => row.id === id);
    assert.ok(ship.used > run.start.get(id), `${label}: ore rises in hull ${id}'s hold`);
  }
}


// Off grid: the wing (drones removed, so lasers are the only channel) settles 30 virtual minutes
// of fitted cycles on the fixture's trip; returns the ore it mined (requested + credited).
function offGridOre(t, doctrineID, where = DECON) {
  let ore = [];
  const f = fixture(t, { ...where, doctrineID, watched: false, yieldTypeIDs: (scene, beltID) => {
    const found = beltOres(scene, beltID);
    ore = where === DECON ? found.other : found.simple;
    assert.ok(ore.length, `ore on the belt: ${JSON.stringify(found)}`);
    return ore;
  } });
  for (const actor of f.actors) actor.droneBay = [];
  // The trip's manifest opens now (as miningBeltOccupancyWorld does), retrying while the
  // persisted batch is busy.
  assert.ok(f.universe.machines.ensureMiningManifest(f.flight, f.route, f.now), "the miner trip opens a manifest");
  const at = f.now + 1_800_000;
  for (let i = 0; i < 8 && f.universe.machines.completeVirtualMiningDuty(f.space, f.route, f.flight, at + i) !== true; i++);
  const manifest = f.flight.miningManifest || {};
  const requested = (manifest.pendingVirtualMining?.requested || []).reduce((sum, [, quantity]) => sum + quantity, 0);
  const credited = (manifest.ore || []).reduce((sum, row) => sum + row.quantity, 0);
  t.diagnostic(`ores=${ore} error=${manifest.lastError} estimate=${JSON.stringify(manifest.virtualEstimate)} requested=${requested} credited=${credited}`);
  return { ore, mined: requested + credited, error: manifest.lastError };
}

const FITS = linked.available ? crystalFitsByHull() : new Map();

test("F2b the catalog has crystal-fit ore miners to cover", { skip }, () => {
  assert.ok(FITS.size >= 3, `crystal-fit hulls: ${JSON.stringify([...FITS])}`);
});

// W1 / W3: every crystal-fit hull on a non-Simple belt runs its lasers, the watcher sees them, ore rises.
for (const [hull, fit] of FITS) {
  test(`F2b W3 a watched ${hull} wing (${fit.doctrineID}) on a non-Simple ore belt runs every laser and mines`, {
    skip: skip || reference.requireTables(["dbuffCollections"]),
  }, t => {
    let ores = [];
    const f = fixture(t, { ...DECON, doctrineID: fit.doctrineID, yieldTypeIDs: (scene, beltID) => {
      const found = beltOres(scene, beltID);
      assert.ok(found.other.length > 0 && found.simple.length === 0, `the belt carries only non-Simple ores: ${JSON.stringify(found)}`);
      return (ores = found.other);
    } });
    const run = runWatched(t, f);
    assertEveryHullMines(f, run, `${hull} on ores ${ores}`, 30_000);
    for (const [id, charge] of run.charges) {
      assert.ok(charge === 0 || ores.some(ore => crystalHolds(charge, ore)), `${hull} ${id}: the loaded crystal ${charge} mines the trip's ore, or none is loaded`);
    }
    // One view: the charge every reader gets for a crystal module is the crystal the cycle ran
    // (its yield multiplier and beam), while the stored charge stays the fit's own (stock, rearm).
    const equipment = require("../src/space/npc/npcEquipment");
    for (const id of run.ids) {
      const ship = f.scene.getEntityByID(id);
      let checked = 0;
      for (const moduleItem of equipment.getNpcFittedModuleItems(ship)) {
        const stored = equipment.getNpcLoadedChargeForModule(ship, moduleItem, { fitted: true });
        if (Number(stored?.typeID) !== fit.crystalTypeID) continue;
        checked += 1;
        assert.equal(Number(equipment.getNpcLoadedChargeForModule(ship, moduleItem)?.typeID || 0), run.charges.get(id),
          `${hull} ${id}: the module's loaded charge is the one its laser cycled`);
      }
      assert.ok(checked > 0, `${hull} ${id}: its crystal modules still store the fit's crystal ${fit.crystalTypeID}`);
    }
    assert.deepEqual(run.laserLines.filter(line => !line.endsWith(" reason=approaching")), [], "no no-laser diagnosis");
  });

  // W2: the same hull on a Simple ore keeps its Simple crystal and mines as today.
  test(`F2b W2 a watched ${hull} wing on a Simple ore keeps its fit's crystal and mines`, {
    skip: skip || reference.requireTables(["dbuffCollections"]),
  }, t => {
    let ores = [];
    const f = fixture(t, { ...ALENTENE, doctrineID: fit.doctrineID, yieldTypeIDs: (scene, beltID) => {
      const found = beltOres(scene, beltID);
      assert.ok(found.simple.length > 0, `the belt carries a Simple ore: ${JSON.stringify(found)}`);
      return (ores = found.simple);
    } });
    const run = runWatched(t, f);
    assertEveryHullMines(f, run, `${hull} on Simple ores ${ores}`);
    for (const [id, charge] of run.charges) assert.equal(charge, fit.crystalTypeID, `${hull} ${id} keeps ${fit.crystalTypeID}`);
  });

  // U2: unobserved, the same wing on a non-Simple trip credits ore from its lasers (drones removed,
  // so lasers are the only channel).
  test(`F2b U2 an unobserved ${hull} wing (no drones) on a non-Simple trip mines ore off grid`, {
    skip: skip || reference.requireTables(["dbuffCollections"]),
  }, t => {
    const run = offGridOre(t, fit.doctrineID);
    assert.ok(run.mined > 0, `${hull}: the trip mines ore ${run.ore} off grid (${run.error || "ok"})`);
  });

  // U2 control: the same hull on a Simple trip mines off grid as today.
  test(`F2b U2 control: an unobserved ${hull} wing on a Simple trip mines ore off grid`, {
    skip: skip || reference.requireTables(["dbuffCollections"]),
  }, t => {
    const run = offGridOre(t, fit.doctrineID, ALENTENE);
    assert.ok(run.mined > 0, `${hull}: Simple ore ${run.ore} off grid (${run.error || "ok"})`);
  });
}

// Controls: hulls with no crystal (Strip Miner I / Miner I) mine the non-Simple belt as today.
for (const tier of ["entry", "competent"]) {
  test(`F2b control: the ${tier} fit (no crystal) still mines a non-Simple belt`, {
    skip: skip || reference.requireTables(["dbuffCollections"]),
  }, t => {
    const doctrineID = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog").getMiningFits(tier).ore.doctrineID;
    const f = fixture(t, { ...DECON, doctrineID, yieldTypeIDs: (scene, beltID) => beltOres(scene, beltID).other });
    const run = runWatched(t, f);
    assertEveryHullMines(f, run, `${tier} control`);
    for (const [, charge] of run.charges) assert.equal(charge, 0);
  });

  test(`F2b U2 control: the ${tier} fit (no crystal) mines a non-Simple trip off grid`, {
    skip: skip || reference.requireTables(["dbuffCollections"]),
  }, t => {
    const doctrineID = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog").getMiningFits(tier).ore.doctrineID;
    const run = offGridOre(t, doctrineID);
    assert.ok(run.mined > 0, `${tier}: off grid ore ${run.error || "ok"}`);
  });
}
