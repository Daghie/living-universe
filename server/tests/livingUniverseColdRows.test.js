"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");

// b29 L11 step 2c: actor and flight rows keep their big, almost never changing fields (skills, fits,
// route spec) in a cold sibling row, so a save after a jump, a phase or a timer change writes the small
// main row only. Perf l11a at 5,000 pilots: actor rows 3.8 KB of which ~1.9 KB never changed on an
// update; flight rows 3.7 KB, ~1.5 KB.
//   * a jump-only save writes the main rows, not the cold ones (and far fewer bytes);
//   * a cold-field change writes both rows with one new coldRev; round trips are exact;
//   * a schema-4 save (no cold rows) loads, its first save splits, it loads the same;
//   * a main row whose cold row is missing or at another coldRev is refused as torn;
//   * a removal removes both rows; writeStoredFlight writes the split too.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const universeState = require("../src/space/npc/ambientTraffic/livingUniverseState");
const world = require("./helpers/livingWorld");
const { SEP, diskRows, changedBytes, installRows } = require("./helpers/rowImage");

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const TABLE = "npcRuntimeState";
const ACTORS = "livingUniverseActorsV2", FLIGHTS = "livingUniverseFlightsV2";
const ACTORS_COLD = "livingUniverseActorsColdV1", FLIGHTS_COLD = "livingUniverseFlightsColdV1";
const MANIFEST = "livingUniverseStorageV2";
const only = rows => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith("livingUniverse")));
const save = (actorIDs, flightIDs, extra = {}) => ({ fullRewrite: false, metaDirty: false, dirtyActorIDs: actorIDs,
  dirtyFlightIDs: flightIDs, ...extra });

function flush() {
  assert.equal(universeState.flushDurably().success, true);
  assert.equal(database.flushTableSync(TABLE).success, true);
  return only(diskRows(sqlite.getDatabasePath()));
}
function clear() {
  universeState.removeState();
  for (const key of Object.keys(only(diskRows(sqlite.getDatabasePath())))) {
    database.remove(TABLE, "/" + key.split(SEP).join("/"));
  }
  assert.equal(database.flushTableSync(TABLE).success, true);
}

function bigActor(n) {
  return world.actor(`living_actor_${String(n).padStart(4, "0")}`, {
    pilotSkills: Object.fromEntries(Array.from({ length: 60 }, (_u, i) => [String(3300 + i), 4])),
    miningFits: { primary: { high: [482, 482], mid: [5975], low: [22542] } },
    droneBay: [{ typeID: 2486, quantity: 5 }], miningProfile: { yield: 1.2 }, coverageRoles: ["miner"],
    pilot: { characterID: 3_000_000 + n, characterName: `Pilot ${n}` }, capabilities: ["mining"],
    currentSystemID: 30000142, state: "virtual",
  });
}
function bigState() {
  const actors = [1, 2, 3].map(bigActor);
  const flights = [world.flight("flight_0001", actors, {
    dynamicRouteSpec: { systemIDs: Array.from({ length: 30 }, (_u, i) => 30000100 + i), endpoints: [60003760, 60008494] },
    roleSequence: ["miner", "miner", "hauler"], coverageKey: "jita:ore", logisticsProfile: { cargoM3: 5000 },
    plannedSystemIDs: [30000142, 30000144], phase: "docked", nextTransitionAtMs: 1000,
  })];
  const state = world.buildUniverseState({ actors, flights });
  state.updatedAtMs = 10_000;
  return state;
}
const expected = state => universeState._testing.normalizeState(state);
const keysOf = (written, group) => written.keys.filter(key => key.startsWith(group + SEP));

test("a jump-only save writes the main rows, not the cold ones", t => {
  clear();
  const state = bigState();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  assert.equal(Object.keys(before).filter(key => key.startsWith(ACTORS_COLD + SEP)).length, 3);
  assert.equal(Object.keys(before).filter(key => key.startsWith(FLIGHTS_COLD + SEP)).length, 1);
  const actor = state.actors.living_actor_0001;
  actor.currentSystemID = 30000144;
  state.flights.flight_0001.currentSystemID = 30000144;
  state.flights.flight_0001.nextTransitionAtMs += 5000;
  state.updatedAtMs += 1000;
  // metaDirty: the clock moved too (it lives in the meta row, which the key filters below ignore).
  assert.equal(universeState.writeState(state, save(["living_actor_0001"], ["flight_0001"], { metaDirty: true })).success, true);
  const written = changedBytes(before, flush(), "livingUniverse");
  assert.deepEqual(keysOf(written, ACTORS_COLD), []);
  assert.deepEqual(keysOf(written, FLIGHTS_COLD), []);
  assert.deepEqual(keysOf(written, ACTORS), [`${ACTORS}${SEP}living_actor_0001`]);
  assert.deepEqual(keysOf(written, FLIGHTS), [`${FLIGHTS}${SEP}flight_0001`]);
  const whole = Buffer.byteLength(JSON.stringify(actor));
  const mainBytes = Buffer.byteLength(flush()[`${ACTORS}${SEP}living_actor_0001`]);
  t.diagnostic(`actor record ${whole} B; its main row now ${mainBytes} B`);
  assert.ok(mainBytes < whole / 2, `${mainBytes} of ${whole}`);
  assert.deepEqual(universeState.readState(), expected(state));
});

test("a cold-field change writes both rows with one new coldRev, and the round trip is exact", () => {
  clear();
  const state = bigState();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  const rev = JSON.parse(before[`${ACTORS}${SEP}living_actor_0002`]).coldRev;
  state.actors.living_actor_0002.pilotSkills["3300"] = 5;
  assert.equal(universeState.writeState(state, save(["living_actor_0002"], [])).success, true);
  const after = flush();
  const main = JSON.parse(after[`${ACTORS}${SEP}living_actor_0002`]);
  const cold = JSON.parse(after[`${ACTORS_COLD}${SEP}living_actor_0002`]);
  assert.equal(main.coldRev, rev + 1);
  assert.equal(cold.coldRev, rev + 1);
  assert.equal("pilotSkills" in main, false);
  assert.equal(cold.pilotSkills["3300"], 5);
  const loaded = universeState.readState();
  assert.deepEqual(loaded, expected(state));
  assert.equal(loaded.actors.living_actor_0002.coldRev, undefined, "coldRev never reaches the state");
});

test("a removal removes the main and the cold row", () => {
  clear();
  const state = bigState();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  flush();
  delete state.actors.living_actor_0003;
  state.flights.flight_0001.actorIDs = ["living_actor_0001", "living_actor_0002"];
  assert.equal(universeState.writeState(state, save([], ["flight_0001"], { removedActorIDs: ["living_actor_0003"] })).success, true);
  const disk = flush();
  assert.equal(`${ACTORS}${SEP}living_actor_0003` in disk, false);
  assert.equal(`${ACTORS_COLD}${SEP}living_actor_0003` in disk, false);
  assert.deepEqual(universeState.readState(), expected(state));
});

test("writeStoredFlight writes the main row only when only hot fields moved", () => {
  clear();
  const state = bigState();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  const flight = { ...state.flights.flight_0001, phase: "undocking", nextTransitionAtMs: 9000 };
  const result = universeState.writeStoredFlight(flight);
  assert.equal(result.success, true);
  assert.equal(result.unchanged, false);
  const written = changedBytes(before, flush(), "livingUniverse");
  assert.deepEqual(keysOf(written, FLIGHTS_COLD), []);
  assert.deepEqual(keysOf(written, FLIGHTS), [`${FLIGHTS}${SEP}flight_0001`]);
  assert.equal(universeState.readState().flights.flight_0001.phase, "undocking");
  assert.deepEqual(universeState.readState().flights.flight_0001.dynamicRouteSpec, flight.dynamicRouteSpec);
});

// The rows a schema-4 build wrote: whole records, no cold rows, no coldRev.
function asSchema4(rows) {
  const out = {};
  for (const [key, json] of Object.entries(rows)) {
    if (key.startsWith(ACTORS_COLD + SEP) || key.startsWith(FLIGHTS_COLD + SEP)) continue;
    const value = JSON.parse(json);
    for (const [group, coldGroup] of [[ACTORS, ACTORS_COLD], [FLIGHTS, FLIGHTS_COLD]]) {
      if (!key.startsWith(group + SEP)) continue;
      const cold = JSON.parse(rows[coldGroup + key.slice(group.length)]);
      Object.assign(value, cold);
      delete value.coldRev;
    }
    if (value && typeof value === "object" && value.storageSchemaVersion >= 5) value.storageSchemaVersion = 4;
    out[key] = JSON.stringify(value);
  }
  return out;
}

test("a schema-4 save (whole rows) loads, its first save splits it, and it loads the same", () => {
  clear();
  const state = bigState();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const old = asSchema4(flush());
  clear();
  installRows(database, old);
  flush();
  const loaded = universeState.readState();
  assert.equal(universeState.getPersistenceStatus().source, "v2");
  assert.deepEqual(loaded, expected(state));
  const result = universeState.writeState(loaded, save([], []));
  assert.equal(result.success, true);
  assert.equal(result.fullRewrite, true, "the first save converts");
  const split = flush();
  assert.equal(JSON.parse(split[MANIFEST]).storageSchemaVersion, universeState.STORAGE_SCHEMA_VERSION);
  assert.ok(`${ACTORS_COLD}${SEP}living_actor_0001` in split);
  assert.equal("pilotSkills" in JSON.parse(split[`${ACTORS}${SEP}living_actor_0001`]), false);
  assert.deepEqual(universeState.readState(), expected(state));
});

test("a main row whose cold row is missing or at another coldRev is refused as torn", () => {
  clear();
  const state = bigState();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const rows = flush();
  const coldKey = `${ACTORS_COLD}${SEP}living_actor_0001`;
  const stale = JSON.parse(rows[coldKey]);
  stale.coldRev += 1;
  for (const [label, mutate] of [["missing", image => { delete image[coldKey]; }],
    ["out of step", image => { image[coldKey] = JSON.stringify(stale); }]]) {
    clear();
    const image = { ...rows };
    mutate(image);
    installRows(database, image);
    flush();
    assert.throws(() => universeState.readState(), { code: "LIVING_UNIVERSE_ROW_SPLIT_TORN" }, label);
    assert.equal(universeState.writeState(state, save(["living_actor_0002"], [])).torn, true, label);
  }
});
