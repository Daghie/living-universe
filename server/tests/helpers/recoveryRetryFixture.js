"use strict";
// Shared by b22A2RecoveryRetryIdempotent*.test.js: a recovery owner on fake ports.
const { createCapsuleerRecovery } = require("../../src/_secondary/capsuleerRecovery");
const clone = value => structuredClone(value);

function fixture(options = {}) {
  const pilot = { actorID: "p1", role: "escort", corporationID: 1, shipTypeID: 10,
    homeStationID: 100, homeSystemID: 1, currentSystemID: 9, stockGeneration: 0, stockReservationID: "old", losses: 0 };
  const rows = { pilots: {}, holds: {} }, calls = { losses: 0, boarded: 0, puts: 0, fences: 0, errors: [] };
  let unacked = false;
  const pendingError = () => Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true });
  const storage = options.storage || {
    list: c => clone(rows[c]), get: (c, id) => clone(rows[c][id] ?? null),
    // Direct lane: every written batch is pending until the worker acknowledges it.
    put(c, id, row, o = {}) {
      calls.puts++; rows[c][id] = clone(row); unacked = true;
      if (o.pending === true) throw pendingError();
      return clone(row);
    },
    fence() { calls.fences++; if (unacked) throw pendingError(); },
  };
  const receipts = new Set();
  const ports = {
    storage, key: p => `epoch:${p.actorID}`, pilot: id => id === pilot.actorID ? pilot : null,
    home: p => ({ stationID: p.homeStationID, systemID: p.homeSystemID }),
    preparationMs: () => 1000,
    project(p, row) { p.presence = row; p.currentSystemID = row.currentSystemID; },
    settleLoss(p, row) { if (!receipts.has(row.lossID)) { receipts.add(row.lossID); calls.losses++; }
      p.stockReservationID = null; p.stockGeneration = row.lostGeneration + 1; return true; },
    afterLoss: () => true,
    board(p, row) { const token = `replacement:${row.lossID}`;
      if (!receipts.has(token)) { receipts.add(token); calls.boarded++; }
      p.stockReservationID = token; return { success: true, issueToken: token, shipTypeID: 10 }; },
    travel(p, row, now) { row.currentStationID = 0; row.currentSystemID = 2;
      row.mover = { missionJourney: { stage: "transit" } }; return { success: true, arrived: true, nextWakeAtMs: now }; },
    rejoin: () => true, holdWork: () => true, releaseWork: () => true,
    error: (error, row) => calls.errors.push(error.message),
  };
  const recovery = createCapsuleerRecovery(ports);
  const context = { confirmed: true, lossID: "loss:1", entityID: 77, issueToken: "old", source: "physical", nowMs: 0, continuation: {} };
  return { pilot, rows, calls, recovery, context, storage, ack() { unacked = false; } };
}


module.exports = { fixture };
