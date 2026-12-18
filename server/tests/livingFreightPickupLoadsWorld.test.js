"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
// Peak child heap after GC: 1132.0 MiB (2026-11-10); 25% headroom, rounded to 256 MiB.
const FREIGHT_CHILD_HEAP_MB = 1536;
const now = 1800000000000;
const factionID = 500010, sourceID = 60013261, dockID = 60012568;
const fixture = (...args) => require("./helpers/freightPickupFixture").fixture(...args);

// Run before the other cases load the parent world. The warm process exits
// before the cold process starts, so only one world heap lives under the cap.
test("saving and reconstructing the real population and economy preserves approaching-load counts", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const { spawnSync } = require("node:child_process");
  const path = require("node:path");
  const env = { ...process.env };
  for (const key of ["NODE_TEST_CONTEXT", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE"]) delete env[key];
  // Healthy capped cold starts measured 9-12 s; retain a 60 s ceiling for
  // parallel runs now that the saved world no longer remains resident.
  const warm = spawnSync(process.execPath, [`--max-old-space-size=${FREIGHT_CHILD_HEAP_MB}`,
    path.join(__dirname, "helpers/freightPickupFixture.js")], { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(warm.error, undefined, `warm save did not finish: ${warm.error && warm.error.code}`);
  assert.equal(warm.status, 0, warm.stderr + warm.stdout);
  const receipt = warm.stdout.split("\n").find(line => line.startsWith("WARM_PICKUP_SAVE="));
  assert.ok(receipt, warm.stdout);
  const saved = JSON.parse(receipt.slice("WARM_PICKUP_SAVE=".length));
  // A cold process must derive the same forecast from durable rows, without
  // inheriting the saving process's service instances or in-memory claims.
  for (const key of ["EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_STORE_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) delete env[key];
  const cold = spawnSync(process.execPath, [`--max-old-space-size=${FREIGHT_CHILD_HEAP_MB}`,
    path.join(__dirname, "helpers/freightPickupRestart.js"), JSON.stringify(saved)],
  { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(cold.error, undefined, `cold restart did not finish: ${cold.error && cold.error.code}`);
  assert.equal(cold.status, 0, cold.stderr + cold.stdout);
  assert.match(cold.stdout, /COLD_PICKUP_RESTART_OK/);
});

test("three finite loads admit three of five native idle hauler crews, including across another pass", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const f = fixture(t);
  assert.equal(await f.logistics.plan(f.working, now), 3);
  assert.equal(f.repos().length, 3);
  assert.equal(Object.keys(f.state.jobs).length, 0, "an empty trip reserves no stock");
  assert.equal(f.ledger.factionResources.available(factionID, 34, sourceID), 3 * f.trip);
  assert.equal(await f.logistics.plan(f.working, now + 1), 0);
  assert.equal(f.repos().length, 3, "the two remaining crews stay docked");
});

test("an idle native crew already at the pickup dock counts before empty trips", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const f = fixture(t); f.place(f.flights.at(-1), sourceID);
  await f.logistics.plan(f.working, now);
  assert.equal(Object.values(f.state.jobs).length, 1);
  assert.equal(Object.values(f.state.jobs)[0].quantity, f.trip);
  assert.equal(f.repos().length, 2);
  assert.equal(f.flights.filter(flight => !flight.freightJobID && !flight.freightReposition).length, 2);
});

test("other factions' real stock and demands never send this faction's empty crews", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const f = fixture(t, 0);
  const access = f.ledger.factionAccess;
  const bases = access.stations("industry").filter(base => base.factionID === 500001);
  assert.ok(bases.length >= 2);
  assert.equal(f.ledger.factionResources.credit({ corporationID: bases[0].corporationID, stationID: bases[0].stationID,
    token: "foreign-stock", items: [{ typeID: 34, quantity: 100 * f.trip }] }).success, true);
  f.requests.push({ corporationID: bases[1].corporationID, stationID: bases[1].stationID, typeID: 34,
    remainingQuantity: 100 * f.trip, demandClass: "stock", demandKind: "production_input" });
  assert.equal(await f.logistics.plan(f.working, now), 0);
  assert.equal(f.repos().length, 0);
  assert.equal(Object.keys(f.state.jobs).length, 0);
});

test("loading one promised trip leaves exactly two loads for the approaching crews", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const f = fixture(t); await f.logistics.plan(f.working, now);
  assert.equal(f.repos().length, 3);
  f.arrive(f.repos()[0]);
  await f.logistics.plan(f.working, now + 2000);
  assert.equal(Object.values(f.state.jobs).length, 1);
  assert.equal(Object.values(f.state.jobs)[0].quantity, f.trip);
  assert.equal(f.ledger.factionResources.available(factionID, 34, sourceID), 2 * f.trip);
  assert.equal(f.repos().length, 2, "no fourth empty crew is dispatched");
  assert.equal(f.flights.filter(flight => !flight.freightJobID && !flight.freightReposition).length, 2);
});

test("a native crew whose load disappears is released on arrival and can take another empty trip", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const f = fixture(t, 1, 1); await f.logistics.plan(f.working, now);
  assert.equal(f.repos().length, 1);
  const pool = f.ledger.factionResources;
  const details = { corporationID: f.owner.corporationID, stationID: sourceID,
    token: "factory-used-the-load", items: [{ typeID: 34, quantity: f.trip }] };
  assert.equal(pool.reserve(details).success, true);
  assert.equal(pool.consume(details).success, true);
  f.arrive(f.flights[0]);
  assert.equal(await f.logistics.plan(f.working, now + 2000), 0);
  assert.equal(f.flights[0].freightJobID, null);
  const miningBase = f.ledger.factionAccess.materialStations().find(base => base.stationID === dockID && base.factionID === factionID);
  assert.ok(miningBase, "use this faction's actual mining base for the new load");
  f.credit(dockID, f.trip, "new-load-at-another-dock", miningBase.corporationID);
  assert.equal(await f.logistics.plan(f.working, now + 3000), 1);
  assert.equal(f.flights[0].freightReposition.targetStationID, dockID);
});
