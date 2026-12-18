"use strict";

// Solo split kill -9 worker (design 4.3, proof SS-8). Real livingStateStore in the isolated test store;
// the runtime port and its seams from helpers/soloSplitFixture (no reference data, no world database).
//   seed            two idle 3-pilot hauler wings, written durably
//   kill-unsaved    one wing split in memory, SIGKILL before any save
//   kill-unflushed  split, the population batch written, SIGKILL inside flushDurably (before it is durable)
//   kill-durable    split, checkpoint durable, SIGKILL after it
//   read            the store read back, booted into a fresh runtime, one tick; prints EVIDENCE
require("../helpers/testEnv")();
const store = require("../../src/space/npc/ambientTraffic/livingUniverseState");
const planner = require("../../src/_secondary/soloSplit/planner");
const { fixture, HOME_SYSTEM, STATION, NOW } = require("../helpers/soloSplitFixture");
const sqlite = require("../../src/gameStore/sqliteStore");
const { SEP, diskRows } = require("../helpers/rowImage");

// b29 L11 2c: each flight row's coldRev and its cold row's, as the disk holds them (so the kill rows
// also prove a killed save that writes cold rows: the split changes the parent's roleSequence and adds
// three solos, each with a cold row).
function coldOnDisk() {
  const rows = diskRows(sqlite.getDatabasePath());
  const revs = prefix => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith(prefix + SEP))
    .map(([key, json]) => [key.slice(prefix.length + 1), JSON.parse(json).coldRev ?? null]));
  // b29 L11 lever A: actor rows on disk that take their system from their flight (marker) / store their own.
  const actorRows = Object.entries(rows).filter(([key]) => key.startsWith("livingUniverseActorsV2" + SEP))
    .map(([, json]) => JSON.parse(json));
  const mirror = { marker: actorRows.filter(row => row.currentSystemFromFlight === 1).length,
    explicit: actorRows.filter(row => row.currentSystemID !== undefined).length };
  return { main: revs("livingUniverseFlightsV2"), cold: revs("livingUniverseFlightsColdV1"), mirror };
}

const mode = String(process.argv[2] || "");
const MARKER = `INTERRUPT solo split ${mode}`;
const ROUTE = { routeID: "route_home", systemIDs: [HOME_SYSTEM], kind: "duty", endpointStationIDs: [STATION, STATION],
  stationID: STATION, systemID: HOME_SYSTEM };
const kill = () => { console.log(MARKER); process.kill(process.pid, "SIGKILL"); };
const shape = state => ({
  flights: Object.fromEntries(Object.values(state.flights).map(row => [row.flightID, [...row.actorIDs]])),
  held: Object.values(state.flights).filter(row => row.soloSplitHeld !== undefined).map(row => row.flightID),
  audit: planner.audit(state),
  pilots: Object.keys(state.actors).length,
  // Pilots whose system is not their flight's (b29 L11 lever A: none here, before, during or after a split).
  offFlight: Object.values(state.actors).filter(row => row.currentSystemID !== state.flights[row.flightID]?.currentSystemID)
    .map(row => row.actorID),
});

function bootFromStore(livingStateStore = store, config = {}) {
  const built = fixture({ wings: 2, livingStateStore, config });
  const state = store.readState();
  built.runtime._testing.setRuntimeStateForTest(state, NOW);
  built.runtime._testing.setRouteDefinitionsForTest([ROUTE]);
  return { ...built, state };
}

if (mode === "seed") {
  const { state } = fixture({ wings: 2, livingStateStore: store });
  const written = store.writeState(state);
  if (!written || written.success !== true) throw new Error(`seed write: ${JSON.stringify(written)}`);
  if (store.flushDurably().success !== true) throw new Error("seed flush");
  console.log(`EVIDENCE ${JSON.stringify(shape(state))}`);
} else if (mode.startsWith("kill-")) {
  const killingStore = Object.create(store);
  if (mode === "kill-unflushed") killingStore.flushDurably = kill;
  const { runtime, state } = bootFromStore(killingStore);
  const result = runtime.soloSplit.tick(NOW + 1000);
  if (result.changes !== 1) throw new Error(`no split: ${JSON.stringify(runtime.soloSplit.status().blocked)}`);
  console.log(`EVIDENCE ${JSON.stringify(shape(state))}`);
  if (mode === "kill-unsaved") kill();
  if (!runtime.persistence.checkpoint(NOW + 2000)) throw new Error("checkpoint failed");
  kill();
} else if (mode === "read") {
  // The boot tick must not change the world it reads: the percent is the share the image already has
  // (50% = the split happened, 0% = it did not), so any mark left afterwards is one read from disk.
  const image = store.readState();
  const coldRows = coldOnDisk();
  const split = Object.values(image.flights).some(row => row.actorIDs.length === 1);
  const { runtime, state } = bootFromStore(store, { livingUniverseSoloPilotPercent: split ? 50 : 0 });
  const read = shape(state);
  runtime.soloSplit.tick(NOW + 60_000);          // the boot walk clears marks read from disk
  console.log(`EVIDENCE ${JSON.stringify({ ...read, coldRows, afterBoot: shape(state), bootChanges: runtime.soloSplit.status().splits +
    runtime.soloSplit.status().merges })}`);
} else {
  throw new Error(`unknown mode ${mode}`);
}
