"use strict";
const isolation = require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const { scene, choose, T } = require("./helpers/shipFetchWorld");
const { WAIT, drive } = require("./helpers/shipFetchTravel");
const { emptyShelf } = require("./helpers/deploymentStock");

function grounded(epoch = T) {
  const s = scene(epoch), found = choose(s, false);
  assert.ok(found);
  const { pilot } = found;
  emptyShelf(s.ledger, pilot);
  Object.assign(pilot, { stockDrawn: false, stockReservationID: null, stockGeneration: 1,
    awaitingStockShipTypeID: pilot.shipTypeID, awaitingStockSinceMs: T,
    pilot: { characterID: 990295001, characterName: "Fetching test pilot" } });
  return { ...s, ...found };
}

test("an observed fetching pilot flies a Capsule, remains held by tackle, then boards its exact finite fit and returns home", {
  skip: world.available ? false : world.reason, timeout: 170000,
}, t => {
  const s = grounded(), { pilot, flight } = s;
  const ownShip = pilot.shipTypeID;
  s.fetch.wave(s.state, T + WAIT, { force: true });
  const trip = pilot.fetch; assert.ok(trip);
  const space = require("../src/space/runtime");
  const native = require("../src/space/npc/nativeNpcStore");
  const grid = space.ensureScene(trip.systemIDs[0]);
  grid.broadcastAddBalls = () => {};
  grid.sessions.set("ship-fetch-observer", {});
  t.after(() => {
    grid.sessions.delete("ship-fetch-observer");
    if (pilot.fetch?.mover) s.universe.machines.cleanupPhysicalFlight(pilot.fetch.mover);
  });
  s.fetch.wave(s.state, T + WAIT + 1000, { force: true });
  const capsule = grid.getEntityByID(pilot.liveEntityID);
  assert.ok(capsule, JSON.stringify(trip));
  const capsuleType = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Capsule");
  assert.equal(capsule.typeID, capsuleType);
  assert.equal(Number(capsule.groupID), 29);
  assert.equal(native.listNativeModulesForEntity(capsule.itemID).length, 0);
  assert.equal(pilot.shipTypeID, ownShip, "the pilot's role fit stays its own exact fit");
  assert.equal(pilot.stockDrawn, false);
  assert.equal(s.ledger.deployments.getIssue(pilot.corporationID, trip.token).status, "reserved");
  assert.equal(s.universe.machines.resolveActorPresence(pilot).solarSystemID, trip.systemIDs[0]);
  assert.equal(s.universe.machines.resolveActorPresence(pilot).localVisible, true);
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  t.mock.method(hostile, "isEntityWarpScrambled", entity => entity.itemID === capsule.itemID);
  s.fetch.wave(s.state, T + WAIT + 600_000, { force: true });
  assert.equal(trip.phase, "outbound");
  assert.equal(trip.mover.currentSystemID, trip.systemIDs[0], "an elapsed travel estimate cannot bypass tackle");
  assert.equal(s.universe.machines.shouldHoldFlightAwaitingStock(flight, T + WAIT + 600_000), true);
  t.mock.restoreAll(); grid.sessions.delete("ship-fetch-observer");
  const boardedAt = drive(s, pilot, "returning", T + WAIT + 600_000);
  assert.equal(grid.getEntityByID(capsule.itemID), null);
  assert.equal(native.getNativeEntity(capsule.itemID), null);
  assert.equal(pilot.shipTypeID, ownShip);
  assert.equal(s.ledger.deployments.getIssue(pilot.corporationID, trip.token).status, "issued");
  assert.equal(s.universe.machines.shouldHoldFlightAwaitingStock(flight, boardedAt), true);
  drive(s, pilot, null, boardedAt);
  assert.equal(pilot.stockLocationStationID, trip.originStationID);
  assert.equal(s.universe.machines.shouldHoldFlightAwaitingStock(flight, boardedAt + 1_000_000), false);
});

test("native destruction of a fetching Capsule leaves the reserved role fit at source and restarts one wait at home", {
  skip: world.available ? false : world.reason, timeout: 170000,
}, t => {
  const s = grounded(T - 1), { pilot } = s;
  s.universe.capsuleers.adoptGrounded(pilot, { nowMs: T, continuation: { flightID: pilot.flightID } });
  s.universe.capsuleers.tick(T, { budgetMs: 1000 });
  assert.equal(s.universe.capsuleers.get(pilot).phase, "boarding");
  assert.equal(pilot.stockDrawn, false);
  s.fetch.wave(s.state, T + WAIT, { force: true });
  const trip = pilot.fetch; assert.ok(trip);
  const reservedGeneration = pilot.stockGeneration;
  const space = require("../src/space/runtime");
  const native = require("../src/space/npc/nativeNpcStore");
  const grid = space.ensureScene(trip.systemIDs[0]);
  grid.broadcastAddBalls = () => {}; grid.sessions.set("ship-fetch-death-observer", {});
  t.after(() => grid.sessions.delete("ship-fetch-death-observer"));
  s.fetch.wave(s.state, T + WAIT + 1000, { force: true });
  const capsule = grid.getEntityByID(pilot.liveEntityID); assert.ok(capsule);
  const before = new Map(s.pool.listBalances().map(row => [`${row.factionID}:${row.stationID}:${row.typeID}`, row.available]));
  const lossAt = T + WAIT + 2000;
  t.mock.method(grid, "getCurrentSimTimeMs", () => lossAt);
  const destroyed = require("../src/space/npc/nativeNpcWreckService").destroyNativeNpcEntityWithWreck(
    capsule.systemID, capsule, { scene: grid, destructionReason: "combat" });
  assert.equal(destroyed.success, true, destroyed.errorMsg);
  const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const flush = stateStore.flushDurably.bind(stateStore);
  let refused = true, fences = 0;
  t.mock.method(stateStore, "flushDurably", () => {
    fences++;
    if (refused) { refused = false; return { success: false, errorMsg: "TEST_FETCH_POPULATION_FENCE_REFUSED" }; }
    return flush();
  });
  s.universe.capsuleerOutcomes.tick(lossAt, { budgetMs: 1000 });
  assert.equal(s.universe.capsuleerOutcomes.get(capsule.itemID).phase, "confirmed", "a refused population fence keeps native intake pending");
  s.universe.capsuleerOutcomes.tick(lossAt + 60_000, { budgetMs: 1000 });
  const outcome = s.universe.capsuleerOutcomes.get(capsule.itemID);
  assert.equal(outcome.phase, "complete", outcome.blocker);
  assert.ok(fences >= 2, "retry re-fences the cleared population before completing the outcome");
  assert.equal(pilot.fetch, undefined);
  assert.equal(pilot.stockDrawn, false);
  assert.equal(pilot.awaitingStockSinceMs, lossAt);
  assert.equal(pilot.currentSystemID, trip.systemIDs[0]);
  assert.equal(s.ledger.deployments.getIssue(pilot.corporationID, trip.token).status, "cancelled");
  assert.equal(pilot.stockGeneration, reservedGeneration + 1);
  for (const item of s.fit.items) assert.equal(s.pool.available(pilot.factionID, item.typeID, trip.sourceStationID),
    (before.get(`${pilot.factionID}:${trip.sourceStationID}:${item.typeID}`) || 0) + item.quantity);
  s.universe.capsuleerOutcomes.tick(lossAt + 1000, { budgetMs: 1000 });
  assert.equal(s.state.metrics.fetchCapsulesLost, 1);
  assert.equal(native.getNativeEntity(capsule.itemID), null);
  require("node:child_process").execFileSync(process.execPath, ["-e", `
    const assert = require("node:assert/strict");
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], {readOnly:true});
    const row = db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get('livingUniverseActorsV2\\x1f'+process.argv[2]);
    assert.ok(row); const pilot = JSON.parse(row.json);
    assert.equal(pilot.fetch, undefined); assert.equal(pilot.awaitingStockSinceMs, Number(process.argv[3]));
    assert.equal(pilot.stockGeneration, Number(process.argv[4]));
    db.close();
  `, require("node:path").join(isolation.storeRoot, "gamestore.sqlite"), pilot.actorID, String(lossAt), String(reservedGeneration + 1)]);
  s.fetch.wave(s.state, lossAt + 1000, { force: true });
  assert.equal(pilot.fetch, undefined, "the capsule death does not cause an immediate repeat trip");
  const lossSignals = require("../src/_secondary/shipFetchFreightLoss");
  const waiting = lossSignals.waitingPilot(pilot);
  const homeSupply = require("../src/space/npc/ambientTraffic/livingDeploymentSupply").createDeploymentSupply({
    getLedger: () => s.ledger, resolveFit: () => s.fit, getSkillTier: () => pilot.skillTier,
    markActorDirty() {}, getReserveDepth: () => 2, requestSupply() {},
  });
  assert.equal(homeSupply.draw(pilot, pilot.shipTypeID, { stationID: pilot.homeStationID, nowMs: lossAt + 2000 }), "refused");
  assert.equal(pilot.stockGeneration, waiting.generation, "a refused home draw cannot obsolete the current wait");
  const lostAtMs = lossAt + 3000;
  const job = { factionLogistics: true, factionID: pilot.factionID, destinationStationID: pilot.homeStationID,
    typeID: pilot.shipTypeID, fetchWaitingPilots: [waiting], carrierCargoByActorID: { hauler: { status: "lost", lostAtMs } } };
  const notices = lossSignals.createShipFetchFreightLoss({ mark() {},
    notify: (job, atMs) => lossSignals.notifyWaitingPilots(job, atMs, {
      actor: id => s.state.actors[id], mark() {}, checkpoint: () => true,
    }),
  });
  assert.equal(notices.apply(job, lostAtMs), true);
  assert.equal(pilot.fetchFreightLostAtMs, lostAtMs, "the confirmed carrying-load loss releases this same wait");
  s.fetch.wave(s.state, lostAtMs, { force: true });
  assert.ok(pilot.fetch, "the restarted cycle may fetch before another 45 minutes when its freight is lost");
  assert.notEqual(pilot.fetch.token, trip.token);
  assert.equal(s.ledger.deployments.getIssue(pilot.corporationID, pilot.fetch.token).status, "reserved");
  assert.equal(s.fetch.cancel(s.state, pilot, lostAtMs + 1), true);
  const wreck = native.getNativeWreck(outcome.evidence.wreckID); assert.ok(wreck);
  s.universe.capsuleerOutcomes.tick(wreck.expiresAtMs + 1, { budgetMs: 1000 });
  const compacted = s.universe.capsuleers.storage.get("outcomes", outcome.id);
  assert.ok(compacted.compactedAtMs > 0, "waiting for the old role fit does not retain a completed capsule payload forever");
  assert.equal(compacted.entity, undefined);
});

test("the ordinary loss-recovery owner accepts a fetched issue only after that pilot has flown home", {
  skip: world.available ? false : world.reason, timeout: 170000,
}, () => {
  const s = scene(T - 2), chosen = choose(s, false); assert.ok(chosen);
  const { pilot, flight } = chosen;
  const oldToken = pilot.stockReservationID;
  const identity = structuredClone(pilot.pilot);
  emptyShelf(s.ledger, pilot);
  const loss = s.universe.capsuleers.lose(pilot, "virtual", { nowMs: T,
    encounterID: "fetch-recovery-loss", systemID: flight.currentSystemID });
  assert.equal(loss.success, true);
  assert.equal(s.ledger.deployments.getIssue(pilot.corporationID, oldToken).status, "lost");
  const readyAt = s.universe.capsuleers.get(pilot).readyAtMs;
  s.universe.capsuleers.tick(readyAt, { budgetMs: 1000 });
  assert.equal(s.universe.capsuleers.get(pilot).phase, "boarding");
  assert.equal(pilot.stockDrawn, false);
  s.fetch.wave(s.state, Math.max(T + WAIT, readyAt), { force: true });
  assert.ok(pilot.fetch, "the ordinary recovering pilot can use the same fetch owner");
  const trip = pilot.fetch;
  const boardedAt = drive(s, pilot, "returning", Math.max(T + WAIT, readyAt));
  s.universe.capsuleers.tick(boardedAt, { budgetMs: 1000 });
  const recovery = s.universe.capsuleers.get(pilot);
  assert.equal(recovery.boardedIssueToken, trip.token);
  assert.equal(recovery.phase, "travelling");
  assert.equal(pilot.fetch.phase, "returning", "boarding does not let the wing bypass the trip home");
  const arrivedAt = drive(s, pilot, null, boardedAt);
  assert.equal(pilot.stockLocationStationID, trip.originStationID);
  s.universe.capsuleers.tick(arrivedAt + 1000, { budgetMs: 1000 });
  for (let step = 0; step < 30 && s.universe.capsuleers.get(pilot).phase !== "complete"; step++) {
    const current = s.universe.capsuleers.get(pilot);
    s.universe.capsuleers.tick(Math.max(arrivedAt + 2000 + step * 1000, current.nextWakeAtMs), { budgetMs: 1000 });
  }
  assert.equal(s.universe.capsuleers.get(pilot).phase, "complete", s.universe.capsuleers.get(pilot).blocker);
  assert.deepEqual(pilot.pilot, identity);
  assert.equal(pilot.losses, 1);
  assert.equal(pilot.stockReservationID, trip.token);
  assert.equal(s.ledger.deployments.getIssue(pilot.corporationID, trip.token).status, "issued");
  assert.equal(s.ledger.deployments.getIssue(pilot.corporationID, oldToken).status, "lost");
});
