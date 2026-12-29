"use strict";
// Since stock 261223.2 LU's known-space gas sites stand beside stock's, under their own ids
// (_secondary/knownSpaceGasSites.js); 1.0.2 changed stock's own. The rows ask of LU's sites, in the real
// world data and site runtime, what 1.0.2 asked. Stock's gas signatures and its wormhole gas are stock's.
const isolation = require("./helpers/testEnv")({
  universeSiteCountDefault: 0,
  universeSiteCountsByFamily: { gas: 4, gas_nebula: 3, wormhole_gas: 2 },
});
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const world = reference.linkWorldData();
const skip = !world.available && world.reason;
let initialized = false;
let authority, runtime, universe, siteService, state, store, worldData, catalog, gasSites, known;
let hosts;
function setup() {
  if (initialized) return;
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
  const manager = require("../src/contentPacks/contentPackManager");
  manager.installContentPack(path.join(__dirname, "../../content-packs/evejs-gas-sites-1.2.2.json"), { engineVersion: "0.12.9" });
  authority = require("../src/services/dungeon/dungeonAuthority");
  // Stock's own gas stands in only 1 of 4 known-space systems (owner, 23 Dec 2026). Some rows below need stock's
  // site beside LU's, so in this file every system has it, whatever number LU ships.
  const config = require("../src/config");
  config.livingUniverseEvejsGasSystemsPercent = 100; config.livingUniverseEvejsWormholeGasSystemsPercent = 100;
  runtime = require("../src/services/dungeon/dungeonRuntime");
  universe = require("../src/services/dungeon/dungeonUniverseRuntime");
  siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
  state = require("../src/services/dungeon/dungeonRuntimeState");
  store = require("../src/gameStore");
  worldData = require("../src/space/worldData");
  catalog = require("../src/_secondary/gasSiteCatalog");
  gasSites = require("../src/_secondary/gasSites");
  known = require("../src/_secondary/knownSpaceGasSites");
  hosts = [];
  for (const system of worldData.getSolarSystems()) {
    const plan = universe._testing.resolveSystemSitePlan(system.solarSystemID,
      { families: ["gas", "gas_nebula", "wormhole_gas"] });
    if (plan.length) hosts.push({ systemID: system.solarSystemID, plan: plan[0] });
  }
  initialized = true;
}
const DAY = 86_400_000;
const TERMINAL = new Set(["completed", "failed", "despawned"]);
// LU's gas service as the server runs it; a change that has to wait fails the row.
function gasService(more = {}) {
  return known.createKnownSpaceGas({ ...known.defaults(), warn: line => assert.fail(line), ...more });
}
const groupOf = (service, band) => service.listGroups().find(row => row.band === band && row.members.length === 4);
// The site a ship opens by entering the group's first system.
function openSite(service, nowMs = 1000, group = groupOf(service, "highsec")) {
  const row = service.onSystemWake(group.members[0], nowMs);
  assert.ok(row, "a first visit opens the group's site");
  return runtime.getInstance(row.instanceID);
}
const purgeGas = () => runtime.purgeInstances(runtime.listInstancesByFamily("gas").map(row => row.instanceID));
function fakeScene(instance, rocks = []) {
  const anchor = siteService.buildSiteEntity(instance);
  const entities = [anchor, ...rocks];
  return { systemID: instance.solarSystemID, staticEntities: entities,
    staticEntitiesByID: new Map(entities.map(entity => [entity.itemID, entity])), dynamicEntities: new Map(),
    getEntityByID: id => entities.find(entity => entity.itemID === id) || null };
}

test("real authority: all 74 known-space nebulas and reservoirs, by name and band; one site per four systems", { skip }, () => {
  setup();
  // A name of the reviewed list means the same item in the reference tables (1.0.2 checked this at every start).
  const byName = name => require("../src/services/inventory/itemTypeRegistry").resolveItemByName(name)?.match;
  for (const gas of catalog.GAS_ITEMS) assert.equal(byName(gas.name)?.typeID, gas.typeID, gas.name);
  assert.deepEqual([byName("Cosmic Anomaly")?.typeID, byName("Cosmic Anomaly")?.groupID], [28356, 885]);
  assert.equal(catalog.SITE_ROWS.length, 74);
  for (const row of catalog.SITE_ROWS) {
    const template = authority.getTemplateByID(known.PREFIX + row.dungeonID);
    assert.ok(template, `${row.name} is usable; the wormhole reservoirs too`);
    assert.ok(template.resolvedName.includes(row.name), `${template.resolvedName} is ${row.name}`);
    assert.equal(template.siteKind, "anomaly"); assert.equal(template.siteFamily, "gas");
    assert.equal(catalog.siteRow(template.templateID).valueBand, row.valueBand);
    const amounts = {};
    for (const cloud of template.populationHints.miningRocks)
      amounts[cloud.typeID] = (amounts[cloud.typeID] || 0) + cloud.quantity * (cloud.count ?? 1);
    assert.deepEqual(amounts, row.quantities);
  }
  const service = gasService(), groups = service.listGroups(), members = groups.flatMap(group => group.members);
  assert.ok(groups.length > 1000 && groups.length <= 5500 / 4 + 4, `${groups.length} groups`);
  assert.equal(new Set(members).size, members.length, "no system is in two groups");
  const bands = ["highsec", "lowsec", "nullsec"];
  assert.deepEqual([...new Set(groups.map(group => group.band))].sort(), bands);
  for (const band of bands) {
    assert.ok(groups.filter(group => group.band === band && group.members.length !== 4).length <= 1, "one site per four systems");
    assert.ok(groups.filter(group => group.band === band).every(group => group.members.every(id =>
      require("../src/space/securityBands").classifySystem(worldData.getSolarSystemByID(id)) === band)));
  }
  assert.ok(hosts.some(row => row.plan.band === "wormhole"), "wormhole gas is there, stock's own");
  try {
    const group = groupOf(service, "highsec");
    for (let visit = 0; visit < 3; visit++) for (const id of group.members) service.onSystemWake(id, 1000 + visit);
    assert.equal(runtime.listInstancesByFamily("gas").length, 1,
      "operator surplus counts (4 and 3 above) and more visits cannot duplicate gas deposits");
  } finally { purgeGas(); }
  const low = groupOf(service, "lowsec").members, systems = low.map(systemID => ({ systemID, band: "lowsec" }));
  let middle = 0;
  for (let generation = 1; generation <= 1000; generation++) {
    let picked = null;
    gasService({ systems: () => systems, list: () => [], inSystem: () => [],
      create: options => { picked = options; return { instanceID: 1 }; } }).onSystemWake(low[0], generation * DAY);
    const band = catalog.siteRow(picked.templateID).valueBand;
    assert.ok(band === "lowsec" || band === "nullsec");
    if (band === "nullsec") middle += 1;
  }
  assert.ok(middle >= 240 && middle <= 360, `middle-value pool ${middle}/1000`);
});

test("scanner lists gas without probes; clearing defenders preserves gas; finite depletion starts the saved 24h wait", { skip }, async () => {
  setup();
  const service = gasService(), site = openSite(service);
  try {
    // Stock's count map holds stock's own plan, and no client call reads it for gas (only for ore).
    assert.equal(gasSites.findGasSites(site.solarSystemID).length, 1, "the open site is found by everybody who looks for gas");
    const anchor = siteService.buildSiteEntity(site);
    const hints = site.spawnState.populationHints || authority.getTemplateByID(site.templateID).populationHints;
    const rocks = siteService._testing.buildMiningRockEntities(site, anchor, hints);
    const scene = fakeScene(site, rocks);
    const anomalies = require("../src/services/exploration/signatures/providers/sceneAnomalySiteProvider");
    const signatures = require("../src/services/exploration/signatures/providers/sceneSignatureSiteProvider");
    assert.equal(anomalies.listAnomalySites(site.solarSystemID, { scene }).length, 1);
    assert.equal(signatures.listSignatureSites(site.solarSystemID, { scene }).length, 0);
    assert.equal(siteService._testing.maybeCompleteClearedEncounterSite(site,
      { encounters: [{ key: "defenders" }] }, { nowMs: 1100 }), false);
    const clouds = gasSites.findGasSites(site.solarSystemID)[0].clouds;
    assert.equal(rocks.length, clouds.length);
    assert.equal(rocks.reduce((sum, rock) => sum + rock.miningRemainingQuantity, 0),
      clouds.reduce((sum, cloud) => sum + cloud.originalQuantity, 0));
    // The grid as the server's once-a-second site tick sees it.
    const tick = (instance, nowMs) => siteService.tickSceneSiteBehaviors(Object.assign(fakeScene(instance), {
      _dungeonUniverseMaterializedSiteIDs: new Set([instance.metadata.siteID]), sessions: new Map(),
      getDynamicEntities: () => [], getCurrentSimTimeMs: () => nowMs }), { nowMs });
    tick(site, 1100);
    assert.equal(runtime.getInstance(site.instanceID).lifecycleState, "active", "a full site stays");
    assert.equal(siteService.maybeCompleteMinedOutSite(fakeScene(site), site, hints, { nowMs: 1100 }), false);
    const zero = Object.fromEntries(clouds.map(cloud => [cloud.cloudID, 0]));
    runtime.mergeSpawnState(site.instanceID, { miningRockRemainingByID: zero }, { durable: true, nowMs: 1100 });
    const depleted = runtime.getInstance(site.instanceID);
    assert.equal(siteService._testing.buildMiningRockEntities(depleted, anchor, hints).length, 0);
    tick(depleted, 1200);
    store.flushTableAsync("dungeonRuntimeState");
    await store.waitForTableFlush("dungeonRuntimeState");
    const saved = runtime.getPersistedInstance(site.instanceID);
    assert.equal(saved.lifecycleState, "completed");
    assert.equal(catalog.respawnAt(saved), 1200 + DAY);
    assert.equal(gasSites.findGasSites(site.solarSystemID).length, 0, "depleted sites are not advertised as active");
    assert.equal(gasSites.inspectGasSites(site.solarSystemID)[0].respawnAtMs, 1200 + DAY);
    // Neither LU's pass nor stock's own site timer moves it on before the 24 hours are over.
    assert.equal(service.pass(1200 + DAY - 1), 0);
    assert.equal(universe.advanceUniversePersistentSites({ nowMs: 1200 + DAY - 1,
      systemIDs: [site.solarSystemID] }).rotatedCount, 0);
    assert.equal(runtime.getInstance(site.instanceID).lifecycleState, "completed");
  } finally { purgeGas(); }
});

// Stock's own wake of a system, as at a ship's arrival: what it plans is opened, what it does not want is removed.
function wake(systemID, nowMs) {
  assert.equal(universe.ensureSystemUniversePersistentSites(systemID, { nowMs, force: true, includeMining: false }).success, true);
}
// The number 1.0.2 gave its gas site, and the one stock plans for its own gas in that system.
const oldNumber = systemID => 6_520_000_000_000 + systemID * 1_000 + 1;
// A gas site as 1.0.2 saved it: number, key, origin and place are the real ones.
function createOldSite(systemID, row) {
  const siteID = oldNumber(systemID), rotationIndex = 3;
  const old = runtime.createInstance({ templateID: `client-dungeon:${row.dungeonID}`, solarSystemID: systemID,
    siteKey: `sceneanomalysite:${systemID}:${siteID}`, siteFamily: "gas", siteKind: "anomaly", siteOrigin: "universe_dungeon",
    instanceScope: "shared", lifecycleState: "active", nowMs: 1000, expiresAtMs: 1000 + DAY,
    position: { ...universe.buildUniverseSitePlacement(systemID, "gas_nebula", 0, rotationIndex).position },
    runtimeFlags: { universeSeeded: true, universePersistent: true },
    metadata: { siteID, providerID: "sceneAnomalySite", spawnFamilyKey: "gas_nebula", label: row.name,
      gasPolicyVersion: 1, slotIndex: 0, rotationIndex } });
  assert.equal(old.siteOrigin, "universe_dungeon", "stock's wake reads only its own origins: with another one the rows prove nothing");
  return old;
}

// 1.0.2 rewrote the older signature sites in place. That rewrite is gone (stock's sites are stock's); what it
// protected is asked of the sites a 1.0.2 world brings along: worked as saved until their own time is over.
// Red without asOwnSite: the number is still stock's, and at the wake stock opens no site beside it. Red without
// LU's origin: stock's site opens on the same spot. Red without the 24 h pause: pass() at the end changes nothing
// more, or the next site opens a day early.
for (const end of ["its lifetime is over", "it is mined out"])
test(`a 1.0.2 site keeps identity, cloud remainders, progress and lifetime; the next one opens 24h after ${end}`, { skip }, () => {
  setup();
  const group = groupOf(gasService(), "highsec"), [systemID, nextSystemID] = group.members;
  const row = catalog.SITE_ROWS.find(entry => entry.valueBand === "lowsec"); // wrong band on purpose: it stays until its end
  const siteID = oldNumber(systemID), old = createOldSite(systemID, row);
  try {
    const hints = old.spawnState.populationHints || authority.getTemplateByID(old.templateID).populationHints;
    const all = siteService.listGasCloudDescriptors(old, hints), [cloud] = all;
    runtime.mergeSpawnState(old.instanceID, { miningRockRemainingByID: { [cloud.cloudID]: 9 },
      encounterStatesByKey: { saved: { spawnedAtMs: 10, completedAtMs: 11, remainingEntityIDs: [] } } }, { durable: true });
    const before = runtime.getInstance(old.instanceID);
    const service = gasService();
    service.index(); // the first look of the new version
    const kept = runtime.getInstance(old.instanceID);
    // All but its number and the numbers of its clouds: those are free ones now, stock's site has the old ones.
    assert.notEqual(kept.metadata.siteID, siteID);
    const { luFormerSiteID, ...metadata } = kept.metadata;
    assert.equal(luFormerSiteID, siteID, "remembered for the ships saved inside");
    const plan = before.spawnState.encounterStatesByKey;
    assert.deepEqual([kept.instanceID, kept.siteKey, kept.templateID, { ...metadata, siteID }, kept.timers, kept.position, kept.spawnState.encounterStatesByKey],
      [before.instanceID, before.siteKey, before.templateID, before.metadata, before.timers, before.position, plan]);
    const clouds = siteService.listGasCloudDescriptors(kept, hints);
    const amounts = list => list.map(entry => [entry.typeID, entry.originalQuantity, entry.remainingQuantity]);
    assert.deepEqual(amounts(clouds), amounts(siteService.listGasCloudDescriptors(before, hints)));
    const [found] = gasSites.findGasSites(systemID);
    assert.equal(found.instanceID, old.instanceID, "pilots still find it");
    assert.equal(found.clouds.length, all.length);
    assert.equal(new Set(found.clouds.map(entry => entry.cloudID)).size, all.length);
    assert.equal(found.clouds.find(entry => entry.cloudID === clouds[0].cloudID).remainingQuantity, 9);
    const entities = siteService._testing.buildMiningRockEntities(kept, siteService.buildSiteEntity(kept), hints);
    assert.equal(entities.find(entity => entity.itemID === clouds[0].cloudID).miningRemainingQuantity, 9);
    assert.equal(service.onSystemWake(systemID, 2000), null, "the old site blocks a second one");
    // A ship enters, twice: stock opens its own gas (100 % of the systems, see setup) and clears the gas sites its plan does not
    // want (the plain one here), but not a running 1.0.2 site.
    const plain = runtime.createInstance({ templateID: old.templateID, solarSystemID: systemID, siteKey: `${old.siteKey}:plain`,
      siteFamily: "gas", siteKind: "signature", siteOrigin: old.siteOrigin, lifecycleState: "active", nowMs: 1000,
      expiresAtMs: 1000 + DAY, position: old.position, runtimeFlags: { universeSeeded: true, universePersistent: true },
      metadata: { siteID: siteID + 50, slotIndex: 50, spawnFamilyKey: "gas_nebula" } });
    wake(systemID, 2000); wake(systemID, 2100);
    assert.equal(runtime.getInstance(plain.instanceID), null, "the clearing ran");
    const spared = runtime.getInstance(old.instanceID);
    assert.ok(spared, "a half-mined site is still there when the player logs in");
    assert.deepEqual([spared.lifecycleState, spared.siteKind, spared.timers, spared.spawnState],
      ["active", "anomaly", kept.timers, kept.spawnState]);
    // Stock's own sites stand beside it: another place, and no number of an entry point or a cloud twice.
    const stock = runtime.listInstancesByFamily("gas").filter(entry => entry.instanceID !== old.instanceID)
      .map(entry => runtime.getInstance(entry.instanceID));
    const sameNumber = stock.find(entry => entry.metadata.siteID === siteID);
    assert.ok(sameNumber, "stock uses the very number the old site had");
    assert.deepEqual(siteService.listGasCloudDescriptors(sameNumber, hints).map(entry => entry.cloudID), all.map(entry => entry.cloudID),
      "and that number makes the cloud numbers: only a free one keeps the two sites apart");
    assert.ok(stock.every(entry => entry.metadata.siteID !== kept.metadata.siteID));
    assert.ok(stock.every(entry => Math.hypot(...["x", "y", "z"].map(axis => entry.position[axis] - old.position[axis])) > 1e6),
      "not on top of the old one");
    const stockClouds = stock.flatMap(entry => siteService.listGasCloudDescriptors(entry, authority.getTemplateByID(entry.templateID).populationHints));
    assert.ok(stockClouds.length > 0);
    assert.equal(new Set([...clouds, ...stockClouds].map(entry => String(entry.cloudID))).size, clouds.length + stockClouds.length);
    const stockIDs = new Set(stock.map(entry => entry.instanceID));
    const groupRows = () => runtime.listInstancesByFamily("gas").filter(entry => !stockIDs.has(entry.instanceID));
    let endedAt = 1000 + DAY;
    if (end === "it is mined out") {
      endedAt = 2500;
      runtime.mergeSpawnState(old.instanceID, { miningRockRemainingByID: Object.fromEntries(clouds.map(entry => [entry.cloudID, 0])) },
        { durable: true, nowMs: 2400 });
      const drained = runtime.getInstance(old.instanceID);
      assert.equal(siteService.maybeCompleteMinedOutSite(fakeScene(drained), drained, hints, { nowMs: endedAt }), true,
        "saved zero amounts count as mined out on an unloaded grid");
    } else {
      assert.equal(service.pass(endedAt - 1), 0);
      assert.equal(runtime.getInstance(old.instanceID).lifecycleState, "active");
      assert.equal(service.pass(endedAt), 1);
    }
    assert.deepEqual(groupRows().map(entry => [entry.instanceID, TERMINAL.has(entry.lifecycleState)]), [[old.instanceID, true]], "ended, nothing else yet");
    // As in 1.0.2 the group then has no gas for 24 hours, also over a restart; after that it moves on without a visit.
    for (const waiting of [service, gasService()]) {
      assert.equal(waiting.pass(endedAt + DAY - 1), 0);
      assert.ok(groupRows().every(entry => entry.lifecycleState !== "active"), "24 hours without gas");
      assert.equal(waiting.onSystemWake(systemID, endedAt + DAY - 1), null, "a visit does not shorten the wait");
    }
    const next = gasService();
    assert.equal(next.pass(endedAt + DAY), 1);
    const rows = groupRows();
    assert.deepEqual(rows.map(entry => [entry.solarSystemID, entry.lifecycleState]), [[nextSystemID, "active"]]);
    assert.equal(rows[0].runtimeFlags.luOwnedSite, true);
    assert.equal(next.pass(endedAt + DAY), 0);
    assert.ok([...stockIDs].every(id => runtime.getInstance(id)?.lifecycleState === "active"), "LU never touches stock's sites");
  } finally { purgeGas(); }
});

// A pilot logs in: the real login step (scene/sessions.js attachSession) with its real check of the saved site, up to
// the point where the ship enters the grid.
function login(systemID, spaceState) {
  const sessions = require("../src/space/runtime/scene/sessions"), access = require("../src/space/runtime/scene/missionAccess");
  const entered = new Error("the ship enters the grid");
  let ship = null;
  const scene = Object.assign(Object.create(access), { systemID, sceneKey: `solar:${systemID}`, sceneKind: "solar", instanceID: null,
    sceneDescriptor: null, sessions: new Map(), dynamicEntities: { set: (id, entity) => { ship = entity; throw entered; } },
    getCurrentSimTimeMs: () => 2000, getTimeDilation: () => 1, getCurrentFileTime: () => 0n });
  assert.throws(() => sessions.attachSession.call(scene, { clientID: "gas-login", characterID: 0 },
    { itemID: 900009510, typeID: 670, spaceState }, { spawnStopped: true, skipLegacyStationNormalization: true }), error => error === entered);
  return ship;
}
// Lock, mine, dock and gate all ask canEntitiesInteractLocally first.
const mayAct = (ship, targets) => targets.map(target =>
  require("../src/space/destiny/identity/interactionScope").canEntitiesInteractLocally(ship, target));

// What a ship saves inside a site, and in warp to one.
const around = [{ kind: "station", itemID: 60003760 }, { kind: "stargate", itemID: 50000056 }, { kind: "ship", itemID: 5 }];
const inside = (instance, number) => ({ position: { ...instance.position }, dungeonCurrentInstanceID: instance.instanceID,
  dungeonCurrentRoomKey: "room:entry", dungeonCurrentSiteID: number });
const away = { x: 5e11, y: 0, z: 0 }, landing = ({ position }) => ({ x: position.x + 9000, y: position.y, z: position.z });
const warping = (instance, number) => ({ position: away, savedWarpLanding: { targetPoint: landing(instance),
  destinationStaticInstanceID: instance.instanceID, destinationDungeonRoomKey: null, destinationDungeonSiteID: number } });

// Red without the call in attachSession, without luFormerSiteID in the row (inside, in warp), and without the release
// of an ended site: the ship is marked invalid and mayAct is false for everything, on every later login too.
test("a pilot saved inside a 1.0.2 gas site, or in warp to it, can act after the update, also when it ended meanwhile", { skip }, () => {
  setup();
  // Its own service: listing the groups is already a look at the saved sites, and the old one must be there first.
  const service = gasService(), [systemID] = groupOf(gasService(), "highsec").members;
  const old = createOldSite(systemID, catalog.SITE_ROWS.find(entry => entry.valueBand === "highsec")), siteID = oldNumber(systemID);
  try {
    service.index(); wake(systemID, 2000);
    const row = runtime.getInstance(old.instanceID), number = row.metadata.siteID;
    assert.notEqual(number, siteID);
    const [cloud] = siteService._testing.buildMiningRockEntities(row, siteService.buildSiteEntity(row),
      row.spawnState.populationHints || authority.getTemplateByID(row.templateID).populationHints);
    for (const saved of [inside(row, siteID), warping(row, siteID), inside(row, number)]) {
      const ship = login(systemID, saved);
      assert.deepEqual([ship.dungeonCurrentInstanceID, ship.dungeonCurrentSiteID], [old.instanceID, number], "in its site, under the new number");
      assert.deepEqual(mayAct(ship, [cloud, ...around]), [true, true, true, true]);
      assert.deepEqual(ship.position, saved.savedWarpLanding ? landing(row) : { ...row.position });
    }
    // Only the site's own former number: any other is still refused, and stock's site keeps the number it has now.
    assert.deepEqual(mayAct(login(systemID, inside(row, siteID + 1)), [cloud, ...around]), [false, false, false, false]);
    const stock = runtime.listInstancesByFamily("gas").find(entry => entry.metadata.siteID === siteID);
    assert.ok(stock, "stock's own gas site has the old number (100 % of the systems, see setup)");
    const guest = login(systemID, inside(runtime.getInstance(stock.instanceID), siteID));
    assert.deepEqual([guest.dungeonCurrentInstanceID, guest.dungeonCurrentSiteID], [stock.instanceID, siteID]);
    // Ended while the pilot was away. LU keeps the row for 24 hours, so stock does not see that the site is gone.
    assert.equal(service.pass(1000 + DAY), 1);
    const own = openSite(service, 2000, groupOf(service, "lowsec"));
    runtime.setLifecycleState(own.instanceID, "completed", { nowMs: 2000, completedAtMs: 2000, lifecycleReason: "depleted" });
    for (const [instance, wanted] of [[row, siteID], [row, number], [own, own.metadata.siteID]]) {
      const ship = login(instance.solarSystemID, inside(instance, wanted));
      assert.equal(ship.dungeonCurrentInstanceID ?? null, null, "the ship is free");
      assert.deepEqual(mayAct(ship, around), [true, true, true]);
    }
    const late = login(systemID, warping(row, siteID));
    assert.deepEqual([late.dungeonCurrentInstanceID ?? null, late.position, ...mayAct(late, around)], [null, away, true, true, true]);
  } finally { purgeGas(); }
});

// Wormhole sites of 1.0.2 are in no LU group: they keep their number and run out as saved (evejsGasShare.js). Red
// without runningOut: the visit takes the site away. Red without the release of an ended site: the ship cannot act.
test("a pilot saved inside a 1.0.2 wormhole gas site, or in warp to it, can act after the update, also when it ended meanwhile", { skip }, () => {
  setup();
  const { systemID } = hosts.find(row => row.plan.band === "wormhole");
  const [definition] = universe.listDesiredUniverseDungeonSiteDefinitions([systemID], 1000, { families: ["wormhole_gas"] }).definitions;
  const siteID = definition.metadata.siteID;
  const old = runtime.createInstance({ ...definition, siteKind: "anomaly", siteKey: `sceneanomalysite:${systemID}:${siteID}`,
    metadata: { ...definition.metadata, gasPolicyVersion: 1, definitionHash: "1.0.2" }, lifecycleState: "active", nowMs: 1000 });
  try {
    gasService().index(); wake(systemID, 2000);
    const row = runtime.getInstance(old.instanceID);
    assert.equal(row?.metadata.siteID, siteID, "still there after a visit, under its own number");
    assert.equal(runtime.listInstancesBySystem(systemID).filter(entry => entry.metadata.siteID === siteID).length, 1);
    const [cloud] = siteService._testing.buildMiningRockEntities(row, siteService.buildSiteEntity(row),
      row.spawnState.populationHints || authority.getTemplateByID(row.templateID).populationHints);
    for (const saved of [inside(row, siteID), warping(row, siteID)]) {
      const ship = login(systemID, saved);
      assert.deepEqual([ship.dungeonCurrentInstanceID, ship.dungeonCurrentSiteID], [old.instanceID, siteID]);
      assert.deepEqual(mayAct(ship, [cloud, ...around]), [true, true, true, true]);
    }
    assert.deepEqual(mayAct(login(systemID, inside(row, siteID + 1)), [cloud, ...around]), [false, false, false, false]);
    runtime.setLifecycleState(old.instanceID, "completed", { nowMs: 2000, completedAtMs: 2000, lifecycleReason: "depleted" });
    const free = () => { for (const saved of [inside(row, siteID), warping(row, siteID)]) {
      const ship = login(systemID, saved);
      assert.equal(ship.dungeonCurrentInstanceID ?? null, null); assert.deepEqual(mayAct(ship, around), [true, true, true]);
    } };
    free(); wake(systemID, 2100); free();
    universe.advanceUniversePersistentSites({ nowMs: 2200, systemIDs: [systemID], emitExpiryEvents: false });
    assert.equal(runtime.getInstance(old.instanceID), null, "cleared by stock"); free();
  } finally { purgeGas(); }
});

test("R1-a: a held/failed sync flush does not throw or block the gas rotation; one successor, replay does nothing", { skip }, () => {
  setup();
  const service = gasService(), site = openSite(service);
  try {
    runtime.setLifecycleState(site.instanceID, "completed", { nowMs: 1200, completedAtMs: 1200,
      lifecycleReason: "depleted", durable: true });
    const due = 1200 + DAY;
    const original = store.flushTableSync;
    let syncFlushes = 0;
    // A held/busy table answers exactly like this; the row proves the transition never asks.
    store.flushTableSync = (table, ...rest) => {
      if (table !== "dungeonRuntimeState") return original(table, ...rest);
      syncFlushes += 1;
      return { success: false, errorMsg: "INJECTED_GAS_SYNC_FLUSH_FAILURE" };
    };
    let changes;
    try { changes = service.pass(due); }
    finally { store.flushTableSync = original; }
    assert.equal(changes, 2, "the transition is returned, not thrown: the next site opened, the ended one cleared");
    assert.equal(syncFlushes, 0, "no synchronous flush on the gas transition path");
    // Predecessor pin (kept from the durable-commit row): the transition is not durable by
    // itself, so the durable row is still the predecessor until the async flush lands.
    assert.equal(runtime.getPersistedInstance(site.instanceID).instanceID, site.instanceID,
      "the durable row is still the predecessor, not the successor");
    const gasRows = runtime.listInstancesByFamily("gas");
    assert.equal(gasRows.length, 1, "the predecessor was replaced: exactly one row");
    const siteKeys = gasRows.map(row => row.siteKey);
    assert.equal(new Set(siteKeys).size, siteKeys.length, `no duplicate siteKey (${JSON.stringify(siteKeys)})`);
    assert.notEqual(gasRows[0].solarSystemID, site.solarSystemID, "the successor is the new rotation");
    assert.equal(service.pass(due), 0, "a second pass does nothing");
    assert.equal(gasService().pass(due), 0, "nor does the first pass after a restart");
    assert.equal(runtime.listInstancesByFamily("gas").length, 1, "replay creates no second successor");
  } finally { purgeGas(); }
});

test("R1-a2: a pass that ends a site needs nobody to ask for the save: the row reaches the disk by itself", { skip }, async () => {
  setup();
  const service = gasService(), site = openSite(service);
  try {
    store.flushTableAsync("dungeonRuntimeState");
    await store.waitForTableFlush("dungeonRuntimeState");
    assert.equal(runtime.getPersistedInstance(site.instanceID).lifecycleState, "active");
    assert.equal(service.pass(site.timers.expiresAtMs), 1, "the pass returns the transition");
    assert.equal(runtime.getInstance(site.instanceID).lifecycleState, "despawned");
    const until = Date.now() + 30_000;
    while (runtime.getPersistedInstance(site.instanceID).lifecycleState === "active" && Date.now() < until)
      await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(runtime.getPersistedInstance(site.instanceID).lifecycleState, "despawned", "saved within 30 s");
  } finally { purgeGas(); }
});

test("an expired gas site keeps its 24h respawn and is never on stock's one global site timer, so it cannot freeze it", { skip }, async () => {
  setup();
  const { createGlobalSiteSchedulerRuntime } = require("../src/services/dungeon/globalSiteSchedulerRuntime");
  const service = gasService(), gas = openSite(service);
  const otherHost = hosts.find(row => row.systemID !== gas.solarSystemID && row.plan.band === "highsec").systemID;
  const otherDef = universe.listDesiredUniverseDungeonSiteDefinitions([otherHost], 1000,
    { families: ["gas_nebula"] }).definitions[0];
  const gasExpiry = runtime.getInstance(gas.instanceID).timers.expiresAtMs;
  assert.ok(gasExpiry > 1000);
  // A plain (non-gas) universe site in another system that expires after the gas site.
  const other = runtime.createInstance({ ...otherDef, siteFamily: "combat",
    siteKey: `${otherDef.siteKey}:combat-regression`,
    metadata: { ...otherDef.metadata, spawnFamilyKey: "combat" },
    lifecycleState: "active", nowMs: 1000 });
  runtime.setLifecycleState(other.instanceID, "active", { nowMs: 1000, expiresAtMs: gasExpiry + 1000, durable: true });
  const ids = [gas.instanceID, other.instanceID];
  const scheduled = [];
  const cancelled = [];
  let listed = [];
  const scheduler = { schedule: async job => { scheduled.push(job); return job; },
    cancel: async jobID => { cancelled.push(jobID); return true; }, list: async () => listed };
  const owner = createGlobalSiteSchedulerRuntime({ database: { flushTableAsync() {} } });
  owner.bindDurableScheduler(scheduler);
  try {
    // The gas site runs out the way the live lifecycle expires it (despawned, despawnAtMs = now).
    assert.equal(service.pass(gasExpiry), 1);
    const expired = runtime.getInstance(gas.instanceID);
    assert.equal(expired.lifecycleState, "despawned");
    const due = catalog.respawnAt(expired);
    assert.equal(due, gasExpiry + DAY);
    // (b) Its respawn is LU's own: stock's timer has no boundary for it, so no immediate rotation either.
    assert.deepEqual(universe.getUniversePersistentLifecycleBoundariesBySystem(gasExpiry + 2000,
      { systemIDs: [gas.solarSystemID] }), []);
    // A world whose old build dead-lettered the bad rotation job heals at the next boot reconcile.
    const deadJobID = `global-site:${gas.instanceID}:rotation:${gasExpiry}:advance`;
    listed = [{ jobID: deadJobID, type: owner.DURABLE_LIFECYCLE_JOB_TYPE, state: "dead-letter", attempt: 25 }];
    await owner.reconcileDurableGlobalSites({ nowMs: gasExpiry + 2000 });
    listed = [];
    assert.ok(cancelled.includes(deadJobID), "the dead-lettered rotation job is cancelled");
    assert.equal(scheduled.at(-1).payload.instanceID, other.instanceID, "the timer re-arms on the next due site");
    // (a)+(c) The one universe timer names the other site, settles it, and moves on.
    const nowMs = gasExpiry + 2000;
    let job = owner.buildDurableGlobalSiteLifecycleJob(nowMs);
    assert.equal(job.payload.instanceID, other.instanceID);
    assert.equal(job.payload.phase, "expiry");
    await owner.handleDurableGlobalSiteLifecycle(job, { nowMs });
    job = owner.buildDurableGlobalSiteLifecycleJob(nowMs);
    if (job && job.payload.instanceID === other.instanceID) {
      assert.equal(job.payload.phase, "rotation");
      await owner.handleDurableGlobalSiteLifecycle(job, { nowMs });
      job = owner.buildDurableGlobalSiteLifecycleJob(nowMs);
    }
    const left = runtime.getInstance(other.instanceID);
    assert.ok(!left || !["despawned", "completed", "failed"].includes(left.lifecycleState),
      "the other site expired and rotated instead of waiting behind the gas site");
    assert.ok(!job || job.payload.boundaryAtMs > nowMs, "nothing is left due: the timer is settled");
    runtime.purgeInstances(runtime.listInstancesByFamily("combat").map(row => row.instanceID));
    // (b) The gas site keeps waiting until its 24h respawn, then LU's pass replaces it. Stock's timer never names it.
    for (const atMs of [due - 1, due]) {
      const next = owner.buildDurableGlobalSiteLifecycleJob(atMs);
      assert.ok(!next || next.payload.instanceID !== gas.instanceID);
    }
    assert.equal(service.pass(due - 1), 0);
    assert.equal(universe.advanceUniversePersistentSites({ nowMs: due - 1,
      systemIDs: [gas.solarSystemID] }).rotatedCount, 0);
    assert.equal(runtime.getInstance(gas.instanceID).lifecycleState, "despawned");
    assert.equal(service.pass(due), 2);
    assert.equal(runtime.getInstance(gas.instanceID), null, "the expired gas site was replaced after 24h");
    assert.deepEqual(runtime.listInstancesByFamily("gas").map(row => row.lifecycleState), ["active"]);
  } finally {
    owner.unbindDurableScheduler(scheduler);
    runtime.purgeInstances([...new Set([...ids.filter(id => runtime.getInstance(id)), ...["gas", "combat"]
      .flatMap(family => runtime.listInstancesByFamily(family).map(row => row.instanceID))])]);
  }
});

test("fresh process recovery credits real ship inventory once; cooldown survives restart and replacement rotates exactly once", { skip }, async () => {
  setup();
  const service = gasService(), group = groupOf(service, "highsec"), site = openSite(service, 1000, group);
  const items = require("../src/services/inventory/itemStore");
  const registry = require("../src/services/chat/shipTypeRegistry");
  const ownerID = 90000999;
  const resolution = registry.resolveShipByName("Venture");
  assert.equal(resolution.success, true, JSON.stringify(resolution));
  const venture = resolution.match;
  assert.equal(venture.categoryID, 6);
  assert.equal(store.write("characters", `/${ownerID}`,
    { characterID: ownerID, characterName: "Gas site scratch pilot" }).success, true);
  const shipGrant = items.grantItemsToCharacterLocation(ownerID, 60003760, 4,
    [{ itemType: venture.typeID, quantity: 1, options: { singleton: 1 } }]);
  assert.equal(shipGrant.success, true);
  const shipID = shipGrant.data.items[0].itemID;
  const cloud = gasSites.findGasSites(site.solarSystemID)[0].clouds[0];
  const result = gasSites.transfer({ instanceID: site.instanceID, cloudID: cloud.cloudID,
    before: cloud.remainingQuantity, debit: 1, quantity: 1, typeID: cloud.typeID,
    ownerID, shipID, flagID: 5, nowMs: 1100 });
  assert.equal(result.success, true);
  const pending = { sequence: 2, receiptKey: `gas:${site.instanceID}:2`, cloudID: String(cloud.cloudID),
    typeID: cloud.typeID, quantity: 2, ownerID, shipID, flagID: 5,
    before: cloud.remainingQuantity - 1, after: cloud.remainingQuantity - 3, atMs: 1200 };
  runtime.mergeSpawnState(site.instanceID, { gasExtraction: pending }, { nowMs: 1200, durable: true });
  assert.equal(items.grantItemToOwnerLocationIdempotent(ownerID, shipID, 5, cloud.typeID, 2,
    { receiptKey: pending.receiptKey, requireDurable: true }).durable, true);
  runtime.setLifecycleState(site.instanceID, "completed", { nowMs: 1300, completedAtMs: 1300,
    lifecycleReason: "depleted", expiresAtMs: 1400, durable: true });
  const due = 1300 + DAY;
  // Let import-time recovery finish while this process still owns the store.
  await new Promise(resolve => setImmediate(resolve));
  await require("../src/services/killmail/killmailPostCommitPipeline").shutdown();
  assert.equal(store.flushAllSync().success, true);
  await store._shutdownPersistenceWorkerForTests();
  store._closeSqliteForTests();
  function restart(atMs) {
    const out = execFileSync(process.execPath, ["--max-old-space-size=1024",
      path.join(__dirname, "fixtures/gasSiteRestart.cjs"), String(site.instanceID), String(atMs), String(shipID), String(cloud.typeID)],
    { encoding: "utf8", timeout: CHILD_TIMEOUT_MS, env: { ...process.env } });
    assert.doesNotMatch(out, /\bERROR\b/, "fresh-process fixture logs no owner/worker errors");
    const result = out.split("\n").find(line => line.startsWith("GAS_RESTART_RESULT="));
    assert.ok(result, out); return JSON.parse(result.slice("GAS_RESTART_RESULT=".length));
  }
  const early = restart(due - 1);
  assert.equal(early.cargo, 3);
  assert.equal(early.settled.spawnState.gasExtraction, null);
  assert.equal(early.settled.spawnState.miningRockRemainingByID[String(cloud.cloudID)], cloud.remainingQuantity - 3);
  assert.equal(early.outcome.rotatedCount, 0); assert.equal(early.changes, 0); assert.equal(early.sites.length, 1);
  // A long offline interval creates one current generation, with lifetime starting now.
  const offlineNow = due + 365 * DAY;
  const rotated = restart(offlineNow);
  assert.equal(rotated.outcome.rotatedCount, 0, "not stock's to move");
  assert.equal(rotated.changes, 2, "one opened, the old one cleared"); assert.equal(rotated.sites.length, 1);
  assert.notEqual(rotated.sites[0].solarSystemID, site.solarSystemID);
  assert.equal(rotated.sites[0].solarSystemID, group.members[1], "one step on, whatever the time away");
  assert.equal(require("../src/space/securityBands").classifySystem(
    worldData.getSolarSystemByID(rotated.sites[0].solarSystemID)), "highsec");
  assert.equal(rotated.sites[0].timers.createdAtMs, offlineNow);
  assert.equal(rotated.sites[0].metadata.rotationIndex, Math.floor(offlineNow / DAY), "LU counts its sites in days");
  assert.equal(rotated.sites[0].timers.expiresAtMs, offlineNow + DAY);
  assert.equal(rotated.cargo, 3);
  assert.equal(rotated.receiptPresent, false, "completed source receipt retired before deletion");
  const replay = restart(offlineNow);
  assert.equal(replay.outcome.rotatedCount, 0); assert.equal(replay.changes, 0); assert.equal(replay.sites.length, 1);
  assert.equal(replay.sites[0].instanceID, rotated.sites[0].instanceID);
  assert.equal(replay.cargo, 3);
});
