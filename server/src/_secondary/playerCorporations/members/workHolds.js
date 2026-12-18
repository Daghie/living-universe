"use strict";

// Work trips cut idle windows (corp work queue phase 2, 2.2). A member sent on
// a trip (memberLedger TRIP_KINDS: a haul, a courier, a PI pickup, a kit trip,
// a relocation) stops its idle work at once: its current window is cut and
// settled pro rata, and no new one starts until the trip's hold is released,
// exactly as an op does. One ledger listener covers every trip system,
// reconcile's releases and claims-back included. Ops keep their own calls to
// the simulation (beginOp/endOp), so the listener skips kind "op".
//
//   tripHoldListener(getSimulation, log) -> { onClaim, onRelease }
//       for createMemberLedger; getSimulation() -> the simulation or null
//       (the ledger is built before the simulation).
//   syncTripHolds({ ledger, simulation, members, now, log }) -> { begun, ended }
//       once after the simulation starts: a trip the ledger holds with no hold
//       on the member's row is held from its claim, and a trip hold on a row
//       whose ledger entry is gone ends now (a restart between the two
//       writes, or trips claimed before this step).

const { isTripKind } = require("./memberLedger");

function tripHoldListener(getSimulation, log = null) {
  const call = (what, event, fn) => {
    if (!event || !isTripKind(event.kind)) return;
    const simulation = typeof getSimulation === "function" ? getSimulation() : null;
    if (!simulation) return;
    const result = fn(simulation);
    if (result && result.success === false && log && result.errorMsg !== "PLAYER_CORP_MEMBER_NOT_FOUND") {
      log.warn(`[holds] member=${event.memberID} ${what} ${event.ref} failed: ${result.errorMsg}`);
    }
  };
  return {
    onClaim: (event) => call("begin", event, (simulation) => simulation.beginHold(event.memberID, event.ref, Number(event.sinceMs) || undefined, event.kind)),
    onRelease: (event) => call("end", event, (simulation) => simulation.endHold(event.memberID, event.ref)),
  };
}

function syncTripHolds({ ledger, simulation, members = [], now = () => Date.now(), log = null } = {}) {
  const out = { begun: [], ended: [] };
  if (!ledger || !simulation || typeof simulation.holdOf !== "function") return out;
  for (const member of members) {
    if (!member || member.state !== "active") continue;
    const memberID = Number(member.characterID) || 0;
    const corpID = Number(member.corporationID) || 0;
    if (!memberID || !corpID) continue;
    try {
      const held = ledger.holder(corpID, memberID);
      const hold = simulation.holdOf(memberID);
      const trip = held && isTripKind(held.kind) ? held : null;
      if (hold && hold.kind !== "op" && !hold.endedAtMs && (!trip || trip.ref !== hold.ref)) {
        simulation.endHold(memberID, hold.ref, now());
        out.ended.push({ memberID, ref: hold.ref });
      }
      const after = simulation.holdOf(memberID);
      if (trip && (!after || after.ref !== trip.ref || after.endedAtMs)) {
        simulation.beginHold(memberID, trip.ref, trip.sinceMs || now(), trip.kind);
        out.begun.push({ memberID, ref: trip.ref });
      }
    } catch (error) {
      if (log) log.warn(`[holds] member=${memberID} not synced: ${error.message}`);
    }
  }
  return out;
}

module.exports = { isTripKind, syncTripHolds, tripHoldListener };
