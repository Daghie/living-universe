"use strict";

// #365 (b22 D4): cleanupPhysicalFlight's stale-object guard.
//
// A flight object that is no longer the one in runtimeState.flights (a late/superseded copy)
// must not destroy the hulls of its replacement (reused entity IDs, Lifetime N5). The guard
// refuses ALL cleanup by such an object. The static proof (docs/NPC-ENGINE.md, #365) is that no
// live path hands cleanup a stale object while hulls still fly; this row keeps the refusal
// honest: it is never silent. A refusal that leaves live hulls behind is logged once, so an
// orphan would show up in the log instead of vanishing.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const world = require("./helpers/livingWorld");

const SYSTEM_ID = 30_000_142;
const HULL_ID = 7_101;

function build() {
  const warnings = [];
  const removed = [];
  const hull = { itemID: HULL_ID, kind: "ship", nativeNpc: true, systemID: SYSTEM_ID };
  const scene = {
    systemID: SYSTEM_ID,
    sessions: new Map(),
    getEntityByID: id => (removed.includes(Number(id)) ? null : (Number(id) === HULL_ID ? hull : null)),
    getDynamicEntities: () => (removed.includes(HULL_ID) ? [] : [hull]),
    removeDynamicEntity(id) { removed.push(Number(id)); return { success: true }; },
  };
  const controllers = new Map([[HULL_ID, { entityID: HULL_ID, runtimeKind: "nativeIdle" }]]);
  const npcService = {
    getControllerByEntityID: id => controllers.get(Number(id)) || null,
    setBehaviorOverrides() {},
    wakeNpcController() {},
    destroyNpcControllerByEntityID(id) { controllers.delete(Number(id)); scene.removeDynamicEntity(id); return { success: true }; },
  };
  const universe = createLivingUniverseRuntime({
    npcService,
    spaceRuntime: { scenes: new Map([[SYSTEM_ID, scene]]) },
    log: { warn: line => warnings.push(String(line)), info() {}, debug() {} },
  });
  const actor = world.actor("living_actor_guard", { role: "hauler", currentSystemID: SYSTEM_ID, liveEntityID: HULL_ID });
  const { flight } = world.installUniverse({
    actors: [actor],
    flights: [world.flight("flight-under-test", [actor], {
      family: "freight", currentSystemID: SYSTEM_ID, phase: "gate_dwell", materialized: true,
      entityIDs: [HULL_ID], leadEntityID: HULL_ID,
    })],
    runtime: universe,
  });
  return { universe, flight, removed, warnings };
}

const refusalLines = warnings => warnings.filter(line => /cleanup refused.*stale flight object/.test(line));

test("G1 a superseded flight object cannot remove the live hull, and the refusal is logged once", () => {
  const { universe, flight, removed, warnings } = build();
  const stale = { ...flight, entityIDs: [...flight.entityIDs] };   // reconcile spread-copies flights the same way

  assert.equal(universe.machines.cleanupPhysicalFlight(stale), false);
  assert.deepEqual(removed, [], "the hull still flies");
  assert.deepEqual(flight.entityIDs, [HULL_ID], "the current flight keeps its hull");
  assert.equal(refusalLines(warnings).length, 1, `exactly one refusal line, got: ${JSON.stringify(warnings)}`);
  assert.match(refusalLines(warnings)[0], /flight=flight-under-test/);
  assert.match(refusalLines(warnings)[0], new RegExp(`hulls=${HULL_ID}`));
});

test("G2 control: the current flight object cleans up its hull, no refusal line", () => {
  const { universe, flight, removed, warnings } = build();

  universe.machines.cleanupPhysicalFlight(flight);

  assert.deepEqual(removed, [HULL_ID]);
  assert.deepEqual(flight.entityIDs, []);
  assert.equal(refusalLines(warnings).length, 0);
});

test("G3 control: a stale object with no hulls is refused silently (nothing to orphan)", () => {
  const { universe, flight, removed, warnings } = build();
  const stale = { ...flight, entityIDs: [], leadEntityID: 0 };

  assert.equal(universe.machines.cleanupPhysicalFlight(stale), false);
  assert.deepEqual(removed, []);
  assert.equal(refusalLines(warnings).length, 0);
});

test("G4 control: a flight that is not in runtimeState (retired / pseudo) still cleans up", () => {
  const { universe, flight, removed, warnings } = build();
  const detached = { ...flight, flightID: "pseudo-not-in-state", entityIDs: [HULL_ID] };

  universe.machines.cleanupPhysicalFlight(detached);

  assert.deepEqual(removed, [HULL_ID]);
  assert.equal(refusalLines(warnings).length, 0);
});

// ---- Census (Test Orch, #365 option A): the 'no live caller hands cleanup a stale object' proof is only as good as the caller
// list it was made against. These rows FAIL when a caller of the cleanup path (or of a state replacer) appears, moves to another
// function, or goes away: re-do the proof in docs/NPC-ENGINE.md ("The cleanup stale-object guard"), then update the list.
const fs = require("fs");
const path = require("path");
const SRC = path.join(__dirname, "..", "src");
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out); else if (full.endsWith(".js")) out.push(full);
  }
  return out;
}
function scan(pattern) {
  const found = {};
  for (const file of walk(SRC)) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!pattern.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
      let fn = "(top)";
      for (let j = i; j >= 0; j--) {
        const m = lines[j].match(/^\s*(?:async\s+)?function\s+(\w+)/);
        if (m) { fn = m[1]; break; }
      }
      const key = `${path.relative(SRC, file).replace(/\\/g, "/").replace("space/npc/ambientTraffic/", "")} | ${fn}`;
      found[key] = (found[key] || 0) + 1;
    });
  }
  return Object.entries(found).map(([k, v]) => `${k} | ${v}`).sort();
}

const CLEANUP_CALLERS = [
  "livingFlightConflictRecovery.js | restoreFlightAfterConflict | 2",
  "livingFlightLossRecovery.js | createFlightLossRecovery | 1",
  "livingFlightLossRecovery.js | handleLoss | 1",
  "livingStationTransfer.js | virtualize | 1",
  "livingStationTransfer.js | tickPhysical | 1",
  "livingUniverseRuntime.js | rollbackConflictMaterialization | 1",
  "livingUniverseRuntime.js | arriveConflictResponse | 1",
  "livingUniverseRuntime.js | dematerializeConflictEncounter | 1",
  "livingUniverseRuntime.js | getStationTransferMachines | 1",
  "livingUniverseRuntime.js | restoreFlightAfterConflict | 1",
  "livingUniverseRuntime.js | removeRoamingFlightFromGrid | 2",
  "livingUniverseRuntime.js | syncRoamingGroupFlights | 1",
  "livingUniverseRuntime.js | cleanupPhysicalFlight | 1",
  "livingUniverseRuntime.js | stageFlightsForPresence | 1",
  "livingUniverseRuntime.js | stageFlightsArriving | 1",
  "livingUniverseRuntime.js | stageHaulerAtStation | 1",
  "livingUniverseRuntime.js | dockFlight | 1",
  "livingUniverseRuntime.js | spawnInWarp | 1",
  "livingUniverseRuntime.js | placeJumpInHulls | 1",
  "livingUniverseRuntime.js | spawnStationDeparture | 1",
  "livingUniverseRuntime.js | materializeDutyReturn | 1",
  "livingUniverseRuntime.js | getStoredHull | 2",
  "livingUniverseRuntime.js | beginObserved | 2",
  "livingUniverseRuntime.js | jumpFlightThroughGate | 1",
  "livingUniverseRuntime.js | resumeFleeingFlight | 2",
  "livingUniverseRuntime.js | tryPaperHuntPursuit | 1",
  "livingUniverseRuntime.js | fallbackToVirtual | 1",
  "livingUniverseRuntime.js | tickNativePhysical | 2",
  "livingUniverseRuntime.js | processRoamingFlight | 2",
  "livingUniverseRuntime.js | detachChaser | 1",
  "livingUniverseRuntime.js | cleanupDisabled | 1",
  "livingUniverseRuntime.js | reset | 1",
  "livingUniverseRuntime.js | listTerritorialActivity | 1",
].sort();

test("C1 census: every reference to cleanupPhysicalFlight in src is in the frozen list (file | enclosing function | count)", () => {
  assert.deepEqual(scan(/\bcleanupPhysicalFlight\b/), CLEANUP_CALLERS);
});

test("G5 a stale object refused on 10 ticks logs ONE line, not one per refused call (CPL point 2)", () => {
  const { universe, flight, removed, warnings } = build();
  const stale = { ...flight, entityIDs: [...flight.entityIDs] };
  for (let i = 0; i < 10; i++) assert.equal(universe.machines.cleanupPhysicalFlight(stale), false);
  assert.deepEqual(removed, []);
  assert.equal(refusalLines(warnings).length, 1, `one line for ten refused ticks: ${refusalLines(warnings).length}`);
  const other = { ...flight, entityIDs: [...flight.entityIDs] };   // a different stale object is logged on its own
  universe.machines.cleanupPhysicalFlight(other);
  assert.equal(refusalLines(warnings).length, 2);
});
