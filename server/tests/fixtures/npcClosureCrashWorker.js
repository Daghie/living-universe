"use strict";
// P2 closure crash fixture (portN1NpcClosureCrash.test.js): a real persistence worker on a scratch store. An acknowledged
// first batch lays down the OLD state (6 flights x flight+cold+2 actors+2 actor colds + one encounter naming flight 0 = 37
// rows, all adds); the second batch updates every one of those rows (new markers) and adds one new flight unit, which is
// the FINAL txn. The worker is SIGKILLed right after its k-th transaction (EVEJS_TEST_DIRECT_KILL=after-chunk-<k>:
// npcRuntimeState), before any ack. The test runs this child with a 7-row chunk cap (R38 06:03 B-1 packs whole closures, so
// the cap forces one closure per txn here): k = 1..6 are closure boundaries and k = 7 commits the FINAL txn too. A closure
// is atomic: after every kill each flight's six rows are ALL old or ALL new.
// The encounter (R38 05:40): encounters are NAMING classes, so this row must be joined to flight 0's unit by the worker-
// side planner and land in chunk 1 WITH flight 0 - never in the FINAL txn after it. Its id carries no digit (a digit would
// be read as a flight id by the T1 token scan and merge other units).
// P2_CRASH_MOVER=1 (R38 R-P2-2) swaps in the mover scenario: 3 transactions (unit 15, the merged mover unit, FINAL with
// the added flight unit), so the kill markers are k = 1..3 - see the MOVER block below.
const SEP = "\u001f";
const NPC = "npcRuntimeState";
const sqliteStore = require("../../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../../src/gameStore/persistenceWorker");
const dbPath = process.env.P2_CRASH_DB;
// R38 Q5 typed-store crash row: with P2_CRASH_TYPED=1 the same batch runs on a store WITH the shared schema, i.e. through the
// npcRuntimeState VIEW the owner store uses (installSharedSchema first, then the real init path).
if (process.env.P2_CRASH_TYPED === "1") {
  const Database = require("better-sqlite3");
  const raw = new Database(dbPath);
  require("../../src/gameStore/shared-schema/install").installSharedSchema(raw);
  raw.close();
}
sqliteStore.init(dbPath);
const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
const FLIGHTS = "livingUniverseFlightsV2", FLIGHTS_COLD = "livingUniverseFlightsColdV1";
const ACTORS = "livingUniverseActorsV2", ACTORS_COLD = "livingUniverseActorsColdV1";
const ENCOUNTERS = "livingUniverseEncountersV2";
const flight = (i, pad) => [`${FLIGHTS}${SEP}${i}`, JSON.stringify({ flightID: i, systemID: pad === "n" ? 1 : 0, actorIDs: [i * 10 + 1, i * 10 + 2], pad })];
const flightCold = (i, pad) => [`${FLIGHTS_COLD}${SEP}${i}`, JSON.stringify({ coldRev: pad === "n" ? 1 : 0, pad })];
const actor = (id, flightID, pad) => [`${ACTORS}${SEP}${id}`, JSON.stringify({ actorID: id, flightID, pad })];
const actorCold = (id, pad) => [`${ACTORS_COLD}${SEP}${id}`, JSON.stringify({ coldRev: pad === "n" ? 1 : 0, pad })];
// R38 05:40 worker-level naming row: an encounter naming flight 0 ("enc-alpha" has no digits: the T1 scan must not read
// it as another flight id).
const encounter = pad => [`${ENCOUNTERS}${SEP}enc-alpha`, JSON.stringify({ encounterID: "enc-alpha", flightID: 0, pad })];
function sync(table, rows, deletes = []) {
  const op = controller.submitDirect(dbPath, table, rows, deletes);
  const r = controller.waitDirect(op.seq, 30000);
  if (!r.durable) { console.log(`FIXTURE-FAIL ${table}`); process.exit(3); }
}
// P2_CRASH_MOVER=1 (R38 R-P2-2 crash row): actor 101 moves flight 10 -> flight 20 in one batch. Membership lives on BOTH
// sides (actor.flightID and flight.actorIDs), so the planner merges closure(10) and closure(20) into ONE unit that lands
// as ONE chunk: no crash boundary can leave the actor in two flights (or in none). The batch order fixes the chunk order:
// unit 15 first, the merged mover unit second, the added flight 30 unit = the FINAL txn (k = 1..3).
const MOVER = process.env.P2_CRASH_MOVER === "1";
const flightM = (i, actorIDs, pad) => [`${FLIGHTS}${SEP}${i}`, JSON.stringify({ flightID: i, systemID: pad === "n" ? 1 : 0, actorIDs, pad })];
const flightColdM = (i, pad) => [`${FLIGHTS_COLD}${SEP}${i}`, JSON.stringify({ coldRev: pad === "n" ? 1 : 0, pad })];
const actorM = (id, flightID, pad) => [`${ACTORS}${SEP}${id}`, JSON.stringify({ actorID: id, flightID, pad })];
const actorColdM = (id, pad) => [`${ACTORS_COLD}${SEP}${id}`, JSON.stringify({ coldRev: pad === "n" ? 1 : 0, pad })];
const old = [];
const batch = [];
if (MOVER) {
  old.push(flightM(15, [151], "o"), flightColdM(15, "o"), actorM(151, 15, "o"), actorColdM(151, "o"));
  old.push(flightM(10, [101], "o"), flightColdM(10, "o"), actorM(101, 10, "o"), actorColdM(101, "o"));
  old.push(flightM(20, [201], "o"), flightColdM(20, "o"), actorM(201, 20, "o"), actorColdM(201, "o"));
  batch.push(flightM(15, [151], "n"), flightColdM(15, "n"), actorM(151, 15, "n"), actorColdM(151, "n"));
  batch.push(flightM(10, [], "n"), flightColdM(10, "n"));
  batch.push(flightM(20, [201, 101], "n"), flightColdM(20, "n"));
  batch.push(actorM(101, 20, "n"), actorColdM(101, "n"), actorM(201, 20, "n"), actorColdM(201, "n"));
  // the added flight unit -> the FINAL txn
  batch.push(flightM(30, [301], "n"), flightColdM(30, "n"), actorM(301, 30, "n"), actorColdM(301, "n"));
} else {
  for (let i = 0; i < 6; i += 1) {
    old.push(flight(i, "o"), flightCold(i, "o"));
    for (const id of [i * 10 + 1, i * 10 + 2]) old.push(actor(id, i, "o"), actorCold(id, "o"));
  }
  old.push(encounter("o"));
  for (let i = 0; i < 6; i += 1) {
    batch.push(flight(i, "n"), flightCold(i, "n"));
    for (const id of [i * 10 + 1, i * 10 + 2]) batch.push(actor(id, i, "n"), actorCold(id, "n"));
  }
  batch.push(encounter("n"));
  // the added flight unit -> the FINAL txn
  batch.push(flight(99, "n"), flightCold(99, "n"), actor(9901, 99, "n"), actorCold(9901, "n"));
}
sync(NPC, old);
console.log("OLD-LAID");
console.log("INTERRUPT closure chunked batch about to be submitted");
const op = controller.submitDirect(dbPath, NPC, batch, []);
const r = controller.waitDirect(op.seq, 30000);
console.log(`DONE ${JSON.stringify({ durable: r.durable })}`);
process.exit(0);
