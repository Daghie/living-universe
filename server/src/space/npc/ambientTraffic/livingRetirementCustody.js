"use strict";

const TERMINAL_JOURNEYS = new Set(["returned", "lost"]);
const TERMINAL_DEPOSITS = new Set(["delivered", "credited", "empty", "lost"]);

function hasQuantity(rows) {
  return Array.isArray(rows) && rows.some(row => {
    const quantity = Number(row && row.quantity);
    return !Number.isFinite(quantity) || quantity !== 0;
  });
}

function miningHoldPending(actor) {
  const hold = actor && actor.miningHold;
  if (!hold) return false;
  return !Array.isArray(hold.ore) || hasQuantity(hold.ore) || Number(hold.volumeM3 || 0) !== 0;
}

// Native journey cargo includes fitted ammunition. It belongs to equipment
// settlement only when the same charge is in the actor's survivor snapshot.
// Other cargo remains real custody even after a journey reaches home.
function journeyCargoPending(flight, actors) {
  const actorByID = new Map(actors.filter(Boolean).map(actor => [String(actor.actorID), actor]));
  for (const [actorID, hull] of Object.entries(flight.journeyHullState || {})) {
    if (!hull || (hull.cargo != null && !Array.isArray(hull.cargo))) return true;
    const actor = actorByID.get(actorID);
    if ((hull.modules != null && !Array.isArray(hull.modules)) ||
        (actor?.shipEquipment?.charges != null && !Array.isArray(actor.shipEquipment.charges))) return true;
    const remainingCharges = new Map((actor?.shipEquipment?.charges || []).map(row =>
      [`${Number(row.flagID)}:${Number(row.typeID)}`, Number(row.quantity) || 0]));
    const moduleByID = new Map((hull.modules || []).map(row => [Number(row.moduleID), row]));
    for (const cargo of hull.cargo || []) {
      const quantity = Number(cargo && cargo.quantity);
      if (quantity === 0) continue;
      if (!Number.isFinite(quantity) || quantity < 0) return true;
      const module = Number(cargo.moduleID) > 0 ? moduleByID.get(Number(cargo.moduleID)) : null;
      const key = module && `${Number(module.flagID)}:${Number(cargo.typeID)}`;
      if (!key || (remainingCharges.get(key) || 0) < quantity) return true;
      remainingCharges.set(key, remainingCharges.get(key) - quantity);
    }
  }
  return false;
}

function blockers(flight, actors = []) {
  const result = [];
  const history = flight && flight.lastMissionJourney;
  if (history && !TERMINAL_JOURNEYS.has(String(history.status || ""))) {
    result.push("journey-history-unresolved");
  }
  if (journeyCargoPending(flight || {}, actors)) result.push("journey-cargo-custody-pending");
  const manifest = flight && flight.miningManifest;
  if (manifest && !TERMINAL_DEPOSITS.has(String(manifest.depositStatus || ""))) {
    result.push("mining-manifest-settlement-pending");
  }
  for (const actor of actors) {
    if (miningHoldPending(actor)) result.push(`mining-hold-custody-pending:${actor.actorID}`);
  }
  return result;
}

module.exports = { blockers, miningHoldPending, journeyCargoPending };
