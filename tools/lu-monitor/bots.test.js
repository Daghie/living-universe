"use strict";
// Tests for the local-space reader, run against the generated fixture.
//
//   node fixture.js          # once, to build fixture-gamestore.sqlite
//   node --test bots.test.js
//
// The fixture population is hand-built rather than generated -- see
// fixturePopulation.js for why -- so these tests pin two different things.
// The activity-rules suite pins the pure functions against the branch order in
// resolveFlightAssignment, which is the part that would silently diverge from
// the server. The rest pin the reader against the record shape.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it, before } = require("node:test");
const { DatabaseSync } = require("node:sqlite");

const bots = require("./bots.js");
const pop = require("./fixturePopulation.js");
const {
  FLIGHTS_GROUP,
  NPC_TABLE,
  NPC_ROW_GROUPS,
  ROW_KEY_SEP,
  explodeToRows,
} = require("./gamestoreRows.js");
const { NameBook } = require("./names.js");

const HERE = __dirname;
// The registry itself is not required here -- flightFamilies/index.js pulls in
// gameStore, which refuses to load in an unisolated node:test process, which is
// the whole reason bots.js reads flightFamilies/descriptors.js instead. So these
// tests go through the same door the panel does.
const FAMILIES = bots.listFamilyDescriptors();
// livingUniverse is a separately installable module; an install without it has
// no descriptors and the panel degrades to raw family names by design.
const NO_FAMILIES_SKIP = FAMILIES.length > 0
  ? false
  : "livingUniverse is not installed -- no flight-family descriptors to check";
const FIXTURE_DB = path.join(HERE, "fixture-gamestore.sqlite");
const FIXTURE_SKIP = fs.existsSync(FIXTURE_DB)
  ? false
  : "fixture-gamestore.sqlite is missing -- run: node fixture.js";

describe("activity rules", () => {
  // The two functions this tool reimplements from livingUniverseRuntime.js.
  // Order of the tests matters there and it matters here: an encounter
  // outranks a camp, a camp outranks the family's own default job. Getting the
  // order wrong would put a believable but wrong word on a card.

  it("family defaults", () => {
    for (const [family, expected] of [
      ["miner", "mining"],
      ["police", "patrol"],
      ["convoy", "escort"],
      ["pirate", "raiding"],
      ["shuttle", "courier"],
      ["hauler", "hauler"],
    ]) {
      assert.equal(bots.flightActivity({ family }), expected);
    }
  });

  it("freight job beats the family default", () => {
    assert.equal(
      bots.flightActivity({ family: "hauler", freightJobID: "LEF-1" }),
      "freight"
    );
  });

  it("camping beats freight and the family default", () => {
    assert.equal(
      bots.flightActivity({
        family: "pirate",
        freightJobID: "LEF-1",
        roamingGroupID: "g1",
        roamingPhase: "camping",
      }),
      "gate_camp"
    );
  });

  it("roaming splits on family", () => {
    const roaming = { roamingGroupID: "g1", roamingPhase: "transit" };
    assert.equal(bots.flightActivity({ ...roaming, family: "pirate" }), "roaming");
    assert.equal(bots.flightActivity({ ...roaming, family: "police" }), "counter_roam");
  });

  it("an encounter beats everything", () => {
    assert.equal(
      bots.flightActivity({
        family: "pirate",
        encounterID: "LUC-1",
        roamingGroupID: "g1",
        roamingPhase: "camping",
        freightJobID: "LEF-1",
      }),
      "combat"
    );
  });

  it("a pirate on campaign is in combat", () => {
    assert.equal(
      bots.flightActivity({ family: "pirate", campaignID: "tama" }),
      "combat"
    );
    // A hauler on the same campaign route is not.
    assert.equal(
      bots.flightActivity({ family: "hauler", campaignID: "tama" }),
      "hauler"
    );
  });

  it("every activity has a label", () => {
    // A missing label would print a raw key like "counter_roam" on a card.
    // "hauler" is in this list because resolveFlightAssignment's fallback is
    // the family name, and hauler is the one family with no mapping of its
    // own. A hauler between freight jobs really does report "hauler".
    for (const activity of [
      "combat", "gate_camp", "counter_roam", "roaming", "freight",
      "mining", "patrol", "escort", "raiding", "courier", "hauler", "idle",
    ]) {
      assert.ok(activity in bots.ACTIVITY_LABELS, activity);
    }
  });

  it("every registered family resolves to a labelled activity", { skip: NO_FAMILIES_SKIP }, () => {
    // Driven off the descriptors rather than a written-out list, so a file
    // dropped into flightFamilies/families/ is covered the moment it lands.
    // This is the case that was missing: the panel used to carry its own
    // family map and a new family read as `idle` with nothing warning.
    for (const family of FAMILIES) {
      const activity = bots.flightActivity({ family: family.key });
      assert.ok(
        activity in bots.ACTIVITY_LABELS,
        `family "${family.key}" resolves to "${activity}", which has no label ` +
        `in bots.js ACTIVITY_LABELS -- add one`,
      );
      assert.notEqual(
        activity, "idle",
        `family "${family.key}" reads as idle in the panel`,
      );
    }
  });

  it("every assignment any family can produce has a label", { skip: NO_FAMILIES_SKIP }, () => {
    // The three assignment fields a descriptor can carry, all of which
    // resolveFlightAssignment can return.
    for (const family of FAMILIES) {
      for (const field of ["assignment", "roamingAssignment", "campaignAssignment"]) {
        const value = family[field];
        if (value === undefined || value === null) continue;
        assert.ok(
          value in bots.ACTIVITY_LABELS,
          `${family.key}.${field} = "${value}" has no label in bots.js`,
        );
      }
    }
  });

  it("the panel agrees with the server on every registered family", { skip: NO_FAMILIES_SKIP }, () => {
    // The parity check. resolveFlightAssignment is not exported from a
    // 56,000-line runtime that starts timers on require, so its branch order is
    // restated here from livingUniverseRuntime.js:2541 and the two are compared
    // over one row per registered family in each state. The *answers* both come
    // off the descriptor, so this fails on a branch-order change rather than on
    // a new family -- which is the half that can still drift.
    const serverAnswer = (flight) => {
      if (!flight) return "idle";
      if (flight.gankOp) return "ganking";
      if (flight.encounterID) return "combat";
      const descriptor = bots.familyDescriptor(flight.family);
      if (flight.roamingGroupID) {
        if (flight.roamingPhase === "camping") return "gate_camp";
        return (descriptor && descriptor.roamingAssignment) || "roaming";
      }
      if (flight.campaignID && descriptor && descriptor.campaignAssignment) {
        return descriptor.campaignAssignment;
      }
      if (flight.freightJobID) return "freight";
      return (descriptor && descriptor.assignment) || String(flight.family || "idle");
    };

    const states = [
      {},
      { encounterID: "LUC-1" },
      { gankOp: { phase: "hidden" } },
      { roamingGroupID: "g1", roamingPhase: "transit" },
      { roamingGroupID: "g1", roamingPhase: "camping" },
      { campaignID: "tama" },
      { freightJobID: "LEF-1" },
      // The precedence cases, which is where a reimplementation goes wrong.
      { campaignID: "tama", freightJobID: "LEF-1" },
      { roamingGroupID: "g1", roamingPhase: "camping", freightJobID: "LEF-1" },
      { encounterID: "LUC-1", roamingGroupID: "g1", roamingPhase: "camping" },
    ];

    for (const family of FAMILIES) {
      for (const state of states) {
        const flight = { family: family.key, ...state };
        assert.equal(
          bots.flightActivity(flight),
          serverAnswer(flight),
          `${family.key} ${JSON.stringify(state)}`,
        );
      }
    }
  });

  it("every phase in the runtime's PHASE has a label", () => {
    // PHASE is a private const in livingUniverseRuntime.js and is not exported,
    // so PHASE_LABELS stays a hand-kept copy and this reads the runtime's source
    // to check it. Same copy-and-drift shape the family map had; not yet drifted.
    const runtimeSource = fs.readFileSync(
      path.join(HERE, "..", "..", "server", "src", "space", "npc",
        "ambientTraffic", "livingUniverseRuntime.js"),
      "utf8",
    );
    const block = /const PHASE = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(runtimeSource);
    assert.ok(block, "could not find PHASE in livingUniverseRuntime.js");
    const phases = [...block[1].matchAll(/^\s*[A-Z0-9_]+:\s*"([^"]+)"/gm)]
      .map((match) => match[1]);
    assert.ok(phases.length > 0, "PHASE parsed as empty");

    for (const phase of phases) {
      assert.ok(
        phase in bots.PHASE_LABELS,
        `PHASE.${phase} has no label in bots.js PHASE_LABELS`,
      );
    }
    // And no label for a state the runtime no longer has, which would be a
    // phrase on a card that can never appear.
    for (const labelled of Object.keys(bots.PHASE_LABELS)) {
      assert.ok(
        phases.includes(labelled),
        `PHASE_LABELS has "${labelled}", which PHASE no longer declares`,
      );
    }
  });

  it("presence mirrors resolveActorPresence", () => {
    assert.equal(bots.flightPresence({ phase: "docked", materialized: false }), "docked");
    assert.equal(bots.flightPresence({ phase: "duty_live", materialized: true }), "physical");
    assert.equal(
      bots.flightPresence({ phase: "virtual_transit", materialized: false }),
      "virtual"
    );
    // A materialized flight that still reads phase "docked" is in space:
    // resolveActorPresence tests materialized first for exactly this case.
    assert.equal(bots.flightPresence({ phase: "docked", materialized: true }), "physical");
  });

  it("a junk record does not raise", () => {
    assert.equal(bots.flightActivity(null), "idle");
    assert.equal(bots.flightActivity({}), "idle");
    assert.equal(bots.flightPresence(null), "virtual");
  });
});

describe("read_system against the fixture", { skip: FIXTURE_SKIP }, () => {
  let book;
  let nowMs;
  let panel;

  function fixtureBuiltAtMs() {
    const connection = bots.openReadonly(FIXTURE_DB);
    let manifest;
    try {
      manifest = bots.loadManifest(connection);
    } finally {
      connection.close();
    }
    return Number(manifest.snapshotUpdatedAtMs) + pop.SNAPSHOT_AGE_MS;
  }

  before(() => {
    book = NameBook.load();
    // Read as of the moment the fixture was built, not as of now. The fixture
    // bakes in absolute timestamps, so a wall-clock read would make every age
    // and every "due in" assertion fail on the fixture's age alone.
    nowMs = fixtureBuiltAtMs();
    panel = bots.readSystem(FIXTURE_DB, pop.JITA, { book, nowMs });
  });

  const flight = (flightID) =>
    panel.flights.find((f) => f.flightID === flightID);

  it("reads only the chosen system", () => {
    assert.equal(panel.available, true, panel.message);
    assert.deepEqual(panel.errors, []);
    // 8 flights in the fixture, one of them in Sukirah.
    assert.equal(panel.flights.length, 7);
    assert.ok(!panel.flights.some((f) => f.flightID === "living_flight_8"));
  });

  it("the system is named", (t) => {
    if (!book.loaded) {
      t.skip("names.json is missing -- run: node build_names.js names.json");
      return;
    }
    assert.equal(panel.system.name, "Jita");
    assert.equal(panel.system.region, "The Forge");
  });

  it("activities come through labelled", () => {
    assert.equal(flight("living_flight_1").activity, "mining");
    assert.equal(flight("living_flight_1").activityLabel, "Mining");
    assert.equal(flight("living_flight_2").activity, "freight");
    assert.equal(flight("living_flight_3").activity, "gate_camp");
    assert.equal(flight("living_flight_4").activity, "counter_roam");
    assert.equal(flight("living_flight_5").activity, "combat");
    assert.equal(flight("living_flight_6").activity, "courier");
  });

  it("phases come through labelled", () => {
    assert.equal(flight("living_flight_1").phaseLabel, "Working, on grid");
    assert.equal(flight("living_flight_2").phaseLabel, "In transit");
    assert.equal(flight("living_flight_6").phaseLabel, "Docked");
  });

  it("the materialized flight is the only real ship", () => {
    // The headline distinction: on grid versus bookkeeping. Nothing in the EVE
    // client tells a player which pilots in Local are real ships, so getting
    // this wrong would be worse than not showing it.
    const physical = panel.flights.filter((f) => f.physical).map((f) => f.flightID);
    assert.deepEqual(physical, ["living_flight_1"]);
    assert.equal(panel.totals.physicalPilots, 4);
    for (const pilot of flight("living_flight_1").pilots) {
      assert.equal(pilot.state, "materialized");
    }
  });

  it("docked pilots are not in Local", () => {
    const docked = flight("living_flight_6");
    assert.equal(docked.docked, true);
    assert.equal(docked.inLocal, false);
    assert.equal(panel.totals.dockedPilots, 1);
    assert.equal(panel.totals.dockedFlights, 1);
  });

  it("belt and gate names resolve", (t) => {
    if (!book.hasHulls) {
      t.skip("names.json predates belts -- rebuild it");
      return;
    }
    const mining = flight("living_flight_1").job;
    assert.equal(mining.kind, "mining");
    assert.equal(mining.belt.name, "Sukirah IX - Asteroid Belt 2");
    assert.equal(mining.cycleNumber, 7);
    assert.equal(mining.status, "pending");
    const camp = flight("living_flight_3").job;
    assert.equal(camp.kind, "camp");
    assert.equal(camp.gate.name, "Stargate (Tama)");
  });

  it("hull names resolve", (t) => {
    if (!book.hasHulls) {
      t.skip("names.json predates hulls -- rebuild it");
      return;
    }
    const hulls = new Set(
      flight("living_flight_1").pilots.map((pilot) => pilot.hull.name)
    );
    assert.deepEqual([...hulls], ["Venture"]);
    assert.equal(flight("living_flight_3").pilots[0].hull.name, "Gila");
  });

  it("a freight job keeps its reference", () => {
    const job = flight("living_flight_2").job;
    assert.equal(job.kind, "freight");
    assert.equal(job.reference, "LEF-000001-fixture");
  });

  it("pilot history survives", () => {
    const pilot = flight("living_flight_2").pilots[0];
    assert.equal(pilot.name, "Assilik Yemous");
    assert.equal(pilot.tripsCompleted, 29);
    assert.equal(pilot.losses, 0);
    assert.ok(pilot.characterID > 0);
    const lost = flight("living_flight_5").pilots[0];
    assert.equal(lost.losses, 1);
  });

  it("a flight whose pilots are missing is still reported", () => {
    // An actorID with no row must cost the roster, not the flight.
    const orphan = flight("living_flight_7");
    assert.equal(orphan.pilotCount, 0);
    assert.deepEqual(orphan.pilots, []);
    assert.deepEqual(panel.errors, []);
  });

  it("pirates are flagged hostile", () => {
    assert.equal(flight("living_flight_3").hostile, true);
    assert.equal(flight("living_flight_4").hostile, false);
    // 3 camping plus 2 fighting; both are in space.
    assert.equal(panel.totals.hostilePilots, 5);
  });

  it("totals count pilots, not flights", () => {
    const totals = panel.totals;
    assert.equal(totals.flightCount, 7);
    assert.equal(totals.pilotCount, 13);
    assert.equal(totals.inSpacePilots, 12);
    assert.equal(totals.dockedPilots, 1);
    assert.equal(totals.campingFlights, 1);
    assert.equal(totals.pilotCount, totals.inSpacePilots + totals.dockedPilots);
    // The activity tally covers in-space pilots only, so it is one shuttle
    // short of pilotCount.
    const talliedPilots = Object.values(totals.activities)
      .reduce((sum, count) => sum + count, 0);
    assert.equal(talliedPilots, totals.inSpacePilots);
  });

  it("encounters are filtered to this system and to the unresolved", () => {
    const ids = panel.encounters.map((fight) => fight.encounterID);
    assert.deepEqual(ids, ["LUC-FIXTURE-1"]);
    const fight = panel.encounters[0];
    assert.equal(fight.phase, "active");
    assert.equal(fight.attackerCount, 2);
    assert.equal(fight.defenderCount, 2);
    assert.equal(fight.victimCount, 1);
    assert.equal(fight.distressBeaconActive, true);
    assert.equal(panel.totals.activeEncounters, 1);
  });

  it("the snapshot reports its own age", () => {
    const snapshot = panel.snapshot;
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.generation, 12);
    // Manifest counts are cluster-wide, not this system's: 8 flights and 15
    // pilots exist, 7 flights and 13 pilots are here.
    assert.equal(snapshot.flightCount, 8);
    assert.equal(snapshot.actorCount, 15);
    assert.equal(panel.totals.flightCount, 7);
    assert.equal(snapshot.ageMs, pop.SNAPSHOT_AGE_MS);
    assert.equal(snapshot.stale, false, "8 s is well inside the 30 s ceiling");
  });

  it("a snapshot older than twice the ceiling is flagged stale", () => {
    // What a stopped or restarting server looks like from here.
    const stalePanel = bots.readSystem(FIXTURE_DB, pop.JITA, {
      book,
      nowMs: nowMs + 5 * bots.MAX_PERSIST_INTERVAL_MS,
    });
    assert.equal(stalePanel.snapshot.stale, true);
    assert.equal(stalePanel.available, true, "stale is a warning, not a failure");
  });

  it("in space sorts before docked, and real ships sort first", () => {
    const order = panel.flights.map((f) => f.flightID);
    assert.equal(order[0], "living_flight_1", "the one real ship leads");
    assert.equal(order[order.length - 1], "living_flight_6", "docked sinks to the bottom");
  });

  it("nothing counts down", () => {
    // dueInMs is exposed; a countdown target is not. The snapshot can be 30 s
    // old, so a ticking countdown would go negative and read as a bug. The
    // page prints "due 4m ago" from a static read instead, and that only works
    // if the reader hands it a delta rather than an absolute the browser would
    // tick.
    for (const f of panel.flights) {
      assert.ok("dueInMs" in f);
      assert.ok("dueAtMs" in f);
    }
    // Read as of build time, every fixture flight is 90 s from its next step.
    // Read a minute later they would all be overdue, and that is the normal
    // look of a snapshot the server has moved on from.
    assert.equal(flight("living_flight_2").dueInMs, 90_000);
    const later = bots.readSystem(FIXTURE_DB, pop.JITA, {
      book,
      nowMs: nowMs + 120_000,
    });
    const overdue = later.flights.find((f) => f.flightID === "living_flight_2");
    assert.ok(overdue.dueInMs < 0);
  });
});

describe("read_overview against the fixture", { skip: FIXTURE_SKIP }, () => {
  it("tallies every system", () => {
    const overview = bots.readOverview(FIXTURE_DB, { book: NameBook.load() });
    assert.equal(overview.available, true, overview.message);
    assert.equal(overview.systemsWithTraffic, 2);
    const counts = {};
    for (const row of overview.busiest) counts[row.system.id] = row.flights;
    assert.equal(counts[pop.JITA], 7);
    assert.equal(counts[pop.SUKIRAH], 1);
  });

  it("busiest first", () => {
    const overview = bots.readOverview(FIXTURE_DB, { book: NameBook.load() });
    const flights = overview.busiest.map((row) => row.flights);
    assert.deepEqual(flights, [...flights].sort((a, b) => b - a));
  });

  it("counts pirate flights separately", () => {
    const overview = bots.readOverview(FIXTURE_DB, { book: NameBook.load() });
    const jita = overview.busiest.find((row) => row.system.id === pop.JITA);
    assert.equal(jita.pirateFlights, 2);
  });
});

// Needs no fixture: normalizeJob reads only the flight it is given.
describe("ore anomaly label", () => {
  it("a wing working an ore anomaly is flagged, and a belt, ice or expedition wing is not", () => {
    const stubBook = { belt: () => null };
    const base = { miningManifest: { beltID: 9001, resourceFamily: "ore", cycleNumber: 2, ore: [] } };
    assert.equal(bots.normalizeJob(base, "mining", stubBook).anomaly, false);
    const anomaly = { miningManifest: { ...base.miningManifest,
      currentSite: { instanceID: 5, dutyAnchorID: 9001, oreAnomaly: true } } };
    assert.equal(bots.normalizeJob(anomaly, "mining", stubBook).anomaly, true);
    // An ice site is instanced too, but it is not an ore anomaly.
    const ice = { miningManifest: { ...anomaly.miningManifest, resourceFamily: "ice" } };
    assert.equal(bots.normalizeJob(ice, "mining", stubBook).anomaly, false);
    // A lowsec expedition works an instanced ore site the anomaly picker did not choose.
    const expedition = { miningManifest: { ...base.miningManifest, currentSite: { instanceID: 6, dutyAnchorID: 9002 } } };
    assert.equal(bots.normalizeJob(expedition, "mining", stubBook).anomaly, false);
  });
});

describe("degraded input", () => {
  // The tab has to stay up when the data does not.

  // rows null means "wrong table entirely"; {} means empty right table.
  function writeDb(dbPath, rows) {
    fs.rmSync(dbPath, { force: true });
    const connection = new DatabaseSync(dbPath);
    try {
      if (rows === null) {
        connection.exec("CREATE TABLE somethingElse (key TEXT)");
      } else {
        connection.exec(
          `CREATE TABLE "${NPC_TABLE}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`
        );
        const insert = connection.prepare(
          `INSERT INTO "${NPC_TABLE}" (key, json) VALUES (?, ?)`
        );
        for (const [key, value] of Object.entries(rows)) {
          insert.run(key, JSON.stringify(value));
        }
      }
    } finally {
      connection.close();
    }
  }

  it("no system chosen is a prompt, not a failure", () => {
    const panel = bots.readSystem(FIXTURE_DB, 0);
    assert.equal(panel.available, false);
    assert.match(panel.message, /Pick a solar system/);
  });

  it("missing database is reported, not raised", () => {
    const panel = bots.readSystem(path.join(HERE, "does-not-exist.sqlite"), 30000142);
    assert.equal(panel.available, false);
    assert.match(panel.message, /No game store/);
  });

  it("missing table reads as Living Universe off", () => {
    const dbPath = path.join(HERE, "test-bots-no-table.sqlite");
    writeDb(dbPath, null);
    try {
      const panel = bots.readSystem(dbPath, 30000142);
      assert.equal(panel.available, false);
      assert.match(panel.message, /livingUniverseEnabled/);
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });

  it("a table with no manifest says so", () => {
    const dbPath = path.join(HERE, "test-bots-no-manifest.sqlite");
    writeDb(dbPath, {});
    try {
      const panel = bots.readSystem(dbPath, 30000142);
      assert.equal(panel.available, false);
      assert.match(panel.message, /never been written/);
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });

  it("an empty system is a real answer", { skip: FIXTURE_SKIP }, () => {
    const panel = bots.readSystem(FIXTURE_DB, 30000001);
    assert.equal(panel.available, true);
    assert.deepEqual(panel.flights, []);
    assert.match(panel.message, /No ambient traffic/);
  });

  it("one unparseable flight row does not lose the others", () => {
    // A corrupt row costs a card, not the system.
    //
    // This is the test that caught the bug it now guards. json_extract does
    // not return null for malformed JSON -- it raises, and the exception takes
    // down the whole query, so one bad row read as an empty system. The
    // json_valid guard in loadFlightsForSystem is what fixes it, and the OR
    // guard is what still reports the bad row instead of quietly dropping it.
    const dbPath = path.join(HERE, "test-bots-corrupt.sqlite");
    const good = pop.buildTableObject();
    writeDb(dbPath, explodeToRows(good, NPC_ROW_GROUPS));
    const connection = new DatabaseSync(dbPath);
    try {
      connection
        .prepare(`INSERT INTO "${NPC_TABLE}" (key, json) VALUES (?, ?)`)
        .run(FLIGHTS_GROUP + ROW_KEY_SEP + "broken", "{not json");
    } finally {
      connection.close();
    }
    try {
      const panel = bots.readSystem(dbPath, pop.JITA);
      assert.equal(panel.available, true);
      assert.equal(panel.flights.length, 7);
      assert.deepEqual(panel.errors.map((error) => error.id), ["broken"]);
      // And the whole-population scan survives it too.
      const overview = bots.readOverview(dbPath);
      assert.equal(overview.available, true);
      assert.equal(overview.systemsWithTraffic, 2);
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });

  it("the reader cannot write", () => {
    // Read-only is enforced by SQLite, not by this module's good manners.
    const dbPath = path.join(HERE, "test-bots-readonly.sqlite");
    writeDb(dbPath, {});
    try {
      const connection = bots.openReadonly(dbPath);
      assert.throws(() => {
        connection
          .prepare(`INSERT INTO "${NPC_TABLE}" (key, json) VALUES (?, ?)`)
          .run("whatever", "{}");
      });
      connection.close();
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });
});
