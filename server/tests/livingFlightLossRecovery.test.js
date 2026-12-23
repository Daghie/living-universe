"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFlightLossRecovery, STORED_HULL_STALE_MS, MISSING_LOSS_EVIDENCE_STALE_MS } = require("../src/space/npc/ambientTraffic/livingFlightLossRecovery");
const store = require("../src/space/npc/nativeNpcStore");
const database = require("../src/gameStore");
const budget = require("../src/space/npc/npcPhysicalBudget");

function fixture(options = {}) {
  const actors = [1, 2].map(id => ({ actorID: `pilot-${id}`, liveEntityID: id, role: "miner" }));
  const flight = { flightID: "miners", actorIDs: actors.map(a => a.actorID),
    entityIDs: [1, 2], currentSystemID: 30000142, miningManifest: { depositStatus: "pending" } };
  const state = { metrics: { replacements: 0 } };
  const calls = { loss: [], demand: [], salvage: [], log: [], stale: [], missingEvidence: [], stored: 0, recover: [], release: [] };
  let live = [], stored = new Set();
  const recovery = createFlightLossRecovery({
    getState: () => state, getFlightActors: () => actors, getLiveEntities: () => live,
    getStoredHull: id => { calls.stored++; return stored.has(id) ? { itemID: id } : null; },
    getEconomy: () => ({
      registerReplacementLoss: event => { calls.demand.push(event); return ["replacement"]; },
      registerSalvageOpportunity: event => calls.salvage.push(event),
    }),
    consumeKillCredit: () => 99,
    recordShipDestruction: (actor, source, details) => calls.loss.push({ actor: actor.actorID, source, ...details }),
    describeVictim: actor => ({ actorID: actor.actorID }), markActorDirty() {},
    logPhysicalLoss: actor => calls.log.push(actor.liveEntityID),
    logStoredHullStale: (flight, entityID, ageMs) => calls.stale.push({ entityID, ageMs }),
    logMissingLossEvidence: (flight, actor, ageMs) => calls.missingEvidence.push({
      flightID: flight.flightID, actorID: actor.actorID, systemID: flight.currentSystemID, entityID: actor.liveEntityID, ageMs,
    }),
    ...(options.confirmedLoss ? { markFlightDirty() {}, confirmedLoss: options.confirmedLoss } : {}),
    ...(options.recoverGroup ? {
      markFlightDirty() {},
      recoverGroup: (flight, lost) => calls.recover.push(lost.map(actor => actor.actorID)),
      confirmedLoss: options.confirmedLoss || (actor => ({ lossID: `loss-${actor.actorID}` })),
    } : {}),
    releaseBudget: options.releaseBudget || (flight => calls.release.push(flight)),
  });
  return { actors, flight, state, calls,
    tick: now => recovery.handleLoss(null, flight, {}, now, { preserveFlight: true }),
    live: ids => { live = ids.map(itemID => ({ itemID })); },
    stored: ids => { stored = new Set(ids); },
  };
}

test("a surviving stored hull cannot produce loss, lost cargo, replacement or salvage", () => {
  const f = fixture(); f.stored([1, 2]);
  f.tick(100); f.tick(200);
  assert.deepEqual(f.calls.loss, []);
  assert.deepEqual(f.calls.demand, []);
  assert.deepEqual(f.calls.salvage, []);
  assert.deepEqual(f.calls.log, []);
  assert.equal(f.flight.miningManifest.depositStatus, "pending");
  assert.equal(f.state.metrics.replacements, 0);
});

test("one destroyed hull beside a stored survivor is booked exactly once", () => {
  const f = fixture(); f.stored([1]);
  f.tick(100); f.tick(200);
  assert.equal(f.calls.loss.length, 1);
  assert.equal(f.calls.loss[0].actor, "pilot-2");
  assert.equal(f.calls.loss[0].killerCharacterID, 99);
  assert.equal(f.calls.demand.length, 1);
  assert.equal(f.calls.salvage.length, 1);
  assert.deepEqual(f.calls.log, [2]);
  assert.equal(f.actors[0].losses, undefined);
  assert.equal(f.actors[1].losses, 1);
});

test("a stored hull that never returns is reported once after the window, and never booked", () => {
  const f = fixture(); f.stored([1, 2]);
  f.tick(1_000);
  f.tick(1_000 + STORED_HULL_STALE_MS - 1);
  assert.deepEqual(f.calls.stale, [], "inside the window nothing is reported");
  assert.equal(f.state.metrics.storedHullStale, undefined);

  f.tick(1_000 + STORED_HULL_STALE_MS);
  assert.deepEqual(f.calls.stale.map(row => row.entityID).sort(), [1, 2]);
  assert.equal(f.calls.stale[0].ageMs, STORED_HULL_STALE_MS);
  assert.equal(f.state.metrics.storedHullStale, 2, "counted for diagnostics, once per hull");

  f.tick(1_000 + STORED_HULL_STALE_MS * 2);
  assert.equal(f.calls.stale.length, 2, "reported once, not on every poll");
  assert.equal(f.state.metrics.storedHullStale, 2);
  assert.deepEqual(f.calls.loss, [], "a stale stored hull is not auto-booked as a loss");
  assert.equal(f.flight.miningManifest.depositStatus, "pending");
});

test("a hull that rematerializes, or leaves the store, restarts or ends the watch", () => {
  const f = fixture(); f.stored([1, 2]);
  f.tick(1_000);
  // Back in the scene before the window ends: the clock is forgotten.
  f.live([1, 2]); f.tick(1_000 + STORED_HULL_STALE_MS - 10);
  f.live([]); f.tick(1_000 + STORED_HULL_STALE_MS + 10);
  f.tick(1_000 + STORED_HULL_STALE_MS * 2 - 20);
  assert.deepEqual(f.calls.stale, [], "the window restarted when the hull came back");
  f.tick(1_000 + STORED_HULL_STALE_MS * 2 + 10);
  assert.equal(f.calls.stale.length, 2);

  // Once the row is gone the ordinary loss path books the death, exactly once.
  f.stored([]);
  f.tick(1_000 + STORED_HULL_STALE_MS * 3);
  assert.equal(f.calls.loss.length, 2);
  assert.equal(f.state.metrics.storedHullStale, 2, "the loss does not add to the stale count");
});

test("normal live-hull polling makes no native store queries", () => {
  const f = fixture(); f.live([1, 2]);
  f.tick(100); f.tick(200);
  assert.equal(f.calls.stored, 0);
});

test("stored native hull lookup reads only the requested rows and returns detached evidence", t => {
  const entity = { entityID: 17, systemID: 30000142, typeID: 32880 };
  const controller = { entityID: 17, systemID: 30000142, operatorKind: "livingUniverse" };
  let unrelatedReads = 0;
  const tables = {
    [store.TABLE.ENTITIES]: { nextEntityID: 980000000000, entities: { 17: entity } },
    [store.TABLE.CONTROLLERS]: { controllers: { 17: controller } },
  };
  for (const rows of [tables[store.TABLE.ENTITIES].entities, tables[store.TABLE.CONTROLLERS].controllers]) {
    for (let id = 100; id < 11100; id++) Object.defineProperty(rows, id, {
      enumerable: true, get() { unrelatedReads++; return { entityID: id }; },
    });
  }
  t.mock.method(database, "read", table => ({ success: true, data: tables[table] }));
  // Root validation is paid once per store generation by existing native APIs.
  // Warm it before measuring repeated reconciliation, including a missing row.
  store.getStoredNativeHull(17);
  unrelatedReads = 0;
  const found = store.getStoredNativeHull(17);
  assert.deepEqual(found, { entity, controller });
  found.entity.typeID = 1; found.controller.operatorKind = "changed";
  assert.equal(entity.typeID, 32880);
  assert.equal(controller.operatorKind, "livingUniverse");
  assert.equal(store.getStoredNativeHull(18), null);
  for (let i = 0; i < 100; i++) store.getStoredNativeHull(17);
  assert.equal(unrelatedReads, 0);
});

// SPEC-recovery-budget-release-20261103: a recovering wing that loses its last hull is no
// longer in space, so its ship booking goes back to the budget (as livingSafeReturns does).
test("R1: a recovering wing that loses its last hull releases its ship booking once", () => {
  const f = fixture({ recoverGroup: true }); f.flight.materialized = true;
  f.tick(100);
  assert.deepEqual(f.calls.recover, [["pilot-1", "pilot-2"]]);
  assert.equal(f.calls.release.length, 1);
  assert.equal(f.calls.release[0], f.flight);
  assert.equal(f.flight.materialized, false);
  assert.deepEqual(f.flight.entityIDs, []);
});

test("R2: a recovering wing with a living hull keeps its ship booking", () => {
  const f = fixture({ recoverGroup: true }); f.flight.materialized = true; f.live([2]);
  f.tick(100);
  assert.deepEqual(f.calls.recover, [["pilot-1"]]);
  assert.deepEqual(f.calls.release, []);
  assert.equal(f.flight.materialized, true);
  assert.deepEqual(f.flight.entityIDs, [2]);
});

test("R3: the ordinary loss path does not release the booking from this branch", () => {
  const f = fixture();
  f.tick(100);
  assert.equal(f.calls.loss.length, 2);
  assert.deepEqual(f.calls.release, []);
  assert.deepEqual(f.calls.recover, []);
});

function budgetFixture() {
  budget._testing.resetForTests({ limits: { global: 100, perSystem: 10 } });
  const reserveFor = (flight, systemID, shipCount) => budget.reserve({
    reservationID: `living-universe:${flight.flightID}`, ownerKind: "livingUniverse",
    ownerID: flight.flightID, systemID, shipCount,
  });
  // Same shape as the runtime's releasePhysicalFlightBudget.
  const f = fixture({ recoverGroup: true, releaseBudget: flight => {
    const id = `living-universe:${flight.flightID}`;
    if (budget.getReservation(id)) budget.release(id);
  } });
  f.flight.materialized = true;
  assert.equal(reserveFor(f.flight, 30000142, 2).success, true);
  return { f, reserveFor, id: `living-universe:${f.flight.flightID}` };
}

test("R4: the released booking lets the wing spawn again elsewhere", t => {
  t.after(() => budget._testing.resetForTests());
  const { f, reserveFor, id } = budgetFixture();
  f.tick(100);
  assert.equal(budget.getReservation(id), null);
  assert.equal(budget.getStatus().reservedBySystem[30000142], undefined);
  const again = reserveFor(f.flight, 30002187, 2);
  assert.notEqual(again.reason, "RESERVATION_ID_CONFLICT");
  assert.equal(again.success, true);
});

test("R5: one lost hull leaves the booking where it was", t => {
  t.after(() => budget._testing.resetForTests());
  const { f, id } = budgetFixture(); f.live([2]);
  f.tick(100);
  const kept = budget.getReservation(id);
  assert.equal(kept.systemID, 30000142);
  assert.equal(kept.shipCount, 2);
});

test("PL-01: missing hull with no stored row and no outcome logs one warning and counter after 10 minutes without booking a loss", () => {
  const windowMs = MISSING_LOSS_EVIDENCE_STALE_MS || STORED_HULL_STALE_MS;
  const f = fixture({ confirmedLoss: () => null });
  assert.equal(f.tick(1_000), true);
  assert.equal(f.flight.lastError, "PHYSICAL_LOSS_EVIDENCE_PENDING");
  assert.equal(f.flight.nextTransitionAtMs, 61_000);

  assert.equal(f.tick(1_000 + windowMs - 1), true);
  assert.deepEqual(f.calls.missingEvidence, [], "inside the 10-minute window nothing is warned");
  assert.equal(f.state.metrics.missingLossEvidenceStale, undefined);

  assert.equal(f.tick(1_000 + windowMs), true);
  assert.deepEqual(f.calls.missingEvidence.map(row => row.actorID).sort(), ["pilot-1", "pilot-2"]);
  assert.equal(f.calls.missingEvidence[0].flightID, "miners");
  assert.equal(f.calls.missingEvidence[0].systemID, 30000142);
  assert.equal(f.calls.missingEvidence[0].ageMs, windowMs);
  assert.equal(f.state.metrics.missingLossEvidenceStale, 2, "counted once per missing hull");
  assert.equal(MISSING_LOSS_EVIDENCE_STALE_MS, 10 * 60_000);

  // Retries continue unchanged after the warning, with no repeat warning and no invented kill or demand.
  assert.equal(f.tick(1_000 + windowMs * 2), true);
  assert.equal(f.calls.missingEvidence.length, 2, "reported once, not on every 60 s retry");
  assert.equal(f.state.metrics.missingLossEvidenceStale, 2);
  assert.equal(f.flight.lastError, "PHYSICAL_LOSS_EVIDENCE_PENDING");
  assert.equal(f.flight.nextTransitionAtMs, 1_000 + windowMs * 2 + 60_000);
  assert.deepEqual(f.calls.loss, []);
  assert.deepEqual(f.calls.demand, []);
  assert.deepEqual(f.calls.salvage, []);
  assert.deepEqual(f.flight.entityIDs, [1, 2]);
});

test("PL-01: missing-evidence watch clears if the hull returns, enters the store, or receives a confirmed outcome", () => {
  const windowMs = MISSING_LOSS_EVIDENCE_STALE_MS || STORED_HULL_STALE_MS;
  let confirmed = false;
  const f = fixture({ confirmedLoss: actor => confirmed ? { lossID: `loss-${actor.actorID}` } : null });
  f.tick(1_000);
  f.live([1, 2]); f.tick(1_000 + windowMs - 10);
  f.live([]); f.tick(1_000 + windowMs + 10);
  f.tick(1_000 + windowMs * 2 - 20);
  assert.deepEqual(f.calls.missingEvidence, [], "window restarted when hulls came back");

  f.stored([1, 2]); f.tick(1_000 + windowMs * 2);
  f.stored([]); f.tick(1_000 + windowMs * 2 + 10);
  assert.deepEqual(f.calls.missingEvidence, [], "stored hull cleared missing-evidence watch");

  confirmed = true;
  f.tick(1_000 + windowMs * 4);
  assert.equal(f.calls.loss.length, 2, "confirmed outcome books the loss cleanly");
  assert.deepEqual(f.calls.missingEvidence, [], "no false stale warning once outcome arrives");
  assert.equal(f.state.metrics.missingLossEvidenceStale, undefined);
});

test("PL-01 m4: missing-evidence watch map is capped at 4096 entries and evicts the oldest", () => {
  const windowMs = MISSING_LOSS_EVIDENCE_STALE_MS;
  const state = { metrics: { replacements: 0 } };
  const warnings = [];
  const recovery = createFlightLossRecovery({
    getState: () => state,
    getFlightActors: flight => flight._actors,
    getLiveEntities: () => [],
    getStoredHull: () => null,
    getEconomy: () => ({ registerReplacementLoss: () => [] }),
    consumeKillCredit: () => 0,
    recordShipDestruction() {},
    describeVictim: actor => ({ actorID: actor.actorID }),
    markActorDirty() {},
    markFlightDirty() {},
    confirmedLoss: () => null,
    logMissingLossEvidence: (flight, actor, ageMs) => warnings.push({ flightID: flight.flightID, entityID: actor.liveEntityID, ageMs }),
  });
  const makeFlight = id => ({
    flightID: `f-${id}`, currentSystemID: 30000142, entityIDs: [id],
    _actors: [{ actorID: `a-${id}`, liveEntityID: id, role: "miner" }],
  });
  for (let id = 1; id <= 4097; id++) {
    recovery.handleLoss(null, makeFlight(id), {}, 1_000, { preserveFlight: true });
  }
  // Entry 1 was evicted by entry 4097 -> restarts its 10-minute clock instead of warning at 1_000 + windowMs.
  recovery.handleLoss(null, makeFlight(1), {}, 1_000 + windowMs, { preserveFlight: true });
  assert.deepEqual(warnings, [], "oldest entry (1) was evicted by the 4096 cap");
  // Entry 3 stayed in the map (re-inserting 1 evicted 2) -> warns at 1_000 + windowMs.
  recovery.handleLoss(null, makeFlight(3), {}, 1_000 + windowMs, { preserveFlight: true });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].entityID, 3);
});
