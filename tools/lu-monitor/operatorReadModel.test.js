/**
 * The contract between the server's universe payload and the panel's merge.
 *
 *   npm --prefix server run test:panel      # with the rest of the panel suite
 *   node --test tools/lu-monitor/operatorReadModel.test.js
 *
 * WHY THIS FILE EXISTS
 *
 * The operator read model is built more than once. `collectUniverse()` inside
 * the server emits one shape; `readOffline()` in universe.js reads a second off
 * the game store; `mergeUniverse()` unions the two and is what `/api/universe`
 * actually returns. Nothing asserted that the first two agree with the third.
 *
 * universe.test.js tests `mergeUniverse` against a hand-written `liveStub()`
 * whose own comment says "Only the fields the merge reads" -- a literal typed
 * by the same person who wrote the merge. bridge_service.test.js tests
 * `collectUniverse` against its own stubs. Both pass while the two disagree,
 * which is how a key rename in `collectUniverse` degrades to nulls in the merge
 * with nothing said. That is not hypothetical here: bridge.js:45-55 records a
 * live duel flown with no logi and no tackle because a silent filter dropped
 * them on the way out.
 *
 * So this file puts the real `collectUniverse` and the real `mergeUniverse` in
 * one process and joins them. The seams underneath `collectUniverse` are still
 * stubs -- a unit test cannot run the population -- but the payload handed to
 * the merge is the server's own, not a literal. A field the merge reads that
 * `collectUniverse` stops emitting is red here.
 *
 * The live layer's two payloads, /events and /doctrines, are held to recorded
 * shapes here too (at the bottom): the feed, the watchlist and the Doctrines
 * view read them, and nothing else would notice a field going missing.
 *
 * RE-RECORD the shape golden after a deliberate payload change:
 *   PRINT_GOLDENS=1 node --test tools/lu-monitor/operatorReadModel.test.js
 * and paste the printed JSON over operatorReadModel.goldens.json. Read the diff
 * before you paste it: every removed line is a field some consumer may still be
 * reading.
 */

"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { test } = require("node:test");

// Same belt and braces as bridge_service.test.js: exec() clears the handshake
// on the way out, and on the real path that unlinks a running server's file.
const SCRATCH_HANDSHAKE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "lumonitor-readmodel-")), "bridge.json",
);
process.env.EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE = SCRATCH_HANDSHAKE;

const service = require(path.join(
  __dirname, "..", "..", "server", "src", "_secondary", "luMonitor", "server",
));
const { collectUniverse, invalidateUniverseCache, useLogger } = service.__testing;
const { mergeUniverse } = require("./universe.js");

useLogger({ debug() {}, warn() {}, err() {} });

const GOLDENS_PATH = path.join(__dirname, "operatorReadModel.goldens.json");
const NOW_MS = 1_770_000_000_000;

// ---------------------------------------------------------------------------
// The seams. These are inputs, not the payload -- the payload is whatever
// collectUniverse makes of them. Values are deliberately distinct so an
// assertion cannot pass by coincidence.

const UNIVERSE_STATUS = {
  enabled: true,
  populationTarget: 5000,
  actorCount: 4998,
  flightCount: 2789,
  materializedShips: 6,
  physicalBudget: { global: 6, limit: 120 },
  pilotPresence: {
    in_space_materialized: 6,
    in_space_virtual: 3190,
    docked_offline: 1800,
    offline: 2,
  },
  roles: { miner: 1200, hauler: 1550 },
  phases: { docked: 1800, duty: 213 },
  factions: { "Amarr Empire": 1200 },
  systems: { 30000142: 145, 30002200: 12 },
  localPilotCount: 3196,
  replacementHolds: { activeFlights: 2 },
  replacementCoverage: { covered: true },
  metrics: { passes: 900 },
  hostility: { enabled: true },
  campaigns: [],
  offGridAcceleration: { travelTimeMultiplier: 1 },
  conflict: {
    enabled: true,
    active: 47,
    activeEncounters: new Array(47).fill({ phase: "active" }),
    pendingEvidence: 3,
    nextEncounterInSeconds: 40,
    roaming: { enabled: true, groups: 96, activeCamps: 4, groupLimit: 96, campLimit: 6 },
  },
};

function makeSeams() {
  invalidateUniverseCache();
  return {
    config: { livingUniverseMaxMaterializedGlobal: 120, livingConflictRoamingEnabled: true },
    livingUniverse: {
      getStatus: () => ({ ...UNIVERSE_STATUS }),
      inspect: {
        summarizeRoutes: () => ({
          generatedAtMs: NOW_MS,
          topology: {
            routes: 60, networkRoutes: 40, dutyRoutes: 20,
            systems: 120, stations: 55, gateLegs: 210, byRiskBand: { high: 4 },
          },
          traffic: [{
            routeID: "r-1", kind: "network", routeClass: "freight", riskBand: "high",
            systemIDs: [30000142], jumps: 3, flights: 9, pilots: 22,
            materialized: 1, docked: 4,
          }],
          destinations: [{ systemID: 30000142, flights: 9, pilots: 22, arrived: 3 }],
          flightsOnRoutes: 9,
          pilotsOnRoutes: 22,
          unrouted: { flights: 1, pilots: 2 },
        }),
      },
    },
    livingEconomy: {
      getStatus: () => ({
        enabled: true, stations: 40, goods: 120, routes: 60,
        activeJobs: 31, pendingMiningDeposits: 4, stockRows: 900,
        lastPulseAtMs: 1, lastPulseError: null,
        industry: { activeJobs: 7 },
        marketBatches: {},
      }),
    },
    moduleHost: {
      getDefaultLivingModuleHost: () => ({
        getStatus: () => ({
          moduleCount: 9, enabledCount: 7,
          modules: [{ id: "mining", enabled: true, gateKey: "x", sinceLastTickMs: 10 }],
        }),
      }),
    },
  };
}

// An offline half in readOffline()'s exact envelope, so the merge is exercised
// on both branches rather than only the live one.
function makeOffline({ available = true } = {}) {
  return {
    nowMs: NOW_MS,
    dbPath: "/scratch/gamestore.sqlite",
    available,
    message: available ? null : "no snapshot",
    snapshot: {
      updatedAtMs: NOW_MS - 5000, ageMs: 5000, stale: false, status: "complete",
      complete: true, generation: 7, actorCount: 4998, flightCount: 2789,
      encounterCount: 47, maxIntervalMs: 30000,
    },
    population: {
      flights: 2789, pilots: 4998,
      presence: { inSpace: 3196, physical: 6, virtual: 3190, docked: 1800 },
      activities: { mining: 1200, freight: 1550 },
      families: { miner: 1200, hauler: 1550 },
      phases: { docked: 1800, duty: 213 },
      hostilePilots: 12,
      systemsWithTraffic: 2,
    },
    encounters: { total: 47, active: 47 },
  };
}

// ---------------------------------------------------------------------------
// Shape projection. A golden of *values* would churn on every pid and rss; a
// golden of dotted paths and their types is exactly the thing a rename breaks.

function shapeOf(value, prefix = "") {
  const paths = [];
  const describe = (node, at) => {
    if (node === null) {
      paths.push(`${at}: null`);
      return;
    }
    if (Array.isArray(node)) {
      paths.push(`${at}: array`);
      // One element only: the payload caps its own arrays, and the shape of the
      // first row is what a consumer destructures.
      if (node.length > 0) describe(node[0], `${at}[]`);
      return;
    }
    if (typeof node === "object") {
      for (const key of Object.keys(node).sort()) {
        describe(node[key], at ? `${at}.${key}` : key);
      }
      return;
    }
    paths.push(`${at}: ${typeof node}`);
  };
  describe(value, prefix);
  return paths.sort();
}

// Keys whose *values* are genuinely volatile between runs. Their presence is
// still asserted by the shape; only the value is exempt.
const VOLATILE = new Set([
  "process.pid", "process.uptimeMs", "process.rssBytes", "process.heapUsedBytes",
  "process.heapTotalBytes", "process.externalBytes", "process.nodeVersion",
  "serverTime", "statusAgeMs",
]);

let printed = null;

test("collectUniverse emits the shape the goldens record", () => {
  const live = collectUniverse(makeSeams(), NOW_MS);
  const shape = shapeOf(live);
  printed = shape;

  const goldens = JSON.parse(fs.readFileSync(GOLDENS_PATH, "utf8"));
  assert.deepStrictEqual(
    shape,
    goldens.collectUniverse,
    "server/src/_secondary/luMonitor/server.js collectUniverse() changed shape. " +
      "Re-record with PRINT_GOLDENS=1 and read the diff -- every removed line " +
      "is a field tools/lu-monitor may still be reading.",
  );
});

test("every field mergeUniverse reads off the live payload is one collectUniverse emits", () => {
  const live = collectUniverse(makeSeams(), NOW_MS);

  // The merge's live branch, read straight off universe.js:267-335. Written as
  // paths rather than restated values so this list is checkable by eye against
  // that function.
  const readByMerge = [
    "running", "statusAgeMs", "process",
    "population.target", "population.actors", "population.flights",
    "population.materializedShips", "population.presence", "population.roles",
    "population.phases", "population.systemsWithPilots",
    "conflict", "replacement", "economy", "modules", "routes", "metrics",
    "offGridAcceleration",
  ];

  for (const dotted of readByMerge) {
    let node = live;
    for (const key of dotted.split(".")) {
      assert.ok(
        node !== null && typeof node === "object" && key in node,
        `mergeUniverse reads live.${dotted}, which collectUniverse does not emit`,
      );
      node = node[key];
    }
    assert.notStrictEqual(
      node, undefined,
      `mergeUniverse reads live.${dotted}, which collectUniverse emits as undefined`,
    );
  }
});

test("the merged envelope carries the server's own numbers, not zeros", () => {
  const live = collectUniverse(makeSeams(), NOW_MS);
  const merged = mergeUniverse(live, makeOffline());

  assert.strictEqual(merged.source, "live");
  assert.strictEqual(merged.online, true);
  assert.strictEqual(merged.liveReason, null);

  // The population numbers must be the live ones, and the live ones are
  // whatever collectUniverse made of the status -- not what this file typed.
  assert.strictEqual(merged.population.target, live.population.target);
  assert.strictEqual(merged.population.pilots, live.population.actors);
  assert.strictEqual(merged.population.flights, live.population.flights);
  assert.strictEqual(merged.population.materializedShips, live.population.materializedShips);
  assert.strictEqual(merged.population.systemsWithTraffic, live.population.systemsWithPilots);
  assert.deepStrictEqual(merged.population.presence, live.population.presence);

  // Nothing memory-only may come through null while the server is running --
  // null is the tab's word for "nobody asked", and it would read as an idle
  // economy during a war.
  for (const key of ["conflict", "replacement", "economy", "modules", "routes", "metrics",
    "offGridAcceleration", "process"]) {
    assert.notStrictEqual(merged[key], null, `${key} came through the merge as null while live`);
  }
});

test("families survive the merge with the server's own labels", () => {
  const live = collectUniverse(makeSeams(), NOW_MS);
  const merged = mergeUniverse(live, makeOffline());

  // labelFamilies re-derives its labels from the keys. Whatever it does, the
  // set of families must still be the set the server sent -- the panel dropping
  // a role on the way out is the exact defect bridge.js:45-55 records.
  const sent = Object.keys(live.population.roles).sort();
  const shown = merged.population.families.map((row) => row.key || row.id || row.name).sort();
  assert.deepStrictEqual(shown, sent);
});

test("a stopped server falls back to the snapshot rather than to zeros", () => {
  const merged = mergeUniverse({ online: false }, makeOffline());
  assert.strictEqual(merged.source, "snapshot");
  assert.strictEqual(merged.population.pilots, 4998);
  assert.strictEqual(merged.population.target, null);
  for (const key of ["conflict", "replacement", "economy", "modules", "routes", "metrics"]) {
    assert.strictEqual(merged[key], null, `${key} should be null, not zero, off a snapshot`);
  }
});

test("the routes payload the panel caps is the one summarizeRoutes produced", () => {
  const live = collectUniverse(makeSeams(), NOW_MS);
  assert.ok(live.routes, "collectUniverse dropped the routes seam");
  assert.strictEqual(live.routes.flightsOnRoutes, 9);
  assert.strictEqual(live.routes.pilotsOnRoutes, 22);
  assert.deepStrictEqual(live.routes.unrouted, { flights: 1, pilots: 2 });
});

// ---------------------------------------------------------------------------
// The live layer's two payloads. The panel's feed, watchlist and Doctrines view
// destructure these, so a rename is as silent there as it was in the merge.

const { collectEvents, invalidateEventsCache, cachedDoctrines, invalidateDoctrinesCache } = service.__testing;

function makeEventSeams() {
  invalidateUniverseCache();
  invalidateEventsCache();
  service.__testing.invalidateIndustryCache();
  const seams = makeSeams();
  seams.worldData = { getSolarSystemByID: () => ({ solarSystemName: "Perold", security: 0.5 }) };
  seams.livingUniverse.inspect.listShipLosses = () => ({
    total: 1,
    losses: [{ actorID: "actor-1", pilotName: "Aidonis Kaminen", corporationID: 1000001,
      systemID: 30002659, shipTypeID: 587, shipName: "Rifter", lostAtMs: NOW_MS - 1_000,
      killerCharacterID: 0, opponentName: "" }],
  });
  seams.livingUniverse.inspect.listTerritorialActivity = () => ({ hunts: [] });
  seams.livingUniverse.inspect.listResolvedEncounters = () => ({
    encounters: [{ encounterID: "LUC-00000003", targetSystemID: 30002659, battleClass: "skirmish",
      attackerFlightID: "f-1", defenderFlightID: "f-9", victimCount: 2, resolvedAtMs: NOW_MS - 2_000 }],
  });
  return seams;
}

function makeDoctrineSeams() {
  invalidateDoctrinesCache();
  return {
    livingUniverse: {
      inspect: {
        isReady: () => true,
        listFlights: () => [{ flightID: "f-1", actorIDs: ["a-1"] }],
        getActorByID: () => ({ actorID: "a-1", doctrineID: "rupture_skirmish" }),
      },
    },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Rupture", groupName: "Cruiser" }) },
    fitting: { getTypeAttributeValue: () => 1 },
    fittedShipProfile: { resolveFittedProfile: () => ({ source: "hull", fallbackReason: "missing charge" }) },
    npcCatalogs: {
      listDoctrineCatalogs: () => [{
        key: "traffic",
        getDoctrines: () => [{ doctrineID: "rupture_skirmish", shipTypeID: 629, hullName: "Rupture",
          role: "raider", modules: [{ typeID: 2873, quantity: 3, name: "125mm Gatling AutoCannon II" }] }],
      }],
    },
  };
}

const printedShapes = {};

function assertGolden(key, shape, where) {
  printedShapes[key] = shape;
  const goldens = JSON.parse(fs.readFileSync(GOLDENS_PATH, "utf8"));
  assert.deepStrictEqual(
    shape,
    goldens[key],
    `server/src/_secondary/luMonitor/server.js ${where} changed shape. Re-record with ` +
      "PRINT_GOLDENS=1 and read the diff -- every removed line is a field the panel may still be reading.",
  );
}

test("collectEvents emits the shape the goldens record", () => {
  const events = collectEvents(makeEventSeams(), { nowMs: NOW_MS });
  assert.ok(events.events.length > 0, "the stub has a loss to shape");
  assertGolden("collectEvents", shapeOf(events), "collectEvents()");
});

test("cachedDoctrines emits the shape the goldens record", async () => {
  const doctrines = await cachedDoctrines(makeDoctrineSeams(), NOW_MS);
  assert.ok(doctrines.doctrines[0].lint.length > 0, "the stub has a lint finding to shape");
  assertGolden("cachedDoctrines", shapeOf(doctrines), "cachedDoctrines()");
});

// The Conflict workspace's loss list, which reads each row's replacement cost.
test("collectLosses emits the shape the goldens record", () => {
  const seams = makeEventSeams();
  seams.livingUniverse.inspect.listShipLosses = () => ({
    total: 1, lastDay: 1, playerCredited: 0, limit: 500, retentionMs: 1,
    losses: [{ actorID: "actor-1", pilotName: "Aidonis Kaminen", corporationID: 1000001,
      systemID: 30002659, shipTypeID: 587, shipName: "Rifter", lostAtMs: NOW_MS - 1_000,
      killerCharacterID: 0, opponentName: "", encounterID: "LUC-00000003" }],
  });
  seams.livingEconomy = {
    listReplacementCostsByLoss: () => new Map([["LUC-00000003:actor-1", {
      demandID: "RD-1", status: "pending", valueISK: 1, requestedUnits: 2, fulfilledUnits: 1, createdAtMs: 1,
    }]]),
  };
  const losses = service.__testing.collectLosses(seams, { nowMs: NOW_MS });
  assert.ok(losses.rows[0].replacement, "the stub has a priced loss to shape");
  assertGolden("collectLosses", shapeOf(losses), "collectLosses()");
});

test.after(() => {
  if (process.env.PRINT_GOLDENS === "1" && printed) {
    process.stdout.write("=== operatorReadModel.goldens.json ===\n");
    process.stdout.write(`${JSON.stringify({ collectUniverse: printed, ...printedShapes }, null, 2)}\n`);
  }
});

// Referenced by the shape projection above; exported so a future adapter test
// can hold a second producer to the same shape.
module.exports = { shapeOf, VOLATILE };

test("b29 save health: only persistence.notSaving reaches the page through collectUniverse and mergeUniverse; null when absent", () => {
  const notSaving = { sinceMs: NOW_MS - 60_000, failedSaves: 2, lastError: "LIVING_UNIVERSE_STORAGE_SNAPSHOT_INVALID" };
  // The real status.persistence also carries batch/write stats and the store's status: those stay on the server (R11 MUST 1).
  const persistence = { notSaving: { ...notSaving, extra: "server-only" }, pending: 3, failedSaves: 5, rolledBackSaves: 1,
    lastBatch: { rows: 900 }, lastWriteStats: { bytes: 1 << 20 }, store: { queued: 1 } };
  const seams = makeSeams();
  seams.livingUniverse.getStatus = () => ({ ...UNIVERSE_STATUS, persistence });
  const live = collectUniverse(seams, NOW_MS);
  const expected = { notSaving, failedSaves: 5, rolledBackSaves: 1 };
  assert.deepStrictEqual(live.persistence, expected, "the server emits the flag and the two save counters, nothing else");
  assert.deepStrictEqual(mergeUniverse(live, makeOffline()).persistence, expected, "the merge forwards it");
  // Saving fine (null notSaving) is forwarded as is; an older server without the key, or no server: null.
  seams.livingUniverse.getStatus = () => ({ ...UNIVERSE_STATUS, persistence: { notSaving: null } });
  invalidateUniverseCache(); // collectUniverse keeps its status copy for the status window
  assert.deepStrictEqual(mergeUniverse(collectUniverse(seams, NOW_MS), makeOffline()).persistence, { notSaving: null });
  assert.strictEqual(mergeUniverse(collectUniverse(makeSeams(), NOW_MS), makeOffline()).persistence, null);
  assert.strictEqual(mergeUniverse({ online: false }, makeOffline()).persistence, null);
});

test("fields the Server tab reads off the merge are forwarded: luMissions, incursionAvoid, population.soloSplit", () => {
  // The merge names its fields one by one, so a field added to collectUniverse and to the page, but not to
  // the merge, shows nothing in the real panel while every page test (fed a hand-made payload) passes.
  const soloSplit = { enabled: true, roles: { hauler: { sharePercent: 10, eligiblePilots: 100, targetSolos: 10 } }, blocked: [] };
  const luMissions = { installed: true, offers: 4, offerFaults: 0, generators: { combat: { registered: 450, offers: 3 } } };
  const seams = makeSeams();
  seams.livingUniverse.getStatus = () => ({ ...UNIVERSE_STATUS, soloSplit });
  seams.luMissions = { shared: () => ({ stats: () => luMissions }) };
  seams.incursionAvoid = { shared: () => ({ stats: () => ({ systems: 2, incursions: 1 }) }) };
  const live = collectUniverse(seams, NOW_MS);
  assert.deepStrictEqual(live.population.soloSplit, soloSplit, "the server emits it");
  assert.deepStrictEqual(live.luMissions, luMissions);
  assert.strictEqual(live.incursionAvoid.systems, 2);
  const merged = mergeUniverse(live, makeOffline());
  assert.deepStrictEqual(merged.luMissions, luMissions);
  assert.deepStrictEqual(merged.incursionAvoid, live.incursionAvoid);
  assert.deepStrictEqual(merged.population.soloSplit, soloSplit);
  // Off, or no server: null, never invented.
  const bare = mergeUniverse(collectUniverse(makeSeams(), NOW_MS), makeOffline());
  assert.strictEqual(bare.luMissions, null);
  assert.strictEqual(bare.incursionAvoid, null);
  assert.strictEqual(bare.population.soloSplit, null);
  const stopped = mergeUniverse({ online: false }, makeOffline());
  assert.strictEqual(stopped.luMissions, null);
  assert.strictEqual(stopped.incursionAvoid, null);
  assert.strictEqual(stopped.population.soloSplit, null, "server down: the snapshot half says null, not undefined");
});
