"use strict";
// A holding scout in a busy system: the presence reports of the ships scanned
// after the player must not evict the player's sighting (Sendaya, 01 Nov 2026).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { stageHunt, atStage } = require("./helpers/npcHuntScenarios");

const BUSY_HULLS = 40;
const OTHER_CORPORATION = 1000035;
const RIVAL_PIRATE_CORPORATION = 1000124; // Archangels; the scout is Guristas: a friend since 02 Nov 2026.
const HOSTILE_PIRATE_CORPORATION = 1000134; // Blood Raiders: hostile to every faction (owner rule 02 Nov 2026).

function fixture(t, { hullCount = BUSY_HULLS, huntable = 0, huntableCorporation = OTHER_CORPORATION } = {}) {
  // Every row owns the scene: the scan order and the 64-sample budget are what it measures.
  require("../src/space/runtime").ensureScene(30002813).dynamicEntities.clear();
  const f = atStage(t, t => stageHunt(t, { dedicatedScout: true }), "retaliation");
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const world = require("../src/space/worldData");
  const memory = require("../src/space/npc/npcThreatMemory");
  const state = runtime._testing.getRuntimeStateForTest(), flight = state.flights.scout;
  let now = f.now;
  t.mock.method(f.scene, "getCurrentSimTimeMs", () => now);
  t.mock.method(require("../src/space/npc/ambientTraffic/livingSimClock"), "simNow", () => now);
  Object.assign(f.controller, { lastAggressorID: 0, lastAggressedAtMs: 0,
    lastAggressorOwnerID: 0, preferredTargetID: 0, currentTargetID: 0 });
  memory.clear(f.controller);
  f.scout.lockedTargets.clear();
  f.scout.pendingTargetLocks.clear();

  // The player is stopped 35 km off the scout, in the scout's bubble.
  f.prey.position = { ...f.scout.position, x: f.scout.position.x + 35_000 };
  f.prey.bubbleID = f.scout.bubbleID;

  // Real hulls, inserted after the player. They are the scout's own corporation, so
  // the scan writes presence only: the shape the live diag showed (32 x local).
  const hulls = [];
  for (let index = 0; index < hullCount; index += 1) {
    const huntableCorporations = [].concat(huntableCorporation);
    const spawned = f.native.spawnNativeNpcEntityInSystem(flight.currentSystemID, {
      profileQuery: f.scout.npcProfileID || flight.profileID || state.actors.scout.profileID,
      entityType: "npc", transient: true, runtimeKind: "nativeAmbient",
      operatorKind: "livingUniverse", corporationIDOverride: index < huntable ? huntableCorporations[index % huntableCorporations.length] : f.scout.corporationID,
      anchorEntity: f.scout, distanceFromSurfaceMeters: 200_000 + index * 1000,
      broadcast: false, skipInitialBehaviorTick: true,
    });
    assert.equal(spawned.success, true, spawned.errorMsg);
    // A huntable hull far off grid gets a scan report: a search lead, not a fix.
    if (index < huntable) spawned.data.entity.position = { ...f.scout.position, x: f.scout.position.x + 1.5e11 + index * 1e6 };
    hulls.push(spawned.data.entity);
  }
  t.after(() => {
    for (const hull of hulls) {
      f.native.destroyNativeNpcController(hull.itemID);
      f.scene.dynamicEntities.delete(hull.itemID);
    }
  });
  assert.equal(f.scene.dynamicEntities.size, hullCount + 3, "player, scout, backup and the busy hulls only");
  const order = [...f.scene.dynamicEntities.keys()];
  assert.ok(hulls.every(h => order.indexOf(h.itemID) > order.indexOf(f.prey.itemID)),
    "every busy hull is scanned after the player");

  const logs = [];
  const hunts = require("../src/space/npc/ambientTraffic/livingPirateHunts").createPirateHunts({
    log: { info: line => logs.push(String(line)), warn: line => logs.push(String(line)) },
  });
  t.after(() => hunts.disable(now));
  const pass = new Map([["livingState", state]]);

  // The real assignment path for a scout already on station: arrived and holding.
  const anchor = world.getStaticSceneForSystem(flight.currentSystemID)
    .find(a => a.kind === "stargate" || a.kind === "station" || a.stationID);
  const assigned = runtime.journeys.assign(flight.flightID, { ownerID: `pirate-scout:${flight.flightID}`,
    kind: "pirate_scout_patrol", holdPosition: true,
    destination: { systemID: flight.currentSystemID, anchorID: anchor.itemID || anchor.stationID } }, now);
  assert.equal(assigned.success, true, assigned.errorMsg);
  assert.equal(flight.missionJourney.stage, "holding");
  assert.equal(flight.missionJourney.status, "arrived");
  // The coordinator publishes the world to the order admission: only then is this hull a scout.
  hunts.tick({ runtime: space, nowMs: now, pass });
  assert.equal(f.orders.isScout(f.scout), true);

  const hostileIDs = require("../src/space/npc/npcEquipment").getNpcHostileModules(f.scout)
    .map(m => m.moduleItem.itemID);
  const reports = () => f.controller.hunterReports || [];
  return { ...f, state, flight, hunts, logs, hulls, reports,
    get time() { return now; },
    // One second of world: the scout thinks, then the coordinator looks at its reports.
    step(elapsed, { coordinate = true } = {}) {
      now = f.now + elapsed;
      f.scene.validateEntityTargetLocks(f.scout, now);
      f.controller.nextThinkAtMs = 0;
      f.behavior.tickControllersByEntityID(f.scene, [f.scout.itemID], now);
      if (coordinate) hunts.tick({ runtime: space, nowMs: now, pass });
      return { elapsed, locks: f.scout.lockedTargets.size + f.scout.pendingTargetLocks.size,
        web: hostileIDs.filter(id => f.scout.activeModuleEffects.has(id)).length,
        committed: f.orders.get(f.scout, now)?.mode === "committed" };
    },
  };
}

test("row 2: a holding scout in a busy scene keeps the sighting and discovers the hunt", { skip }, t => {
  const f = fixture(t);
  assert.equal(f.scout.npcEngagementPosture, "predator");
  const snapshots = [];
  let sightingAt = null;
  for (let elapsed = 0; elapsed <= 30_000 && !f.flight.pirateHunt; elapsed += 1000) {
    snapshots.push(f.step(elapsed));
    const held = f.reports().find(r => r.targetID === f.prey.itemID && r.source !== "local");
    if (held && sightingAt === null) sightingAt = elapsed;
  }
  assert.ok(f.reports().length <= 32);
  assert.notEqual(sightingAt, null, `a non-local report on the player survives the scan: ${
    JSON.stringify(f.reports().reduce((n, r) => ({ ...n, [r.source]: (n[r.source] || 0) + 1 }), {}))}`);
  assert.ok(sightingAt <= 12_000, `sighting within 12 s of holding, got ${sightingAt}`);
  assert.ok(f.flight.pirateHunt, "the real coordinator starts a hunt from that report");
  assert.ok(f.logs.some(line => line.includes("[PirateHunt]") && line.includes("scout-discovery")));
  assert.ok(f.flight.pirateHunt.startedAtMs - f.now <= 30_000);
  // A6: coordinator.start filters on both of these.
  assert.notEqual(f.flight.pirateHunt.report.source, "local");
  assert.equal(f.flight.pirateHunt.report.observerFlightID, f.flight.flightID);
  assert.equal(f.flight.pirateHunt.report.targetID, f.prey.itemID);
  const before = snapshots.filter(s => !s.committed);
  assert.ok(before.length > 0 && before.every(s => s.locks === 0 && s.web === 0),
    `0 scout locks/web before committed: ${JSON.stringify(snapshots)}`);
  assert.equal(f.scout.npcEngagementPosture, "predator");
});

test("tier rule: with 40 huntable hulls far off grid the scout still hunts the player", { skip }, t => {
  const f = fixture(t, { huntable: BUSY_HULLS });
  for (let elapsed = 0; elapsed <= 30_000 && !f.flight.pirateHunt; elapsed += 1000) f.step(elapsed);
  assert.ok(f.reports().length <= 32);
  assert.ok(f.reports().some(r => r.source === "scan"), "these hulls are really huntable");
  assert.ok(f.flight.pirateHunt, "the real coordinator starts a hunt");
  assert.equal(f.flight.pirateHunt.report.targetID, f.prey.itemID, "the player, not a hull");
  assert.equal(f.flight.pirateHunt.report.source, "sighting");
  assert.equal(f.flight.pirateHunt.report.observerFlightID, f.flight.flightID);
});

// CPL should-fix: NPC hulls 35 km off, no player in the scene, so these hulls are all the scout can start from.
function sightedHulls(t, ...corporations) {
  const f = fixture(t, { hullCount: corporations.length, huntable: corporations.length, huntableCorporation: corporations });
  f.scene.dynamicEntities.delete(f.prey.itemID);
  f.hulls.forEach((hull, index) => {
    hull.position = { ...f.scout.position, x: f.scout.position.x + 35_000, z: f.scout.position.z + index * 1000 };
    hull.bubbleID = f.scout.bubbleID;
  });
  return f;
}
function untilHunt(f) {
  for (let elapsed = 0; elapsed <= 30_000 && !f.flight.pirateHunt; elapsed += 1000) f.step(elapsed);
}

test("prey filter: a real hull of another pirate faction is sighted and starts no hunt", { skip }, t => {
  const f = sightedHulls(t, RIVAL_PIRATE_CORPORATION), [hull] = f.hulls;
  untilHunt(f);
  assert.equal(f.reports().find(r => r.targetID === hull.itemID)?.source, "local",
    "a friendly Angel hull is no target, so only the local list carries it (owner rule 02 Nov)");
  assert.equal(f.flight.pirateHunt, undefined);
  assert.equal(f.flight.missionJourney.kind, "pirate_scout_patrol", "still on patrol");
});

test("prey filter: a real Blood Raiders hull is sighted and starts a hunt", { skip }, t => {
  const f = sightedHulls(t, HOSTILE_PIRATE_CORPORATION), [hull] = f.hulls;
  untilHunt(f);
  assert.equal(f.reports().find(r => r.targetID === hull.itemID)?.source, "sighting", "the scout really sees it");
  assert.ok(f.flight.pirateHunt, "the real coordinator starts a hunt");
  assert.equal(f.flight.pirateHunt.report.targetID, hull.itemID);
});

// A second scout of the same corporation is free to be sent at an extra target; 30 s of the running hunt.
function huntWithSecondScout(t, ...corporations) {
  const f = sightedHulls(t, ...corporations);
  f.state.flights.backup.pirateRole = "scout";
  untilHunt(f);
  assert.ok(f.flight.pirateHunt, "the real coordinator starts a hunt");
  const startedAt = f.time - f.now;
  for (let elapsed = startedAt + 1000; elapsed <= startedAt + 30_000; elapsed += 1000) f.step(elapsed);
  return { f, h: f.flight.pirateHunt };
}

test("prey filter: a running hunt on an empire hull does not list a rival in the same system as an extra target", { skip }, t => {
  const { f, h } = huntWithSecondScout(t, OTHER_CORPORATION, RIVAL_PIRATE_CORPORATION), [hull, rival] = f.hulls;
  assert.equal(f.reports().find(r => r.targetID === rival.itemID)?.source, "local",
    "a friendly Angel hull is no target, so only the local list carries it (owner rule 02 Nov)");
  assert.equal(h.report.targetID, hull.itemID, "the hunt carries on with the empire hull");
  assert.notEqual(h.phase, "returning");
  assert.deepEqual(h.targets.map(r => r.targetID), [hull.itemID], "the rival is no extra target");
});

test("prey filter: a running hunt on an empire hull sends no second scout at a rival in the same system", { skip }, t => {
  const { f, h } = huntWithSecondScout(t, OTHER_CORPORATION, RIVAL_PIRATE_CORPORATION), [hull] = f.hulls;
  assert.deepEqual(h.scoutTargets || {}, {}, "no scout is sent at it");
  assert.deepEqual(h.supportIDs, []);
  assert.equal(h.report.targetID, hull.itemID, "the hunt carries on with the empire hull");
  assert.notEqual(h.phase, "returning");
});

test("prey filter control: a second empire hull is an extra target and gets the second scout", { skip }, t => {
  const { f, h } = huntWithSecondScout(t, OTHER_CORPORATION, OTHER_CORPORATION), [first, second] = f.hulls;
  assert.notEqual(h.phase, "returning");
  const main = h.report.targetID, extra = main === first.itemID ? second.itemID : first.itemID;
  assert.deepEqual(h.targets.map(r => r.targetID), [main, extra]);
  assert.equal(h.scoutTargets?.backup?.targetID, extra, "without the prey test this is what a rival would get");
  assert.deepEqual(h.supportIDs, ["backup"]);
});

test("prey filter control: a real empire hull in the same spot starts a hunt as before", { skip }, t => {
  const f = sightedHulls(t, OTHER_CORPORATION), [hull] = f.hulls;
  untilHunt(f);
  assert.ok(f.flight.pirateHunt, "the real coordinator starts a hunt");
  assert.equal(f.flight.pirateHunt.report.targetID, hull.itemID);
  assert.equal(f.flight.pirateHunt.report.source, "sighting");
  // CPL: the prey test must not cost a hunt on a non-pirate its support.
  const startedAt = f.time - f.now;
  for (let elapsed = startedAt + 1000; elapsed <= startedAt + 30_000 && !f.flight.pirateHunt.supportIDs.length; elapsed += 1000) f.step(elapsed);
  assert.deepEqual(f.flight.pirateHunt.supportIDs, ["backup"], "the backup flight is called in");
});

// Row 5a, the (a)-guard: scan timing only, so it also holds on the unfixed code. One observer,
// so no queue wait: bound = deadline + 2 s. A scan that fits one tick repeats every 10 s. Past
// 64 ships it spills into a second tick and the next deadline moves with the end of the scan: an
// 11 s cycle at 1 s thinks, which a 10 s sample reads as a growing time-to-next-scan. Not a stall.
function scanRun(t, hullCount) {
  const f = fixture(t, { hullCount });
  const lastHull = f.hulls.at(-1).itemID;
  const held = target => f.reports().find(r => r.targetID === target);
  const scans = [], sightings = [];
  for (let elapsed = 0; elapsed <= 60_000; elapsed += 1000) {
    f.step(elapsed, { coordinate: false });
    if (held(lastHull)?.source === "local" && held(lastHull).observedAtMs === f.time) scans.push(elapsed);
    if (held(f.prey.itemID)?.source === "sighting" && held(f.prey.itemID).observedAtMs === f.time) sightings.push(elapsed);
  }
  return { f, scans, sightings, held };
}
const CASES = [[BUSY_HULLS, 10_000, 0], [80, 11_000, 1000]];

for (const [hullCount, cycleMs] of CASES) {
  test(`row 5a: with ${hullCount} ships after the player the scan completes on its deadline`, { skip }, t => {
    const { scans } = scanRun(t, hullCount);
    assert.ok(scans.length >= 5, `the scan keeps firing: ${scans}`);
    assert.ok(scans[0] <= 12_000, `first scan: ${scans}`);
    for (let i = 1; i < scans.length; i += 1) {
      assert.ok(scans[i] - scans[i - 1] <= 12_000, `deadline + 2 s: ${scans}`);
      assert.equal(scans[i] - scans[i - 1], cycleMs, `cycle: ${scans}`);
    }
  });
}

// Row 5b: the same scan writes the sighting, and it is still held when the scan ends.
for (const [hullCount, , spillMs] of CASES) {
  test(`row 5b: with ${hullCount} ships after the player each scan writes and keeps the sighting`, { skip }, t => {
    const { f, scans, sightings, held } = scanRun(t, hullCount);
    assert.equal(held(f.prey.itemID)?.source, "sighting", JSON.stringify(
      f.reports().reduce((n, r) => ({ ...n, [r.source]: (n[r.source] || 0) + 1 }), {})));
    // The player is first in the scene, so a spilling scan writes the sighting in its first tick.
    assert.deepEqual(sightings, scans.map(at => at - spillMs));
  });
}
