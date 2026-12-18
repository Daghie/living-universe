"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");

// b29 L11 lever A: an actor row leaves out currentSystemID while it equals its flight's and carries
// `currentSystemFromFlight: 1`; the load takes the flight's value. Perf l11a at 5,000 pilots: almost every
// steady-state actor rewrite changed only that field, once per pilot of a flight on every jump.
//   * a jump (flight + its pilots move together) writes the flight row and no actor row;
//   * a pilot that does not follow its flight (detached, or not marked dirty) stores its own value;
//     back with its flight it returns to the marker;
//   * a flight that leaves in a delta pass: its marker pilots are written explicit in the same flush;
//   * a marker row whose flight row is missing is refused as torn;
//   * no write lands such a row: the marker is taken against the flight row as the store will hold it
//     (a pilot written without an unstored flight, a dropped pilot whose flight leaves);
//   * a schema-5 save (whole actor rows) loads, its first save converts, it loads the same;
//   * writeStoredFlight moves the flight's marker pilots with it; the marker never reaches the state;
//   * the per-write scan for marker rows is cheap at the S10k size (diagnostic).

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const universeState = require("../src/space/npc/ambientTraffic/livingUniverseState");
const world = require("./helpers/livingWorld");
const { SEP, diskRows, changedBytes, installRows } = require("./helpers/rowImage");

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const TABLE = "npcRuntimeState";
const ACTORS = "livingUniverseActorsV2", FLIGHTS = "livingUniverseFlightsV2";
const MANIFEST = "livingUniverseStorageV2";
const MARKER = "currentSystemFromFlight";
const JITA = 30000142, PERIMETER = 30000144, NEW_CALDARI = 30000145;
const only = rows => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith("livingUniverse")));
const save = (actorIDs, flightIDs, extra = {}) => ({ fullRewrite: false, metaDirty: false, dirtyActorIDs: actorIDs,
  dirtyFlightIDs: flightIDs, ...extra });
const keysOf = (written, group) => written.keys.filter(key => key.startsWith(group + SEP)).sort();
const actorRow = (rows, id) => JSON.parse(rows[`${ACTORS}${SEP}${id}`]);
const expected = state => universeState._testing.normalizeState(state);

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

// Two flights of three pilots each, every pilot where its flight is.
function twoWings() {
  const actors = [], flights = [];
  for (const [f, systemID] of [[1, JITA], [2, PERIMETER]]) {
    const wing = [1, 2, 3].map(n => world.actor(`living_actor_${f}${n}`, { flightID: `flight_000${f}`, currentSystemID: systemID }));
    actors.push(...wing);
    flights.push(world.flight(`flight_000${f}`, wing, { currentSystemID: systemID, nextTransitionAtMs: 1000 }));
  }
  const state = world.buildUniverseState({ actors, flights });
  state.updatedAtMs = 10_000;
  return state;
}
function jump(state, flightID, systemID, actorIDs = state.flights[flightID].actorIDs) {
  state.flights[flightID].currentSystemID = systemID;
  state.flights[flightID].nextTransitionAtMs += 5000;
  for (const id of actorIDs) state.actors[id].currentSystemID = systemID;
}

test("a jump writes the flight row and no actor row; the stored pilots carry the marker", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  const stored = actorRow(before, "living_actor_11");
  assert.equal("currentSystemID" in stored, false);
  assert.equal(stored[MARKER], 1);
  jump(state, "flight_0001", NEW_CALDARI);
  const ids = state.flights.flight_0001.actorIDs;
  assert.equal(universeState.writeState(state, save(ids, ["flight_0001"])).success, true);
  const written = changedBytes(before, flush(), "livingUniverse");
  assert.deepEqual(keysOf(written, ACTORS), []);
  assert.deepEqual(keysOf(written, FLIGHTS), [`${FLIGHTS}${SEP}flight_0001`]);
  const loaded = universeState.readState();
  assert.deepEqual(loaded, expected(state));
  assert.equal(loaded.actors.living_actor_12.currentSystemID, NEW_CALDARI);
  assert.equal(MARKER in loaded.actors.living_actor_12, false, "the marker never reaches the state");
});

// T3d (10k aged, 21 Nov): every marker pilot of a written flight was compared in full (~1.1k unchanged actor
// rows per checkpoint at 10k). A pilot that still follows its flight keeps a correct marker: no compare.
test("a jump marked on the flight only compares no pilot row while its pilots still follow it", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  jump(state, "flight_0001", NEW_CALDARI);
  const result = universeState.writeState(state, save([], ["flight_0001"]));
  assert.equal(result.success, true);
  const actors = result.stats.collections.actors;
  assert.deepEqual({ upserts: actors.upserts, unchanged: actors.unchanged, dependents: result.stats.mirrorDependents || 0 },
    { upserts: 0, unchanged: 0, dependents: 0 }, "no pilot row compared");
  const written = changedBytes(before, flush(), "livingUniverse");
  assert.deepEqual(keysOf(written, ACTORS), []);
  assert.deepEqual(universeState.readState(), expected(state));
});

test("a pilot that does not follow its flight stores its own system, marked dirty or not, and returns to the marker", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  // living_actor_13 stays behind and nobody marks it dirty: the flight's write compares it anyway.
  jump(state, "flight_0001", NEW_CALDARI, ["living_actor_11", "living_actor_12"]);
  assert.equal(universeState.writeState(state, save(["living_actor_11", "living_actor_12"], ["flight_0001"])).success, true);
  const after = flush();
  assert.deepEqual(keysOf(changedBytes(before, after, "livingUniverse"), ACTORS), [`${ACTORS}${SEP}living_actor_13`]);
  assert.equal(actorRow(after, "living_actor_13").currentSystemID, JITA);
  assert.equal(MARKER in actorRow(after, "living_actor_13"), false);
  assert.deepEqual(universeState.readState(), expected(state));
  // Back with its flight: the marker again, one write.
  state.actors.living_actor_13.currentSystemID = NEW_CALDARI;
  assert.equal(universeState.writeState(state, save(["living_actor_13"], [])).success, true);
  const back = flush();
  assert.deepEqual(keysOf(changedBytes(after, back, "livingUniverse"), ACTORS), [`${ACTORS}${SEP}living_actor_13`]);
  assert.equal(actorRow(back, "living_actor_13")[MARKER], 1);
  assert.deepEqual(universeState.readState(), expected(state));
});

test("a flight that leaves in a delta pass: its marker pilots land with their own system in the same flush", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  // The pilots keep their flightID (nobody marks them): the stored marker rows must not outlive the flight.
  delete state.flights.flight_0002;
  const result = universeState.writeState(state, save([], [], { removedFlightIDs: ["flight_0002"] }));
  assert.equal(result.success, true);
  assert.equal(result.fullRewrite, false, "a delta pass");
  const after = flush();
  assert.equal(`${FLIGHTS}${SEP}flight_0002` in after, false);
  assert.deepEqual(keysOf(changedBytes(before, after, "livingUniverse"), ACTORS),
    ["living_actor_21", "living_actor_22", "living_actor_23"].map(id => `${ACTORS}${SEP}${id}`));
  for (const id of ["living_actor_21", "living_actor_22", "living_actor_23"]) {
    assert.equal(actorRow(after, id).currentSystemID, PERIMETER);
    assert.equal(MARKER in actorRow(after, id), false);
  }
  assert.deepEqual(universeState.readState(), expected(state));
});

test("a marker row whose flight row is missing is refused as torn", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const rows = flush();
  database.remove(TABLE, `/${FLIGHTS}/flight_0002`);
  // The manifest counts one flight, so the count check passes and the mirror check is the one that answers.
  const manifest = JSON.parse(rows[MANIFEST]);
  manifest.flightCount = 1;
  assert.equal(database.write(TABLE, `/${MANIFEST}`, manifest, { force: true }).success, true);
  assert.equal(database.flushTableSync(TABLE).success, true);
  assert.throws(() => universeState.readState(), error => error.code === "LIVING_UNIVERSE_ROW_SPLIT_TORN" &&
    /living_actor_2\d currentSystemID mirrors flights\.flight_0002/.test(error.message));
  const refused = universeState.writeState(state, save([], ["flight_0002"]));
  assert.equal(refused.success, false, "a torn save is never written over");
});

// MJW:473 (b29 asm #1): the marker was taken against the flight in the caller's state. A delta that
// writes a pilot but not its flight (a flight the caller never marked dirty) then landed a marker row
// beside no flight row; the check after the write refused it with the complete manifest already on
// disk, and every later save answered ROW_SPLIT_TORN.
const reasonOf = result => `${result.errorMsg} ${result.error ? result.error.message : ""}`;
test("a pilot written without its flight, which the store does not hold, stores its own system and tears nothing", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  flush();
  const pilot = world.actor("living_actor_31", { flightID: "flight_0003", currentSystemID: NEW_CALDARI });
  state.actors[pilot.actorID] = pilot;
  state.flights.flight_0003 = world.flight("flight_0003", [pilot], { currentSystemID: NEW_CALDARI, nextTransitionAtMs: 1000 });
  const result = universeState.writeState(state, save([pilot.actorID], []));
  assert.equal(result.success, true, reasonOf(result));
  const after = flush();
  assert.equal(`${FLIGHTS}${SEP}flight_0003` in after, false, "the caller did not ask for the flight row");
  assert.equal(actorRow(after, pilot.actorID).currentSystemID, NEW_CALDARI);
  assert.equal(MARKER in actorRow(after, pilot.actorID), false);
  assert.equal(universeState.readState().actors[pilot.actorID].currentSystemID, NEW_CALDARI);
  assert.equal(universeState.writeState(state, save([], ["flight_0003"])).success, true, "the next save is not refused");
});

test("a stored marker pilot the state dropped unnamed keeps its system when its flight row leaves", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  assert.equal(actorRow(before, "living_actor_21")[MARKER], 1);
  delete state.actors.living_actor_21;        // nobody names it in removedActorIDs
  delete state.flights.flight_0002;
  const result = universeState.writeState(state, save([], [], { removedFlightIDs: ["flight_0002"] }));
  assert.equal(result.success, true, reasonOf(result));
  const after = flush();
  assert.equal(actorRow(after, "living_actor_21").currentSystemID, PERIMETER);
  assert.equal(MARKER in actorRow(after, "living_actor_21"), false);
  assert.equal(universeState.readState().actors.living_actor_21.currentSystemID, PERIMETER);
});

// The rows a schema-5 build wrote: every actor row with its own currentSystemID, no marker.
function asSchema5(rows) {
  const out = {};
  for (const [key, json] of Object.entries(rows)) {
    const value = JSON.parse(json);
    if (key.startsWith(ACTORS + SEP) && value[MARKER] === 1) {
      delete value[MARKER];
      value.currentSystemID = JSON.parse(rows[`${FLIGHTS}${SEP}${value.flightID}`]).currentSystemID;
    }
    if (value && typeof value === "object" && value.storageSchemaVersion === 6) value.storageSchemaVersion = 5;
    out[key] = JSON.stringify(value);
  }
  return out;
}

test("a schema-5 save (whole actor rows) loads, its first save converts it, and it loads the same", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const old = asSchema5(flush());
  assert.equal(JSON.parse(old[MANIFEST]).storageSchemaVersion, 5);
  clear();
  installRows(database, old);
  flush();
  const loaded = universeState.readState();
  assert.equal(universeState.getPersistenceStatus().source, "v2");
  assert.deepEqual(loaded, expected(state));
  const result = universeState.writeState(loaded, save([], []));
  assert.equal(result.success, true);
  assert.equal(result.fullRewrite, true, "the first save converts");
  const converted = flush();
  assert.equal(JSON.parse(converted[MANIFEST]).storageSchemaVersion, 6);
  assert.equal(actorRow(converted, "living_actor_21")[MARKER], 1);
  assert.deepEqual(universeState.readState(), expected(state));
});

test("writeStoredFlight moves the flight's marker pilots with it", () => {
  clear();
  const state = twoWings();
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  const flight = { ...state.flights.flight_0001, currentSystemID: NEW_CALDARI };
  const result = universeState.writeStoredFlight(flight);
  assert.equal(result.success, true);
  const written = changedBytes(before, flush(), "livingUniverse");
  assert.deepEqual(keysOf(written, ACTORS), []);
  const loaded = universeState.readState();
  for (const id of state.flights.flight_0001.actorIDs) assert.equal(loaded.actors[id].currentSystemID, NEW_CALDARI);
  assert.equal(loaded.actors.living_actor_21.currentSystemID, PERIMETER);
});

test("the marker-row scan per write at the S10k size (11,554 pilots, 3,181 flights)", t => {
  clear();
  const actors = [], flights = [];
  for (let f = 0; f < 3181; f += 1) {
    const flightID = `flight_${String(f).padStart(5, "0")}`;
    const size = f < 11554 - 3 * 3181 ? 4 : 3;
    const wing = [];
    for (let n = 0; n < size; n += 1) {
      wing.push(world.actor(`living_actor_${String(actors.length + wing.length).padStart(5, "0")}`,
        { flightID, currentSystemID: 30000000 + (f % 500) }));
    }
    actors.push(...wing);
    flights.push(world.flight(flightID, wing, { currentSystemID: 30000000 + (f % 500) }));
  }
  assert.equal(actors.length, 11554);
  const state = world.buildUniverseState({ actors, flights });
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  flush();
  const moved = state.flights.flight_00007;
  moved.currentSystemID = 30000999;
  for (const id of moved.actorIDs) state.actors[id].currentSystemID = 30000999;
  const result = universeState.writeState(state, save(moved.actorIDs, [moved.flightID]));
  assert.equal(result.success, true);
  const scanMs = result.stats.mirrorScanMs;
  t.diagnostic(`marker-row scan ${scanMs.toFixed(2)} ms, ${result.stats.mirrorDependents} dependent rows compared`);
  // T3d: the moved pilots follow their flight, so their markers stay right and none is compared.
  assert.equal(result.stats.mirrorDependents || 0, 0);
  assert.equal(result.stats.collections.actors.upserts, 0, "a jump writes no actor row");
  assert.ok(scanMs < 50, `${scanMs} ms`);
});
