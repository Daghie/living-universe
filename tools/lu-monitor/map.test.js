"use strict";
// Tests for the star map: the build from the SDE, the reader, and the two routes.
//
//   node fixture.js          # once, to build fixture-gamestore.sqlite
//   node --test map.test.js
//
// Three halves, pinned differently.
//
// buildMap runs against a hand-written SDE in a temp directory rather than the
// real 8.5 MB one, because what it decides is arithmetic -- normalize, flip,
// dedupe, reindex -- and arithmetic is checkable against numbers chosen to make
// the answer obvious. The real SDE is not in git, so a case that needed it would
// be a case that skips on CI.
//
// The projection gets its own scrutiny because the mistake it is there to
// prevent is silent. A map with Y the wrong way up is a mirrored New Eden that
// still looks like New Eden: nothing raises, nothing is empty, and the only
// symptom is that Jita is in the wrong place. So the flip is asserted directly
// from a fixture where north and south are unambiguous.
//
// readTraffic is checked against an independent per-system tally of the same
// fixture, decoded row by row in JavaScript -- the discipline universe.test.js
// sets, and for the same reason: the reader pushes field selection into SQLite,
// and a hand-written SQL projection is exactly the kind of thing that drifts
// from what the rows actually say.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { after, describe, it } = require("node:test");
const { DatabaseSync } = require("node:sqlite");

const bots = require("./bots.js");
const panel = require("./panel.js");
const starMap = require("./map.js");
const buildMapModule = require("./build_map.js");
const { NameBook } = require("./names.js");
const { FLIGHTS_GROUP, NPC_TABLE, groupRowPrefix } = require("./gamestoreRows.js");

const HERE = __dirname;
const FIXTURE_DB = path.join(HERE, "fixture-gamestore.sqlite");
const FIXTURE_SKIP = fs.existsSync(FIXTURE_DB)
  ? false
  : "fixture-gamestore.sqlite is missing -- run: node fixture.js";

const temporaryDirectories = [];

function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lu-monitor-map-"));
  temporaryDirectories.push(directory);
  return directory;
}

after(() => {
  for (const directory of temporaryDirectories) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/* ---- a hand-written SDE ----
   Four systems in a diamond and one wormhole system with no schematic position.
   The coordinates are round numbers a decade apart so the normalized grid can be
   read off by eye:

       north   (0, +100)      -> grid y 0        (top of the screen)
       west  (-100,  0)       -> grid x 0
       east  (+100,  0)       -> grid x 10000
       south   (0, -100)      -> grid y 10000     (bottom)

   Gates: west-east through the middle, north-south, and one duplicate pair
   written both ways round to prove the dedupe. */
function writeFixtureSde({ withPosition2D = true } = {}) {
  const directory = path.join(temporaryDirectory(), "eve-online-static-data-1234567-jsonl");
  fs.mkdirSync(directory, { recursive: true });

  const system = (key, name, x, y, security, regionID, constellationID) => ({
    _key: key,
    name: { en: name },
    position: { x: x * 1e15, y: 7e15, z: y * 1e15 },
    ...(withPosition2D ? { position2D: { x: x * 1e15, y: y * 1e15 } } : {}),
    securityStatus: security,
    regionID,
    constellationID,
  });

  const rows = [
    system(30000001, "North", 0, 100, 0.9123, 10000001, 20000001),
    system(30000002, "West", -100, 0, 0.4499, 10000001, 20000001),
    system(30000003, "East", 100, 0, -0.2, 10000002, 20000002),
    system(30000004, "South", 0, -100, 0.0, 10000002, 20000002),
    // No position2D whatever the flag says: wormhole space never has one, and
    // this is the row that proves it is counted rather than dropped in silence.
    {
      _key: 31000001,
      name: { en: "J100001" },
      position: { x: 0, y: 0, z: 0 },
      securityStatus: -0.99,
      regionID: 11000001,
      constellationID: 21000001,
    },
  ];
  fs.writeFileSync(
    path.join(directory, "mapSolarSystems.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );

  const gate = (key, from, to) => JSON.stringify({
    _key: key,
    solarSystemID: from,
    destination: { solarSystemID: to, stargateID: key + 1000 },
  });
  fs.writeFileSync(path.join(directory, "mapStargates.jsonl"), [
    gate(50000001, 30000002, 30000003),
    gate(50000002, 30000003, 30000002),   // the same leg, the other way round
    gate(50000003, 30000001, 30000004),
    gate(50000004, 30000004, 30000001),
    gate(50000005, 30000001, 30000002),
    gate(50000006, 30000002, 30000001),
  ].join("\n") + "\n");

  return directory;
}

describe("buildMap reads the SDE's own schematic layout", () => {
  it("keeps only systems with a position2D, and counts the rest", () => {
    const payload = buildMapModule.buildMap(writeFixtureSde());
    assert.equal(payload.counts.systemsOnMap, 4);
    assert.equal(payload.counts.systemsInSde, 5);
    assert.equal(payload.counts.offNetwork, 1);
    assert.equal(payload.sdeBuild, 1234567);
    assert.deepEqual(payload.systems.map((row) => row[0]).sort(),
      [30000001, 30000002, 30000003, 30000004]);
  });

  it("builds nothing at all from an SDE with no position2D", () => {
    // Not an empty map with four stars at the origin: a build that cannot place
    // a single system has to be distinguishable from one that placed them all
    // on top of each other, which is what the caller exits on.
    const payload = buildMapModule.buildMap(writeFixtureSde({ withPosition2D: false }));
    assert.equal(payload.counts.systemsOnMap, 0);
    assert.equal(payload.counts.offNetwork, 5);
  });

  it("projects X right and Y *down*, so the payload is in screen convention", () => {
    const payload = buildMapModule.buildMap(writeFixtureSde());
    const byName = new Map(payload.systems.map((row) => [row[0], row]));
    const north = byName.get(30000001);
    const south = byName.get(30000004);
    const west = byName.get(30000002);
    const east = byName.get(30000003);

    // The whole point of the flip: the system furthest *north* in the SDE has
    // the *smallest* Y, because a canvas grows downward. Get this backwards and
    // the map is a mirrored New Eden that raises nothing.
    assert.ok(north[2] < south[2], "north is above south on screen");
    assert.equal(north[2], 0);
    assert.equal(south[2], payload.height);
    assert.equal(west[1], 0);
    assert.equal(east[1], payload.width);
  });

  it("scales both axes by one factor, so the aspect survives", () => {
    const payload = buildMapModule.buildMap(writeFixtureSde());
    // The fixture diamond is square: 200 units across, 200 tall.
    assert.equal(payload.width, buildMapModule.GRID_WIDTH);
    assert.equal(payload.height, buildMapModule.GRID_WIDTH);
  });

  it("counts a gate pair once, whichever end the SDE lists first", () => {
    const payload = buildMapModule.buildMap(writeFixtureSde());
    assert.equal(payload.counts.stargateEnds, 6);
    assert.equal(payload.counts.jumps, 3);
    assert.equal(payload.edges.length, 3);
  });

  it("edges index into systems, and every index resolves", () => {
    const payload = buildMapModule.buildMap(writeFixtureSde());
    const pairs = payload.edges.map(([from, to]) => {
      assert.ok(payload.systems[from], "left index resolves");
      assert.ok(payload.systems[to], "right index resolves");
      return [payload.systems[from][0], payload.systems[to][0]].sort().join("-");
    }).sort();
    assert.deepEqual(pairs, [
      "30000001-30000002", "30000001-30000004", "30000002-30000003",
    ]);
    assert.equal(payload.counts.danglingJumps, 0);
  });

  it("rounds security to two places, matching the name cache", () => {
    const payload = buildMapModule.buildMap(writeFixtureSde());
    const byID = new Map(payload.systems.map((row) => [row[0], row]));
    assert.equal(byID.get(30000001)[3], 0.91);
    // 0.4499 is lowsec, and rounding it to one place before comparing against
    // 0.45 would make it highsec. Two places is what names.json stores.
    assert.equal(byID.get(30000002)[3], 0.45);
    assert.equal(byID.get(30000003)[3], -0.2);
  });

  it("orders systems by ID, so a rebuild is byte-identical", () => {
    const directory = writeFixtureSde();
    const first = buildMapModule.buildMap(directory);
    const second = buildMapModule.buildMap(directory);
    assert.deepEqual(first.systems, second.systems);
    assert.deepEqual(first.edges, second.edges);
    const ids = first.systems.map((row) => row[0]);
    assert.deepEqual(ids, ids.slice().sort((a, b) => a - b));
  });

  it("anchors a region label at the centroid of its own members, in 2D", () => {
    // Regions carry a 3D position and no position2D, so their own coordinates
    // cannot be used: the fixture gives every system a Y of 7e15 in 3D, which
    // would put both regions' labels in the same wrong place.
    const payload = buildMapModule.buildMap(writeFixtureSde());
    const regions = new Map(payload.regions.map((row) => [row[0], row]));
    assert.equal(regions.size, 2);
    // North (5000, 0) and West (0, 5000) -> (2500, 2500).
    assert.deepEqual(regions.get(10000001).slice(1), [2500, 2500, 2]);
    // East (10000, 5000) and South (5000, 10000) -> (7500, 7500).
    assert.deepEqual(regions.get(10000002).slice(1), [7500, 7500, 2]);
  });

  it("counts a jump it cannot draw rather than dropping it", () => {
    const directory = writeFixtureSde();
    fs.appendFileSync(path.join(directory, "mapStargates.jsonl"),
      JSON.stringify({
        _key: 50000099,
        solarSystemID: 30000001,
        destination: { solarSystemID: 31000001, stargateID: 50000098 },
      }) + "\n");
    const payload = buildMapModule.buildMap(directory);
    assert.equal(payload.counts.danglingJumps, 1);
    assert.equal(payload.edges.length, 3);
  });
});

describe("loadMap treats an unusable cache as an absent one", () => {
  function writeMap(contents) {
    const file = path.join(temporaryDirectory(), "map.json");
    fs.writeFileSync(file, contents, "utf8");
    return file;
  }

  it("returns null when the file is not there", () => {
    assert.equal(starMap.loadMap(path.join(HERE, "no-such-map.json")), null);
  });

  it("returns null for a file that is not JSON", () => {
    assert.equal(starMap.loadMap(writeMap("not json at all")), null);
  });

  it("returns null for a payload with no systems in it", () => {
    // An empty map is indistinguishable on screen from a working one pointed at
    // nothing, so it is refused here rather than drawn as a blank canvas.
    assert.equal(starMap.loadMap(writeMap(JSON.stringify({
      width: 10000, height: 11585, systems: [], edges: [],
    }))), null);
  });

  it("returns null for a payload with no extent", () => {
    assert.equal(starMap.loadMap(writeMap(JSON.stringify({
      systems: [[30000001, 0, 0, 0.9, 10000001, 20000001]], edges: [],
    }))), null);
  });

  it("loads a payload build_map.js produced", () => {
    const built = buildMapModule.buildMap(writeFixtureSde());
    const loaded = starMap.loadMap(writeMap(JSON.stringify(built)));
    assert.ok(loaded);
    assert.equal(loaded.systems.length, 4);
  });
});

describe("describeMap attaches names without holding a second copy of them", () => {
  const book = new NameBook({
    systems: {
      30000001: { name: "North", region: "Fixture Reach", security: 0.91 },
      30000002: { name: "West", region: "Fixture Reach", security: 0.45 },
      30000003: { name: "East", region: "Fixture Expanse", security: -0.2 },
      // 30000004 deliberately absent: a star the name cache does not know has
      // to come back as a null name, not as a missing row.
    },
  });

  it("puts the system's name in the row, in the slot the page reads", () => {
    const described = starMap.describeMap(buildMapModule.buildMap(writeFixtureSde()), book);
    const byID = new Map(described.systems.map((row) => [row[0], row]));
    assert.equal(byID.get(30000001)[6], "North");
    assert.equal(byID.get(30000003)[6], "East");
    // NameBook falls back to "System <id>" rather than null, which is the
    // panel's own convention everywhere else.
    assert.equal(byID.get(30000004)[6], "System 30000004");
  });

  it("names a region from a member system, since names.json has no region IDs", () => {
    const described = starMap.describeMap(buildMapModule.buildMap(writeFixtureSde()), book);
    const regions = new Map(described.regions.map((row) => [row[0], row[4]]));
    assert.equal(regions.get(10000001), "Fixture Reach");
    assert.equal(regions.get(10000002), "Fixture Expanse");
  });

  it("keeps the geometry untouched", () => {
    const built = buildMapModule.buildMap(writeFixtureSde());
    const described = starMap.describeMap(built, book);
    assert.equal(described.width, built.width);
    assert.equal(described.height, built.height);
    assert.deepEqual(described.edges, built.edges);
    for (let i = 0; i < built.systems.length; i += 1) {
      assert.deepEqual(described.systems[i].slice(0, 6), built.systems[i].slice(0, 6));
      // The name goes in the slot it has always had, so factionID follows it rather than
      // sitting where the build wrote it: moving the name would move app/map.js's MS_NAME and
      // every reader of it, for a field only the Author tab consults.
      assert.equal(described.systems[i][7], built.systems[i][6]);
    }
  });

  it("says when there were no names to attach", () => {
    const described = starMap.describeMap(
      buildMapModule.buildMap(writeFixtureSde()), new NameBook({}));
    assert.equal(described.namesLoaded, false);
    assert.equal(described.regions[0][4], null);
  });

  it("is null for an absent map rather than an empty envelope", () => {
    assert.equal(starMap.describeMap(null, book), null);
  });
});

/**
 * The cluster above system level.
 *
 * Checked against the fixture by hand rather than against a second walk of the
 * same arrays, because the arithmetic here is small enough to be *known*: four
 * stars, two regions, three gates, and every answer below can be counted on
 * fingers. A test that rederived the numbers would agree with a wrong
 * implementation exactly as readily as with a right one.
 *
 * The security split is the one worth pinning hardest. West is 0.4499, which
 * rounds to 0.45 and is therefore highsec by a hundredth; South is exactly 0.0,
 * which is nullsec rather than lowsec. Both are one comparison away from being
 * counted in the wrong band, and a region spine that quietly puts half a region
 * in the wrong colour is a route decision made on a lie.
 */
describe("describeMap derives the cluster the tiers above system level draw", () => {
  const built = () => buildMapModule.buildMap(writeFixtureSde());
  const described = () => starMap.describeMap(built(), new NameBook({
    systems: {
      30000001: { name: "North", region: "Fixture Reach", security: 0.91 },
      30000003: { name: "East", region: "Fixture Expanse", security: -0.2 },
    },
  }));

  it("counts each region's high, low and null systems", () => {
    const regions = new Map(described().regions.map((row) => [row[0], row]));
    // North 0.91 and West 0.4499 -> 0.45, both highsec by the panel's own 0.45.
    assert.deepEqual(regions.get(10000001).slice(5, 8), [2, 0, 0]);
    // East -0.2 and South 0.0. Zero is not "greater than zero", so it is null.
    assert.deepEqual(regions.get(10000002).slice(5, 8), [0, 0, 2]);
  });

  it("spends every system on exactly one band, so the spine is the whole region", () => {
    for (const region of described().regions) {
      assert.equal(region[5] + region[6] + region[7], region[3],
        `${region[4] || region[0]} accounts for all its systems`);
    }
  });

  it("says which region each constellation belongs to", () => {
    const cells = described().constellations;
    assert.equal(cells.length, 2);
    const byID = new Map(cells.map((row) => [row[0], row]));
    // Index into `regions`, not a region ID: the painter works in row indices,
    // and shipping IDs would make every bubble a map lookup per frame.
    assert.equal(byID.get(20000001)[4], 0);
    assert.equal(byID.get(20000002)[4], 1);
  });

  it("weights a region boundary by how many gates cross it, not how many regions touch", () => {
    const links = described().regionLinks;
    // West-East and North-South both cross the one boundary these two regions
    // share. One link, carrying two gates -- which is the difference between a
    // border and a border you can get through.
    assert.deepEqual(links, [[0, 1, 2]]);
  });

  it("joins the constellations the same way, one level down", () => {
    assert.deepEqual(described().constellationLinks, [[0, 1]]);
  });

  it("counts a gate inside one region as no boundary at all", () => {
    // North-West is the third gate and both ends are in Fixture Reach, so it
    // must not appear as a region link or as a self-link.
    const links = described().regionLinks;
    assert.ok(!links.some(([from, to]) => from === to), "nothing links a region to itself");
    assert.equal(links.reduce((total, link) => total + link[2], 0), 2,
      "two of the three gates cross a boundary");
  });

  it("carries a cache with no constellations rather than failing on one", () => {
    // Every map.json built before this derivation existed is still a map.json,
    // and the panel has to draw the star map off it exactly as it always did.
    const old = built();
    delete old.constellations;
    const payload = starMap.describeMap(old, new NameBook({}));
    assert.deepEqual(payload.constellations, []);
    assert.deepEqual(payload.constellationLinks, []);
    // The regions still get their spines, because those come off the systems.
    assert.deepEqual(payload.regions[0].slice(5, 8), [2, 0, 0]);
    assert.equal(payload.systems.length, 4, "and the star map is untouched");
  });
});

// The same per-system tally readTraffic does, done the long way: every row
// decoded whole, no json_extract, no json_array_length.
function tallyPerSystemTheSlowWay() {
  const connection = new DatabaseSync(FIXTURE_DB, { readOnly: true });
  try {
    const rows = connection
      .prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key LIKE ?`)
      .all(groupRowPrefix(FLIGHTS_GROUP) + "%");
    const bySystem = new Map();
    for (const row of rows) {
      let flight;
      try {
        flight = JSON.parse(row.json);
      } catch {
        continue;
      }
      if (!flight || typeof flight !== "object") continue;
      const systemID = flight.currentSystemID;
      const pilots = Array.isArray(flight.actorIDs) ? flight.actorIDs.length : 0;
      if (!systemID || !pilots) continue;
      const presence = bots.flightPresence(flight);
      const entry = bySystem.get(systemID) ||
        { pilots: 0, materialized: 0, hostiles: 0, camps: 0 };
      entry.pilots += pilots;
      if (presence === "physical") entry.materialized += pilots;
      if (presence !== "docked" && bots.HOSTILE_FAMILIES.includes(flight.family || "")) {
        entry.hostiles += pilots;
      }
      // Camps are counted as flights, and off the whole row rather than off the
      // five fields the SQL selects -- which is the half of this the parity
      // test is for.
      if (presence !== "docked" && bots.flightActivity(flight) === "gate_camp") {
        entry.camps += 1;
      }
      bySystem.set(systemID, entry);
    }
    return bySystem;
  } finally {
    connection.close();
  }
}

describe("readTraffic", { skip: FIXTURE_SKIP }, () => {
  it("counts every system the same way a row-by-row read does", () => {
    const expected = tallyPerSystemTheSlowWay();
    const actual = starMap.readTraffic(FIXTURE_DB);

    assert.equal(actual.available, true);
    assert.equal(actual.systemsWithTraffic, expected.size);
    assert.equal(Object.keys(actual.traffic).length, expected.size);
    for (const [systemID, entry] of expected) {
      assert.deepEqual(
        actual.traffic[systemID],
        [entry.pilots, entry.materialized, entry.hostiles, entry.camps],
        `system ${systemID}`,
      );
    }
  });

  it("carries no entry for a system with nobody in it", () => {
    // 5,485 zeroes would be most of the payload, and the overlay only draws
    // where there is something to draw.
    const actual = starMap.readTraffic(FIXTURE_DB);
    for (const entry of Object.values(actual.traffic)) {
      assert.ok(entry[0] > 0, "every entry has at least one pilot in it");
    }
  });

  it("never counts more real hulls or hostiles than pilots", () => {
    const actual = starMap.readTraffic(FIXTURE_DB);
    for (const [systemID, [pilots, materialized, hostiles]] of Object.entries(actual.traffic)) {
      assert.ok(materialized <= pilots, `real hulls fit in the pilots of ${systemID}`);
      assert.ok(hostiles <= pilots, `hostiles fit in the pilots of ${systemID}`);
    }
  });

  it("counts camps as flights, so there are never more of them than pilots", () => {
    // The one band that is not a pilot count. A camp is a gang holding a gate,
    // and every gang has at least one pilot in it, so the ceiling holds -- but
    // the number itself is smaller than the crowd it describes, which is the
    // whole reason it is its own band rather than a slice of `hostiles`.
    const actual = starMap.readTraffic(FIXTURE_DB);
    for (const [systemID, entry] of Object.entries(actual.traffic)) {
      assert.equal(entry.length, 4, `system ${systemID} carries all four bands`);
      assert.ok(Number.isInteger(entry[3]) && entry[3] >= 0, `camps of ${systemID}`);
      assert.ok(entry[3] <= entry[0], `camps fit in the pilots of ${systemID}`);
    }
  });

  it("finds the busiest system, and it is the one with the most pilots", () => {
    const actual = starMap.readTraffic(FIXTURE_DB);
    const highest = Object.entries(actual.traffic)
      .reduce((best, [systemID, entry]) =>
        !best || entry[0] > best[1] ? [Number(systemID), entry[0]] : best, null);
    assert.equal(actual.busiest.pilots, highest[1]);
    assert.equal(actual.traffic[actual.busiest.systemID][0], highest[1]);
  });

  it("reports the snapshot's age, and calls an old one stale", () => {
    // Both clocks supplied. The fixture is a committed file whose snapshot
    // recedes further into the past every day, so reading it at the real `now`
    // says "stale" whatever the threshold is, which tests nothing.
    const written = starMap.readTraffic(FIXTURE_DB).updatedAtMs;
    const ceiling = bots.MAX_PERSIST_INTERVAL_MS * 2;
    assert.equal(starMap.readTraffic(FIXTURE_DB, { nowMs: written + ceiling - 1 }).stale, false);
    assert.equal(starMap.readTraffic(FIXTURE_DB, { nowMs: written + ceiling + 1 }).stale, true);
  });
});

describe("readTraffic degrades instead of raising", () => {
  it("names the path when there is no game store there", () => {
    const envelope = starMap.readTraffic(path.join(HERE, "no-such-store.sqlite"));
    assert.equal(envelope.available, false);
    assert.match(envelope.message, /No game store at/);
    assert.deepEqual(envelope.traffic, {});
  });

  it("says so when the file is not a database", () => {
    const notADatabase = path.join(HERE, "map.test.js");
    const envelope = starMap.readTraffic(notADatabase);
    assert.equal(envelope.available, false);
    assert.ok(envelope.message);
    assert.deepEqual(envelope.traffic, {});
  });

  it("explains an empty game store rather than reporting an empty cluster", () => {
    const file = path.join(temporaryDirectory(), "empty.sqlite");
    new DatabaseSync(file).close();
    const envelope = starMap.readTraffic(file);
    assert.equal(envelope.available, false);
    assert.match(envelope.message, /Living Universe/);
  });
});

describe("the map routes", () => {
  function listen(server) {
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve(server.address().port));
    });
  }

  function get(port, route) {
    return new Promise((resolve, reject) => {
      const request = http.request(
        { host: "127.0.0.1", port, path: route, method: "GET" },
        (response) => {
          let body = "";
          response.on("data", (chunk) => { body += chunk; });
          response.on("end", () => {
            let parsed = null;
            try { parsed = JSON.parse(body); } catch { /* left null */ }
            resolve({ status: response.statusCode, body: parsed, raw: body });
          });
        });
      request.on("error", reject);
      request.end();
    });
  }

  async function withPanel(options, run) {
    const server = panel.buildServer({ startMode: "debug",
      dbPath: FIXTURE_DB,
      quiet: true,
      // The handshake path is redirected at a temp file so a test run cannot
      // clear the real one and lock a running panel out of its own server --
      // the trap docs/LU-MONITOR.md records against bridge_service.test.js.
      handshakePath: path.join(temporaryDirectory(), "bridge.json"),
      iconBook: { available: false, describe: () => "no client", read: () => null,
        iconFileForType: () => null, renderFileForType: () => null, chromeFile: () => null },
      ...options,
    });
    const port = await listen(server);
    try {
      await run(port);
    } finally {
      server.close();
    }
  }

  it("serves the topology with names attached", async () => {
    const file = path.join(temporaryDirectory(), "map.json");
    fs.writeFileSync(file, JSON.stringify(buildMapModule.buildMap(writeFixtureSde())), "utf8");
    await withPanel({ mapPath: file, nameBook: new NameBook({
      systems: { 30000001: { name: "North", region: "Fixture Reach" } },
    }) }, async (port) => {
      const answer = await get(port, "/api/map");
      assert.equal(answer.status, 200);
      assert.equal(answer.body.systems.length, 4);
      assert.equal(answer.body.edges.length, 3);
      assert.equal(answer.body.width, buildMapModule.GRID_WIDTH);
      assert.equal(answer.body.namesLoaded, true);
      assert.equal(answer.body.systems.find((row) => row[0] === 30000001)[6], "North");
    });
  });

  it("answers byte-identically twice, because the topology cannot change", async () => {
    const file = path.join(temporaryDirectory(), "map.json");
    fs.writeFileSync(file, JSON.stringify(buildMapModule.buildMap(writeFixtureSde())), "utf8");
    await withPanel({ mapPath: file }, async (port) => {
      const first = await get(port, "/api/map");
      const second = await get(port, "/api/map");
      assert.equal(first.raw, second.raw);
    });
  });

  it("says how to build the cache rather than 404ing when it is missing", async () => {
    await withPanel({ mapPath: null }, async (port) => {
      const answer = await get(port, "/api/map");
      assert.equal(answer.status, 503);
      assert.equal(answer.body.available, false);
      assert.match(answer.body.message, /build_map\.js/);
    });
  });

  it("serves the traffic overlay separately from the topology", async () => {
    await withPanel({ mapPath: null }, async (port) => {
      // Deliberately with no map cache: the overlay does not depend on it, and
      // a tree that has one and not the other must not lose both.
      const answer = await get(port, "/api/map/traffic");
      assert.equal(answer.status, 200);
      assert.equal(typeof answer.body.traffic, "object");
      if (!FIXTURE_SKIP) {
        assert.equal(answer.body.available, true);
        assert.ok(answer.body.systemsWithTraffic > 0);
      }
    });
  });
});
