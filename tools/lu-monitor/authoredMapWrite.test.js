"use strict";
/**
 * The panel's one write route, and the legality context the Author tab draws against.
 *
 *   node --test tools/lu-monitor/authoredMapWrite.test.js
 *
 * This is the file that has to stay honest about the sentence the panel broke. Reading never
 * writes, except here: one route, one constant path, validated before anything lands. The cases
 * below are about exactly those three claims, plus the context route, whose whole value is that
 * it is the *server's* derivation rather than a second one.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const authoredMap = require("../../server/src/space/npc/ambientTraffic/authoredMap.js");

// The shipped store, loaded as the panel loads it. Only the constant-path case reads it; nothing
// in this file writes through it.
const shipped = require("./authoredMapStore.js");

// The store every other case writes through: the same module, loaded a second time while the
// constant it copies from authoredMap.js points into a scratch directory. The tracked document is
// read by other test files running in parallel processes (resourceContext and the corridor
// authority load it on first use), so writing it here -- a half-written restore, the deliberately
// unparsable case -- failed them mid-read, and left the tree dirty for as long as a case ran.
// Loaded before panel.js, so the route cases below reach this instance through the module cache.
const SCRATCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lu-authored-map-"));
test.after(() => fs.rmSync(SCRATCH_DIR, { recursive: true, force: true }));
const store = (() => {
  const storePath = require.resolve("./authoredMapStore.js");
  const shippedPaths = { DOCUMENT_DIR: authoredMap.DOCUMENT_DIR, DOCUMENT_PATH: authoredMap.DOCUMENT_PATH };
  delete require.cache[storePath];
  Object.assign(authoredMap, {
    DOCUMENT_DIR: SCRATCH_DIR, DOCUMENT_PATH: path.join(SCRATCH_DIR, authoredMap.DOCUMENT_NAME) });
  try { return require(storePath); } finally { Object.assign(authoredMap, shippedPaths); }
})();
const authoringContext = require("./authoringContext.js");
const corridors = require("../../server/src/space/npc/ambientTraffic/livingLowsecCorridors.js");
const empireTerritory = require("../../server/src/space/npc/ambientTraffic/livingEmpireTerritory.js");
const authority = require("../../server/src/space/npc/ambientTraffic/empireTerritoryAuthority.json");
const empireEmployers = require("../../server/src/services/corporation/empireEmployers.js");
const { buildServer } = require("./panel.js");

const CORRIDOR = corridors.policy.corridors[0].corridorID;

// Every case that writes puts the scratch document back exactly as it found it -- bytes, not
// content -- so no case depends on what an earlier one saved.
function guardDocument(t) {
  const target = store.DOCUMENT_PATH;
  const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
  t.after(() => {
    if (before === null) { try { fs.unlinkSync(target); } catch { /* never existed */ } return; }
    fs.writeFileSync(target, before);
  });
}

function document(overrides = {}) {
  return { ...store.authoredMap.EMPTY_DOCUMENT, revision: 4, ...overrides };
}

test("the write path is a constant, and it is inside this tree", () => {
  const treeRoot = path.resolve(__dirname, "..", "..");
  assert.ok(shipped.DOCUMENT_PATH.startsWith(treeRoot + path.sep),
    `${shipped.DOCUMENT_PATH} is not under ${treeRoot}`);
  assert.equal(path.basename(shipped.DOCUMENT_PATH), "startingMap.json");
  assert.equal(path.dirname(shipped.DOCUMENT_PATH), shipped.DOCUMENT_DIR);
  assert.equal(shipped.DOCUMENT_PATH, authoredMap.DOCUMENT_PATH, "the server's constant, not a second one");
  // Not a fact about this test run: `write` takes a document and no path at all, so there is no
  // input a traversal could be expressed in.
  assert.equal(shipped.write.length, 1);
  // The instance the cases below exercise is that module pointed elsewhere, and nowhere else.
  assert.equal(store.DOCUMENT_PATH, path.join(SCRATCH_DIR, "startingMap.json"));
  assert.notEqual(store, shipped);
});

test("an invalid document is refused with reasons and nothing is written", (t) => {
  guardDocument(t);
  const before = fs.existsSync(store.DOCUMENT_PATH)
    ? fs.readFileSync(store.DOCUMENT_PATH, "utf8") : null;

  const refused = store.write(document({ schema: "not-the-schema", camps: "not an array" }));
  assert.equal(refused.saved, false);
  assert.ok(refused.errors.some(error => error.includes("schema must be")));
  assert.ok(refused.errors.some(error => error.includes("camps must be an array")));

  const after = fs.existsSync(store.DOCUMENT_PATH)
    ? fs.readFileSync(store.DOCUMENT_PATH, "utf8") : null;
  assert.equal(after, before, "the file on disk is untouched by a refused save");
  // No temporary left behind either: a stray .tmp beside a tracked document is a file somebody
  // would eventually commit.
  assert.equal(fs.existsSync(`${store.DOCUMENT_PATH}.tmp`), false);
});

test("a valid document round-trips, as LF with a trailing newline", (t) => {
  guardDocument(t);
  const saved = store.write(document({
    huntingGrounds: [{ corridorID: CORRIDOR, systemIDs: [30002659, 30045349] }],
    camps: [{ corridorID: CORRIDOR, systemID: 30002659, gateToSystemID: 30045349 }],
  }));
  assert.equal(saved.saved, true);
  assert.equal(saved.revision, 4);

  const text = fs.readFileSync(store.DOCUMENT_PATH, "utf8");
  assert.equal(text.includes("\r"), false, "this file is reviewed as a diff; CRLF is not that");
  assert.ok(text.endsWith("}\n"));

  const read = store.read();
  assert.equal(read.present, true);
  assert.deepEqual(read.errors, []);
  assert.deepEqual(read.document.huntingGrounds, [{ corridorID: CORRIDOR, systemIDs: [30002659, 30045349] }]);
  assert.equal(read.path, store.DOCUMENT_PATH);
});

// Replace `fs.renameSync` for the duration of one case. The store holds the same module object,
// so this is the only seam that reaches the one call these three cases are about -- and the thing
// being simulated, a handle held on the target for a few milliseconds, cannot be produced on
// demand from inside the process that would have to hold it.
//
// The simulated refusals are counted apart from the calls that reach the real rename. A scanner or
// watcher reading the target just after the previous case's restore really does refuse that rename
// now and then -- the production retry absorbs it, but a case that counted every call would then
// see one attempt more than it simulated.
function failingRename(t, { code, times }) {
  const real = fs.renameSync;
  const counts = { attempts: 0, simulated: 0, landed: 0 };
  fs.renameSync = (from, to) => {
    counts.attempts += 1;
    if (counts.simulated < times) {
      counts.simulated += 1;
      const error = new Error(`${code}: simulated, rename '${from}' -> '${to}'`);
      error.code = code;
      throw error;
    }
    real(from, to);
    counts.landed += 1;
  };
  t.after(() => { fs.renameSync = real; });
  const attempts = () => counts.attempts;
  attempts.counts = counts;
  return attempts;
}

test("a save the filesystem holds open for a moment is waited out, not refused", (t) => {
  guardDocument(t);
  // Two refusals then success, which is the shape of the real thing: the panel's own read of this
  // file, or a scanner following the write, lets go within milliseconds.
  const attempts = failingRename(t, { code: "EPERM", times: 2 });

  const saved = store.write(document());
  assert.equal(saved.saved, true, JSON.stringify(saved.errors));
  assert.equal(attempts.counts.simulated, 2, "it waited rather than giving up on the first refusal");
  assert.equal(attempts.counts.landed, 1, "and stopped at the rename that landed");
  assert.equal(JSON.parse(fs.readFileSync(store.DOCUMENT_PATH, "utf8")).revision, 4);
});

test("a target that never frees is reported, and leaves no temporary behind", (t) => {
  guardDocument(t);
  const attempts = failingRename(t, { code: "EPERM", times: Infinity });

  const refused = store.write(document());
  assert.equal(refused.saved, false);
  assert.equal(refused.errors.length, 1);
  assert.match(refused.errors[0], /^could not write: EPERM/);
  // Bounded, and stated: a save that blocked the panel until the handle went away would be worse
  // than one that says it could not write.
  assert.equal(attempts(), 6);
  assert.equal(fs.existsSync(`${store.DOCUMENT_PATH}.tmp`), false);
});

test("a rename that fails for a real reason is not retried", (t) => {
  guardDocument(t);
  // ENOSPC is not "somebody has it open", and waiting for a disk to grow is waiting forever.
  const attempts = failingRename(t, { code: "ENOSPC", times: Infinity });

  const refused = store.write(document());
  assert.equal(refused.saved, false);
  assert.match(refused.errors[0], /^could not write: ENOSPC/);
  assert.equal(attempts(), 1);
});

test("a document that will not parse is reported rather than thrown", (t) => {
  guardDocument(t);
  fs.writeFileSync(store.DOCUMENT_PATH, "{ this is not json", "utf8");
  const read = store.read();
  assert.equal(read.present, true);
  assert.equal(read.errors.length, 1);
  assert.match(read.errors[0], /^not JSON/);
  // The Author tab is where this gets fixed, so the empty document comes back beside the error
  // instead of the tab refusing to open.
  assert.deepEqual(read.document, store.authoredMap.EMPTY_DOCUMENT);
});

/* --- the routes --- */

async function withServer(t, run) {
  const server = buildServer({ startMode: "debug", dbPath: path.join(os.tmpdir(), "no-such-store.sqlite") });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return run(base);
}

test("GET /api/authored/map answers the document, POST saves it", async (t) => {
  guardDocument(t);
  await withServer(t, async (base) => {
    const first = await (await fetch(`${base}/api/authored/map`)).json();
    assert.equal(first.available, true);
    assert.equal(first.schema, store.authoredMap.SCHEMA);
    assert.deepEqual(first.layers, store.authoredMap.LAYERS);

    const body = { document: document({ revision: 9, huntingGrounds: [{ corridorID: CORRIDOR, systemIDs: [30002659] }] }) };
    const posted = await fetch(`${base}/api/authored/map`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(posted.status, 200);
    assert.equal((await posted.json()).saved, true);
    assert.equal((await (await fetch(`${base}/api/authored/map`)).json()).document.revision, 9);
  });
});

test("a refused save is a 400 carrying the reasons, not a 200 that did nothing", async (t) => {
  guardDocument(t);
  await withServer(t, async (base) => {
    const posted = await fetch(`${base}/api/authored/map`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ document: { schema: "wrong" } }),
    });
    assert.equal(posted.status, 400);
    const result = await posted.json();
    assert.equal(result.saved, false);
    assert.ok(result.errors.length);
  });
});

test("the write route refuses a cross-site POST like every other one here", async (t) => {
  guardDocument(t);
  await withServer(t, async (base) => {
    const posted = await fetch(`${base}/api/authored/map`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ document: document() }),
    });
    assert.equal(posted.status, 403);
  });
});

/* --- the context --- */

// A map.json-shaped payload: raw rows, so index 6 is the faction rather than the name.
const MAP = {
  sdeBuild: 3396210,
  width: 1000,
  height: 1000,
  systems: [
    [30000001, 10, 10, -0.4, 10000015, 20000001, 0],   // pirate home, nullsec
    [30000002, 20, 20, 0.3, 10000016, 20000002, 0],    // lowsec in the declared catchment
    [30000003, 30, 30, 0.9, 10000032, 20000003, 500001], // Caldari highsec
    [30000004, 40, 40, 0.8, 10000032, 20000004, 500001], // more highsec: drawable? no
  ],
  edges: [[0, 1], [1, 2], [2, 3]],
};

test("the context is the server's own derivation, not a second one", () => {
  const context = authoringContext.buildContext(MAP);
  assert.equal(context.available, true);
  assert.equal(context.policyRevision, corridors.revision);
  assert.equal(context.factionIDs, "present");
  assert.deepEqual(context.corridors.map(c => c.corridorID),
    corridors.policy.corridors.map(c => c.corridorID));

  // The probe offers every system to every corridor, so `admitted` is exactly what may be drawn
  // and `refusedBy` covers everything else with the authority's own reason strings.
  const guristas = context.corridors.find(c => c.corridorID === "guristas-caldari");
  const seen = new Set([...guristas.admitted, ...Object.values(guristas.refusedBy).flat()]);
  assert.equal(seen.size, MAP.systems.length, "every system on the map has a verdict");
  assert.ok(!guristas.admitted.includes(30000003), "highsec is never drawable");
  assert.equal(guristas.refusedBy["not-lowsec:highsec"].includes(30000003), true);
  assert.equal(guristas.refusedBy["not-lowsec:nullsec"].includes(30000001), true);
});

test("the derivation the seed button draws from is the one an empty document lands on", () => {
  // Two runs of the same authority answer two different questions, and the seed wants the second.
  // `admitted` comes from a probe that offers every system to every corridor, so it is what may be
  // *drawn*. `derived` comes from a run over an empty document, so it is what the world *does* --
  // the corridor's own region-derived grounds and the gates off them.
  // MAP's highsec systems are invented, and the corridor reaches its catchment from the *owning
  // empire's own* highsec -- which `owner()` answers out of the generated authority, not out of a
  // factionID written into a fixture. So this case supplies a real audited Caldari system, which
  // is the same move the audited-owner case below makes and for the same reason.
  const [caldariID, , caldariRegion] = authority.systems
    .find(([, factionID]) => Number(factionID) === 500001);
  const map = {
    ...MAP,
    systems: [
      [30000001, 10, 10, -0.4, 10000015, 20000001, 0],      // Guristas home, nullsec
      [30000002, 20, 20, 0.3, 10000016, 20000002, 0],       // lowsec in the declared catchment
      [caldariID, 30, 30, 0.9, caldariRegion, 20000003, 500001],  // the empire's own highsec
    ],
    edges: [[0, 1], [1, 2]],
  };

  const guristas = authoringContext.buildContext(map).corridors
    .find(c => c.corridorID === "guristas-caldari");
  assert.deepEqual(guristas.derived.systemIDs, [30000002],
    "the one lowsec system in the declared catchment, reachable from home and from highsec");
  // Every gate off an admitted system is a camp location. Only the ones leading out of the
  // corridor are offered: the interior ones are four in five and nobody hand-authors them.
  assert.deepEqual(guristas.derived.camps, [
    { systemID: 30000002, gateToSystemID: 30000001 },
    { systemID: 30000002, gateToSystemID: caldariID },
  ].sort((a, b) => a.gateToSystemID - b.gateToSystemID));
  for (const camp of guristas.derived.camps) {
    assert.ok(guristas.derived.systemIDs.includes(camp.systemID),
      "a seeded camp always sits on a seeded ground, so the cross-layer rule holds by construction");
  }

  // And it is the derivation rather than the document on disk: seeding from a run that had
  // already folded in the author's own drawing would hand them back their own edits as the world's.
  const drawn = authoringContext.derivedPlan(authoringContext.worldFromMap(map));
  assert.deepEqual(drawn.get("guristas-caldari").systemIDs, guristas.derived.systemIDs);
});

test("a world built from map.json has reciprocal gates and no stations", () => {
  const world = authoringContext.worldFromMap(MAP);
  assert.deepEqual(world.getStations(), [], "the panel invents no staging station it cannot check");
  const out = world.getStargatesForSystem(30000002).map(g => g.destinationSolarSystemID);
  assert.deepEqual(out.sort((a, b) => a - b), [30000001, 30000003]);
  // Reciprocal by construction: map.json holds one entry per gate pair, so a one-way gate cannot
  // be expressed in this cache and so cannot be drawn either.
  assert.ok(world.getStargatesForSystem(30000001)
    .some(g => g.destinationSolarSystemID === 30000002));
});

test("no map.json is an unavailable context carrying the command that fixes it", () => {
  const context = authoringContext.buildContext(null);
  assert.equal(context.available, false);
  assert.match(context.message, /build_map\.js/);
  assert.deepEqual(context.corridors, []);
});

test("a map.json built before the faction column says so rather than guessing", () => {
  const old = { ...MAP, systems: MAP.systems.map(row => row.slice(0, 6)) };
  assert.equal(authoringContext.buildContext(old).factionIDs, "absent");
});

test("territory is drawable on highsec and nowhere else, asked of the server's own band check", () => {
  const territory = authoringContext.buildContext(MAP).territory;
  // Two highsec systems on this map, two below the band. The threshold is never written out in
  // the panel: `livingEmpireTerritory.highsec` is asked, so the editor and the world build cannot
  // disagree about where an authored claim may land.
  assert.deepEqual(territory.admitted, [30000003, 30000004]);
  assert.deepEqual(territory.refusedBy, { "not-highsec": [30000001, 30000002] });
  assert.deepEqual(territory.factions.map(f => f.factionID),
    empireEmployers.EMPIRES.map(e => e.factionID));
  assert.equal(territory.revision, empireTerritory.revision);
});

test("the audited owner travels with the context, paired to the region the way owner() pairs it", () => {
  // A real row out of the generated authority, and the same row with its region changed. `owner()`
  // only counts a row whose recorded region is the system's, so an audited owner reported against
  // a mismatched pairing would have the tab saying a system was owned by a row that owns nothing.
  const [systemID, factionID, regionID] = authority.systems[0];
  const rows = (region) => ({ ...MAP, systems: [[systemID, 10, 10, 0.9, region, 20000001, factionID]] });

  const paired = authoringContext.buildContext(rows(regionID)).territory;
  assert.deepEqual(paired.auditedBy[String(factionID)], [systemID]);
  assert.equal(paired.factions.find(f => f.factionID === factionID).auditedSystemCount, 1);

  const mismatched = authoringContext.buildContext(rows(10009999)).territory;
  assert.deepEqual(mismatched.auditedBy, {});
});

test("the bases layer says it is not paintable, and where its check actually lives", () => {
  // Stations are not in map.json and station ownership is not derivable from it, so an editor
  // here could refuse nothing -- and a layer that refuses nothing is what "refuse an illegal pick"
  // rules out. Said in the payload rather than left to be discovered as a missing brush.
  const bases = authoringContext.buildContext(MAP).bases;
  assert.equal(bases.paintable, false);
  assert.match(bases.message, /affiliation registry/);
  assert.match(bases.message, /corporate territory audit/);
});
