"use strict";

// 87 v4 (coord C1c FINAL DECISION, 7 Dec): the cargo-park guard for corp haul
// trips. A member whose emergency-draft cargo is parked at the rally office
// (lane D1's op.cargoParks row) reports it here; jobs/couriers.js and
// jobs/centerHauls.js then PAUSE the delivery at whatever lease stage it holds
// and write the park onto the trip record in the same record save, so a restart
// resumes the same stage.
//
// Contract (D1 adapts to it):
//   registerCargoParkGuard({ isParked(characterID, deliveryID), onResume(characterID, deliveryID, park) })
//   isParked -> null | { opID, stationID, officeID }
//   onResume is called once when a record that carries cargoPark stops being parked
//   (before the trip continues); D1 owns the goods move and any re-point of the
//   delivery source office (BC2 ii), so resuming continues from the record's own
//   stage - never from the start.
//   Record field: cargoPark = { opID, stationID, officeID, parkedAtMs }.
// Default (no guard registered) = today's behaviour, byte for byte.

let guard = null;

function registerCargoParkGuard(next) {
  if (!next || typeof next.isParked !== "function" || typeof next.onResume !== "function") {
    throw new TypeError("registerCargoParkGuard requires { isParked, onResume }");
  }
  guard = { isParked: next.isParked, onResume: next.onResume };
  return guard;
}

// The normalized park for a trip, or null when it is not parked (or no guard).
function cargoParkOf(characterID, deliveryID) {
  if (!guard) return null;
  const park = guard.isParked(Number(characterID) || 0, deliveryID);
  if (!park || typeof park !== "object") return null;
  // An op ID is a corp-serial STRING ("98000001-7"): Number() would turn it
  // into 0 in the trip record. Keep it exactly as the op row has it; only the
  // station and office ids are numbers.
  const opID = park.opID === undefined || park.opID === null || park.opID === "" ? 0 : park.opID;
  return { opID, stationID: Number(park.stationID) || 0, officeID: Number(park.officeID) || 0 };
}

function resumePark(characterID, deliveryID, park) {
  if (guard) guard.onResume(Number(characterID) || 0, deliveryID, park);
}

function clearCargoParkGuard() { guard = null; }

// One place for the record write both jobs use: the park joins the SAME record
// save, and an unchanged park writes nothing (the tick may pause many times).
function cargoParkWrite(record, park, atMs) {
  const prior = record && record.cargoPark;
  if (!park) return null;
  if (prior && prior.opID === park.opID && prior.stationID === park.stationID &&
      prior.officeID === park.officeID && prior.parkedAtMs) return null;
  return { ...record, cargoPark: { ...park, parkedAtMs: (prior && prior.parkedAtMs) || atMs } };
}

module.exports = { registerCargoParkGuard, cargoParkOf, resumePark, cargoParkWrite, clearCargoParkGuard };
