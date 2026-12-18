"use strict";
// Tests for the universe reader and the two-source merge.
//
//   node fixture.js          # once, to build fixture-gamestore.sqlite
//   node --test universe.test.js
//
// Two halves, pinned differently.
//
// readOffline is checked against independent actor and flight tallies of the
// same fixture, decoded row by row in JavaScript. Since 6fe3166b, the census
// counts actual people; flight membership and activity still include references
// to missing actors. Checking both keeps a missing row from becoming a person
// or making its flight disappear. No census helper supplies the expected counts.
//
// mergeUniverse is checked on its own, with stub payloads, because what it
// decides -- which source wins, what is allowed to be null, and what is still
// taken off disk even when the server answered -- is the part a wrong call
// would make the page lie about.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, describe, it } = require("node:test");
const { DatabaseSync } = require("node:sqlite");

const bots = require("./bots.js");
const universe = require("./universe.js");
const {
  ACTORS_GROUP,
  FLIGHTS_GROUP,
  META_KEY,
  MANIFEST_KEY,
  NPC_TABLE,
  NPC_ROW_GROUPS,
  explodeToRows,
  groupRowPrefix,
} = require("./gamestoreRows.js");

const HERE = __dirname;
const FIXTURE_DB = path.join(HERE, "fixture-gamestore.sqlite");
const FIXTURE_SKIP = fs.existsSync(FIXTURE_DB)
  ? false
  : "fixture-gamestore.sqlite is missing -- run: node fixture.js";

// These ship-only stores have one unique person per actor row. Presence comes
// from the actor's flight, while activity counts every flight membership slot.
function tallyTheSlowWay(dbPath = FIXTURE_DB) {
  const connection = new DatabaseSync(dbPath, { readOnly: true });
  try {
    function read(group) {
      return connection
        .prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key LIKE ?`)
        .all(groupRowPrefix(group) + "%")
        .flatMap(row => {
          try {
            const value = JSON.parse(row.json);
            return value && typeof value === "object" && !Array.isArray(value) ? [value] : [];
          } catch {
            return [];
          }
        });
    }
    const flights = read(FLIGHTS_GROUP);
    const actors = read(ACTORS_GROUP);
    const totals = {
      flights: 0,
      pilots: actors.length,
      flightPilots: 0,
      docked: 0,
      physical: 0,
      virtual: 0,
      unassigned: 0,
      activities: {},
      families: {},
      phases: {},
      systems: new Set(),
      flightSystems: new Set(),
    };
    for (const flight of flights) {
      const pilots = Array.isArray(flight.actorIDs) ? flight.actorIDs.length : 0;
      const activity = bots.flightActivity(flight);
      totals.flights += 1;
      totals.flightPilots += pilots;
      totals.activities[activity] = (totals.activities[activity] || 0) + pilots;
      totals.families[flight.family] = (totals.families[flight.family] || 0) + pilots;
      totals.phases[flight.phase] = (totals.phases[flight.phase] || 0) + pilots;
      if (flight.currentSystemID) totals.flightSystems.add(flight.currentSystemID);
    }
    for (const actor of actors) {
      const flight = flights.find(row => row.flightID === actor.flightID);
      if (!flight) {
        totals.unassigned += 1;
      } else if (bots.flightPresence(flight) === "docked") {
        totals.docked += 1;
      } else {
        if (bots.flightPresence(flight) === "physical") totals.physical += 1;
        else totals.virtual += 1;
        totals.systems.add(flight.currentSystemID || actor.currentSystemID);
      }
    }
    return totals;
  } finally {
    connection.close();
  }
}

describe("readOffline", { skip: FIXTURE_SKIP }, () => {
  it("counts the whole population the same way a row-by-row read does", () => {
    const expected = tallyTheSlowWay();
    const actual = universe.readOffline(FIXTURE_DB).population;

    assert.equal(actual.flights, expected.flights);
    assert.equal(actual.pilots, expected.pilots);
    assert.equal(actual.actualUniquePeople, expected.pilots);
    assert.equal(actual.actorRows, expected.pilots);
    assert.equal(actual.flightPilots, expected.flightPilots);
    assert.ok(actual.pilots < actual.flightPilots, "the fixture's orphan seats are not people");
    assert.equal(actual.presence.docked, expected.docked);
    assert.equal(actual.presence.physical, expected.physical);
    assert.equal(actual.presence.virtual, expected.virtual);
    assert.equal(actual.presence.unassigned, expected.unassigned);
    assert.equal(actual.presence.inSpace, expected.physical + expected.virtual);
    assert.equal(actual.systemsWithTraffic, expected.systems.size);
    assert.equal(actual.flightSystemsWithTraffic, expected.flightSystems.size);
    assert.deepEqual(actual.activities, expected.activities);
    assert.deepEqual(actual.families, expected.families);
    assert.deepEqual(actual.phases, expected.phases);
  });

  it("every pilot is in exactly one presence bucket", () => {
    const population = universe.readOffline(FIXTURE_DB).population;
    assert.equal(
      population.presence.docked + population.presence.inSpace + population.presence.unassigned,
      population.pilots,
    );
    assert.equal(
      population.presence.physical + population.presence.virtual,
      population.presence.inSpace,
    );
  });

  it("reports the snapshot's age and generation", () => {
    const envelope = universe.readOffline(FIXTURE_DB);
    assert.equal(envelope.available, true);
    assert.equal(envelope.message, null);
    assert.equal(envelope.snapshot.complete, true);
    assert.ok(envelope.snapshot.generation > 0);
    assert.ok(envelope.snapshot.ageMs >= 0);
  });

  it("a snapshot older than twice the write ceiling is stale", () => {
    // Both clocks are supplied. The fixture is a committed file, so its
    // snapshot timestamp recedes further into the past every day this tree
    // exists -- reading it at the real `now` says "stale" and would say so
    // whatever the threshold was, which tests nothing.
    const written = universe.readOffline(FIXTURE_DB).snapshot.updatedAtMs;
    const ceiling = universe.MAX_PERSIST_INTERVAL_MS * 2;
    const fresh = universe.readOffline(FIXTURE_DB, { nowMs: written + ceiling - 1 });
    const later = universe.readOffline(FIXTURE_DB, { nowMs: written + ceiling + 1 });
    assert.equal(fresh.snapshot.stale, false);
    assert.equal(later.snapshot.stale, true);
  });

  it("only pirates count as hostile, and only in space", () => {
    // Two bounds rather than an exact figure, because the fixture's pirate
    // count is a property of the fixture. Both would break on the mistake
    // worth catching: counting a docked pirate, or counting a police hull
    // because it is in a fight with one.
    const population = universe.readOffline(FIXTURE_DB).population;
    assert.ok(population.hostilePilots > 0, "the fixture has pirates in space");
    assert.ok(population.hostilePilots <= population.presence.inSpace);
    assert.ok(population.hostilePilots <= (population.families.pirate || 0));
  });
});

// The offline snapshot builds a census with populationTarget taken from the
// meta row's populationSize, falling back to the manifest's actorCount. That
// call once named a helper this file never defined, so every populated store
// came back "Read failed: toPositiveInt is not defined". The fixture-backed
// tests above skip when the fixture is not built, so this one writes its own
// small store and always runs.
describe("readOffline populationTarget", () => {
  let scratchDir = null;
  const NOW = 1_770_000_000_000;

  function writeStore(name, metaOverrides, overrides = {}) {
    if (!scratchDir) scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-universe-"));
    const dbPath = path.join(scratchDir, name);
    const table = {
      [MANIFEST_KEY]: {
        status: "complete", generation: 3, actorCount: 2, flightCount: 1,
        encounterCount: 0, snapshotUpdatedAtMs: NOW - 1000,
      },
      [META_KEY]: { ...metaOverrides },
      livingUniverseActorsV2: {
        a1: { actorID: 1, role: "miner" },
        a2: { actorID: 2, role: "hauler" },
      },
      [FLIGHTS_GROUP]: {
        f1: { flightID: "f1", actorIDs: [1, 2], currentSystemID: 30000001 },
      },
      ...overrides,
    };
    const connection = new DatabaseSync(dbPath);
    try {
      connection.exec(`CREATE TABLE "${NPC_TABLE}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
      const insert = connection.prepare(`INSERT INTO "${NPC_TABLE}" (key, json) VALUES (?, ?)`);
      for (const [key, value] of Object.entries(explodeToRows(table, NPC_ROW_GROUPS))) {
        insert.run(key, JSON.stringify(value));
      }
    } finally {
      connection.close();
    }
    return dbPath;
  }

  function target(name, metaOverrides) {
    const envelope = universe.readOffline(writeStore(name, metaOverrides), { nowMs: NOW });
    assert.equal(envelope.message, null);
    assert.equal(envelope.available, true);
    return envelope.population.census.configuredPopulationTarget;
  }

  it("loads a populated store and uses the meta row's populationSize", () => {
    assert.equal(target("sized.sqlite", { populationSize: 5000 }), 5000);
  });

  it("falls back to the manifest's actorCount without a populationSize", () => {
    assert.equal(target("unsized.sqlite", {}), 2);
  });

  it("treats a zero or negative populationSize as absent", () => {
    assert.equal(target("zero.sqlite", { populationSize: 0 }), 2);
    assert.equal(target("negative.sqlite", { populationSize: -7 }), 2);
  });

  it("reads a string populationSize the way the server does", () => {
    assert.equal(target("string.sqlite", { populationSize: "1200" }), 1200);
  });

  it("counts real actors separately from missing flight members and unassigned people", () => {
    const dbPath = writeStore("missing-members.sqlite", {}, {
      [ACTORS_GROUP]: {
        a1: { actorID: "a1", role: "miner", flightID: "f1" },
        a2: { actorID: "a2", role: "hauler", flightID: "f2" },
        a3: { actorID: "a3", role: "shuttle", flightID: "f3" },
        a4: { actorID: "a4", role: "miner", flightID: "gone", currentSystemID: 30000005 },
      },
      [FLIGHTS_GROUP]: {
        f1: { flightID: "f1", family: "miner", actorIDs: ["a1", "missing-1"],
          phase: "duty_live", materialized: true, currentSystemID: 30000001 },
        f2: { flightID: "f2", family: "hauler", actorIDs: ["a2"],
          phase: "virtual_transit", currentSystemID: 30000002 },
        f3: { flightID: "f3", family: "shuttle", actorIDs: ["a3"],
          phase: "docked", currentSystemID: 30000003 },
        f4: { flightID: "f4", family: "hauler", actorIDs: ["missing-2"],
          phase: "duty_live", materialized: true, currentSystemID: 30000004 },
      },
    });
    const envelope = universe.readOffline(dbPath, { nowMs: NOW });
    assert.equal(envelope.available, true, envelope.message);
    const actual = envelope.population;
    const expected = tallyTheSlowWay(dbPath);
    assert.equal(actual.pilots, 4);
    assert.equal(actual.actualUniquePeople, expected.pilots);
    assert.equal(actual.actorRows, 4);
    assert.equal(actual.flights, 4, "the empty flight remains visible");
    assert.equal(actual.flightPilots, 5, "missing members remain flight references");
    assert.equal(actual.presence.docked, 1);
    assert.equal(actual.presence.physical, 1);
    assert.equal(actual.presence.virtual, 1);
    assert.equal(actual.presence.inSpace, 2);
    assert.equal(actual.presence.unassigned, 1);
    assert.equal(actual.pilots, actual.presence.docked + actual.presence.inSpace + actual.presence.unassigned);
    assert.equal(actual.systemsWithTraffic, 2, "docked, empty and unassigned systems add no traffic");
    assert.equal(actual.flightSystemsWithTraffic, 4);
    assert.deepEqual(actual.activities, expected.activities);
    assert.deepEqual(actual.families, expected.families);
    assert.deepEqual(actual.phases, expected.phases);
  });

  after(() => {
    if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true });
  });
});

describe("readOffline degrades instead of raising", () => {
  it("names the path when there is no game store there", () => {
    const missing = path.join(HERE, "no-such-store.sqlite");
    const envelope = universe.readOffline(missing);
    assert.equal(envelope.available, false);
    assert.match(envelope.message, /No game store at/);
    assert.equal(envelope.population.flights, 0);
  });

  it("says so when the file is not a database", () => {
    const notADatabase = path.join(HERE, "package.json");
    if (!fs.existsSync(notADatabase)) return;
    const envelope = universe.readOffline(notADatabase);
    assert.equal(envelope.available, false);
    assert.ok(envelope.message);
  });
});

// A bridge answer with Living Universe up. Only the fields the merge reads.
function liveStub(overrides = {}) {
  return {
    online: true,
    running: true,
    statusAgeMs: 1200,
    serverTime: 1_800_000_000_000,
    population: {
      target: 5000,
      actors: 4998,
      flights: 2789,
      materializedShips: 6,
      presence: { inSpace: 3196, physical: 6, virtual: 3190, docked: 1802, unassigned: 0 },
      roles: { miner: 1200, hauler: 1550 },
      phases: { docked: 1802 },
      systemsWithPilots: 492,
    },
    conflict: { roamingEnabled: true, activeCamps: 4 },
    replacement: { holds: 2 },
    economy: { running: true, activeJobs: 31 },
    modules: { available: true, moduleCount: 9, enabledCount: 7 },
    metrics: {},
    process: { rssBytes: 1234, heapUsedBytes: 567, uptimeMs: 90_000 },
    ...overrides,
  };
}

function offlineStub(overrides = {}) {
  return {
    nowMs: 1_700_000_000_000,
    available: true,
    message: null,
    snapshot: { ageMs: 8000, generation: 469, complete: true, stale: false },
    population: {
      flights: 2700,
      pilots: 4800,
      presence: { inSpace: 3100, physical: 5, virtual: 3095, docked: 1700 },
      activities: { mining: 900, freight: 1200, raiding: 237 },
      families: { miner: 900, hauler: 1550 },
      phases: { docked: 1700 },
      hostilePilots: 237,
      systemsWithTraffic: 480,
    },
    encounters: { total: 47, active: 4 },
    ...overrides,
  };
}

describe("mergeUniverse", () => {
  it("prefers the live counts when the server answered", () => {
    const merged = universe.mergeUniverse(liveStub(), offlineStub());
    assert.equal(merged.source, "live");
    assert.equal(merged.population.pilots, 4998);
    assert.equal(merged.population.flights, 2789);
    assert.equal(merged.population.target, 5000);
    assert.equal(merged.statusAgeMs, 1200);
    assert.equal(merged.serverTime, 1_800_000_000_000, "the live half carries the server's clock");
    assert.equal(merged.liveReason, null);
  });

  it("still takes the activity breakdown off disk, and says so", () => {
    // getStatus() reports roles and phases; what a flight is *doing* is
    // resolveFlightAssignment's answer and only exists on the stored row. A
    // live page with no activity chips would be a worse page.
    const merged = universe.mergeUniverse(liveStub(), offlineStub());
    assert.equal(merged.activityBreakdownIsSnapshot, true);
    assert.deepEqual(
      merged.population.activities.map((entry) => entry.key).sort(),
      ["freight", "mining", "raiding"],
    );
    assert.equal(merged.population.hostilePilots, 237);
  });

  it("carries the route network live, and drops it rather than faking it", () => {
    // Every stored flight names a route, so the traffic could be tallied off
    // disk -- but the network those names point at is built at boot and never
    // written. A snapshot could report the travellers and not the roads, which
    // is worse than reporting neither.
    const routes = { available: true, topology: { routes: 51, gateLegs: 38 } };
    assert.deepEqual(
      universe.mergeUniverse(liveStub({ routes }), offlineStub()).routes, routes);
    assert.equal(
      universe.mergeUniverse({ online: false }, offlineStub()).routes, null);
  });

  it("carries each live economy stage's lifetime, last time and boot counters into the panel payload", () => {
    const stageFailures = {
      miningSettlement: { failures: 604, failuresSinceBoot: 0, bootAtMs: 2000,
        lastFailure: { atMs: 1000, itemID: "old-deposit", error: "old failure" } },
      oreReprocessing: { failures: 8, failuresSinceBoot: 1, bootAtMs: 2000,
        lastFailure: { atMs: 3000, itemID: "new-run", error: "current failure" } },
    };
    const live = liveStub({ economy: { running: true, stageFailures } });
    assert.deepEqual(universe.mergeUniverse(live, offlineStub()).economy.stageFailures, stageFailures);
    assert.equal(universe.mergeUniverse({ online: false }, offlineStub()).economy, null);
  });

  it("falls back to the snapshot when the bridge is offline", () => {
    const merged = universe.mergeUniverse(
      { online: false, error: "the server is not running" }, offlineStub(),
    );
    assert.equal(merged.source, "snapshot");
    assert.equal(merged.online, false);
    assert.equal(merged.population.pilots, 4800);
    assert.equal(merged.population.target, null);
    assert.equal(merged.statusAgeMs, null);
    assert.equal(merged.serverTime, null);
    assert.match(merged.liveReason, /not running/);
  });

  it("falls back when the server is up but Living Universe is off", () => {
    const merged = universe.mergeUniverse(
      { online: true, running: false, reason: "Living Universe is off in this tree" },
      offlineStub(),
    );
    assert.equal(merged.source, "snapshot");
    // Online and yet not running is the state that most needs its own wording:
    // starting the server will not fix it.
    assert.equal(merged.online, true);
    assert.match(merged.liveReason, /off in this tree/);
  });

  it("reports the memory-only sections as absent rather than as zero", () => {
    // A zero here would read as "the economy is idle" when it means "nobody
    // asked it". Null is the only honest answer from a stopped server.
    const merged = universe.mergeUniverse({ online: false }, offlineStub());
    assert.equal(merged.economy, null);
    assert.equal(merged.conflict, null);
    assert.equal(merged.modules, null);
    assert.equal(merged.replacement, null);
    assert.equal(merged.process, null);
  });

  it("keeps the process card when the bridge answered but the world is off", () => {
    // collectUniverse reports memory even when it has no population to report,
    // because a server that is up is a server whose memory is worth seeing.
    const merged = universe.mergeUniverse(
      { online: true, running: false, reason: "off", process: { rssBytes: 99 } },
      offlineStub(),
    );
    assert.equal(merged.source, "snapshot");
    assert.deepEqual(merged.process, { rssBytes: 99 });
  });

  it("survives a game store with nothing in it", () => {
    const empty = offlineStub({
      available: false,
      message: "No game store at nowhere.sqlite",
      population: {
        flights: 0, pilots: 0,
        presence: { inSpace: 0, physical: 0, virtual: 0, docked: 0 },
        activities: {}, families: {}, phases: {}, hostilePilots: 0, systemsWithTraffic: 0,
      },
    });
    const offlineMerged = universe.mergeUniverse({ online: false }, empty);
    assert.equal(offlineMerged.snapshotAvailable, false);
    assert.match(offlineMerged.message, /No game store/);

    // The live half alone is a complete answer: a fresh tree with a running
    // server has counts before it has ever written a snapshot.
    const liveMerged = universe.mergeUniverse(liveStub(), empty);
    assert.equal(liveMerged.source, "live");
    assert.equal(liveMerged.population.pilots, 4998);
    assert.equal(liveMerged.activityBreakdownIsSnapshot, false);
    assert.deepEqual(liveMerged.population.activities, []);
  });
});

describe("labels", () => {
  it("uses the server's own wording, busiest first", () => {
    const labelled = universe.labelActivities({ mining: 10, gate_camp: 40, hauler: 25 });
    assert.deepEqual(labelled.map((entry) => entry.label), [
      "Camping a gate", "Hauling", "Mining",
    ]);
    assert.deepEqual(labelled.map((entry) => entry.pilots), [40, 25, 10]);
  });

  it("prints an unmapped key rather than dropping it", () => {
    // The failure mode this guards is a family the panel has never heard of
    // vanishing from the strip, which reads as a smaller universe.
    const labelled = universe.labelFamilies({ dreadnought: 3 });
    assert.deepEqual(labelled, [{ key: "dreadnought", label: "dreadnought", pilots: 3 }]);
  });
});

it("a census role planned at zero is reported as not planned, not as missing work", () => {
  const { allocationFromCensus } = require("./universe");
  const cell = (role, targetActors, extra = {}) => ({ factionName: "Caldari State", role, targetActors,
    actualPeople: 0, shortfall: 0, operational: false, operationalReason: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244", ...extra });
  const findings = allocationFromCensus({ roleCells: [cell("shuttle", 0), cell("miner", 5, { actualPeople: 5 })] }).findings;
  assert.equal(findings.find(row => row.role === "shuttle").reason, "Role not planned for this faction (target 0)");
  assert.equal(findings.find(row => row.role === "miner").reason, "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244");
});
